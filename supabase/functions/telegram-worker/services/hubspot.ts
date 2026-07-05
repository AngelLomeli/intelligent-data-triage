import type { LeadExtraction } from "./openai.ts";
import { fetchWithRetry } from "$shared/utils.ts";

type SyncLeadToHubSpotArgs = {
  accessToken: string;
  baseUrl: string;
  telegramUserId: string;
  username: string;
  telegramChatId: string;
  messageId: string;
  extraction: LeadExtraction;
  hubspotDefaultOwnerId: string;
  attachmentUrl?: string | null;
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

type HubSpotRequestContext = {
  headers: {
    Authorization: string;
    "Content-Type": string;
  };
  baseUrl: string;
};

type EnsureHubSpotContactArgs = HubSpotRequestContext & {
  telegramUserId: string;
  username: string;
  extraction: LeadExtraction;
};

type EnsureHubSpotCompanyArgs = HubSpotRequestContext & {
  extraction: LeadExtraction;
};

type CreateHubSpotDealArgs = HubSpotRequestContext & {
  contactId: string;
  companyId: string | null;
  telegramUserId: string;
  telegramChatId: string;
  messageId: string;
  username: string;
  extraction: LeadExtraction;
  hubspotDefaultOwnerId: string;
  attachmentUrl?: string | null;
};

async function parseJsonResponse<T>(response: Response): Promise<T> {
  const text = await response.text();
  return JSON.parse(text) as T;
}

function computeCloseDate(urgency: "low" | "medium" | "high"): string {
  const date = new Date();
  
  if (urgency === "high") {
    date.setDate(date.getDate() + 7);
  } else if (urgency === "medium") {
    date.setDate(date.getDate() + 30);
  } else {
    date.setDate(date.getDate() + 90);
  }

  // Set to midnight UTC for clean CRM formatting
  date.setUTCHours(0, 0, 0, 0);

  return date.toISOString();
}

async function ensureHubSpotContact(
  args: EnsureHubSpotContactArgs,
): Promise<string> {
  const { headers, baseUrl, telegramUserId, username, extraction } = args;

  const targetProperty = "telegram_user_id";

  const searchPayload = {
    filterGroups: [{
      filters: [{
        propertyName: targetProperty,
        operator: "EQ",
        value: telegramUserId,
      }],
    }],
  };

  let contactId = "";

  try {
    const searchResponse = await fetchWithRetry(`${baseUrl}/contacts/search`, {
      method: "POST",
      headers,
      body: JSON.stringify(searchPayload),
    });

    if (searchResponse.ok) {
      const searchData = await parseJsonResponse<HubSpotSearchResponse>(searchResponse);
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
      telegram_user_id: telegramUserId,
    };

    if (extraction.extracted_entities.company_name) {
      contactProperties.company = extraction.extracted_entities.company_name;
    }

    const createContactResponse = await fetchWithRetry(`${baseUrl}/contacts`, {
      method: "POST",
      headers,
      body: JSON.stringify({ properties: contactProperties }),
    });

    if (!createContactResponse.ok) {
      const errorText = await createContactResponse.text();
      console.error(`[Error] [HubSpot_Service] Contact Create Rejection: ${errorText}`);
      throw new Error("Failed to create Contact record in HubSpot");
    }

    const createContactData = await parseJsonResponse<HubSpotCreateResponse>(createContactResponse);

    contactId = createContactData.id;
    console.log(`[Info] [HubSpot_Service] Contact created successfully: ${contactId}.`);
  }

  return contactId;
}

async function ensureHubSpotCompany(
  args: EnsureHubSpotCompanyArgs,
): Promise<string | null> {
  const { headers, baseUrl, extraction } = args;

  let companyId: string | null = null;
  const extractedCompany = extraction.extracted_entities.company_name;

  if (!extractedCompany) {
    return companyId;
  }

  try {
    const searchCompanyPayload = {
      filterGroups: [{
        filters: [{
          propertyName: "name",
          operator: "EQ",
          value: extractedCompany,
        }],
      }],
    };

    const searchCompanyResponse = await fetchWithRetry(`${baseUrl}/companies/search`, {
      method: "POST",
      headers,
      body: JSON.stringify(searchCompanyPayload),
    });

    if (!searchCompanyResponse.ok) {
      throw new Error(`Failed to search Company record in HubSpot. Status: ${searchCompanyResponse.status}`);
    }

    const searchCompanyData = await parseJsonResponse<HubSpotSearchResponse>(searchCompanyResponse);

    if (searchCompanyData.results && searchCompanyData.results.length > 0) {
      companyId = searchCompanyData.results[0].id;
      console.log(`[Info] [HubSpot_Service] Existing company found: ${companyId}.`);
    } else {
      const createCompanyResponse = await fetchWithRetry(`${baseUrl}/companies`, {
        method: "POST",
        headers,
        body: JSON.stringify({ properties: { name: extractedCompany } }),
      });

      if (createCompanyResponse.ok) {
        const companyData = await parseJsonResponse<HubSpotCreateResponse>(createCompanyResponse);
        companyId = companyData.id;
        console.log(`[Info] [HubSpot_Service] Company created successfully: ${companyId}.`);
      } else {
        console.warn(
          `[Warn] [HubSpot_Service] API rejected company creation. Status: ${createCompanyResponse.status}`,
        );
        throw new Error(`Failed to create Company record in HubSpot. Status: ${createCompanyResponse.status}`);
      }
    }
  } catch (err: unknown) {
    const errorInstance = err instanceof Error ? err : new Error("Unknown HubSpot company error");
    console.error(
      `[Error] [HubSpot_Service] Failed to process company lookup or creation. ${errorInstance.message} | ${errorInstance.stack ?? "no_stack"}`
    );
    throw errorInstance;
  }

  return companyId;
}

async function createHubSpotDeal(
  args: CreateHubSpotDealArgs,
): Promise<string | null> {
  const {
    headers,
    baseUrl,
    contactId,
    companyId,
    username,
    extraction,
    hubspotDefaultOwnerId,
  } = args;

  if (extraction.triage_category !== "sales_lead") {
    return null;
  }

  const tags = extraction.extracted_entities.technical_tags.length > 0
    ? extraction.extracted_entities.technical_tags.join(", ")
    : "None specified";

  let enrichedDescription = `
*Telegram Context:*
User: @${username} (ID: ${args.telegramUserId})
Chat ID: ${args.telegramChatId}
Message ID: ${args.messageId}
---
Pain Point: ${extraction.lead_pain_point ?? "Not specified"}
Timeline: ${extraction.extracted_entities.estimated_timeline ?? "Not specified"}
Urgency: ${extraction.urgency}
Tech Stack: ${tags}
  `.trim();

  if (args.attachmentUrl) {
    enrichedDescription += `\n\nAttachment: [View securely in Supabase](${args.attachmentUrl})`;
  }

  const dealName = extraction.extracted_entities.company_name
    ? `Inbound Lead: ${extraction.extracted_entities.company_name}`
    : `Inbound Telegram Lead: ${username}`;

  const computedCloseDate = computeCloseDate(
    extraction.urgency,
  );
  const dealAmount = typeof extraction.extracted_entities.estimated_budget === 'number' 
  ? extraction.extracted_entities.estimated_budget.toString()
  : undefined;

  const dealAssociations: DealPayload["associations"] = [{
    to: { id: contactId },
    types: [{
      associationCategory: "HUBSPOT_DEFINED",
      associationTypeId: 3,
    }],
  }];

  if (companyId) {
    dealAssociations.push({
      to: { id: companyId },
      types: [{
        associationCategory: "HUBSPOT_DEFINED",
        associationTypeId: 5,
      }],
    });
  }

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

  const createDealResponse = await fetchWithRetry(`${baseUrl}/deals`, {
    method: "POST",
    headers,
    body: JSON.stringify(dealPayload),
  });

  if (!createDealResponse.ok) {
    const errorText = await createDealResponse.text();
    console.error(`[Error] [HubSpot_Service] API Rejection: ${errorText}`);
    throw new Error("Failed to create Deal in HubSpot");
  }

  const createDealData = await parseJsonResponse<HubSpotCreateResponse>(createDealResponse);
  const crmDealId = createDealData.id;
  console.log(`[Info] [HubSpot_Service] Deal created successfully: ${crmDealId}.`);

  return crmDealId;
}

export async function syncLeadToHubSpot(
  args: SyncLeadToHubSpotArgs,
): Promise<SyncLeadToHubSpotResult> {
    const { accessToken, baseUrl, telegramUserId, telegramChatId, messageId, username, extraction, hubspotDefaultOwnerId, attachmentUrl } = args;

  try {
    console.log(`[Info] [HubSpot_Service] Starting CRM sync for Telegram user ${telegramUserId}.`);

    const headers = {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    };

    const contactId = await ensureHubSpotContact({
      headers,
      baseUrl,
      telegramUserId,
      username,
      extraction,
    });

    const companyId = await ensureHubSpotCompany({
      headers,
      baseUrl,
      extraction,
    });

    const crmDealId = await createHubSpotDeal({
      headers,
      baseUrl,
      contactId,
      companyId,
      telegramUserId,
      telegramChatId,
      messageId,
      username,
      extraction,
      hubspotDefaultOwnerId,
      attachmentUrl,
    });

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
