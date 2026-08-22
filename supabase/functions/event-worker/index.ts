import "@supabase/functions-js/edge-runtime.d.ts";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database, Tables } from "../_shared/database.types.ts";
import {
  DB_TIMEOUT_ERROR,
  getSupabaseAdmin,
  logger,
  timingSafeEqual,
  withTimeout,
} from "../_shared/utils.ts";
import { CONFIG } from "../_shared/config.ts";

import { TelegramAdapter } from "../_shared/adapters/implementations/telegram.ts";
import {
  isLeadExtraction,
  type LeadExtraction,
  OpenAIAdapter,
} from "../_shared/adapters/implementations/openai.ts";
import { HubSpotAdapter } from "../_shared/adapters/implementations/hubspot.ts";
import type {
  CognitiveAdapter,
  DestinationAdapter,
  NormalizedEvent,
  SourceAdapter,
} from "../_shared/adapters/types.ts";

/**
 * Attachment links pasted into CRM records expire after one year. The
 * attachment's job is to support triage and the sales/support cycle that
 * follows — measured in weeks, not decades. A bounded lifetime caps the
 * exposure of what is effectively an unrevocable public link, and lines up
 * with storage retention (see docs/costs.md).
 */
const SIGNED_URL_TTL_SECONDS = 31536000; // 1 year

/**
 * Version tag for the cached LLM extraction payload stored in
 * `extracted_entities`. The worker only reuses a cached extraction whose tag
 * matches this constant; any mismatch triggers a fresh extraction. Bump this
 * whenever the LeadExtraction shape changes so stale caches are invalidated.
 */
const EXTRACTION_SCHEMA_VERSION = "1.0";

type AppConfig = {
  environment: string;
  internalWebhookSecret: string;
  workerTimeoutMs: number;
  drainBudgetMs: number;
  supabaseUrl: string;
  supabaseServiceRoleKey: string;
  telegramBotWebhookSecret: string;
  telegramBotToken: string;
  openAiApiKey: string;
  hubspotAccessToken: string;
  hubspotDefaultOwnerId: string;
  hubspotBaseUrl: string;
};

type EventMeta = {
  extractedEntities: Record<string, unknown> | null;
  attachmentUrl: string | null;
};

function getConfig(): AppConfig {
  return {
    environment: Deno.env.get("ENVIRONMENT") ?? "development",
    internalWebhookSecret: Deno.env.get("INTERNAL_WEBHOOK_SECRET") ?? "",
    workerTimeoutMs: CONFIG.WORKER_TIMEOUT_MS,
    drainBudgetMs: CONFIG.DRAIN_BUDGET_MS,
    supabaseUrl: Deno.env.get("SUPABASE_URL") ?? "",
    supabaseServiceRoleKey: Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
    telegramBotWebhookSecret: Deno.env.get("TELEGRAM_BOT_WEBHOOK_SECRET") ?? "",
    telegramBotToken: Deno.env.get("TELEGRAM_BOT_TOKEN") ?? "",
    openAiApiKey: Deno.env.get("OPENAI_API_KEY") ?? "",
    hubspotAccessToken: Deno.env.get("HUBSPOT_ACCESS_TOKEN") ?? "",
    hubspotDefaultOwnerId: Deno.env.get("HUBSPOT_DEFAULT_OWNER_ID") ?? "",
    hubspotBaseUrl: Deno.env.get("HUBSPOT_API_BASE_URL") ??
      "https://api.hubapi.com/crm/objects/2026-03",
  };
}

/**
 * Terminal outcomes the worker can assign from an extraction alone:
 * - "ignored": discarded (spam or low-confidence extraction).
 * - "no_action": processed successfully, but the category intentionally
 *   produces no destination record (general inquiries).
 * - "synced": a destination record will be created (deal/ticket).
 */
type EventSyncState = "synced" | "ignored" | "no_action";

function evaluateEventSyncState(
  extraction: LeadExtraction,
): EventSyncState {
  if (
    extraction.triage_category === "spam_or_noise" ||
    extraction.confidence_score < 0.5
  ) {
    return "ignored";
  }
  if (extraction.triage_category === "general_inquiry") {
    return "no_action";
  }
  return "synced";
}

