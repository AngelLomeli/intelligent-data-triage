import type { LeadExtraction } from "./openai.ts";

type SyncLeadToHubSpotArgs = {
  accessToken: string;
  baseUrl: string;
  telegramUserId: number;
  username: string;
  extraction: LeadExtraction;
  hubspotDefaultOwnerId: string;
};

type HubSpotSearchResponse = {
  results?: Array<{ id: string }>;
};

type HubSpotCreateResponse = {
  id: string;
};

type SyncLeadToHubSpotResult = {
  crmDealId: string | null;
};

type ContactProperties = {
  firstname: string;
  lastname: string;
  telegram_user_id: string;
  company?: string;
};

type DealProperties = {
  dealname: string;
  pipeline: string;
  dealstage: string;
  description: string;
  amount?: string;
  closedate?: string;
  hubspot_owner_id: string;
};

type DealPayload = {
  properties: DealProperties;
  associations: Array<{
    to: { id: string };
    types: Array<{
      associationCategory: "HUBSPOT_DEFINED";
      associationTypeId: number;
    }>;
  }>;
};

async function parseJsonResponse<T>(response: Response): Promise<T> {
  return await response.json() as T;
}


function computeCloseDate(
  urgency: LeadExtraction["urgency"],
  projectType: LeadExtraction["extracted_entities"]["project_type"]
): string {
  const closeDate = new Date();
  
  // Enterprise architectures require longer sales/procurement cycles
  if (projectType === "legacy_modernization" || projectType === "cloud_architecture") {
    const daysToAdd = urgency === "high" ? 30 : 60;
    closeDate.setDate(closeDate.getDate() + daysToAdd);
  } else {
    // Productized engagements or general inquiries move faster
    const daysToAdd = urgency === "high" ? 7 : 14;
    closeDate.setDate(closeDate.getDate() + daysToAdd);
  }
  return closeDate.toISOString();
}

