import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database, TablesInsert } from "$shared/database.types.ts";
import {
  DB_TIMEOUT_ERROR,
  logger,
  PG_UNIQUE_VIOLATION,
  withTimeout,
} from "$shared/utils.ts";

type InsertLeadIdResult = {
  data: { id: string } | null;
  error: unknown;
};

type InsertLeadArgs = {
  supabaseAdmin: SupabaseClient<Database>;
  telegram_user_id: string;
  telegram_chat_id: string;
  message_id: string;
  username: string;
  raw_message: string;
  telegram_file_id: string | null;
  dbTimeoutMs: number;
};

export async function insertLead(args: InsertLeadArgs): Promise<Response> {
  const {
    supabaseAdmin,
    telegram_user_id,
    telegram_chat_id,
    message_id,
    username,
    raw_message,
    telegram_file_id,
    dbTimeoutMs,
  } = args;

  logger({
    level: "info",
    service: "TelegramTriage_Database",
    message: `Inserting record into DB for user ${username}`,
  });

  const insertPayload: TablesInsert<"telegram_leads"> = {
    telegram_user_id,
    telegram_chat_id,
    message_id,
    username,
    raw_message,
    telegram_file_id,
    sync_status: "pending",
  };

  try {
    const insertOperation = supabaseAdmin
      .from("telegram_leads")
      .insert(insertPayload)
      .select("id")
      .single();

    const { data, error } = await withTimeout(
      insertOperation,
      dbTimeoutMs,
    ) as InsertLeadIdResult;

    if (error) {
      if (
        typeof error === "object" && error !== null && "code" in error &&
        (error as Record<string, unknown>).code === PG_UNIQUE_VIOLATION
      ) {
        logger({
          level: "info",
          service: "TelegramTriage_Database",
          message:
            `Idempotency hit: Lead already exists for ${username}. Acknowledging retry.`,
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
        service: "TelegramTriage_Database",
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
        service: "TelegramTriage_Database",
        message: "Insert completed without row id.",
      });
      return new Response(
        JSON.stringify({ success: false, error: "Write failed" }),
        { status: 500 },
      );
    }

    logger({
      level: "info",
      service: "TelegramTriage_Database",
      message: `Lead persisted for ${username}`,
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
        service: "TelegramTriage_Database",
        message: "Database operation timed out to protect webhook lifecycle.",
      });
    } else {
      logger({
        level: "error",
        service: "TelegramTriage_Database",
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
