import type { DestinationAdapter, NormalizedEvent } from "../types.ts";
import type { LeadExtraction } from "./openai.ts";
import { fetchWithRetry, logger } from "$shared/utils.ts";

type HubSpotSearchResponse = {
  results?: Array<{ id: string }>;
};

type HubSpotCreateResponse = {
  id: string;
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
      service: "HubSpotAdapter",
      message: `${entityName} Create Conflict (409). Re-running search.`,
    });
    const fallbackSearchResponse = await fallbackSearchCall();

    if (fallbackSearchResponse.ok) {
      const fallbackSearchData = await parseJsonResponse<HubSpotSearchResponse>(
        fallbackSearchResponse,
      );
      if (fallbackSearchData.results && fallbackSearchData.results.length > 0) {
        const resolvedId = fallbackSearchData.results[0].id;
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
  if (urgency === "high") date.setDate(date.getDate() + 7);
  else if (urgency === "medium") date.setDate(date.getDate() + 30);
  else date.setDate(date.getDate() + 90);

  date.setUTCHours(0, 0, 0, 0);
  return date.toISOString().split("T")[0];
}

export class HubSpotAdapter implements DestinationAdapter<LeadExtraction> {
  private accessToken: string;
  private defaultOwnerId: string;
  private baseUrl: string;

  constructor(
    accessToken: string,
    defaultOwnerId: string,
    baseUrl: string = "https://api.hubapi.com/crm/objects/2026-03",
  ) {
    this.accessToken = accessToken;
    this.defaultOwnerId = defaultOwnerId;
    this.baseUrl = baseUrl;
  }

  private get headers() {
    return {
      Authorization: `Bearer ${this.accessToken}`,
      "Content-Type": "application/json",
    };
  }

  private async ensureContact(
    event: NormalizedEvent,
    extraction: LeadExtraction,
  ): Promise<string> {
    const searchPayload = {
      filterGroups: [{
        filters: [{
          propertyName: "telegram_user_id",
          operator: "EQ",
          value: event.source_actor_id,
        }],
      }],
    };

    let contactId = "";

    try {
      const searchResponse = await fetchWithRetry(
        `${this.baseUrl}/contacts/search`,
        {
          method: "POST",
          headers: this.headers,
          body: JSON.stringify(searchPayload),
        },
      );

      if (searchResponse.ok) {
        const searchData = await parseJsonResponse<HubSpotSearchResponse>(
          searchResponse,
        );
        if (searchData.results && searchData.results.length > 0) {
          contactId = searchData.results[0].id;
        }
      }
    } catch (_err) {
      logger({
        level: "warn",
        service: "HubSpotAdapter",
        message: "Search failed, falling back to create.",
      });
    }

    if (!contactId) {
      const nameParts = event.source_actor_name.split(" ");
      const firstName = nameParts[0] || "Unknown";
      const lastName = nameParts.slice(1).join(" ") || "";

      const contactProperties: ContactProperties = {
        firstname: firstName,
        lastname: lastName,
        telegram_user_id: event.source_actor_id,
      };

      if (extraction.extracted_entities.company_name) {
        contactProperties.company = extraction.extracted_entities.company_name;
      }

      const result = await executeWithConflictResolution(
        () =>
          fetchWithRetry(`${this.baseUrl}/contacts`, {
            method: "POST",
            headers: this.headers,
            body: JSON.stringify({ properties: contactProperties }),
          }),
        () =>
          fetchWithRetry(`${this.baseUrl}/contacts/search`, {
            method: "POST",
            headers: this.headers,
            body: JSON.stringify(searchPayload),
          }),
        "Contact",
      );

      if (typeof result === "string") return result;

      if (!result.ok) {
        throw new Error("Failed to create Contact record in HubSpot");
      }

      const createData = await parseJsonResponse<HubSpotCreateResponse>(result);
      contactId = createData.id;
    }

    return contactId;
  }

  private async ensureCompany(
    extraction: LeadExtraction,
  ): Promise<string | null> {
    const extractedCompany = extraction.extracted_entities.company_name;
    if (!extractedCompany) return null;

    const searchPayload = {
      filterGroups: [{
        filters: [{
          propertyName: "name",
          operator: "EQ",
          value: extractedCompany,
        }],
      }],
    };

    const searchResponse = await fetchWithRetry(
      `${this.baseUrl}/companies/search`,
      {
        method: "POST",
        headers: this.headers,
        body: JSON.stringify(searchPayload),
      },
    );

    if (searchResponse.ok) {
      const searchData = await parseJsonResponse<HubSpotSearchResponse>(
        searchResponse,
      );
      if (searchData.results && searchData.results.length > 0) {
        return searchData.results[0].id;
      }
    }

    const result = await executeWithConflictResolution(
      () =>
        fetchWithRetry(`${this.baseUrl}/companies`, {
          method: "POST",
          headers: this.headers,
          body: JSON.stringify({ properties: { name: extractedCompany } }),
        }),
      () =>
        fetchWithRetry(`${this.baseUrl}/companies/search`, {
          method: "POST",
          headers: this.headers,
          body: JSON.stringify(searchPayload),
        }),
      "Company",
    );

    if (typeof result === "string") return result;
    if (!result.ok) {
      throw new Error("Failed to create Company record in HubSpot");
    }

    const data = await parseJsonResponse<HubSpotCreateResponse>(result);
    return data.id;
  }

  async sync(
    event: NormalizedEvent,
    extraction: LeadExtraction,
    attachmentUrl?: string,
  ): Promise<string | null> {
    try {
      logger({
        level: "info",
        service: "HubSpotAdapter",
        message: "Starting CRM sync.",
        context: { actor: event.source_actor_id },
      });

      const contactId = await this.ensureContact(event, extraction);
      const companyId = await this.ensureCompany(extraction);

      if (extraction.triage_category === "support_request") {
        return await this.createTicket(
          event,
          extraction,
          contactId,
          companyId,
          attachmentUrl,
        );
      } else if (extraction.triage_category === "sales_lead") {
        return await this.createDeal(
          event,
          extraction,
          contactId,
          companyId,
          attachmentUrl,
        );
      }

      return null;
    } catch (err: unknown) {
      const errorInstance = err instanceof Error
        ? err
        : new Error("Unknown HubSpot sync error");
      logger({
        level: "error",
        service: "HubSpotAdapter",
        message: errorInstance.message,
        context: { stack: errorInstance.stack },
      });
      throw errorInstance;
    }
  }

  private async createDeal(
    event: NormalizedEvent,
    extraction: LeadExtraction,
    contactId: string,
    companyId: string | null,
    attachmentUrl?: string,
  ): Promise<string> {
    const tags = extraction.extracted_entities.technical_tags.length > 0
      ? extraction.extracted_entities.technical_tags.join(", ")
      : "None specified";

    let enrichedDescription = `
*Source Context:*
User: @${event.source_actor_name} (ID: ${event.source_actor_id})
---
Pain Point: ${extraction.lead_pain_point ?? "Not specified"}
    `.trim();

    if (attachmentUrl) {
      enrichedDescription +=
        `\n\nAttachment: [View securely in Supabase](${attachmentUrl})`;
    }

    const dealName = extraction.extracted_entities.company_name
      ? `Inbound Lead: ${extraction.extracted_entities.company_name}`
      : `Inbound Lead: ${event.source_actor_name}`;

    const dealAmount =
      typeof extraction.extracted_entities.estimated_budget === "number"
        ? extraction.extracted_entities.estimated_budget.toString()
        : undefined;

    const associations: DealPayload["associations"] = [{
      to: { id: contactId },
      types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: 3 }],
    }];

    if (companyId) {
      associations.push({
        to: { id: companyId },
        types: [{
          associationCategory: "HUBSPOT_DEFINED",
          associationTypeId: 5,
        }],
      });
    }

    const payload: DealPayload = {
      properties: {
        dealname: dealName,
        pipeline: "default",
        dealstage: "appointmentscheduled",
        description: enrichedDescription,
        amount: dealAmount,
        closedate: computeCloseDate(extraction.urgency),
        hubspot_owner_id: this.defaultOwnerId,
        telegram_chat_id: event.source_channel_id,
        telegram_message_id: event.source_message_id,
        tech_stack: tags,
        estimated_timeline: extraction.extracted_entities.estimated_timeline ??
          undefined,
        is_recurring_revenue:
          extraction.extracted_entities.is_recurring_revenue,
        urgency: extraction.urgency,
      },
      associations,
    };

    const response = await fetchWithRetry(`${this.baseUrl}/deals`, {
      method: "POST",
      headers: this.headers,
      body: JSON.stringify(payload),
    });

    if (!response.ok) throw new Error("Failed to create Deal in HubSpot");
    const data = await parseJsonResponse<HubSpotCreateResponse>(response);
    return data.id;
  }

  private async createTicket(
    event: NormalizedEvent,
    extraction: LeadExtraction,
    contactId: string,
    companyId: string | null,
    attachmentUrl?: string,
  ): Promise<string> {
    let enrichedDescription = `
*Source Context:*
User: @${event.source_actor_name} (ID: ${event.source_actor_id})
---
Pain Point: ${extraction.lead_pain_point ?? "Not specified"}
    `.trim();

    if (attachmentUrl) {
      enrichedDescription +=
        `\n\nAttachment: [View securely in Supabase](${attachmentUrl})`;
    }

    const subject = extraction.extracted_entities.company_name
      ? `Support Request: ${extraction.extracted_entities.company_name}`
      : `Support Request: @${event.source_actor_name}`;

    let ticketPriority = "LOW";
    if (extraction.urgency === "high") ticketPriority = "HIGH";
    else if (extraction.urgency === "medium") ticketPriority = "MEDIUM";

    const associations: TicketPayload["associations"] = [{
      to: { id: contactId },
      types: [{
        associationCategory: "HUBSPOT_DEFINED",
        associationTypeId: 16,
      }],
    }];

    if (companyId) {
      associations.push({
        to: { id: companyId },
        types: [{
          associationCategory: "HUBSPOT_DEFINED",
          associationTypeId: 26,
        }],
      });
    }

    const payload: TicketPayload = {
      properties: {
        hs_pipeline: "0",
        hs_pipeline_stage: "1",
        hs_ticket_priority: ticketPriority,
        subject: subject,
        content: enrichedDescription,
        hubspot_owner_id: this.defaultOwnerId,
        telegram_chat_id: event.source_channel_id,
        telegram_message_id: event.source_message_id,
      },
      associations,
    };

    const response = await fetchWithRetry(`${this.baseUrl}/tickets`, {
      method: "POST",
      headers: this.headers,
      body: JSON.stringify(payload),
    });

    if (!response.ok) throw new Error("Failed to create Ticket in HubSpot");
    const data = await parseJsonResponse<HubSpotCreateResponse>(response);
    return data.id;
  }
}
