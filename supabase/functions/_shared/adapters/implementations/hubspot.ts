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
  // Provisioned in HubSpot as an enumeration (booleancheckbox) whose option
  // values are the strings "true"/"false" — a raw boolean is rejected.
  is_recurring_revenue?: "true" | "false";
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

type AssociationList = Array<{
  to: { id: string };
  types: Array<{
    associationCategory: "HUBSPOT_DEFINED";
    associationTypeId: number;
  }>;
}>;

function buildSourceDescription(
  event: NormalizedEvent,
  extraction: LeadExtraction,
  attachmentUrl?: string,
): string {
  let description = `
*Source Context:*
User: @${event.source_actor_name} (ID: ${event.source_actor_id})
---
Pain Point: ${extraction.lead_pain_point ?? "Not specified"}
    `.trim();

  if (attachmentUrl) {
    description += `\n\nAttachment: [View in Supabase](${attachmentUrl})`;
  }
  return description;
}

function buildAssociations(
  contactId: string,
  companyId: string | null,
  contactTypeId: number,
  companyTypeId: number,
): AssociationList {
  const associations: AssociationList = [{
    to: { id: contactId },
    types: [{
      associationCategory: "HUBSPOT_DEFINED",
      associationTypeId: contactTypeId,
    }],
  }];

  if (companyId) {
    associations.push({
      to: { id: companyId },
      types: [{
        associationCategory: "HUBSPOT_DEFINED",
        associationTypeId: companyTypeId,
      }],
    });
  }
  return associations;
}

async function parseJsonResponse<T>(response: Response): Promise<T> {
  const text = await response.text();
  return JSON.parse(text) as T;
}

/**
 * Build a diagnostic string from a failed HubSpot response for `sync_error_log`.
 *
 * HubSpot returns a JSON error body carrying `message` and `category` (e.g. a
 * `VALIDATION_ERROR` naming the offending property, or the owner ID that
 * doesn't exist). Surfacing that turns an undiagnosable "Failed to create X"
 * into something an operator can act on without reproducing the call. The body
 * has not been read on the error path — `parseJsonResponse` only runs on
 * success — so reading it here is safe. Length-capped so a stray HTML gateway
 * page can't bloat the row.
 */
