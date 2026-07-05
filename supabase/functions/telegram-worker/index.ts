import "@supabase/functions-js/edge-runtime.d.ts";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database, TablesUpdate } from "$shared/database.types.ts";
import {
  type LeadExtraction,
  extractLeadQualification,
} from "./services/openai.ts";
import { syncLeadToHubSpot } from "./services/hubspot.ts";
import { DB_TIMEOUT_ERROR, withTimeout, logger, getSupabaseAdmin } from "$shared/utils.ts";

const MAX_BATCH_SIZE = 5;
const TEN_YEARS_IN_SECONDS = 315360000;



type AppConfig = {
  environment: string;
  internalWebhookSecret: string;
  openAiApiKey: string;
  hubspotAccessToken: string;
  hubspotBaseUrl: string;
  hubspotDefaultOwnerId: string;
  telegramBotToken: string;
  workerTimeoutMs: number;
  supabaseUrl: string;
  supabaseServiceRoleKey: string;
};

type LeadMeta = {
  telegramUserId: string;
  username: string;
  telegramChatId: string;
  messageId: string;
  telegramFileId: string | null;
  extractedEntities: Record<string, unknown> | null;
  attachmentUrl: string | null;
  retryCount: number | null;
};

type DatabaseWebhookPayload = {
  type: "WAKE_UP";
  table: string;
  timestamp: string;
};

function getConfig(): AppConfig {
  const environment = Deno.env.get("ENVIRONMENT") ?? "development";
  const internalWebhookSecret = Deno.env.get("INTERNAL_WEBHOOK_SECRET") ?? "";
  const openAiApiKey = Deno.env.get("OPENAI_API_KEY") ?? "";
  const hubspotAccessToken = Deno.env.get("HUBSPOT_ACCESS_TOKEN") ?? "";
  const hubspotDefaultOwnerId = Deno.env.get("HUBSPOT_DEFAULT_OWNER_ID") ?? "";
  const telegramBotToken = Deno.env.get("TELEGRAM_BOT_TOKEN") ?? "";
  const workerTimeoutMs = Number(Deno.env.get("WORKER_TIMEOUT_MS")) || 25000;
  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const supabaseServiceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  const hubspotBaseUrl = Deno.env.get("HUBSPOT_API_BASE_URL") ?? "https://api.hubapi.com/crm/objects/2026-03";

  return {
    environment,
    internalWebhookSecret,
    openAiApiKey,
    hubspotAccessToken,
    hubspotBaseUrl: hubspotBaseUrl,
    hubspotDefaultOwnerId: hubspotDefaultOwnerId,
    telegramBotToken,
    workerTimeoutMs,
    supabaseUrl,
    supabaseServiceRoleKey,
  };
}

