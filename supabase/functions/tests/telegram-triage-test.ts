import { assertEquals, assertExists } from "@std/assert";
import {
  createTimeoutGuard,
  deriveSyncStatus,
  getIncomingWebhookToken,
  getTelegramMessage,
  hasRequiredTelegramFields,
  shouldSyncLead,
} from "../telegram-triage/index.ts";

import {
  buildTelegramUsername,
} from "../telegram-triage/services/telegram.ts"

type TelegramMessageLike = Parameters<typeof buildTelegramUsername>[0];

type MockLeadTelemetry = {
  triage_category: "sales_lead" | "support_request" | "general_inquiry" | "spam_or_noise";
  urgency: "low" | "medium" | "high";
  lead_pain_point: string | null;
  confidence_score: number;
  extracted_entities: {
    estimated_budget: number | null;
    estimated_timeline: string | null;
    company_name: string | null;
    technical_tags: string[];
  };
};

Deno.test("Identity Fallback - Full Data", () => {
  const message: TelegramMessageLike = {
    from: {
      id: 123,
      username: "acme_founder",
      first_name: "Alicia",
      last_name: "Stone",
    },
  };

  const result = buildTelegramUsername(message);

  assertExists(result);
  assertEquals(result, "acme_founder");
});

Deno.test("Identity Fallback - Restrictive Privacy", () => {
  const nativeNameOnly: TelegramMessageLike = {
    from: {
      id: 456,
      first_name: "Marta",
      last_name: null as unknown as string | undefined,
    },
  };

  const unknownUserCase: TelegramMessageLike = {
    from: {
      id: 789,
      username: null as unknown as string | undefined,
      first_name: null as unknown as string | undefined,
      last_name: null as unknown as string | undefined,
    },
  };

  const nativeNameResult = buildTelegramUsername(nativeNameOnly);
  const unknownUserResult = buildTelegramUsername(unknownUserCase);

  assertExists(nativeNameResult);
  assertEquals(nativeNameResult, "Marta");
  assertExists(unknownUserResult);
  assertEquals(unknownUserResult, "unknown_user");
});

Deno.test("Identity Fallback - Full Name When Username Missing", () => {
  const message: TelegramMessageLike = {
    from: {
      id: 321,
      first_name: "Alicia",
      last_name: "Stone",
    },
  };

  const result = buildTelegramUsername(message);

  assertExists(result);
  assertEquals(result, "Alicia Stone");
});

Deno.test("State Machine - Ignored Path Mock", () => {
  const mockExtractLeadTelemetry = (): Promise<MockLeadTelemetry> => Promise.resolve({
      triage_category: "general_inquiry",
      urgency: "low",
      lead_pain_point: "User asked a low-intent question without buying signals.",
      confidence_score: 0.3,
      extracted_entities: {
        estimated_budget: null,
        estimated_timeline: null,
        company_name: null,
        technical_tags: [],
      },
  });

  return mockExtractLeadTelemetry().then((telemetry) => {
    assertExists(telemetry);

    const syncStatus = deriveSyncStatus(telemetry);

    assertEquals(telemetry.confidence_score, 0.3);
    assertEquals(syncStatus, "ignored");
  });
});

Deno.test("Sync Decision - Eligible Lead", () => {
  const telemetry: Pick<MockLeadTelemetry, "triage_category" | "confidence_score"> = {
    triage_category: "sales_lead",
    confidence_score: 0.82,
  };

  const result = shouldSyncLead(telemetry);

  assertEquals(result, true);
});

Deno.test("Sync Decision - Spam Is Ignored", () => {
  const telemetry: Pick<MockLeadTelemetry, "triage_category" | "confidence_score"> = {
    triage_category: "spam_or_noise",
    confidence_score: 0.99,
  };

  const result = shouldSyncLead(telemetry);

  assertEquals(result, false);
});

Deno.test("Sync Decision - Low Confidence Is Ignored", () => {
  const telemetry: Pick<MockLeadTelemetry, "triage_category" | "confidence_score"> = {
    triage_category: "general_inquiry",
    confidence_score: 0.49,
  };

  const result = shouldSyncLead(telemetry);

  assertEquals(result, false);
});

