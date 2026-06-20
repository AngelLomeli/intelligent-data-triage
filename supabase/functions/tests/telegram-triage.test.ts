import { assertEquals, assertRejects } from "jsr:@std/assert@^1";
import AppRouter from "../telegram-triage/index.ts";
import { DB_TIMEOUT_ERROR, withTimeout } from "../telegram-triage/services/utils.ts";
import {
  buildTelegramUsername,
  evaluateLeadSyncState,
  type TelegramMessage,
} from "../telegram-triage/services/telegram.ts";
import {
  extractLeadQualification,
  type LeadExtraction,
} from "../telegram-triage/services/openai.ts";
import { syncLeadToHubSpot } from "../telegram-triage/services/hubspot.ts";

// Mocked to test Deno locally
declare global {
  const EdgeRuntime: {
    waitUntil: (promise: Promise<unknown>) => void;
  };
}

if (typeof (globalThis as any).EdgeRuntime === "undefined") {
  (globalThis as any).EdgeRuntime = {
    waitUntil: (promise: Promise<unknown>) => Promise.resolve(promise),
  };
}

Deno.test("Identity Fallback - Full Data", (): void => {
  const message: TelegramMessage = {
    message_id: 101,
    from: {
      id: 9001,
      is_bot: false,
      first_name: "Jane",
      last_name: "Doe",
      username: "jane_doe",
    },
    chat: {
      id: 7001,
      type: "private",
    },
    date: 1_718_000_000,
    text: "Need help with HubSpot automation.",
  };

  assertEquals(buildTelegramUsername(message), "jane_doe");
});

Deno.test("Identity Fallback - Restrictive Privacy", (): void => {
  const message: TelegramMessage = {
    message_id: 102,
    from: {
      id: 9002,
      is_bot: false,
      first_name: "",
    },
    chat: {
      id: 7002,
      type: "private",
    },
    date: 1_718_000_001,
    text: "Hello",
  };

  assertEquals(buildTelegramUsername(message), "unknown_user");
});

Deno.test("State Machine - Ignored Path Mock", (): void => {
  const lowConfidenceExtraction: LeadExtraction = {
    triage_category: "sales_lead",
    urgency: "medium",
    lead_pain_point: "Needs CRM automation support.",
    confidence_score: 0.49,
    extracted_entities: {
      estimated_budget: 15000,
      estimated_timeline: "next month",
      company_name: "Acme Inc",
      technical_tags: ["HubSpot", "Telegram"],
    },
  };

  const spamExtraction: LeadExtraction = {
    triage_category: "spam_or_noise",
    urgency: "low",
    lead_pain_point: null,
    confidence_score: 0.91,
    extracted_entities: {
      estimated_budget: null,
      estimated_timeline: null,
      company_name: null,
      technical_tags: [],
    },
  };

  const validExtraction: LeadExtraction = {
    triage_category: "sales_lead",
    urgency: "high",
    lead_pain_point: "Needs a lead triage workflow.",
    confidence_score: 0.88,
    extracted_entities: {
      estimated_budget: 300000,
      estimated_timeline: "ASAP",
      company_name: "Northstar Labs",
      technical_tags: ["OpenAI", "Supabase", "HubSpot"],
    },
  };

  assertEquals(evaluateLeadSyncState(lowConfidenceExtraction), "ignored");
  assertEquals(evaluateLeadSyncState(spamExtraction), "ignored");
  assertEquals(evaluateLeadSyncState(validExtraction), "synced");
});