export type LeadSyncState = "synced" | "ignored";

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
  supabaseAdmin: SupabaseClient<Database>,
  rowId: string,
  rawMessage: string,
  meta: LeadMeta,
  config: AppConfig,
): Promise<void> {
  try {
    logger({ level: "info", service: "TelegramTriage_Worker", message: `Starting enrichment for row ${rowId}.` });

    let extraction: LeadExtraction;
    
    const cached = meta.extractedEntities as Record<string, any> | null;
    if (cached && cached.schema_version === "2.0") {
      logger({ level: "info", service: "TelegramTriage_Worker", message: `Utilizing cached extraction (v2.0) for row ${rowId}.` });
      extraction = cached as unknown as LeadExtraction;
    } else {
      try {
        extraction = await extractLeadQualification({
          apiKey: config.openAiApiKey, 
          rawMessage: rawMessage,
        });
      } catch (error: unknown) {
        const syncError = error instanceof Error ? error.message : "Unknown OpenAI Error";
        
        let newSyncStatus = "failed";
        if (syncError.startsWith("IGNORE_LEAD:")) {
          newSyncStatus = "ignored";
        }
        
        logger({
          level: "error",
          service: "Worker_DLQ",
          message: syncError,
          context: { username: meta.username, raw_message: rawMessage }
        });

        await supabaseAdmin
          .from("telegram_leads")
          .update({ sync_status: newSyncStatus, sync_error_log: syncError })
          .eq("id", rowId);
        return; 
      }
    }

    const intentAction = evaluateLeadSyncState(extraction);
    let finalSyncStatus: string = intentAction;
    let crmDealId: string | null = null;
    let syncError: string | null = null;
    let attachmentUrl: string | undefined = meta.attachmentUrl ?? undefined;

    if (intentAction === "synced" && meta.telegramFileId && !attachmentUrl) {
      if (!config.telegramBotToken) {
        logger({ level: "warn", service: "TelegramTriage_Worker", message: `Skipping attachment ${meta.telegramFileId} because TELEGRAM_BOT_TOKEN is missing from the environment.` });
      } else {
        try {
          logger({ level: "info", service: "TelegramTriage_Worker", message: `Processing attachment ${meta.telegramFileId}` });
          const getFileRes = await fetch(`https://api.telegram.org/bot${config.telegramBotToken}/getFile?file_id=${meta.telegramFileId}`);
          const getFileData = await getFileRes.json();

          if (getFileData.ok && getFileData.result.file_path) {
            const filePath = getFileData.result.file_path;
            const downloadRes = await fetch(`https://api.telegram.org/file/bot${config.telegramBotToken}/${filePath}`);
            
            if (!downloadRes.body) {
              throw new Error("Failed to open stream from Telegram");
            }
            
            const storagePath = `${rowId}/${filePath.split('/').pop()}`;
            const { error: uploadError } = await supabaseAdmin
              .storage
              .from('lead_attachments')
              .upload(storagePath, downloadRes.body, {
                contentType: downloadRes.headers.get('content-type') || 'application/octet-stream',
                upsert: true,
                duplex: 'half'
              });

            if (uploadError) throw uploadError;

            const { data: signedUrlData, error: signedUrlError } = await supabaseAdmin
              .storage
              .from('lead_attachments')
              .createSignedUrl(storagePath, TEN_YEARS_IN_SECONDS);

            if (signedUrlError) throw signedUrlError;
            
            attachmentUrl = signedUrlData.signedUrl;

            // Rewrite the internal docker network URL to localhost for Safari testing
            if (config.environment === "development") {
              attachmentUrl = attachmentUrl.replace("http://kong:8000", "http://127.0.0.1:54321");
            }
          }
        } catch (err) {
           logger({ level: "warn", service: "TelegramTriage_Worker", message: `Failed to process attachment: ${err}` });
        }
      }
    }

    if (intentAction === "synced") {
      try {
        const syncResult = await syncLeadToHubSpot({
          accessToken: config.hubspotAccessToken,
          baseUrl: config.hubspotBaseUrl,
          telegramUserId: meta.telegramUserId,
          username: meta.username,
          telegramChatId: meta.telegramChatId,
          messageId: meta.messageId,
          hubspotDefaultOwnerId: config.hubspotDefaultOwnerId,
          extraction,
          attachmentUrl,
        });
        crmDealId = syncResult.crmDealId;
        finalSyncStatus = "synced";
      } catch (error: unknown) {
        finalSyncStatus = "failed";
        syncError = error instanceof Error ? error.message : "Unknown HubSpot Sync Error";
        logger({ level: "error", service: "Worker_DLQ", message: `HubSpot sync failed: ${syncError}` });
      }
    }

    const { error: updateError } = await supabaseAdmin
      .from("telegram_leads")
      .update({
        intent: extraction.triage_category,
        urgency: extraction.urgency,
        extracted_entities: { schema_version: "2.0", ...extraction } as unknown as TablesUpdate<"telegram_leads">["extracted_entities"],
        sync_status: finalSyncStatus,
        crm_deal_id: crmDealId,
        attachment_url: attachmentUrl,
        sync_error_log: syncError,
      })
      .eq("id", rowId);

    if (updateError) throw updateError;

    logger({ level: "info", service: "TelegramTriage_Worker", message: `Completed row ${rowId} with status ${finalSyncStatus}.` });
  } catch (err: unknown) {
    const errorInstance = err instanceof Error ? err : new Error("Unknown background worker error");
    logger({ level: "error", service: "TelegramTriage_Worker", message: `Critical Failure: ${errorInstance.message}` });
  }
}

