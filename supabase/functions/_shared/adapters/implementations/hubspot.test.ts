import { assertRejects, assertStringIncludes } from "@std/assert";
import { HubSpotAdapter } from "./hubspot.ts";
import type { NormalizedEvent } from "../types.ts";
import type { LeadExtraction } from "./openai.ts";

// When a HubSpot write fails, the thrown error becomes the row's
// `sync_error_log`. These tests pin that the error carries the HTTP status and
// HubSpot's own error body (the `message`/`category` naming the offending
// property), so a misconfiguration is diagnosable from the row instead of an
// opaque "Failed to create X". They stub globalThis.fetch, so nothing leaves
// the process.

const EVENT: NormalizedEvent = {
  source_actor_id: "111",
  source_channel_id: "222",
  source_message_id: "333",
  source_actor_name: "Test User",
  raw_payload: "We need a migration",
  source_media_ref: null,
};

// A sales lead with no company_name, so sync goes contact -> deal and skips the
// company branch — the create failure we want to exercise is the contact.
const SALES_LEAD: LeadExtraction = {
  triage_category: "sales_lead",
  urgency: "high",
  lead_pain_point: "needs a migration",
  confidence_score: 0.9,
  extracted_entities: {
    estimated_budget: null,
    estimated_timeline: null,
    company_name: null,
    technical_tags: [],
    project_type: "other",
    is_recurring_revenue: null,
  },
};

function stubFetch(
  handler: (url: string, init?: RequestInit) => Response,
): () => void {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : input.url;
    return Promise.resolve(handler(url, init));
  };
  return () => {
    globalThis.fetch = originalFetch;
  };
}

function adapter(): HubSpotAdapter {
  return new HubSpotAdapter(
    "test-token",
    "owner-999",
    "https://api.hubapi.com/crm/objects/2026-03",
  );
}

Deno.test("HubSpotAdapter.sync - surfaces HTTP status and error body on a create failure", async () => {
  const restore = stubFetch((url, init) => {
    if (url.endsWith("/contacts/search")) {
      return new Response(JSON.stringify({ results: [] }), { status: 200 });
    }
    if (url.endsWith("/contacts") && init?.method === "POST") {
      // A realistic HubSpot validation error body.
      return new Response(
        JSON.stringify({
          status: "error",
          message: 'Property "hubspot_owner_id" has an invalid owner id',
          category: "VALIDATION_ERROR",
        }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      );
    }
    throw new Error(`unexpected call ${url}`);
  });

  try {
    const error = await assertRejects(
      () => adapter().sync(EVENT, SALES_LEAD),
      Error,
    );
    // The existing prefix is preserved (an assertion elsewhere depends on it)...
    assertStringIncludes(error.message, "Failed to create Contact");
    // ...and the diagnostic detail is now present.
    assertStringIncludes(error.message, "HTTP 400");
    assertStringIncludes(error.message, "invalid owner id");
    assertStringIncludes(error.message, "VALIDATION_ERROR");
  } finally {
    restore();
  }
});

Deno.test("HubSpotAdapter.sync - falls back to status and raw text for a non-JSON error body", async () => {
  const restore = stubFetch((url, init) => {
    if (url.endsWith("/contacts/search")) {
      return new Response(JSON.stringify({ results: [] }), { status: 200 });
    }
    if (url.endsWith("/contacts") && init?.method === "POST") {
      // A gateway error page is not JSON; the status must still surface.
      // 400 (not 5xx) so fetchWithRetry does not retry and the test stays fast.
      return new Response("Bad Request: malformed payload", {
        status: 400,
        statusText: "Bad Request",
      });
    }
    throw new Error(`unexpected call ${url}`);
  });

  try {
    const error = await assertRejects(
      () => adapter().sync(EVENT, SALES_LEAD),
      Error,
    );
    assertStringIncludes(error.message, "HTTP 400");
    assertStringIncludes(error.message, "malformed payload");
  } finally {
    restore();
  }
});