Deno.test("OpenAI Service - Successful Qualification", async (): Promise<void> => {
  const originalFetch = globalThis.fetch;
  const mockExtraction: LeadExtraction = {
    triage_category: "sales_lead",
    urgency: "high",
    lead_pain_point: "Needs CRM workflow automation.",
    confidence_score: 0.93,
    extracted_entities: {
      estimated_budget: 25000,
      estimated_timeline: "this quarter",
      company_name: "Orbit Labs",
      technical_tags: ["HubSpot", "OpenAI", "Supabase"],
    },
  };

  globalThis.fetch = (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : input.url;

    const headers = new Headers(init?.headers);
    assertEquals(headers.get("Authorization"), "Bearer test-openai-key");

    assertEquals(url, "https://api.openai.com/v1/chat/completions");

    return Promise.resolve(new Response(
      JSON.stringify({
        id: "chatcmpl_mock_123",
        object: "chat.completion",
        created: 1_718_000_100,
        model: "gpt-5.4-mini",
        choices: [{
          index: 0,
          message: {
            role: "assistant",
            content: JSON.stringify(mockExtraction),
          },
          finish_reason: "stop",
        }],
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" },
      },
    ));
  };

  try {
    const result = await extractLeadQualification({
      apiKey: "test-openai-key",
      rawMessage: "We need HubSpot automation and have a $25k budget this quarter.",
    });

    assertEquals(result, mockExtraction);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

Deno.test("HubSpot Service - Successful Lead Sync", async (): Promise<void> => {
  const originalFetch = globalThis.fetch;
  const fetchCalls: string[] = [];

  globalThis.fetch = (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : input.url;

    fetchCalls.push(url);

    const headers = new Headers(init?.headers);
    assertEquals(headers.get("Authorization"), "Bearer test-hubspot-token");

    if (url === "https://api.hubapi.com/crm/v3/objects/contacts/search") {
      return Promise.resolve(new Response(
        JSON.stringify({ results: [] }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        },
      ));
    }

    if (url === "https://api.hubapi.com/crm/v3/objects/contacts") {
      return Promise.resolve(new Response(
        JSON.stringify({ id: "contact_123" }),
        {
          status: 201,
          headers: { "Content-Type": "application/json" },
        },
      ));
    }

    if (url === "https://api.hubapi.com/crm/v3/objects/deals") {
      return Promise.resolve(new Response(
        JSON.stringify({ id: "deal_456" }),
        {
          status: 201,
          headers: { "Content-Type": "application/json" },
        },
      ));
    }

    throw new Error(`Unexpected HubSpot URL: ${url}`);
  };

  try {
    const extraction: LeadExtraction = {
      triage_category: "sales_lead",
      urgency: "high",
      lead_pain_point: "Needs inbound lead automation.",
      confidence_score: 0.96,
      extracted_entities: {
        estimated_budget: 50000,
        estimated_timeline: "ASAP",
        company_name: "Northstar Labs",
        technical_tags: ["HubSpot", "Telegram"],
      },
    };

    const result = await syncLeadToHubSpot({
      accessToken: "test-hubspot-token",
      baseUrl: "https://api.hubapi.com/crm/v3/objects",
      telegramUserId: 9001,
      username: "jane_doe",
      extraction,
    });

    assertEquals(result, { crmDealId: "deal_456" });
    assertEquals(fetchCalls, [
      "https://api.hubapi.com/crm/v3/objects/contacts/search",
      "https://api.hubapi.com/crm/v3/objects/contacts",
      "https://api.hubapi.com/crm/v3/objects/companies/search",
      "https://api.hubapi.com/crm/v3/objects/deals",
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

Deno.test("Utility - withTimeout handles resolution and rejection", async (): Promise<void> => {
  const resolvedValue = await withTimeout(
    new Promise<string>((resolve) => setTimeout(() => resolve("ok"), 10)),
    50,
  );

  assertEquals(resolvedValue, "ok");

  await assertRejects(
    async (): Promise<void> => {
      await withTimeout(
        new Promise<string>((resolve) => setTimeout(() => resolve("late"), 50)),
        10,
      );
    },
    Error,
    DB_TIMEOUT_ERROR,
  );
});

Deno.test("Router - Rejects Unauthorized Webhook", async (): Promise<void> => {
  // Capture ambient state snapshots
  const originalSecret = Deno.env.get("TELEGRAM_WEBHOOK_SECRET");
  const originalUrl = Deno.env.get("SUPABASE_URL");
  const originalServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const originalPublishable = Deno.env.get("SUPABASE_PUBLISHABLE_KEY");
  const originalSecretKey = Deno.env.get("SUPABASE_SECRET_KEY");
  
  // Set explicit test values
  Deno.env.set("TELEGRAM_WEBHOOK_SECRET", "expected-test-secret");
  Deno.env.set("SUPABASE_URL", "https://mock-project.supabase.co");
  Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "mock-service-role-key");
  Deno.env.set("SUPABASE_PUBLISHABLE_KEY", "mock-publishable-key");
  Deno.env.set("SUPABASE_SECRET_KEY", "mock-secret-key");
  

  const request = new Request("http://localhost/telegram-triage", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-telegram-bot-api-secret-token": "wrong-secret",
    },
    body: JSON.stringify({ message: { text: "Hello" } }),
  });

  try {
    // Invoke the router with ONLY the request parameter
    const response = await AppRouter.fetch(request);

    // Debug helper: If it's not a 403, print the internal framework error text
    if (response.status !== 403) {
      console.error("Unexpected response payload:", await response.text());
    }

    assertEquals(response.status, 403);
  } finally {

    if (originalSecret) Deno.env.set("TELEGRAM_WEBHOOK_SECRET", originalSecret);
    else Deno.env.delete("TELEGRAM_WEBHOOK_SECRET");

    if (originalUrl) Deno.env.set("SUPABASE_URL", originalUrl);
    else Deno.env.delete("SUPABASE_URL");

    if (originalPublishable) Deno.env.set("SUPABASE_PUBLISHABLE_KEY", originalPublishable);
    else Deno.env.delete("SUPABASE_PUBLISHABLE_KEY");

    if (originalSecretKey) Deno.env.set("SUPABASE_SECRET_KEY", originalSecretKey);
    else Deno.env.delete("SUPABASE_SECRET_KEY");

    if (originalServiceKey) Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", originalServiceKey);
    else Deno.env.delete("SUPABASE_SERVICE_ROLE_KEY");

  }
});
