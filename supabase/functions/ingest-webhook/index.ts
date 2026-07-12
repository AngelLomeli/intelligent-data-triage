import "@supabase/functions-js/edge-runtime.d.ts";
import type { SupabaseClient } from "@supabase/supabase-js";
import { TelegramAdapter } from "../_shared/adapters/implementations/telegram.ts";
import type { NormalizedEvent } from "../_shared/adapters/types.ts";
import type { Database } from "../_shared/database.types.ts";
import {
  DB_TIMEOUT_ERROR,
  getSupabaseAdmin,
  logger,
  PG_UNIQUE_VIOLATION,
  withTimeout,
} from "../_shared/utils.ts";
import { CONFIG } from "../_shared/config.ts";

const MAX_PAYLOAD_SIZE_BYTES = 5 * 1024 * 1024;

type AppConfig = {
  environment: string;
  telegramBotWebhookSecret: string;
  telegramBotToken: string;
  supabaseUrl: string;
  supabaseServiceRoleKey: string;
};

function getConfig(): AppConfig {
  return {
    environment: Deno.env.get("ENVIRONMENT") ?? "development",
    telegramBotWebhookSecret: Deno.env.get("TELEGRAM_BOT_WEBHOOK_SECRET") ?? "",
    telegramBotToken: Deno.env.get("TELEGRAM_BOT_TOKEN") ?? "",
    supabaseUrl: Deno.env.get("SUPABASE_URL") ?? "",
    supabaseServiceRoleKey: Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
  };
}

async function insertEvent(
  supabaseAdmin: SupabaseClient<Database>,
  event: NormalizedEvent,
  dbTimeoutMs: number,
): Promise<Response> {
  logger({
    level: "info",
    service: "Ingest_Database",
    message: `Inserting event into DB for actor ${event.source_actor_id}`,
  });

  const insertPayload = {
    ...event,
    sync_status: "pending",
  };

  try {
    const insertOperation = supabaseAdmin
      .from("inbox_events")
      .insert(insertPayload)
      .select("id")
      .single();

    const { data, error } = await withTimeout(insertOperation, dbTimeoutMs);

    if (error) {
      if (
        typeof error === "object" && error !== null && "code" in error &&
        error.code === PG_UNIQUE_VIOLATION
      ) {
        logger({
          level: "info",
          service: "Ingest_Database",
          message:
            `Idempotency hit: Event already exists. Acknowledging retry.`,
        });
        return new Response(
          JSON.stringify({ success: true, note: "Duplicate accepted" }),
          { status: 200 },
        );
      }

      const errorInstance = error instanceof Error
        ? error
        : new Error("Unknown database insert error");
      logger({
        level: "error",
        service: "Ingest_Database",
        message: errorInstance.message,
        context: { error },
      });
      return new Response(
        JSON.stringify({ success: false, error: "Write failed" }),
        { status: 503 },
      );
    }

    if (!data?.id) {
      logger({
        level: "error",
        service: "Ingest_Database",
        message: "Insert completed without row id.",
      });
      return new Response(
        JSON.stringify({ success: false, error: "Write failed" }),
        { status: 500 },
      );
    }

    logger({
      level: "info",
      service: "Ingest_Database",
      message: `Event persisted`,
      context: { rowId: data.id },
    });
    return new Response(JSON.stringify({ success: true }), { status: 200 });
  } catch (err: unknown) {
    const errorInstance = err instanceof Error
      ? err
      : new Error("Unknown persistence failure");
    if (errorInstance.message === DB_TIMEOUT_ERROR) {
      logger({
        level: "error",
        service: "Ingest_Database",
        message: "Database operation timed out to protect webhook lifecycle.",
      });
    } else {
      logger({
        level: "error",
        service: "Ingest_Database",
        message: errorInstance.message,
        context: { stack: errorInstance.stack },
      });
    }
    return new Response(
      JSON.stringify({ success: false, error: "Internal processing error" }),
      { status: 503 },
    );
  }
}

export default {
  async fetch(req: Request) {
    logger({
      level: "info",
      service: "Ingest_Webhook",
      message: "Webhook request received.",
    });

    const config = getConfig();

    // Static Dependency Injection
    // In a future multi-tenant or multi-source setup, this could be resolved dynamically based on the URL path.
    const sourceAdapter = new TelegramAdapter(
      config.telegramBotWebhookSecret,
      config.telegramBotToken,
    );

    const authResult = sourceAdapter.authenticate(req);
    if (authResult instanceof Response) {
      return authResult; // Short-circuit if rejected
    }

    const contentLength = Number(req.headers.get("content-length") || 0);
    if (contentLength > MAX_PAYLOAD_SIZE_BYTES) {
      logger({
        level: "warn",
        service: "Ingest_Webhook",
        message: "Payload rejected: Exceeded limit.",
      });
      return new Response(JSON.stringify({ error: "Payload too large" }), {
        status: 413,
      });
    }

    const event = await sourceAdapter.normalizePayload(req);
    if (!event) {
      return new Response(
        JSON.stringify({
          success: true,
          note: "Ignored event (unsupported or edited)",
        }),
        { status: 200 },
      );
    }

    if (!config.supabaseUrl || !config.supabaseServiceRoleKey) {
      logger({
        level: "error",
        service: "Ingest_Config",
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

    return await insertEvent(supabaseAdmin, event, CONFIG.DB_TIMEOUT_MS);
  },
};
