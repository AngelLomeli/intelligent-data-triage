import "@supabase/functions-js/edge-runtime.d.ts";
import { withSupabase } from "@supabase/server";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database, TablesInsert, TablesUpdate } from "./database.types.ts";
import {
  type LeadExtraction,
  extractLeadQualification,
} from "./services/openai.ts";
import { syncLeadToHubSpot } from "./services/hubspot.ts";

const DB_TIMEOUT_MS = 4000;
const DB_TIMEOUT_ERROR = "DB_TIMEOUT";

type AppConfig = {
  environment: string;
  telegramWebhookSecret: string;
  openAiApiKey: string;
  hubspotAccessToken: string;
  hubspotBaseUrl: string;
};

type TelegramUser = {
  id?: number;
  username?: string;
  first_name?: string;
  last_name?: string;
};

type TelegramChat = {
  id?: number;
};

type TelegramMessage = {
  message_id?: number;
  text?: string;
  from?: TelegramUser;
  chat?: TelegramChat;
};

type TelegramWebhookPayload = {
  message?: TelegramMessage;
  edited_message?: TelegramMessage;
};

type LeadMeta = {
  telegramUserId: number;
  username: string;
};

type WorkerContext = {
  supabaseAdmin: SupabaseClient<Database>;
  config: AppConfig;
};

type InsertLeadIdResult = {
  data: { id: string } | null;
  error: unknown;
};

function getConfig(): AppConfig {
  const environment = Deno.env.get("ENVIRONMENT") ?? "development";
  const telegramWebhookSecret = Deno.env.get("TELEGRAM_WEBHOOK_SECRET") ?? "";
  const openAiApiKey = Deno.env.get("OPENAI_API_KEY") ?? "";
  const hubspotAccessToken = Deno.env.get("HUBSPOT_ACCESS_TOKEN") ?? "";

  return {
    environment,
    telegramWebhookSecret,
    openAiApiKey,
    hubspotAccessToken,
    hubspotBaseUrl: "https://api.hubapi.com/crm/objects/2026-03",
  };
}

function getIncomingWebhookToken(req: Request, environment: string): string | null {
  const telegramToken = req.headers.get("x-telegram-bot-api-secret-token");
  if (telegramToken) {
    return telegramToken;
  }

  if (environment !== "production") {
    return req.headers.get("authorization")?.replace("Bearer ", "") ?? null;
  }

  return null;
}

function getTelegramMessage(payload: TelegramWebhookPayload): TelegramMessage | null {
  const message = payload.message ?? payload.edited_message;
  if (!message?.text) {
    return null;
  }

  return message;
}

function hasRequiredTelegramFields(
  message: TelegramMessage,
): message is TelegramMessage & {
  message_id: number;
  text: string;
  from: { id: number; username?: string; first_name?: string; last_name?: string };
  chat: { id: number };
} {
  return typeof message.message_id === "number" &&
    typeof message.text === "string" &&
    typeof message.from?.id === "number" &&
    typeof message.chat?.id === "number";
}

function buildTelegramUsername(message: TelegramMessage): string {
  const nativeName = [message.from?.first_name, message.from?.last_name]
    .filter((value): value is string => Boolean(value))
    .join(" ");

  return message.from?.username ?? (nativeName || "unknown_user");
}

function createTimeoutGuard(timeoutMs: number): Promise<never> {
  return new Promise((_, reject) => {
    setTimeout(() => reject(new Error(DB_TIMEOUT_ERROR)), timeoutMs);
  });
}

async function processAndEnrichLead(
  rowId: string,
  rawMessage: string,
  meta: LeadMeta,
  workerContext: WorkerContext,
): Promise<void> {
  const { supabaseAdmin, config } = workerContext;

  try {
    console.log(`[Info] [TelegramTriage_Worker] Starting enrichment for row ${rowId}.`);

    const extraction: LeadExtraction = await extractLeadQualification({
      apiKey: config.openAiApiKey,
      rawMessage,
    });

    let syncStatus: "pending" | "synced" | "failed" | "ignored" = "ignored";
    let crmDealId: string | null = null;

    if (
      extraction.triage_category !== "spam_or_noise" &&
      extraction.confidence_score >= 0.5
    ) {
      const syncResult = await syncLeadToHubSpot({
        accessToken: config.hubspotAccessToken,
        baseUrl: config.hubspotBaseUrl,
        telegramUserId: meta.telegramUserId,
        username: meta.username,
        extraction,
      });

      crmDealId = syncResult.crmDealId;
      syncStatus = "synced";
    }

    const updatePayload: TablesUpdate<"telegram_leads"> = {
      intent: extraction.triage_category,
      urgency: extraction.urgency,
      extracted_entities:
        extraction.extracted_entities as TablesUpdate<"telegram_leads">["extracted_entities"],
      sync_status: syncStatus,
      crm_deal_id: crmDealId,
      sync_error_log: null,
    };

    const { error: updateError } = await supabaseAdmin
      .from("telegram_leads")
      .update(updatePayload)
      .eq("id", rowId);

    if (updateError) {
      throw updateError;
    }

    console.log(
      `[Info] [TelegramTriage_Worker] Completed enrichment for row ${rowId} with status ${syncStatus}.`,
    );
  } catch (err: unknown) {
    const errorInstance = err instanceof Error
      ? err
      : new Error("Unknown background worker error");

    console.error(
      `[Error] [TelegramTriage_Worker] ${errorInstance.message} | ${errorInstance.stack ?? "no_stack"}`,
    );

    await supabaseAdmin
      .from("telegram_leads")
      .update({
        sync_status: "failed",
        sync_error_log: errorInstance.message,
      })
      .eq("id", rowId);
  }
}

