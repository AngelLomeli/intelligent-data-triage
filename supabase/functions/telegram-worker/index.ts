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
import { DB_TIMEOUT_ERROR, withTimeout } from "$shared/utils.ts";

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
  internalWebhookSecret: string;
  openAiApiKey: string;
  hubspotAccessToken: string;
  hubspotBaseUrl: string;
  hubspotDefaultOwnerId: string;
  telegramBotToken: string;
  workerTimeoutMs: number;
};

type LeadMeta = {
  telegramUserId: string;
  username: string;
  telegramChatId: string;
  messageId: string;
  telegramFileId: string | null;
  extractedEntities: Record<string, unknown> | null;
  attachmentUrl: string | null;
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

  return {
    environment,
    internalWebhookSecret,
    openAiApiKey,
    hubspotAccessToken,
    hubspotBaseUrl: "https://api.hubapi.com/crm/objects/2026-03",
    hubspotDefaultOwnerId: hubspotDefaultOwnerId,
    telegramBotToken,
    workerTimeoutMs,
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
    console.log(`[Info] [TelegramTriage_Worker] Starting enrichment for row ${rowId}.`);

    let extraction: LeadExtraction;
    
    if (meta.extractedEntities && Object.keys(meta.extractedEntities).length > 0) {
      console.log(`[Info] [TelegramTriage_Worker] Utilizing cached extraction for row ${rowId}.`);
      extraction = meta.extractedEntities as unknown as LeadExtraction;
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
        
        console.error(JSON.stringify({
          level: "error",
          service: "Worker_DLQ",
          username: meta.username,
          error: syncError,
          raw_message: rawMessage
        }));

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
        console.warn(`[Warn] [TelegramTriage_Worker] Skipping attachment ${meta.telegramFileId} because TELEGRAM_BOT_TOKEN is missing from the environment.`);
      } else {
        try {
          console.log(`[Info] [TelegramTriage_Worker] Processing attachment ${meta.telegramFileId}`);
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
              .createSignedUrl(storagePath, 315360000); // 10 years expiration

            if (signedUrlError) throw signedUrlError;
            
            attachmentUrl = signedUrlData.signedUrl;

            // Rewrite the internal docker network URL to localhost for Safari testing
            if (config.environment === "development") {
              attachmentUrl = attachmentUrl.replace("http://kong:8000", "http://127.0.0.1:54321");
            }
          }
        } catch (err) {
           console.warn(`[Warn] [TelegramTriage_Worker] Failed to process attachment: ${err}`);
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
        console.error(`[Error] [Worker_DLQ] HubSpot sync failed: ${syncError}`);
      }
    }

    const { error: updateError } = await supabaseAdmin
      .from("telegram_leads")
      .update({
        intent: extraction.triage_category,
        urgency: extraction.urgency,
        extracted_entities: extraction as unknown as TablesUpdate<"telegram_leads">["extracted_entities"],
        sync_status: finalSyncStatus,
        crm_deal_id: crmDealId,
        attachment_url: attachmentUrl,
        sync_error_log: syncError,
      })
      .eq("id", rowId);

    if (updateError) throw updateError;

    console.log(`[Info] [TelegramTriage_Worker] Completed row ${rowId} with status ${finalSyncStatus}.`);
  } catch (err: unknown) {
    const errorInstance = err instanceof Error ? err : new Error("Unknown background worker error");
    console.error(`[Error] [TelegramTriage_Worker] Critical Failure: ${errorInstance.message}`);
  }
}

export default {
  async fetch(req: Request) {
    const config = getConfig();

    if (!config.internalWebhookSecret) {
      console.error(`[Error] [Worker_Config] Missing INTERNAL_WEBHOOK_SECRET environment variable.`);
      return new Response(JSON.stringify({ error: "Internal Server Error" }), { status: 500 });
    }

    const internalSecret = req.headers.get("x-internal-webhook-secret");
    if (!internalSecret || internalSecret !== config.internalWebhookSecret) {
      console.warn(`[Warn] [Worker_Auth] Unauthorized database webhook rejected.`);
      return new Response(JSON.stringify({ error: "Access Denied" }), { status: 401 });
    }

    let payload: DatabaseWebhookPayload;

    try {
      payload = await req.json();
    } catch (_err: unknown) {
      console.error(`[Error] [Worker_Request] Failed to parse database webhook payload.`);
      return new Response(JSON.stringify({ error: "Malformed payload" }), { status: 400 });
    }

    if (payload.type !== "WAKE_UP") {
      return new Response(JSON.stringify({ message: "Ignored non-wakeup event" }), { status: 200 });
    }

    const supabaseAdmin = getSupabaseAdmin();
    if (!supabaseAdmin) {
      console.error(`[Error] [Worker_Config] Missing Supabase environment variables.`);
      return new Response(JSON.stringify({ error: "Internal Server Error" }), { status: 500 });
    }

    try {
      EdgeRuntime.waitUntil(
        (async () => {
          try {
            const { data: leads, error: claimError } = await supabaseAdmin
              .rpc('claim_pending_leads', { batch_size: 5 });

            if (claimError) throw claimError;

            if (!leads || leads.length === 0) {
              console.log("[Info] Wake-up ping received, but queue is empty. Terminating.");
              return;
            }

            console.log(`[Info] Claimed ${leads.length} leads. Beginning batch processing.`);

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
                        attachmentUrl: lead.attachment_url
                      },
                      config,
                    ),
                    config.workerTimeoutMs
                  );
                } catch (err: unknown) {
                  const isTimeout = err instanceof Error && err.message === DB_TIMEOUT_ERROR;
                  const syncError = isTimeout 
                    ? "Worker execution timed out to prevent hard termination." 
                    : "Worker pipeline crashed unexpectedly.";
                  
                  console.error(`[Error] [Worker_Lifecycle] Row ${lead.id} failed: ${syncError}`);
                  
                  await supabaseAdmin
                    .from("telegram_leads")
                    .update({ sync_status: "failed", sync_error_log: syncError })
                    .eq("id", lead.id);
                }
              })
            );
          } catch (criticalError) {
            console.error("[Critical Error] Batch orchestration failed:", criticalError);
          }
        })()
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