async function processMedia(
  supabaseAdmin: SupabaseClient<Database>,
  source: SourceAdapter,
  mediaRef: string,
  rowId: string,
  environment: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const stream = await source.fetchMediaStream(mediaRef, signal);
  if (!stream) return null;

  // mediaRef is source-controlled input; sanitize it so a hostile value
  // (e.g. containing `../`) cannot address a key outside this row's prefix
  // in the upsert-enabled bucket.
  const storagePath = `${rowId}/${mediaRef.replace(/[^A-Za-z0-9_.-]/g, "_")}`;
  if (signal?.aborted) return null;
  const { error: uploadError } = await supabaseAdmin
    .storage
    .from("event_attachments")
    .upload(storagePath, stream, {
      contentType: "application/octet-stream",
      upsert: true,
      duplex: "half",
    });

  if (uploadError) throw uploadError;
  if (signal?.aborted) return null;

  const { data: signedUrlData, error: signedUrlError } = await supabaseAdmin
    .storage
    .from("event_attachments")
    .createSignedUrl(storagePath, SIGNED_URL_TTL_SECONDS);

  if (signedUrlError) throw signedUrlError;

  let attachmentUrl = signedUrlData.signedUrl;
  if (environment === "development") {
    attachmentUrl = attachmentUrl.replace(
      "http://kong:8000",
      "http://127.0.0.1:54321",
    );
  }

  return attachmentUrl;
}

