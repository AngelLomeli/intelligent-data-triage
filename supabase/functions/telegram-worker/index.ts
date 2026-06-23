import "@supabase/functions-js/edge-runtime.d.ts";
import {
  createClient,
  type SupabaseClient
} from "@supabase/supabase-js";
import type { Database, TablesUpdate } from "$shared/database.types.ts";
import {
  type LeadExtraction,
  extractLeadQualification,
} from "./services/openai.ts";
import { syncLeadToHubSpot } from "./services/hubspot.ts";


type AppConfig = {
  environment: string;
  internalWebhookSecret: string;
  openAiApiKey: string;
  hubspotAccessToken: string;
  hubspotBaseUrl: string;
  hubspotDefaultOwnerId: string;
};

type LeadMeta = {
  telegramUserId: number;
  username: string;
};

type WorkerContext = {
  supabaseAdmin: SupabaseClient<Database>;
  config: AppConfig;
};

type DatabaseWebhookPayload = {
  type: "INSERT";
  table: "telegram_leads";
  record: {
    id: string;
    raw_message: string;
    username: string;
    telegram_user_id: number;
    sync_status: string;
  };
};

function getConfig(): AppConfig {
  const environment = Deno.env.get("ENVIRONMENT") ?? "development";
  const internalWebhookSecret = Deno.env.get("INTERNAL_WEBHOOK_SECRET") ?? "local_dev_fallback_unsecured";
  const openAiApiKey = Deno.env.get("OPENAI_API_KEY") ?? "";
  const hubspotAccessToken = Deno.env.get("HUBSPOT_ACCESS_TOKEN") ?? "";
  const hubspotDefaultOwnerId = Deno.env.get("HUBSPOT_DEFAULT_OWNER_ID") ?? "";

  return {
    environment,
    internalWebhookSecret,
    openAiApiKey,
    hubspotAccessToken,
    hubspotBaseUrl: "https://api.hubapi.com/crm/objects/2026-03",
    hubspotDefaultOwnerId: hubspotDefaultOwnerId
  };
}

export type LeadSyncState = "synced" | "ignored"

export function evaluateLeadSyncState(extraction: LeadExtraction): LeadSyncState {
  if (
    extraction.triage_category === "spam_or_noise" ||
    extraction.confidence_score < 0.5
  ) {
    return "ignored";
  }
  
  return "synced";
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

    let extraction: LeadExtraction;
    try {
      extraction = await extractLeadQualification({
        apiKey: config.openAiApiKey,
        rawMessage: rawMessage,
      });
    } catch (error: unknown) {
      const syncError = error instanceof Error ? error.message : "Unknown OpenAI Error";
      console.error(`[Error] [Worker_DLQ] OpenAI extraction failed for ${meta.username}: ${syncError}`);

      // Explicitly fail the row and halt execution
      await workerContext.supabaseAdmin
        .from("telegram_leads")
        .update({
          sync_status: "failed",
          sync_error_log: syncError,
        })
        .eq("id", rowId);
      return; 
    }

    const intentAction = evaluateLeadSyncState(extraction);
    let finalSyncStatus: string = intentAction; // Passes through to Postgres if no intention to sync 
    let crmDealId: string | null = null;
    let syncError: string | null = null;

    if (intentAction === "synced") {
      try {
        const syncResult = await syncLeadToHubSpot({
          accessToken: config.hubspotAccessToken,
          baseUrl: config.hubspotBaseUrl,
          telegramUserId: meta.telegramUserId,
          hubspotDefaultOwnerId: config.hubspotDefaultOwnerId,
          username: meta.username,
          extraction,
        });
  
        crmDealId = syncResult.crmDealId;
        finalSyncStatus = "synced";
      } catch (error: unknown) {
        finalSyncStatus = "failed";
        syncError = error instanceof Error ? error.message : "Unknown HubSpot Sync Error";
        console.error(`[Error] [Worker_DLQ] HubSpot sync failed for ${meta.username}: ${syncError}`);
      }
    }

    const updatePayload: TablesUpdate<"telegram_leads"> = {
      intent: extraction.triage_category,
      urgency: extraction.urgency,
      extracted_entities:
        extraction.extracted_entities as TablesUpdate<"telegram_leads">["extracted_entities"],
      sync_status: finalSyncStatus,
      crm_deal_id: crmDealId,
      sync_error_log: syncError,
    };

    const { error: updateError } = await supabaseAdmin
      .from("telegram_leads")
      .update(updatePayload)
      .eq("id", rowId);

    if (updateError) {
      throw updateError;
    }

    console.log(
      `[Info] [TelegramTriage_Worker] Completed enrichment for row ${rowId} with status ${finalSyncStatus}.`,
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
  async fetch(req: Request) {
    const config = getConfig();

    const internalSecret = req.headers.get("x-internal-webhook-secret");
    if (!internalSecret || internalSecret !== config.internalWebhookSecret) {
      console.warn(`[Warn] [Worker_Auth] Unauthorized database webhook rejected.`);
      return new Response(JSON.stringify({ error: "Access Denied" }), { status: 403 });
    }

    let payload: DatabaseWebhookPayload;

    try {
      payload = await req.json();
    } catch (_err: unknown) {
      console.error(`[Error] [Worker_Request] Failed to parse database webhook payload.`);
      return new Response(JSON.stringify({ error: "Malformed payload" }), { status: 400 });
    }

    if (payload.type !== "INSERT" || payload.record.sync_status !== "pending") {
      return new Response(JSON.stringify({ message: "Ignored" }), { status: 200 });
    }

    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const supabaseServiceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");

    if (!supabaseUrl || !supabaseServiceRoleKey) {
      console.error(`[Error] [Worker_Config] Missing Supabase environment variables.`);
      return new Response(JSON.stringify({ error: "Internal Server Error" }), { status: 500 });
    }

    const supabaseAdmin = createClient<Database>(supabaseUrl, supabaseServiceRoleKey);

    const rowId = payload.record.id;
    const raw_message = payload.record.raw_message;
    const username = payload.record.username;
    const telegram_user_id = payload.record.telegram_user_id;

    try {
      // 4. Hand over to background thread
      EdgeRuntime.waitUntil(
        processAndEnrichLead(
          rowId,
          raw_message,
          { telegramUserId: telegram_user_id, username },
          { supabaseAdmin, config },
        ),
      );

      return new Response(JSON.stringify({ success: true }), { status: 200 });
    } catch (_err: unknown) {
      console.error(`[Error] [Worker_Execution] Failed to initialize background task.`);
      return new Response(
        JSON.stringify({ success: false, error: "Internal initialization error" }),
        { status: 500 },
      );
    }
  },
};