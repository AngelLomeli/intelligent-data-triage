import type { LeadExtraction } from "./openai.ts";
import { fetchWithRetry, logger } from "$shared/utils.ts";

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
  telegram_chat_id?: string;
  telegram_message_id?: string;
  tech_stack?: string;
  estimated_timeline?: string;
  is_recurring_revenue?: boolean | null;
  urgency?: string;
};

type TicketProperties = {
  hs_pipeline: string;
  hs_pipeline_stage: string;
  hs_ticket_priority: string;
  subject: string;
  content: string;
  hubspot_owner_id: string;
  telegram_chat_id?: string;
  telegram_message_id?: string;
};

type TicketPayload = {
  properties: TicketProperties;
  associations: Array<{
    to: { id: string };
    types: Array<{
      associationCategory: "HUBSPOT_DEFINED";
      associationTypeId: number;
    }>;
  }>;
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

async function executeWithConflictResolution(
  createCall: () => Promise<Response>,
  fallbackSearchCall: () => Promise<Response>,
  entityName: string,
): Promise<Response | string> {
  const createResponse = await createCall();

  if (createResponse.status === 409) {
    logger({
      level: "warn",
      service: "HubSpot_Service",
      message: `${entityName} Create Conflict (409). Re-running search.`,
    });
    const fallbackSearchResponse = await fallbackSearchCall();

    if (fallbackSearchResponse.ok) {
      const fallbackSearchData = await parseJsonResponse<HubSpotSearchResponse>(
        fallbackSearchResponse,
      );
      if (fallbackSearchData.results && fallbackSearchData.results.length > 0) {
        const resolvedId = fallbackSearchData.results[0].id;
        logger({
          level: "info",
          service: "HubSpot_Service",
          message:
            `Successfully resolved ${entityName.toLowerCase()} ID from 409 fallback search.`,
          context: { resolvedId },
        });
        return resolvedId;
      }
    }
    throw new Error(
      `Failed to resolve ${entityName} record via 409 fallback search.`,
    );
  }

  return createResponse;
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

  return date.toISOString().split("T")[0];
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
      const searchData = await parseJsonResponse<HubSpotSearchResponse>(
        searchResponse,
      );
      if (searchData.results && searchData.results.length > 0) {
        contactId = searchData.results[0].id;
        logger({
          level: "info",
          service: "HubSpot_Service",
          message: `Existing contact found.`,
          context: { contactId },
        });
      } else {
        logger({
          level: "info",
          service: "HubSpot_Service",
          message: `No existing contact found in search index.`,
        });
      }
    } else {
      logger({
        level: "warn",
        service: "HubSpot_Service",
        message:
          `Contact search unavailable or unindexed for property ${targetProperty}. Proceeding with contact creation fallback.`,
      });
    }
  } catch (err: unknown) {
    const errorInstance = err instanceof Error
      ? err
      : new Error("Unknown HubSpot search error");
    logger({
      level: "error",
      service: "HubSpot_Service",
      message: errorInstance.message,
      context: { stack: errorInstance.stack },
    });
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

    const result = await executeWithConflictResolution(
      () =>
        fetchWithRetry(`${baseUrl}/contacts`, {
          method: "POST",
          headers,
          body: JSON.stringify({ properties: contactProperties }),
        }),
      () =>
        fetchWithRetry(`${baseUrl}/contacts/search`, {
          method: "POST",
          headers,
          body: JSON.stringify(searchPayload),
        }),
      "Contact",
    );

    if (typeof result === "string") {
      return result;
    }

    const createContactResponse = result;

    if (!createContactResponse.ok) {
      const errorText = await createContactResponse.text();
      logger({
        level: "error",
        service: "HubSpot_Service",
        message: "Contact Create Rejection",
        context: { errorText },
      });
      throw new Error("Failed to create Contact record in HubSpot");
    }

    const createContactData = await parseJsonResponse<HubSpotCreateResponse>(
      createContactResponse,
    );

    contactId = createContactData.id;
    logger({
      level: "info",
      service: "HubSpot_Service",
      message: "Contact created successfully.",
      context: { contactId },
    });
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

    const searchCompanyResponse = await fetchWithRetry(
      `${baseUrl}/companies/search`,
      {
        method: "POST",
        headers,
        body: JSON.stringify(searchCompanyPayload),
      },
    );

    if (!searchCompanyResponse.ok) {
      throw new Error(
        `Failed to search Company record in HubSpot. Status: ${searchCompanyResponse.status}`,
      );
    }

    const searchCompanyData = await parseJsonResponse<HubSpotSearchResponse>(
      searchCompanyResponse,
    );

    if (searchCompanyData.results && searchCompanyData.results.length > 0) {
      companyId = searchCompanyData.results[0].id;
      logger({
        level: "info",
        service: "HubSpot_Service",
        message: "Existing company found.",
        context: { companyId },
      });
    } else {
      const result = await executeWithConflictResolution(
        () =>
          fetchWithRetry(`${baseUrl}/companies`, {
            method: "POST",
            headers,
            body: JSON.stringify({ properties: { name: extractedCompany } }),
          }),
        () =>
          fetchWithRetry(`${baseUrl}/companies/search`, {
            method: "POST",
            headers,
            body: JSON.stringify(searchCompanyPayload),
          }),
        "Company",
      );

      if (typeof result === "string") {
        return result;
      }

      const createCompanyResponse = result;

      if (createCompanyResponse.ok) {
        const companyData = await parseJsonResponse<HubSpotCreateResponse>(
          createCompanyResponse,
        );
        companyId = companyData.id;
        logger({
          level: "info",
          service: "HubSpot_Service",
          message: "Company created successfully.",
          context: { companyId },
        });
      } else {
        logger({
          level: "warn",
          service: "HubSpot_Service",
          message: "API rejected company creation.",
          context: { status: createCompanyResponse.status },
        });
        throw new Error(
          `Failed to create Company record in HubSpot. Status: ${createCompanyResponse.status}`,
        );
      }
    }
  } catch (err: unknown) {
    const errorInstance = err instanceof Error
      ? err
      : new Error("Unknown HubSpot company error");
    logger({
      level: "error",
      service: "HubSpot_Service",
      message:
        `Failed to process company lookup or creation. ${errorInstance.message}`,
      context: { stack: errorInstance.stack },
    });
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
---
Pain Point: ${extraction.lead_pain_point ?? "Not specified"}
  `.trim();

  if (args.attachmentUrl) {
    enrichedDescription +=
      `\n\nAttachment: [View securely in Supabase](${args.attachmentUrl})`;
  }

  const dealName = extraction.extracted_entities.company_name
    ? `Inbound Lead: ${extraction.extracted_entities.company_name}`
    : `Inbound Telegram Lead: ${username}`;

  const computedCloseDate = computeCloseDate(
    extraction.urgency,
  );
  const dealAmount =
    typeof extraction.extracted_entities.estimated_budget === "number"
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
      telegram_chat_id: args.telegramChatId,
      telegram_message_id: args.messageId,
      tech_stack: tags,
      estimated_timeline: extraction.extracted_entities.estimated_timeline ??
        undefined,
      is_recurring_revenue: extraction.extracted_entities.is_recurring_revenue,
      urgency: extraction.urgency,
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
    logger({
      level: "error",
      service: "HubSpot_Service",
      message: "API Rejection",
      context: { errorText },
    });
    throw new Error("Failed to create Deal in HubSpot");
  }

  const createDealData = await parseJsonResponse<HubSpotCreateResponse>(
    createDealResponse,
  );
  const crmDealId = createDealData.id;
  logger({
    level: "info",
    service: "HubSpot_Service",
    message: "Deal created successfully.",
    context: { crmDealId },
  });

  return crmDealId;
}

async function createHubSpotTicket(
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

  if (extraction.triage_category !== "support_request") {
    return null;
  }

  let enrichedDescription = `
*Telegram Context:*
User: @${username} (ID: ${args.telegramUserId})
---
Pain Point: ${extraction.lead_pain_point ?? "Not specified"}
  `.trim();

  if (args.attachmentUrl) {
    enrichedDescription +=
      `\n\nAttachment: [View securely in Supabase](${args.attachmentUrl})`;
  }

  const subject = extraction.extracted_entities.company_name
    ? `Support Request: ${extraction.extracted_entities.company_name}`
    : `Support Request: @${username}`;

  let ticketPriority = "LOW";
  if (extraction.urgency === "high") ticketPriority = "HIGH";
  else if (extraction.urgency === "medium") ticketPriority = "MEDIUM";

  const ticketAssociations: TicketPayload["associations"] = [{
    to: { id: contactId },
    types: [{
      associationCategory: "HUBSPOT_DEFINED",
      associationTypeId: 16, // Contact to Ticket
    }],
  }];

  if (companyId) {
    ticketAssociations.push({
      to: { id: companyId },
      types: [{
        associationCategory: "HUBSPOT_DEFINED",
        associationTypeId: 26, // Company to Ticket
      }],
    });
  }

  const ticketPayload: TicketPayload = {
    properties: {
      hs_pipeline: "0",
      hs_pipeline_stage: "1",
      hs_ticket_priority: ticketPriority,
      subject: subject,
      content: enrichedDescription,
      hubspot_owner_id: hubspotDefaultOwnerId,
      telegram_chat_id: args.telegramChatId,
      telegram_message_id: args.messageId,
    },
    associations: ticketAssociations,
  };

  const createTicketResponse = await fetchWithRetry(`${baseUrl}/tickets`, {
    method: "POST",
    headers,
    body: JSON.stringify(ticketPayload),
  });

  if (!createTicketResponse.ok) {
    const errorText = await createTicketResponse.text();
    logger({
      level: "error",
      service: "HubSpot_Service",
      message: "API Rejection",
      context: { errorText },
    });
    throw new Error("Failed to create Ticket in HubSpot");
  }

  const createTicketData = await parseJsonResponse<HubSpotCreateResponse>(
    createTicketResponse,
  );
  const crmTicketId = createTicketData.id;
  logger({
    level: "info",
    service: "HubSpot_Service",
    message: "Ticket created successfully.",
    context: { crmTicketId },
  });

  return crmTicketId;
}

export async function syncLeadToHubSpot(
  args: SyncLeadToHubSpotArgs,
): Promise<SyncLeadToHubSpotResult> {
  const {
    accessToken,
    baseUrl,
    telegramUserId,
    telegramChatId,
    messageId,
    username,
    extraction,
    hubspotDefaultOwnerId,
    attachmentUrl,
  } = args;

  try {
    logger({
      level: "info",
      service: "HubSpot_Service",
      message: "Starting CRM sync.",
      context: { telegramUserId },
    });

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

    let crmObjectId: string | null = null;

    if (extraction.triage_category === "support_request") {
      crmObjectId = await createHubSpotTicket({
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
    } else {
      crmObjectId = await createHubSpotDeal({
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
    }

    logger({
      level: "info",
      service: "HubSpot_Service",
      message: "CRM sync completed successfully.",
      context: { telegramUserId },
    });
    return { crmDealId: crmObjectId };
  } catch (err: unknown) {
    const errorInstance = err instanceof Error
      ? err
      : new Error("Unknown HubSpot sync error");
    logger({
      level: "error",
      service: "HubSpot_Service",
      message: errorInstance.message,
      context: { stack: errorInstance.stack },
    });
    throw errorInstance;
  }
}