async function processAndEnrichEvent(
  supabaseAdmin: SupabaseClient<Database>,
  rowId: string,
  event: NormalizedEvent,
  meta: EventMeta,
  config: AppConfig,
  source: SourceAdapter,
  cognitive: CognitiveAdapter<LeadExtraction>,
  destination: DestinationAdapter<LeadExtraction>,
  signal: AbortSignal,
): Promise<void> {
  try {
    logger({
      level: "info",
      service: "Event_Worker",
      message: `Starting enrichment for row ${rowId}.`,
    });

    // A media-only message -- a photo or voice note posted with no caption --
    // is a real event whose attachment is worth keeping, but it has no words
    // for the cognitive layer to read. Extraction here would spend a request to
    // be told there was nothing to extract, then score the result as noise. So
    // transfer the media, record it on the row, and finish without an
    // extraction or a destination record.
    if (!event.raw_payload.trim()) {
      let attachmentUrl: string | null = meta.attachmentUrl;
      if (event.source_media_ref && !attachmentUrl) {
        attachmentUrl = await processMedia(
          supabaseAdmin,
          source,
          event.source_media_ref,
          rowId,
          config.environment,
          signal,
        );
      }
      if (signal.aborted) return;

      const { error: mediaOnlyError } = await supabaseAdmin
        .from("inbox_events")
        .update({ sync_status: "no_action", attachment_url: attachmentUrl })
        .eq("id", rowId)
        .eq("sync_status", "processing");

      if (mediaOnlyError) {
        throw new Error(
          `Media-only update failed: ${
            mediaOnlyError.message ?? JSON.stringify(mediaOnlyError)
          }`,
        );
      }

      logger({
        level: "info",
        service: "Event_Worker",
        message:
          `Completed row ${rowId} with status no_action (media only, no extraction).`,
      });
      return;
    }

    let extraction: LeadExtraction;

    // A matching schema_version alone is not proof of shape: the column is
    // writable JSONB, so validate before letting a cached copy drive CRM
    // writes. A failed check is treated as a cache miss, not an error.
    const cached = meta.extractedEntities;
    if (
      cached && cached.schema_version === EXTRACTION_SCHEMA_VERSION &&
      isLeadExtraction(cached)
    ) {
      logger({
        level: "info",
        service: "Event_Worker",
        message:
          `Utilizing cached extraction (v${EXTRACTION_SCHEMA_VERSION}) for row ${rowId}.`,
      });
      extraction = cached;
    } else {
      try {
        extraction = await cognitive.extract(event.raw_payload, signal);
      } catch (error: unknown) {
        // A timed-out attempt must not write: the batch handler already
        // marked this row failed, and a late write from this abandoned
        // continuation would clobber that state (or a later attempt's).
        if (signal.aborted) throw error;

        const syncError = error instanceof Error
          ? error.message
          : "Unknown Cognitive Error";
        let newSyncStatus = "failed";
        if (syncError.startsWith("IGNORE_EVENT:")) {
          newSyncStatus = "ignored";
        }

        logger({
          level: "error",
          service: "Worker_DLQ",
          message: syncError,
          context: { actor: event.source_actor_id },
        });

        // supabase-js reports write failures in-band, so an unchecked call
        // here would lose the row state and the reason together: the row stays
        // 'processing' and only the pg_cron stale sweep notices, minutes later,
        // with nothing in the logs to explain it. The sweep is still the
        // recovery mechanism -- this just makes sure the trail survives.
        // Compare-and-set on 'processing': if the execution budget expired and
        // the batch handler already flipped this row to a terminal state, this
        // abandoned attempt must not overwrite it. The predicate matches zero
        // rows in that case, so the write no-ops instead of clobbering.
        const { error: dlqWriteError } = await supabaseAdmin
          .from("inbox_events")
          .update({ sync_status: newSyncStatus, sync_error_log: syncError })
          .eq("id", rowId)
          .eq("sync_status", "processing");

        if (dlqWriteError) {
          logger({
            level: "error",
            service: "Worker_DLQ",
            message:
              `Failed to record terminal state for row ${rowId}; it stays 'processing' until the recovery sweep reclaims it.`,
            context: {
              rowId,
              attemptedStatus: newSyncStatus,
              attemptedError: syncError,
              writeError: dlqWriteError,
            },
          });
        }
        return;
      }
    }

    const intentAction = evaluateEventSyncState(extraction);
    let finalSyncStatus: string = intentAction;
    let destinationRecordId: string | null = null;
    let syncError: string | null = null;
    let attachmentUrl: string | undefined = meta.attachmentUrl ?? undefined;

    if (intentAction === "synced" && event.source_media_ref && !attachmentUrl) {
      try {
        const processedUrl = await processMedia(
          supabaseAdmin,
          source,
          event.source_media_ref,
          rowId,
          config.environment,
          signal,
        );
        if (processedUrl) {
          attachmentUrl = processedUrl;
        }
      } catch (error: unknown) {
        if (signal.aborted) throw error;
        // A media failure must not strand the row in 'processing': mark it
        // failed via the normal final update below, which also caches the
        // extraction (EXTRACTION_SCHEMA_VERSION) so the bounded retry redoes
        // only the media transfer, not the paid LLM call.
        finalSyncStatus = "failed";
        syncError = error instanceof Error
          ? `Media processing failed: ${error.message}`
          : "Media processing failed: Unknown error";
        logger({
          level: "error",
          service: "Worker_DLQ",
          message: syncError,
          context: { rowId, mediaRef: event.source_media_ref },
        });
      }
    }

    if (intentAction === "synced" && finalSyncStatus !== "failed") {
      try {
        const syncResult = await destination.sync(
          event,
          extraction,
          attachmentUrl,
          signal,
        );
        destinationRecordId = syncResult;
        finalSyncStatus = "synced";
      } catch (error: unknown) {
        if (signal.aborted) throw error;
        finalSyncStatus = "failed";
        syncError = error instanceof Error
          ? error.message
          : "Unknown Destination Sync Error";
        logger({
          level: "error",
          service: "Worker_DLQ",
          message: `Destination sync failed: ${syncError}`,
        });
      }
    }

    // Final write gate: if the execution budget expired while this
    // continuation was still running, the batch handler owns the row's state
    // now — writing here would overwrite it after the fact. The `signal.aborted`
    // check catches the common case, but there is a window between the check and
    // the write landing; the `sync_status = 'processing'` predicate below closes
    // it deterministically — a row already moved to a terminal state no longer
    // matches, so this write cannot clobber it.
    if (signal.aborted) return;

    const { error: updateError } = await supabaseAdmin
      .from("inbox_events")
      .update({
        intent: extraction.triage_category,
        urgency: extraction.urgency,
        extracted_entities: {
          schema_version: EXTRACTION_SCHEMA_VERSION,
          ...extraction,
        },
        sync_status: finalSyncStatus,
        destination_record_id: destinationRecordId,
        attachment_url: attachmentUrl,
        sync_error_log: syncError,
      })
      .eq("id", rowId)
      .eq("sync_status", "processing");

    // PostgREST reports errors as plain objects, not Error instances, so
    // throwing it raw would collapse to "Unknown background worker error"
    // downstream and lose the actual Postgres message.
    if (updateError) {
      throw new Error(
        `Final update failed: ${
          updateError.message ?? JSON.stringify(updateError)
        }`,
      );
    }

    logger({
      level: "info",
      service: "Event_Worker",
      message: `Completed row ${rowId} with status ${finalSyncStatus}.`,
    });
  } catch (err: unknown) {
    // Cancelled attempts propagate silently; the batch handler already
    // logged the timeout and recorded the failure on the row.
    if (signal.aborted) throw err;

    const errorInstance = err instanceof Error
      ? err
      : new Error("Unknown background worker error");
    logger({
      level: "error",
      service: "Event_Worker",
      message: `Critical Failure: ${errorInstance.message}`,
    });
    // Propagate instead of swallowing: the per-event handler in the batch
    // loop records the failure on the row. Swallowing here left rows stuck
    // in 'processing' with only a log line to show for it.
    throw errorInstance;
  }
}

