import "@supabase/functions-js/edge-runtime.d.ts";
import type { SupabaseClient } from "@supabase/supabase-js";
import { TelegramAdapter } from "../_shared/adapters/implementations/telegram.ts";
import type {
  NormalizationResult,
  NormalizedEvent,
} from "../_shared/adapters/types.ts";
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

/** Thrown by readBodyCapped when the streamed body exceeds the byte cap. */
class PayloadTooLargeError extends Error {}

/**
 * Read a request body into a string while enforcing a hard byte cap.
 *
 * The `Content-Length` check in the handler is a cheap fast-path that rejects a
 * well-behaved oversized request without reading anything — but a chunked
 * request (`Transfer-Encoding: chunked`) carries no `Content-Length`, so it
 * would otherwise slip past and a plain `req.text()` would buffer the entire
 * body, defeating the memory protection. Reading the stream chunk by chunk and
 * aborting once the running total exceeds `maxBytes` bounds memory to about one
 * chunk over the cap regardless of headers.
 */
async function readBodyCapped(req: Request, maxBytes: number): Promise<string> {
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new PayloadTooLargeError();
    }
    chunks.push(value);
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(body);
}

type AppConfig = {
  telegramBotWebhookSecret: string;
  telegramBotToken: string;
  telegramAllowedChatIds: string[];
  supabaseUrl: string;
  supabaseServiceRoleKey: string;
};

/**
 * Parses the comma-separated allowlist. An unset or blank value yields an empty
 * list, which the adapter reads as "open" — the pre-existing behavior, so an
 * upgrade cannot silently start refusing a working deployment's traffic.
 */
function parseAllowedChatIds(raw: string): string[] {
  return raw.split(",").map((id) => id.trim()).filter((id) => id.length > 0);
}

function getConfig(): AppConfig {
  return {
    telegramBotWebhookSecret: Deno.env.get("TELEGRAM_BOT_WEBHOOK_SECRET") ?? "",
    telegramBotToken: Deno.env.get("TELEGRAM_BOT_TOKEN") ?? "",
    telegramAllowedChatIds: parseAllowedChatIds(
      Deno.env.get("TELEGRAM_ALLOWED_CHAT_IDS") ?? "",
    ),
    supabaseUrl: Deno.env.get("SUPABASE_URL") ?? "",
    supabaseServiceRoleKey: Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
  };
}

/**
 * @param syncStatus `pending` for an actionable event, `unsupported` for one
 * recorded only so the gap is measurable. `unsupported` is terminal at birth:
 * the insert trigger fires only for `pending`, so these rows never wake a
 * worker and are never claimed.
 * @param reason Machine-readable token stored in `sync_error_log`, the column
 * `inbox_unsupported_summary` groups by. Null for actionable events.
 */
async function insertEvent(
  supabaseAdmin: SupabaseClient<Database>,
  event: NormalizedEvent,
  dbTimeoutMs: number,
  syncStatus: "pending" | "unsupported" = "pending",
  reason: string | null = null,
): Promise<Response> {
  logger({
    level: "info",
    service: "Ingest_Database",
    message: `Inserting event into DB for actor ${event.source_actor_id}`,
    context: { syncStatus, reason },
  });

  const insertPayload = {
    ...event,
    sync_status: syncStatus,
    sync_error_log: reason,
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

      // PostgREST reports errors as plain objects, not Error instances; read
      // .message off the object so the actual Postgres failure is what lands
      // in the logs.
      const errorMessage =
        typeof error === "object" && error !== null && "message" in error &&
          typeof error.message === "string"
          ? error.message
          : "Unknown database insert error";
      logger({
        level: "error",
        service: "Ingest_Database",
        message: errorMessage,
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
    if (req.method !== "POST") {
      return new Response(null, { status: 405 });
    }

    logger({
      level: "info",
      service: "Ingest_Webhook",
      message: "Webhook request received.",
    });

    const config = getConfig();

    // Static Dependency Injection
    const sourceAdapter = new TelegramAdapter(
      config.telegramBotWebhookSecret,
      config.telegramBotToken,
      config.telegramAllowedChatIds,
    );

    const authResult = sourceAdapter.authenticate(req);
    if (authResult instanceof Response) {
      return authResult;
    }

    // Fast-path: reject a well-behaved oversized request by its declared size
    // before reading any body.
    const contentLength = Number(req.headers.get("content-length") || 0);
    if (contentLength > MAX_PAYLOAD_SIZE_BYTES) {
      logger({
        level: "warn",
        service: "Ingest_Webhook",
        message: "Payload rejected: Content-Length exceeded limit.",
      });
      return new Response(JSON.stringify({ error: "Payload too large" }), {
        status: 413,
      });
    }

    // Enforce the cap on the actual bytes read, so a chunked body carrying no
    // Content-Length cannot slip past the fast-path and exhaust memory.
    let rawBody: string;
    try {
      rawBody = await readBodyCapped(req, MAX_PAYLOAD_SIZE_BYTES);
    } catch (err: unknown) {
      if (err instanceof PayloadTooLargeError) {
        logger({
          level: "warn",
          service: "Ingest_Webhook",
          message: "Payload rejected: streamed body exceeded limit.",
        });
        return new Response(JSON.stringify({ error: "Payload too large" }), {
          status: 413,
        });
      }
      logger({
        level: "error",
        service: "Ingest_Webhook",
        message: "Failed to read request body.",
        context: { error: err instanceof Error ? err.message : String(err) },
      });
      return new Response(JSON.stringify({ error: "Bad Request" }), {
        status: 400,
      });
    }

    // Every other boundary in this handler is wrapped; an adapter throw here
    // would otherwise become an unhandled 500 and put Telegram into a
    // redelivery loop for a payload that can never succeed.
    let result: NormalizationResult;
    try {
      result = await sourceAdapter.normalizePayload(rawBody);
    } catch (err: unknown) {
      logger({
        level: "error",
        service: "Ingest_Webhook",
        message: "Payload normalization threw unexpectedly.",
        context: { error: err instanceof Error ? err.message : String(err) },
      });
      return new Response(JSON.stringify({ error: "Bad Request" }), {
        status: 400,
      });
    }

    // The only outcome that leaves no trace. Everything the adapter recognized
    // as an inbound event gets a row below, even when it cannot be processed.
    if (result.kind === "discard") {
      logger({
        level: "info",
        service: "Ingest_Webhook",
        message: "Update discarded without persistence.",
        context: { reason: result.reason },
      });
      return new Response(
        JSON.stringify({ success: true, note: `Discarded: ${result.reason}` }),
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

    return await insertEvent(
      supabaseAdmin,
      result.event,
      CONFIG.DB_TIMEOUT_MS,
      result.kind === "record" ? "unsupported" : "pending",
      result.kind === "record" ? result.reason : null,
    );
  },
};
