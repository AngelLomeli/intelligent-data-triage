import "@supabase/functions-js/edge-runtime.d.ts";
import { withSupabase } from "@supabase/server";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database, TablesInsert } from "$shared/database.types.ts"
import {
  type TelegramMessage,
  type TelegramWebhookPayload,
  buildTelegramUsername,
  hasRequiredTelegramFields,
} from "./services/telegram.ts";
import { DB_TIMEOUT_ERROR, withTimeout } from "$shared/utils.ts";

const DB_TIMEOUT_MS = 4000;

type AppConfig = {
  environment: string;
  telegramWebhookSecret: string;
};


type InsertLeadIdResult = {
  data: { id: string } | null;
  error: unknown;
};

function getConfig(): AppConfig {
  const environment = Deno.env.get("ENVIRONMENT") ?? "development";
  const telegramWebhookSecret = Deno.env.get("TELEGRAM_WEBHOOK_SECRET") ?? "";

  return {
    environment,
    telegramWebhookSecret,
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

export default {
  fetch: withSupabase({ auth: "none" }, async (req: Request, ctx) => {
    console.info("", "Telegram webhook request received.")
    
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
      console.info(`[Info] Inserting record into DB for user ${username}`);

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

      const { data, error } = await withTimeout(insertOperation, DB_TIMEOUT_MS) as InsertLeadIdResult;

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
      console.log(`[Info] [TelegramTriage_Database] Lead persisted for ${username}. Row ID: ${rowId}.`);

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