/**
 * Processes one claimed batch concurrently and returns how many rows it
 * handled. Extracted from the fetch handler so the drain loop around it stays
 * readable; the body is unchanged.
 *
 * Every row catches its own failures, so this resolves even when individual
 * rows fail. It throws only if the claim itself could not be issued.
 */
async function processClaimedBatch(
  supabaseAdmin: SupabaseClient<Database>,
  events: Tables<"inbox_events">[],
  config: AppConfig,
  source: SourceAdapter,
  cognitive: CognitiveAdapter<LeadExtraction>,
  destination: DestinationAdapter<LeadExtraction>,
): Promise<void> {
  const settled = await Promise.allSettled(
    events.map(async (dbEvent: Tables<"inbox_events">) => {
      const event: NormalizedEvent = {
        source_actor_id: dbEvent.source_actor_id,
        source_channel_id: dbEvent.source_channel_id,
        source_message_id: dbEvent.source_message_id,
        source_actor_name: dbEvent.source_actor_name ??
          `unknown_user_${dbEvent.source_actor_id}`,
        raw_payload: dbEvent.raw_payload,
        source_media_ref: dbEvent.source_media_ref,
      };

      // The Json column can legitimately hold a string, array, or
      // scalar; only a plain object is a candidate cache entry.
      const rawEntities = dbEvent.extracted_entities;
      const meta: EventMeta = {
        extractedEntities:
          typeof rawEntities === "object" && rawEntities !== null &&
            !Array.isArray(rawEntities)
            ? rawEntities as Record<string, unknown>
            : null,
        attachmentUrl: dbEvent.attachment_url,
      };

      // The controller lets the timeout actually cancel in-flight
      // network calls instead of merely abandoning them: a warm
      // isolate keeps abandoned promises alive, and they would
      // otherwise complete side effects (HubSpot creates, row
      // updates) for a row already marked failed.
      const abortController = new AbortController();

      try {
        await withTimeout(
          processAndEnrichEvent(
            supabaseAdmin,
            dbEvent.id,
            event,
            meta,
            config,
            source,
            cognitive,
            destination,
            abortController.signal,
          ),
          config.workerTimeoutMs,
          abortController,
        );
      } catch (err: unknown) {
        const isTimeout = err instanceof Error &&
          err.message === DB_TIMEOUT_ERROR;
        const errMessage = err instanceof Error ? err.message : String(err);
        const syncError = isTimeout
          ? "Worker execution timed out to prevent hard termination."
          : `Worker pipeline crashed unexpectedly: ${errMessage}`;

        logger({
          level: "error",
          service: "Worker_Lifecycle",
          message: `Row ${dbEvent.id} failed: ${syncError}`,
        });

        // Attempt accounting happens in claim_pending_events (the
        // claim already incremented retry_count for this attempt);
        // incrementing here as well would double-count.
        //
        // This is the last-resort write: every other failure path
        // funnels here. supabase-js reports errors in-band, so
        // leaving it unchecked made this the one path in the system
        // that could fail without a trace -- the row would sit in
        // 'processing' until the stale sweep reclaimed it, with only
        // the line above to suggest anything had happened.
        // Compare-and-set on 'processing', matching the continuation's
        // own writes: whichever path moves the row out of 'processing'
        // first wins, and neither can clobber the other's terminal
        // state. In the timeout race this bars a just-completed
        // continuation write from being overwritten with 'failed'.
        const { error: failureWriteError } = await supabaseAdmin
          .from("inbox_events")
          .update({
            sync_status: "failed",
            sync_error_log: syncError,
          })
          .eq("id", dbEvent.id)
          .eq("sync_status", "processing");

        if (failureWriteError) {
          logger({
            level: "error",
            service: "Worker_Lifecycle",
            message:
              `Failed to record failure for row ${dbEvent.id}; it stays 'processing' until the recovery sweep reclaims it.`,
            context: {
              rowId: dbEvent.id,
              attemptedError: syncError,
              writeError: failureWriteError,
            },
          });
        }
      }
    }),
  );
  // Each callback catches its own failures, but the failure write
  // inside that catch can itself reject — and that rejection would
  // otherwise vanish without a log line.
  for (const [i, result] of settled.entries()) {
    if (result.status === "rejected") {
      logger({
        level: "error",
        service: "Worker_Lifecycle",
        message: `Event handler for row ${
          events[i].id
        } rejected outside its own error handling.`,
        context: { reason: String(result.reason) },
      });
    }
  }
}

