import { assertEquals } from "@std/assert";
import { buildTelegramUsername } from "../telegram-triage/services/telegram.ts";
import { extractLeadQualification } from "../telegram-triage/services/openai.ts";

type LeadExtraction = Awaited<ReturnType<typeof extractLeadQualification>>;

function resolveIgnoredState(extraction: LeadExtraction): "ignored" | "processable" {
  if (
    extraction.confidence_score < 0.5 ||
    extraction.triage_category === "spam_or_noise"
  ) {
    return "ignored";
  }

  return "processable";
}

Deno.test("Identity Fallback - Full Data", (): void => {
  const message = {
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
  const message = {
    message_id: 102,
    from: {
      id: 9002,
      is_bot: false,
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

  assertEquals(resolveIgnoredState(lowConfidenceExtraction), "ignored");
  assertEquals(resolveIgnoredState(spamExtraction), "ignored");
  assertEquals(resolveIgnoredState(validExtraction), "processable");
});