export async function syncLeadToHubSpot(
  args: SyncLeadToHubSpotArgs,
): Promise<SyncLeadToHubSpotResult> {
  const { accessToken, baseUrl, telegramUserId, username, extraction, hubspotDefaultOwnerId } = args;

  try {
    console.log(`[Info] [HubSpot_Service] Starting CRM sync for Telegram user ${telegramUserId}.`);

    const headers = {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    };

    const telegramUserIdString = telegramUserId.toString();
    const targetProperty = "telegram_user_id";

    const searchPayload = {
      filterGroups: [{
        filters: [{
          propertyName: targetProperty,
          operator: "EQ",
          value: telegramUserIdString,
        }],
      }],
    };

    let contactId = "";

    try {
      const searchResponse = await fetch(`${baseUrl}/contacts/search`, {
        method: "POST",
        headers,
        body: JSON.stringify(searchPayload),
      });

      const searchData = await parseJsonResponse<HubSpotSearchResponse>(searchResponse);

      if (searchResponse.ok) {
        if (searchData.results && searchData.results.length > 0) {
          contactId = searchData.results[0].id;
          console.log(`[Info] [HubSpot_Service] Existing contact found: ${contactId}.`);
        } else {
          console.log(`[Info] [HubSpot_Service] No existing contact found in search index.`);
        }
      } else {
        console.warn(
          `[Error] [HubSpot_Service] Contact search unavailable or unindexed for property ${targetProperty}. Proceeding with contact creation fallback.`,
        );
      }
    } catch (err: unknown) {
      const errorInstance = err instanceof Error ? err : new Error("Unknown HubSpot search error");
      console.error(
        `[Error] [HubSpot_Service] ${errorInstance.message} | ${errorInstance.stack ?? "no_stack"}`,
      );
    }

    if (!contactId) {
      const nameParts = username.split(" ");
      const firstName = nameParts[0] || "Unknown";
      const lastName = nameParts.slice(1).join(" ") || "";

      const contactProperties: ContactProperties = {
        firstname: firstName,
        lastname: lastName,
        telegram_user_id: telegramUserIdString,
      };

      if (extraction.extracted_entities.company_name) {
        contactProperties.company = extraction.extracted_entities.company_name;
      }

      const createContactResponse = await fetch(`${baseUrl}/contacts`, {
        method: "POST",
        headers,
        body: JSON.stringify({ properties: contactProperties }),
      });

      const createContactData = await parseJsonResponse<HubSpotCreateResponse>(
        createContactResponse,
      );

      if (!createContactResponse.ok) {
        throw new Error("Failed to create Contact record in HubSpot");
      }

      contactId = createContactData.id;
      console.log(`[Info] [HubSpot_Service] Contact created successfully: ${contactId}.`);
    }

    let companyId: string | null = null;
    const extractedCompany = extraction.extracted_entities.company_name;

    if (extractedCompany) {
      try {
        // 1. Check if the company already exists
        const searchCompanyPayload = {
          filterGroups: [{
            filters: [{
              propertyName: "name",
              operator: "EQ",
              value: extractedCompany,
            }],
          }],
        };

        const searchCompanyResponse = await fetch(`${baseUrl}/companies/search`, {
          method: "POST",
          headers,
          body: JSON.stringify(searchCompanyPayload),
        });

        const searchCompanyData = await parseJsonResponse<HubSpotSearchResponse>(searchCompanyResponse);

        if (searchCompanyResponse.ok && searchCompanyData.results && searchCompanyData.results.length > 0) {
          companyId = searchCompanyData.results[0].id;
          console.log(`[Info] [HubSpot_Service] Existing company found: ${companyId}.`);
        } else {
          // 2. Create the company if it was not found
          const createCompanyResponse = await fetch(`${baseUrl}/companies`, {
            method: "POST",
            headers,
            body: JSON.stringify({ properties: { name: extractedCompany } }),
          });

          if (createCompanyResponse.ok) {
            const companyData = await parseJsonResponse<HubSpotCreateResponse>(createCompanyResponse);
            companyId = companyData.id;
            console.log(`[Info] [HubSpot_Service] Company created successfully: ${companyId}.`);
          } else {
            console.warn(`[Warn] [HubSpot_Service] API rejected company creation. Status: ${createCompanyResponse.status}`);
          }
        }
      } catch (_: unknown) {
        console.warn(`[Warn] [HubSpot_Service] Failed to process company lookup or creation.`);
      }
    }

    let crmDealId: string | null = null;

    if (extraction.triage_category === "sales_lead") {
      // 1. Format the technical tags safely
      const tags = extraction.extracted_entities.technical_tags.length > 0 
        ? extraction.extracted_entities.technical_tags.join(", ") 
        : "None specified";

      // 2. Build a comprehensive CRM note
      const enrichedDescription = `
Pain Point: ${extraction.lead_pain_point ?? "Not specified"}
Timeline: ${extraction.extracted_entities.estimated_timeline ?? "Not specified"}
Urgency: ${extraction.urgency}
Tech Stack: ${tags}
      `.trim();

      // 3. Intelligently name the Deal
      const dealName = extraction.extracted_entities.company_name
        ? `Inbound Lead: ${extraction.extracted_entities.company_name}`
        : `Inbound Telegram Lead: ${username}`;

      // 4. Compute pipeline velocity metrics
      const computedCloseDate = computeCloseDate(
        extraction.urgency, 
        extraction.extracted_entities.project_type
      );
      const dealAmount = extraction.extracted_entities.estimated_budget?.toString() || "1500";

      // 5. Build Associations Dynamically
      const dealAssociations: DealPayload["associations"] = [{
        to: { id: contactId },
        types: [{
          associationCategory: "HUBSPOT_DEFINED",
          associationTypeId: 3, // Contact to Deal
        }],
      }];

      if (companyId) {
        dealAssociations.push({
          to: { id: companyId },
          types: [{
            associationCategory: "HUBSPOT_DEFINED",
            associationTypeId: 5, // Company to Deal
          }],
        });
      }

      // 6. The Merged Deal Payload
      const dealPayload: DealPayload = {
        properties: {
          dealname: dealName,
          pipeline: "default",
          dealstage: "appointmentscheduled",
          description: enrichedDescription,
          amount: dealAmount,            
          closedate: computedCloseDate,  
          hubspot_owner_id: hubspotDefaultOwnerId,
        },
        associations: dealAssociations,
      };

      const createDealResponse = await fetch(`${baseUrl}/deals`, {
        method: "POST",
        headers,
        body: JSON.stringify(dealPayload),
      });

      if (!createDealResponse.ok) {
        // Read the actual error payload from HubSpot
        const errorText = await createDealResponse.text();
        console.error(`[Error] [HubSpot_Service] API Rejection: ${errorText}`);
        throw new Error("Failed to create Deal in HubSpot");
      }

      const createDealData = JSON.parse(await createDealResponse.text()) as HubSpotCreateResponse;
      crmDealId = createDealData.id;
      console.log(`[Info] [HubSpot_Service] Deal created successfully: ${crmDealId}.`);
    }

    console.log(`[Info] [HubSpot_Service] CRM sync completed successfully for Telegram user ${telegramUserId}.`);
    return { crmDealId };
  } catch (err: unknown) {
    const errorInstance = err instanceof Error ? err : new Error("Unknown HubSpot sync error");
    console.error(
      `[Error] [HubSpot_Service] ${errorInstance.message} | ${errorInstance.stack ?? "no_stack"}`,
    );
    throw errorInstance;
  }
}