Deno.test("State Machine - Synced Path", () => {
  const telemetry: Pick<MockLeadTelemetry, "triage_category" | "confidence_score"> = {
    triage_category: "sales_lead",
    confidence_score: 0.75,
  };

  const result = deriveSyncStatus(telemetry);

  assertEquals(result, "synced");
});

Deno.test("State Machine - Ignored Spam Path", () => {
  const telemetry: Pick<MockLeadTelemetry, "triage_category" | "confidence_score"> = {
    triage_category: "spam_or_noise",
    confidence_score: 0.88,
  };

  const result = deriveSyncStatus(telemetry);

  assertEquals(result, "ignored");
});

Deno.test("Webhook Token - Telegram Header Preferred", () => {
  const req = new Request("https://example.com", {
    headers: {
      "x-telegram-bot-api-secret-token": "telegram-secret",
      authorization: "Bearer local-secret",
    },
  });

  const result = getIncomingWebhookToken(req, "development");

  assertEquals(result, "telegram-secret");
});

Deno.test("Webhook Token - Authorization Fallback Outside Production", () => {
  const req = new Request("https://example.com", {
    headers: {
      authorization: "Bearer local-secret",
    },
  });

  const result = getIncomingWebhookToken(req, "development");

  assertEquals(result, "local-secret");
});

Deno.test("Webhook Token - Authorization Ignored In Production", () => {
  const req = new Request("https://example.com", {
    headers: {
      authorization: "Bearer local-secret",
    },
  });

  const result = getIncomingWebhookToken(req, "production");

  assertEquals(result, null);
});

Deno.test("Telegram Message Extraction - Uses Message", () => {
  const payload = {
    message: {
      message_id: 1,
      text: "hello",
    },
  };

  const result = getTelegramMessage(payload);

  assertExists(result);
  assertEquals(result.message_id, 1);
  assertEquals(result.text, "hello");
});

Deno.test("Telegram Message Extraction - Uses Edited Message", () => {
  const payload = {
    edited_message: {
      message_id: 2,
      text: "updated",
    },
  };

  const result = getTelegramMessage(payload);

  assertExists(result);
  assertEquals(result.message_id, 2);
  assertEquals(result.text, "updated");
});

Deno.test("Telegram Message Extraction - Ignores Non Text Payload", () => {
  const payload = {
    message: {
      message_id: 3,
    },
  };

  const result = getTelegramMessage(payload);

  assertEquals(result, null);
});

Deno.test("Telegram Validation - Complete Message Passes", () => {
  const message = {
    message_id: 10,
    text: "Need help with AWS migration",
    from: {
      id: 222,
      username: "cloud_ops",
    },
    chat: {
      id: 333,
    },
  };

  const result = hasRequiredTelegramFields(message);

  assertEquals(result, true);
});

Deno.test("Telegram Validation - Missing Message Id Fails", () => {
  const message = {
    text: "hello",
    from: {
      id: 222,
    },
    chat: {
      id: 333,
    },
  };

  const result = hasRequiredTelegramFields(message);

  assertEquals(result, false);
});

Deno.test("Telegram Validation - Missing Sender Id Fails", () => {
  const message = {
    message_id: 11,
    text: "hello",
    from: {},
    chat: {
      id: 333,
    },
  };

  const result = hasRequiredTelegramFields(message);

  assertEquals(result, false);
});

Deno.test("Telegram Validation - Missing Chat Id Fails", () => {
  const message = {
    message_id: 12,
    text: "hello",
    from: {
      id: 222,
    },
    chat: {},
  };

  const result = hasRequiredTelegramFields(message);

  assertEquals(result, false);
});

Deno.test("Timeout Guard - Rejects With DB Timeout Error", async () => {
  try {
    await createTimeoutGuard(0);
  } catch (err: unknown) {
    const errorInstance = err instanceof Error ? err : new Error("Unknown timeout error");

    assertEquals(errorInstance.message, "DB_TIMEOUT");
    return;
  }

  throw new Error("Expected createTimeoutGuard to reject.");
});