async function describeFailure(response: Response): Promise<string> {
  let body = "";
  try {
    body = await response.text();
  } catch {
    // An unreadable body still leaves us the status line below.
  }

  let detail = body.trim();
  if (detail) {
    try {
      const parsed = JSON.parse(detail) as {
        message?: string;
        category?: string;
      };
      if (parsed?.message) {
        detail = parsed.category
          ? `${parsed.message} (${parsed.category})`
          : parsed.message;
      }
    } catch {
      // Non-JSON body (e.g. a gateway error page): keep the raw text as-is.
    }
  }

  detail = detail.slice(0, 500);
  const status = `HTTP ${response.status}${
    response.statusText ? ` ${response.statusText}` : ""
  }`;
  return detail ? `${status}: ${detail}` : status;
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
      `Failed to resolve ${entityName} record via 409 fallback search ` +
        `(fallback search returned HTTP ${fallbackSearchResponse.status} with no matching record).`,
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

  /**
   * Deals and Tickets have no unique-value property enforcing idempotency the
   * way `telegram_user_id` does for Contacts, so retry safety is enforced by
   * searching for a record already carrying this event's
   * (telegram_chat_id, telegram_message_id) pair before creating one. This
   * covers the lost-response case: a prior attempt whose create succeeded
   * server-side but whose response was lost to a client-side timeout leaves
   * no `destination_record_id` on the inbox row. HubSpot's search index lags
   * writes by seconds; recovery retries arrive minutes later via the cron
   * sweep, so the lag window is not a practical gap.
   */
  private async findExistingBySourceMessage(
    objectPath: "deals" | "tickets",
    event: NormalizedEvent,
    signal?: AbortSignal,
  ): Promise<string | null> {
    const searchPayload = {
      filterGroups: [{
        filters: [
          {
            propertyName: "telegram_chat_id",
            operator: "EQ",
            value: event.source_channel_id,
          },
          {
            propertyName: "telegram_message_id",
            operator: "EQ",
            value: event.source_message_id,
          },
        ],
      }],
    };

    try {
      const response = await fetchWithRetry(
        `${this.baseUrl}/${objectPath}/search`,
        {
          method: "POST",
          headers: this.headers,
          body: JSON.stringify(searchPayload),
          signal,
        },
      );

      if (response.ok) {
        const data = await parseJsonResponse<HubSpotSearchResponse>(response);
        if (data.results && data.results.length > 0) {
          return data.results[0].id;
        }
      }
    } catch (err: unknown) {
      if (signal?.aborted) throw err;
      logger({
        level: "warn",
        service: "HubSpotAdapter",
        message: `${objectPath} duplicate search failed; proceeding to create.`,
      });
    }

    return null;
  }

  private async ensureContact(
    event: NormalizedEvent,
    extraction: LeadExtraction,
    signal?: AbortSignal,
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
          signal,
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
    } catch (err) {
      if (signal?.aborted) throw err;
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

      // Create POSTs must not be retried: a create that succeeds server-side
      // but fails on the response would be re-sent and duplicate the record.
      // Recovery comes from the row-level retry, whose pre-create search
      // (findExistingBySourceMessage / the 409 fallback) dedupes.
      const result = await executeWithConflictResolution(
        () =>
          fetchWithRetry(`${this.baseUrl}/contacts`, {
            method: "POST",
            headers: this.headers,
            body: JSON.stringify({ properties: contactProperties }),
            signal,
          }, 0),
        () =>
          fetchWithRetry(`${this.baseUrl}/contacts/search`, {
            method: "POST",
            headers: this.headers,
            body: JSON.stringify(searchPayload),
            signal,
          }),
        "Contact",
      );

      if (typeof result === "string") return result;

      if (!result.ok) {
        throw new Error(
          `Failed to create Contact record in HubSpot — ${await describeFailure(
            result,
          )}`,
        );
      }

      const createData = await parseJsonResponse<HubSpotCreateResponse>(result);
      contactId = createData.id;
    }

    return contactId;
  }

  private async ensureCompany(
    extraction: LeadExtraction,
    signal?: AbortSignal,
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

    // Mirror ensureContact: a failed/malformed search degrades to create
    // (the 409 conflict fallback still dedupes) instead of failing the sync.
    try {
      const searchResponse = await fetchWithRetry(
        `${this.baseUrl}/companies/search`,
        {
          method: "POST",
          headers: this.headers,
          body: JSON.stringify(searchPayload),
          signal,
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
    } catch (err) {
      if (signal?.aborted) throw err;
      logger({
        level: "warn",
        service: "HubSpotAdapter",
        message: "Company search failed, falling back to create.",
      });
    }

    // No retries on the create POST — see ensureContact.
    const result = await executeWithConflictResolution(
      () =>
        fetchWithRetry(`${this.baseUrl}/companies`, {
          method: "POST",
          headers: this.headers,
          body: JSON.stringify({ properties: { name: extractedCompany } }),
          signal,
        }, 0),
      () =>
        fetchWithRetry(`${this.baseUrl}/companies/search`, {
          method: "POST",
          headers: this.headers,
          body: JSON.stringify(searchPayload),
          signal,
        }),
      "Company",
    );

    if (typeof result === "string") return result;
    if (!result.ok) {
      throw new Error(
        `Failed to create Company record in HubSpot — ${await describeFailure(
          result,
        )}`,
      );
    }

    const data = await parseJsonResponse<HubSpotCreateResponse>(result);
    return data.id;
  }

  async sync(
    event: NormalizedEvent,
    extraction: LeadExtraction,
    attachmentUrl?: string,
    signal?: AbortSignal,
  ): Promise<string | null> {
    try {
      logger({
        level: "info",
        service: "HubSpotAdapter",
        message: "Starting CRM sync.",
        context: { actor: event.source_actor_id },
      });

      const contactId = await this.ensureContact(event, extraction, signal);
      const companyId = await this.ensureCompany(extraction, signal);

      if (extraction.triage_category === "support_request") {
        return await this.createTicket(
          event,
          extraction,
          contactId,
          companyId,
          attachmentUrl,
          signal,
        );
      } else if (extraction.triage_category === "sales_lead") {
        return await this.createDeal(
          event,
          extraction,
          contactId,
          companyId,
          attachmentUrl,
          signal,
        );
      }

      return null;
    } catch (err: unknown) {
      if (signal?.aborted) throw err;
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
    signal?: AbortSignal,
  ): Promise<string> {
    const existingDealId = await this.findExistingBySourceMessage(
      "deals",
      event,
      signal,
    );
    if (existingDealId) {
      logger({
        level: "info",
        service: "HubSpotAdapter",
        message: "Reusing existing Deal for source message.",
        context: { dealId: existingDealId },
      });
      return existingDealId;
    }

    const tags = extraction.extracted_entities.technical_tags.length > 0
      ? extraction.extracted_entities.technical_tags.join(", ")
      : "None specified";

    const enrichedDescription = buildSourceDescription(
      event,
      extraction,
      attachmentUrl,
    );

    const dealName = extraction.extracted_entities.company_name
      ? `Inbound Lead: ${extraction.extracted_entities.company_name}`
      : `Inbound Lead: ${event.source_actor_name}`;

    const dealAmount =
      typeof extraction.extracted_entities.estimated_budget === "number"
        ? extraction.extracted_entities.estimated_budget.toString()
        : undefined;

    const associations = buildAssociations(contactId, companyId, 3, 5);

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
          typeof extraction.extracted_entities.is_recurring_revenue ===
              "boolean"
            ? (extraction.extracted_entities.is_recurring_revenue
              ? "true"
              : "false")
            : undefined,
        urgency: extraction.urgency,
      },
      associations,
    };

    // No retries on the create POST — see ensureContact.
    const response = await fetchWithRetry(`${this.baseUrl}/deals`, {
      method: "POST",
      headers: this.headers,
      body: JSON.stringify(payload),
      signal,
    }, 0);

    if (!response.ok) {
      throw new Error(
        `Failed to create Deal in HubSpot — ${await describeFailure(response)}`,
      );
    }
    const data = await parseJsonResponse<HubSpotCreateResponse>(response);
    return data.id;
  }

  private async createTicket(
    event: NormalizedEvent,
    extraction: LeadExtraction,
    contactId: string,
    companyId: string | null,
    attachmentUrl?: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const existingTicketId = await this.findExistingBySourceMessage(
      "tickets",
      event,
      signal,
    );
    if (existingTicketId) {
      logger({
        level: "info",
        service: "HubSpotAdapter",
        message: "Reusing existing Ticket for source message.",
        context: { ticketId: existingTicketId },
      });
      return existingTicketId;
    }

    const enrichedDescription = buildSourceDescription(
      event,
      extraction,
      attachmentUrl,
    );

    const subject = extraction.extracted_entities.company_name
      ? `Support Request: ${extraction.extracted_entities.company_name}`
      : `Support Request: @${event.source_actor_name}`;

    let ticketPriority = "LOW";
    if (extraction.urgency === "high") ticketPriority = "HIGH";
    else if (extraction.urgency === "medium") ticketPriority = "MEDIUM";

    const associations = buildAssociations(contactId, companyId, 16, 26);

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

    // No retries on the create POST — see ensureContact.
    const response = await fetchWithRetry(`${this.baseUrl}/tickets`, {
      method: "POST",
      headers: this.headers,
      body: JSON.stringify(payload),
      signal,
    }, 0);

    if (!response.ok) {
      throw new Error(
        `Failed to create Ticket in HubSpot — ${await describeFailure(
          response,
        )}`,
      );
    }
    const data = await parseJsonResponse<HubSpotCreateResponse>(response);
    return data.id;
  }
}