export default {
  async fetch(req: Request) {
    const config = getConfig();

    if (!config.internalWebhookSecret) {
      logger({ level: "error", service: "Worker_Config", message: "Missing INTERNAL_WEBHOOK_SECRET environment variable." });
      return new Response(JSON.stringify({ error: "Internal Server Error" }), { status: 500 });
    }

    const internalSecret = req.headers.get("x-internal-webhook-secret");
    if (!internalSecret || internalSecret !== config.internalWebhookSecret) {
      logger({ level: "warn", service: "Worker_Auth", message: "Unauthorized database webhook rejected." });
      return new Response(JSON.stringify({ error: "Access Denied" }), { status: 401 });
    }

    let payload: DatabaseWebhookPayload;

    try {
      payload = await req.json();
    } catch (_err: unknown) {
      logger({ level: "error", service: "Worker_Request", message: "Failed to parse database webhook payload." });
      return new Response(JSON.stringify({ error: "Malformed payload" }), { status: 400 });
    }

    if (payload.type !== "WAKE_UP") {
      return new Response(JSON.stringify({ message: "Ignored non-wakeup event" }), { status: 200 });
    }

    if (!config.supabaseUrl || !config.supabaseServiceRoleKey) {
      logger({ level: "error", service: "Worker_Config", message: "Missing Supabase environment variables." });
      return new Response(JSON.stringify({ error: "Internal Server Error" }), { status: 500 });
    }
    const supabaseAdmin = getSupabaseAdmin(config.supabaseUrl, config.supabaseServiceRoleKey);

    try {
      EdgeRuntime.waitUntil(
        (async () => {
          try {
            const { data: leads, error: claimError } = await supabaseAdmin
              .rpc('claim_pending_leads', { batch_size: MAX_BATCH_SIZE });

            if (claimError) throw claimError;

            if (!leads || leads.length === 0) {
              logger({ level: "info", service: "Worker_Lifecycle", message: "Wake-up ping received, but queue is empty. Terminating." });
              return;
            }

            logger({ level: "info", service: "Worker_Lifecycle", message: `Claimed ${leads.length} leads. Beginning batch processing.` });

            await Promise.allSettled(
              leads.map(async (lead) => {
                try {
                  await withTimeout(
                    processAndEnrichLead(
                      supabaseAdmin,
                      lead.id,
                      lead.raw_message,
                      { 
                        telegramUserId: lead.telegram_user_id, 
                        username: lead.username ?? `unknown_user_${lead.telegram_user_id}`,
                        telegramChatId: lead.telegram_chat_id,
                        messageId: lead.message_id,
                        telegramFileId: lead.telegram_file_id,
                        extractedEntities: lead.extracted_entities as Record<string, unknown> | null,
                        attachmentUrl: lead.attachment_url,
                        retryCount: lead.retry_count
                      },
                      config,
                    ),
                    config.workerTimeoutMs
                  );
                } catch (err: unknown) {
                  const isTimeout = err instanceof Error && err.message === DB_TIMEOUT_ERROR;
                  const errMessage = err instanceof Error ? err.message : String(err);
                  const syncError = isTimeout 
                    ? "Worker execution timed out to prevent hard termination." 
                    : `Worker pipeline crashed unexpectedly: ${errMessage}`;
                  
                  logger({ level: "error", service: "Worker_Lifecycle", message: `Row ${lead.id} failed: ${syncError}`, context: { rowId: lead.id } });
                  
                  await supabaseAdmin
                    .from("telegram_leads")
                    .update({ 
                      sync_status: "failed", 
                      sync_error_log: syncError,
                      retry_count: (lead.retry_count || 0) + 1
                    })
                    .eq("id", lead.id);
                }
              })
            );
          } catch (criticalError) {
            logger({ level: "error", service: "Worker_Lifecycle", message: "Batch orchestration failed:", context: { error: criticalError } });
          }
        })()
      );

      return new Response(JSON.stringify({ success: true }), { status: 200 });
    } catch (_err: unknown) {
      logger({ level: "error", service: "Worker_Execution", message: "Failed to initialize background task." });
      return new Response(
        JSON.stringify({ success: false, error: "Internal initialization error" }),
        { status: 500 },
      );
    }
  },
};