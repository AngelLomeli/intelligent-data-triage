import type { LeadExtraction } from "./openai.ts";

type SyncLeadToHubSpotArgs = {
  accessToken: string;
  baseUrl: string;
  telegramUserId: number;
  username: string;
  extraction: LeadExtraction;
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
};

type DealProperties = {
  dealname: string;
  pipeline: string;
  dealstage: string;
  description: string;
  amount?: string;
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

export async function syncLeadToHubSpot(
  args: SyncLeadToHubSpotArgs,
): Promise<SyncLeadToHubSpotResult> {
  const { accessToken, baseUrl, telegramUserId, username, extraction } = args;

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

    let crmDealId: string | null = null;

    if (extraction.triage_category === "sales_lead") {
      const dealPayload: DealPayload = {
        properties: {
          dealname: `Inbound Telegram Lead: ${username}`,
          pipeline: "default",
          dealstage: "appointmentscheduled",
          description: extraction.lead_pain_point ?? "No pain point extracted.",
        },
        associations: [{
          to: { id: contactId },
          types: [{
            associationCategory: "HUBSPOT_DEFINED",
            associationTypeId: 3,
          }],
        }],
      };

      if (extraction.extracted_entities.estimated_budget !== null) {
        dealPayload.properties.amount = extraction.extracted_entities.estimated_budget.toString();
      }

      const createDealResponse = await fetch(`${baseUrl}/deals`, {
        method: "POST",
        headers,
        body: JSON.stringify(dealPayload),
      });

      const createDealData = await parseJsonResponse<HubSpotCreateResponse>(createDealResponse);

      if (!createDealResponse.ok) {
        throw new Error("Failed to create Deal in HubSpot");
      }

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
