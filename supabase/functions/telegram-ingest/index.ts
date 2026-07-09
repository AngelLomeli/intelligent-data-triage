import "@supabase/functions-js/edge-runtime.d.ts";

import {
  buildTelegramUsername,
  getTelegramFileId,
  hasRequiredTelegramFields,
  type TelegramMessage,
  type TelegramWebhookPayload,
} from "./services/telegram.ts";
import { insertLead } from "./services/database.ts";
import { getSupabaseAdmin, logger } from "$shared/utils.ts";
import JSONBig from "json-bigint";
import { CONFIG } from "$shared/config.ts";

const MAX_PAYLOAD_SIZE_BYTES = 5 * 1024 * 1024;
const JSONBigSafe = JSONBig({ storeAsString: true });

type AppConfig = {
  environment: string;
  telegramBotWebhookSecret: string;
  supabaseUrl: string;
  supabaseServiceRoleKey: string;
};

type InsertLeadIdResult = {
  data: { id: string } | null;
  error: unknown;
};

function getConfig(): AppConfig {
  const environment = Deno.env.get("ENVIRONMENT") ?? "development";
  const telegramBotWebhookSecret =
    Deno.env.get("TELEGRAM_BOT_WEBHOOK_SECRET") ?? "";
  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const supabaseServiceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ??
    "";

  return {
    environment,
    telegramBotWebhookSecret,
    supabaseUrl,
    supabaseServiceRoleKey,
  };
}

function getIncomingWebhookToken(
  req: Request,
  environment: string,
): string | null {
  const telegramToken = req.headers.get("x-telegram-bot-api-secret-token");
  if (telegramToken) {
    return telegramToken;
  }

  if (environment !== "production") {
    return req.headers.get("authorization")?.replace("Bearer ", "") ?? null;
  }

  return null;
}

function getTelegramMessage(
  payload: TelegramWebhookPayload,
): TelegramMessage | null {
  const message = payload.message;

  if (!message?.text && !message?.caption) {
    // Edited messages come in with null message, val in payload.edited_message - ignore edits for now
    return null;
  }

  return message;
}

export default {
  async fetch(req: Request) {
    logger({
      level: "info",
      service: "TelegramTriage_Ingest",
      message: "Telegram webhook request received.",
    });

    const config = getConfig();
    const incomingToken = getIncomingWebhookToken(req, config.environment);

    if (!incomingToken || incomingToken !== config.telegramBotWebhookSecret) {
      logger({
        level: "warn",
        service: "TelegramTriage_Auth",
        message: "Unauthorized webhook attempt rejected.",
      });
      return new Response(JSON.stringify({ error: "Access Denied" }), {
        status: 401,
      });
    }

    const contentLength = Number(req.headers.get("content-length") || 0);
    if (contentLength > MAX_PAYLOAD_SIZE_BYTES) {
      logger({
        level: "warn",
        service: "TelegramTriage_Request",
        message: "Payload rejected: Exceeded limit.",
      });
      return new Response(JSON.stringify({ error: "Payload too large" }), {
        status: 413,
      });
    }

    let payload: TelegramWebhookPayload;

    try {
      const rawText = await req.text();
      payload = JSONBigSafe.parse(rawText);
    } catch (err: unknown) {
      const errorInstance = err instanceof Error
        ? err
        : new Error("Unknown payload parse error");
      logger({
        level: "error",
        service: "TelegramTriage_Request",
        message: errorInstance.message,
        context: { stack: errorInstance.stack },
      });
      return new Response(JSON.stringify({ error: "Malformed payload" }), {
        status: 400,
      });
    }

    const message = getTelegramMessage(payload);

    if (!message) {
      return new Response(
        JSON.stringify({
          success: true,
          note: "Ignored non-text or edited event",
        }),
        { status: 200 },
      );
    }

    if (!hasRequiredTelegramFields(message)) {
      logger({
        level: "error",
        service: "TelegramTriage_Request",
        message: "Missing required Telegram message fields.",
      });
      return new Response(JSON.stringify({ error: "Malformed payload" }), {
        status: 400,
      });
    }

    const telegram_user_id = message.from.id.toString();
    const telegram_chat_id = message.chat.id.toString();
    const message_id = message.message_id.toString();
    let raw_message = message.text || message.caption || "";
    const username = buildTelegramUsername(message);
    const telegram_file_id = getTelegramFileId(message);

    if (telegram_file_id) {
      if (message.document?.file_name) {
        raw_message =
          `[MEDIA ATTACHED: ${message.document.file_name}] ${raw_message}`
            .trim();
      } else {
        raw_message = `[MEDIA ATTACHED] ${raw_message}`.trim();
      }
    }

    if (!config.supabaseUrl || !config.supabaseServiceRoleKey) {
      logger({
        level: "error",
        service: "TelegramTriage_Config",
        message: "Missing Supabase environment variables.",
      });
      return new Response(JSON.stringify({ error: "Internal Server Error" }), {
        status: 500,
      });
    }
    const supabaseAdmin = getSupabaseAdmin(
      config.supabaseUrl,
      config.supabaseServiceRoleKey,
    );

    return await insertLead({
      supabaseAdmin,
      telegram_user_id,
      telegram_chat_id,
      message_id,
      username,
      raw_message,
      telegram_file_id,
      dbTimeoutMs: CONFIG.DB_TIMEOUT_MS,
    });
  },
};