export default {
  async fetch(req: Request) {
    if (req.method !== "POST") {
      return new Response(null, { status: 405 });
    }

    const config = getConfig();

    if (!config.internalWebhookSecret) {
      return new Response(JSON.stringify({ error: "Internal Server Error" }), {
        status: 500,
      });
    }

    const internalSecret = req.headers.get("x-internal-webhook-secret");
    if (
      !internalSecret ||
      !timingSafeEqual(internalSecret, config.internalWebhookSecret)
    ) {
      return new Response(JSON.stringify({ error: "Access Denied" }), {
        status: 401,
      });
    }

    let payload: unknown;
    try {
      payload = await req.json();
    } catch (_err) {
      return new Response(JSON.stringify({ error: "Malformed payload" }), {
        status: 400,
      });
    }

    if (
      typeof payload !== "object" || payload === null ||
      (payload as Record<string, unknown>).type !== "WAKE_UP"
    ) {
      return new Response(
        JSON.stringify({ message: "Ignored non-wakeup event" }),
        { status: 200 },
      );
    }

    // Fail loudly on a misconfigured deploy: an empty adapter credential
    // would otherwise surface as per-row vendor 401s, silently burning each
    // row's bounded retry budget instead of stopping the batch up front.
    // TELEGRAM_BOT_TOKEN is deliberately absent: without it the worker still
    // syncs events, just without attachments (see fetchMediaStream).
    const missingVars = (
      [
        ["SUPABASE_URL", config.supabaseUrl],
        ["SUPABASE_SERVICE_ROLE_KEY", config.supabaseServiceRoleKey],
        ["OPENAI_API_KEY", config.openAiApiKey],
        ["HUBSPOT_ACCESS_TOKEN", config.hubspotAccessToken],
        ["HUBSPOT_DEFAULT_OWNER_ID", config.hubspotDefaultOwnerId],
      ] as const
    ).filter(([, value]) => !value).map(([name]) => name);
    if (missingVars.length > 0) {
      logger({
        level: "error",
        service: "Worker_Lifecycle",
        message: "Refusing to process batch: missing environment variables.",
        context: { missingVars },
      });
      return new Response(JSON.stringify({ error: "Internal Server Error" }), {
        status: 500,
      });
    }
    const supabaseAdmin = getSupabaseAdmin(
      config.supabaseUrl,
      config.supabaseServiceRoleKey,
    );

    // Static Dependency Injection
    const sourceAdapter = new TelegramAdapter(
      config.telegramBotWebhookSecret,
      config.telegramBotToken,
    );
    const cognitiveAdapter = new OpenAIAdapter(config.openAiApiKey);
    const destinationAdapter = new HubSpotAdapter(
      config.hubspotAccessToken,
      config.hubspotDefaultOwnerId,
      config.hubspotBaseUrl,
    );

    try {
      EdgeRuntime.waitUntil(
        (async () => {
          try {
            // One wake-up drains as much of the queue as its budget allows.
            // The ping carries no row ids and the sweeper sends exactly one
            // per run, so with a single claim per invocation the recovery rate
            // was set by the cron interval rather than by how fast the worker
            // could work: a backlog cleared at ~5 rows per 5-minute sweep no
            // matter how idle the worker was.
            const drainDeadline = Date.now() + config.drainBudgetMs;
            let batches = 0;
            let claimed = 0;

            // A budget too small to fit a single row would otherwise fail the
            // check below before the first claim, and the worker would answer
            // every wake-up by doing nothing at all -- rows piling up in
            // 'pending' while the sweep re-pings a worker that has silently
            // opted out. That is reachable by raising WORKER_TIMEOUT_MS past
            // the drain default without touching WORKER_DRAIN_BUDGET_MS, so it
            // is a misconfiguration an upgrade can walk into. Say so.
            if (config.drainBudgetMs < config.workerTimeoutMs) {
              logger({
                level: "warn",
                service: "Worker_Lifecycle",
                message:
                  "WORKER_DRAIN_BUDGET_MS is below WORKER_TIMEOUT_MS; draining one batch per wake-up only. Raise the drain budget to clear backlogs in a single isolate.",
                context: {
                  drainBudgetMs: config.drainBudgetMs,
                  workerTimeoutMs: config.workerTimeoutMs,
                },
              });
            }

            do {
              // Only start another batch if a full-budget row still fits. This
              // keeps WORKER_TIMEOUT_MS meaning exactly what it meant before --
              // a per-row budget -- rather than silently becoming a share of a
              // batch budget.
              //
              // Guarded on `batches > 0` so the first batch always runs. The
              // floor matters: one batch per wake-up is precisely the old
              // behavior, so however the budget is set, this change can only
              // add draining and never subtract it.
              if (
                batches > 0 &&
                Date.now() + config.workerTimeoutMs > drainDeadline
              ) {
                logger({
                  level: "info",
                  service: "Worker_Lifecycle",
                  message:
                    "Drain budget exhausted; the recovery sweep will re-ping for the remainder.",
                  context: { batches },
                });
                break;
              }

              const { data: events, error: claimError } = await supabaseAdmin
                .rpc("claim_pending_events", {
                  batch_size: CONFIG.MAX_BATCH_SIZE,
                });

              if (claimError) throw claimError;

              if (!events || events.length === 0) break;
              claimed = events.length;
              batches++;

              logger({
                level: "info",
                service: "Worker_Lifecycle",
                message:
                  `Claimed ${claimed} events. Beginning batch processing.`,
                context: { batch: batches },
              });

              await processClaimedBatch(
                supabaseAdmin,
                events,
                config,
                sourceAdapter,
                cognitiveAdapter,
                destinationAdapter,
              );
              // A partial batch means the queue is drained; only a full one
              // implies there may be more waiting. This makes the loop
              // self-limiting -- it cannot spin on an empty queue.
            } while (claimed === CONFIG.MAX_BATCH_SIZE);
          } catch (criticalError) {
            logger({
              level: "error",
              service: "Worker_Lifecycle",
              message: "Batch orchestration failed:",
              context: { error: criticalError },
            });
          }
        })(),
      );

      return new Response(JSON.stringify({ success: true }), { status: 200 });
    } catch (_err) {
      return new Response(
        JSON.stringify({
          success: false,
          error: "Internal initialization error",
        }),
        { status: 500 },
      );
    }
  },
};
