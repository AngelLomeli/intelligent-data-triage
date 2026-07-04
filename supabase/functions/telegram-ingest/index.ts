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
import { DB_TIMEOUT_ERROR, withTimeout } from "$shared/utils.ts";
import JSONBig from "json-bigint";

const DB_TIMEOUT_MS = 4000;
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
    console.info("", "Telegram webhook request received.");
    
    const config = getConfig();
    const incomingToken = getIncomingWebhookToken(req, config.environment);

    if (!incomingToken || incomingToken !== config.telegramBotWebhookSecret) {
      console.warn(`[Error] [TelegramTriage_Auth] Unauthorized webhook attempt rejected.`);
      return new Response(JSON.stringify({ error: "Access Denied" }), { status: 401 });
    }

    const contentLength = Number(req.headers.get("content-length") || 0);
    if (contentLength > 5 * 1024 * 1024) {
      console.warn(`[Warn] [TelegramTriage_Request] Payload rejected: Exceeded 5MB limit.`);
      return new Response(JSON.stringify({ error: "Payload too large" }), { status: 413 });
    }

    let payload: TelegramWebhookPayload;

    try {
      const rawText = await req.text();
      payload = JSONBigSafe.parse(rawText);
    } catch (err: unknown) {
      const errorInstance = err instanceof Error ? err : new Error("Unknown payload parse error");
      console.error(`[Error] [TelegramTriage_Request] ${errorInstance.message}`);
      return new Response(JSON.stringify({ error: "Malformed payload" }), { status: 400 });
    }

    const message = getTelegramMessage(payload);

    if (!message) {
      return new Response(JSON.stringify({ success: true, note: "Ignored non-text or edited event" }), { status: 200 });
    }

    if (!hasRequiredTelegramFields(message)) {
      console.error(`[Error] [TelegramTriage_Request] Missing required Telegram message fields.`);
      return new Response(JSON.stringify({ error: "Malformed payload" }), { status: 400 });
    }

    const telegram_user_id = message.from.id.toString();
    const telegram_chat_id = message.chat.id.toString();
    const message_id = message.message_id.toString();
    let raw_message = message.text || message.caption || "";
    const username = buildTelegramUsername(message);
    const telegram_file_id = getTelegramFileId(message);

    if (telegram_file_id) {
      raw_message = `[MEDIA ATTACHED] ${raw_message}`;
    }

    try {
      const supabaseAdmin = getSupabaseAdmin();
      if (!supabaseAdmin) {
        console.error(`[Error] [TelegramTriage_Config] Missing Supabase environment variables.`);
        return new Response(JSON.stringify({ error: "Internal Server Error" }), { status: 500 });
      }

      console.info(`[Info] Inserting record into DB for user ${username}`);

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
        console.error(error);
        const errorInstance = error instanceof Error ? error : new Error("Unknown database insert error");
        console.error(`[Error] [TelegramTriage_Database] ${errorInstance.message}`);
        return new Response(JSON.stringify({ success: false, error: "Write failed" }), { status: 503 });
      }

      if (!data?.id) {
        console.error(`[Error] [TelegramTriage_Database] Insert completed without row id.`);
        return new Response(JSON.stringify({ success: false, error: "Write failed" }), { status: 500 });
      }

      console.log(`[Info] [TelegramTriage_Database] Lead persisted for ${username}. Row ID: ${data.id}.`);
      return new Response(JSON.stringify({ success: true }), { status: 200 });

    } catch (err: unknown) {
      const errorInstance = err instanceof Error ? err : new Error("Unknown persistence failure");

      if (errorInstance.message === DB_TIMEOUT_ERROR) {
        console.error(`[Error] [TelegramTriage_Database] Database operation timed out to protect webhook lifecycle.`);
      } else {
        console.error(`[Error] [TelegramTriage_Database] ${errorInstance.message}`);
      }

      return new Response(JSON.stringify({ success: false, error: "Internal processing error" }), { status: 503 });
    }
  }
};