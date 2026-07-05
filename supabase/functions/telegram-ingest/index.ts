import "@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "@supabase/supabase-js";
import type { Database, TablesInsert } from "$shared/database.types.ts"
import {
  type TelegramMessage,
  type TelegramWebhookPayload,
  buildTelegramUsername,
  hasRequiredTelegramFields,
  getTelegramFileId,
} from "./services/telegram.ts";
import { DB_TIMEOUT_ERROR, PG_UNIQUE_VIOLATION, withTimeout, logger } from "$shared/utils.ts";
import JSONBig from "json-bigint";

const DB_TIMEOUT_MS = 4000;
const MAX_PAYLOAD_SIZE_BYTES = 5 * 1024 * 1024;
const JSONBigSafe = JSONBig({ storeAsString: true });
let supabaseAdminInstance: ReturnType<typeof createClient<Database>> | null = null;

function getSupabaseAdmin() {
  if (!supabaseAdminInstance) {
    const url = Deno.env.get("SUPABASE_URL");
    const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    
    if (url && key) {
      supabaseAdminInstance = createClient<Database>(url, key);
    }
  }
  return supabaseAdminInstance;
}

type AppConfig = {
  environment: string;
  telegramBotWebhookSecret: string;
};

type InsertLeadIdResult = {
  data: { id: string } | null;
  error: unknown;
};

function getConfig(): AppConfig {
  const environment = Deno.env.get("ENVIRONMENT") ?? "development";
  const telegramBotWebhookSecret = Deno.env.get("TELEGRAM_BOT_WEBHOOK_SECRET") ?? "";

  return {
    environment,
    telegramBotWebhookSecret,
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
  const message = payload.message; 
  
  if (!message?.text && !message?.caption) {
    // Edited messages come in with null message, val in payload.edited_message - ignore edits for now
    return null;
  }

  return message;
}

export default {
  async fetch(req: Request) {
    logger({ level: "info", service: "TelegramTriage_Ingest", message: "Telegram webhook request received." });
    
    const config = getConfig();
    const incomingToken = getIncomingWebhookToken(req, config.environment);

    if (!incomingToken || incomingToken !== config.telegramBotWebhookSecret) {
      logger({ level: "warn", service: "TelegramTriage_Auth", message: "Unauthorized webhook attempt rejected." });
      return new Response(JSON.stringify({ error: "Access Denied" }), { status: 401 });
    }

    const contentLength = Number(req.headers.get("content-length") || 0);
    if (contentLength > MAX_PAYLOAD_SIZE_BYTES) {
      logger({ level: "warn", service: "TelegramTriage_Request", message: "Payload rejected: Exceeded limit." });
      return new Response(JSON.stringify({ error: "Payload too large" }), { status: 413 });
    }

    let payload: TelegramWebhookPayload;

    try {
      const rawText = await req.text();
      payload = JSONBigSafe.parse(rawText);
    } catch (err: unknown) {
      const errorInstance = err instanceof Error ? err : new Error("Unknown payload parse error");
      logger({ level: "error", service: "TelegramTriage_Request", message: errorInstance.message, context: { stack: errorInstance.stack } });
      return new Response(JSON.stringify({ error: "Malformed payload" }), { status: 400 });
    }

    const message = getTelegramMessage(payload);

    if (!message) {
      return new Response(JSON.stringify({ success: true, note: "Ignored non-text or edited event" }), { status: 200 });
    }

    if (!hasRequiredTelegramFields(message)) {
      logger({ level: "error", service: "TelegramTriage_Request", message: "Missing required Telegram message fields." });
      return new Response(JSON.stringify({ error: "Malformed payload" }), { status: 400 });
    }

    const telegram_user_id = message.from.id.toString();
    const telegram_chat_id = message.chat.id.toString();
    const message_id = message.message_id.toString();
    let raw_message = message.text || message.caption || "";
    const username = buildTelegramUsername(message);
    const telegram_file_id = getTelegramFileId(message);

    if (telegram_file_id) {
      if (message.document?.file_name) {
        raw_message = `[MEDIA ATTACHED: ${message.document.file_name}] ${raw_message}`.trim();
      } else {
        raw_message = `[MEDIA ATTACHED] ${raw_message}`.trim();
      }
    }

    try {
      const supabaseAdmin = getSupabaseAdmin();
      if (!supabaseAdmin) {
        logger({ level: "error", service: "TelegramTriage_Config", message: "Missing Supabase environment variables." });
        return new Response(JSON.stringify({ error: "Internal Server Error" }), { status: 500 });
      }

      logger({ level: "info", service: "TelegramTriage_Database", message: `Inserting record into DB for user ${username}` });

      const insertPayload: TablesInsert<"telegram_leads"> = {
        telegram_user_id,
        telegram_chat_id,
        message_id,
        username,
        raw_message,
        telegram_file_id,
        sync_status: "pending",
      };

      const insertOperation = supabaseAdmin
        .from("telegram_leads")
        .insert(insertPayload)
        .select("id")
        .single();

      const { data, error } = await withTimeout(insertOperation, DB_TIMEOUT_MS) as InsertLeadIdResult;

      if (error) {
        if (typeof error === 'object' && error !== null && 'code' in error && (error as Record<string, unknown>).code === PG_UNIQUE_VIOLATION) {
          logger({ level: "info", service: "TelegramTriage_Database", message: `Idempotency hit: Lead already exists for ${username}. Acknowledging retry.` });
          return new Response(JSON.stringify({ success: true, note: "Duplicate accepted" }), { status: 200 });
        }

        const errorInstance = error instanceof Error ? error : new Error("Unknown database insert error");
        logger({ level: "error", service: "TelegramTriage_Database", message: errorInstance.message, context: { error } });
        return new Response(JSON.stringify({ success: false, error: "Write failed" }), { status: 503 });
      }

      if (!data?.id) {
        logger({ level: "error", service: "TelegramTriage_Database", message: "Insert completed without row id." });
        return new Response(JSON.stringify({ success: false, error: "Write failed" }), { status: 500 });
      }

      logger({ level: "info", service: "TelegramTriage_Database", message: `Lead persisted for ${username}`, context: { rowId: data.id } });
      return new Response(JSON.stringify({ success: true }), { status: 200 });

    } catch (err: unknown) {
      const errorInstance = err instanceof Error ? err : new Error("Unknown persistence failure");

      if (errorInstance.message === DB_TIMEOUT_ERROR) {
        logger({ level: "error", service: "TelegramTriage_Database", message: "Database operation timed out to protect webhook lifecycle." });
      } else {
        logger({ level: "error", service: "TelegramTriage_Database", message: errorInstance.message, context: { stack: errorInstance.stack } });
      }

      return new Response(JSON.stringify({ success: false, error: "Internal processing error" }), { status: 503 });
    }
  }
};