export default {
  fetch: withSupabase({ auth: "none" }, async (req, ctx) => {
    const config = getConfig();

    const incomingToken = getIncomingWebhookToken(req, config.environment);

    if (!incomingToken || incomingToken !== config.telegramWebhookSecret) {
      console.warn(`[Error] [TelegramTriage_Auth] Unauthorized webhook attempt rejected.`);
      return new Response(JSON.stringify({ error: "Access Denied" }), { status: 403 });
    }

    let payload: TelegramWebhookPayload;

    try {
      payload = await req.json() as TelegramWebhookPayload;
    } catch (err: unknown) {
      const errorInstance = err instanceof Error
        ? err
        : new Error("Unknown payload parse error");

      console.error(
        `[Error] [TelegramTriage_Request] ${errorInstance.message} | ${errorInstance.stack ?? "no_stack"}`,
      );

      return new Response(JSON.stringify({ error: "Malformed payload" }), { status: 400 });
    }

    const message = getTelegramMessage(payload);

    if (!message) {
      return new Response(
        JSON.stringify({ success: true, note: "Ignored non-text event" }),
        { status: 200 },
      );
    }

    if (!hasRequiredTelegramFields(message)) {
      console.error(`[Error] [TelegramTriage_Request] Missing required Telegram message fields | no_stack`);
      return new Response(JSON.stringify({ error: "Malformed payload" }), { status: 400 });
    }

    const telegram_user_id = message.from.id;
    const telegram_chat_id = message.chat.id;
    const message_id = message.message_id;
    const raw_message = message.text;
    const username = buildTelegramUsername(message);

    try {
      const supabaseAdmin: SupabaseClient<Database> = ctx.supabaseAdmin;

      const insertPayload: TablesInsert<"telegram_leads"> = {
        telegram_user_id,
        telegram_chat_id,
        message_id,
        username,
        raw_message,
        sync_status: "pending",
      };

      const insertOperation = supabaseAdmin
        .from("telegram_leads")
        .insert(insertPayload)
        .select("id")
        .single();

      const { data, error } = await Promise.race([
        insertOperation,
        createTimeoutGuard(DB_TIMEOUT_MS),
      ]) as InsertLeadIdResult;

      if (error) {
        const errorInstance = error instanceof Error
          ? error
          : new Error("Unknown database insert error");

        console.error(
          `[Error] [TelegramTriage_Database] ${errorInstance.message} | ${errorInstance.stack ?? "no_stack"}`,
        );

        return new Response(JSON.stringify({ success: false, error: "Write failed" }), {
          status: 200,
        });
      }

      if (!data?.id) {
        console.error(`[Error] [TelegramTriage_Database] Insert completed without row id | no_stack`);
        return new Response(JSON.stringify({ success: false, error: "Write failed" }), {
          status: 200,
        });
      }

      const rowId = data.id;

      console.log(
        `[Info] [TelegramTriage_Database] Lead persisted for ${username}. Row ID: ${rowId}.`,
      );

      EdgeRuntime.waitUntil(
        processAndEnrichLead(
          rowId,
          raw_message,
          { telegramUserId: telegram_user_id, username },
          { supabaseAdmin, config },
        ),
      );

      return new Response(JSON.stringify({ success: true }), { status: 200 });
    } catch (err: unknown) {
      const errorInstance = err instanceof Error
        ? err
        : new Error("Unknown persistence failure");

      if (errorInstance.message === DB_TIMEOUT_ERROR) {
        console.error(
          `[Error] [TelegramTriage_Database] Database operation timed out to protect webhook lifecycle. | ${errorInstance.stack ?? "no_stack"}`,
        );
      } else {
        console.error(
          `[Error] [TelegramTriage_Database] ${errorInstance.message} | ${errorInstance.stack ?? "no_stack"}`,
        );
      }

      return new Response(
        JSON.stringify({ success: false, error: "Internal processing error" }),
        { status: 200 },
      );
    }
  }),
};
