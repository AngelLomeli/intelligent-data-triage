/**
 * Shared harness for the integration tier.
 *
 * Not part of the worker's module graph — nothing in `index.ts` imports this,
 * so it is absent from the edge bundle. It exists so `event-worker.test.ts` and
 * `recovery.test.ts` share one preflight guard and one environment setup rather
 * than two copies that drift.
 */
import { createClient } from "@supabase/supabase-js";
import type { Database } from "$shared/database.types.ts";

export const LOCAL_STACK_URL = "http://127.0.0.1:54321";
export const WORKER_URL = `${LOCAL_STACK_URL}/functions/v1/event-worker`;

// Captured at module load, before any test replaces globalThis.fetch.
const pristineFetch = globalThis.fetch;

/**
 * Refuse to run if a second event-worker is live on the local stack.
 *
 * These tests seed rows that fire the real `on_event_inserted` trigger, and the
 * wake-up ping carries no row IDs — any worker listening will claim the batch
 * via `claim_pending_events` and race the in-process worker under test, using
 * the real credentials in `supabase/functions/.env` (unmocked: real OpenAI
 * calls, real CRM writes). The symptom is a ~30% flake rate whose signature is
 * a row left in `processing`, which reads like a bug in SKIP LOCKED or
 * withTimeout rather than an environment problem.
 *
 * Kong's status distinguishes the states unambiguously:
 *   503 -> no edge-runtime upstream; nothing can answer the ping. Safe.
 *   401 -> a worker is served and fail-closed on the internal secret.
 *   500 -> a worker is served but has no INTERNAL_WEBHOOK_SECRET set.
 *   502 -> `supabase functions serve` is alive but its container is gone.
 *
 * Limits: a worker that boots mid-run is not caught, and if the
 * `event_worker_url` vault secret is ever set locally the database will ping
 * somewhere this probe does not look.
 */
export async function assertNoRivalWorker(): Promise<void> {
  let status: number;

  try {
    const response = await pristineFetch(WORKER_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // No secret header: this probe is rejected at auth and cannot claim rows.
      body: JSON.stringify({ type: "PREFLIGHT" }),
    });
    status = response.status;
    await response.body?.cancel();
  } catch (cause) {
    throw new Error(
      `Preflight failed: cannot reach the local stack at ${LOCAL_STACK_URL}. ` +
        `Start it with \`supabase start -x edge-runtime\` (see docs/testing.md).`,
      { cause },
    );
  }

  if (status !== 503) {
    throw new Error(
      `Refusing to run: a second event-worker answered at ${WORKER_URL} (HTTP ${status}).\n` +
        `It will claim seeded rows using your real .env credentials and race these tests.\n` +
        `Stop \`supabase functions serve\` (deno task start), then re-run.\n` +
        `CI parity: supabase start -x edge-runtime`,
    );
  }
}

export function setupWorkerEnvironment() {
  const envCache = {
    INTERNAL_WEBHOOK_SECRET: Deno.env.get("INTERNAL_WEBHOOK_SECRET"),
    SUPABASE_URL: Deno.env.get("SUPABASE_URL"),
    SUPABASE_SERVICE_ROLE_KEY: Deno.env.get("SUPABASE_SERVICE_ROLE_KEY"),
    OPENAI_API_KEY: Deno.env.get("OPENAI_API_KEY"),
    HUBSPOT_ACCESS_TOKEN: Deno.env.get("HUBSPOT_ACCESS_TOKEN"),
    HUBSPOT_DEFAULT_OWNER_ID: Deno.env.get("HUBSPOT_DEFAULT_OWNER_ID"),
    WORKER_TIMEOUT_MS: Deno.env.get("WORKER_TIMEOUT_MS"),
    WORKER_DRAIN_BUDGET_MS: Deno.env.get("WORKER_DRAIN_BUDGET_MS"),
    TELEGRAM_BOT_TOKEN: Deno.env.get("TELEGRAM_BOT_TOKEN"),
  };

  const LOCAL_DB_URL = LOCAL_STACK_URL;
  const LOCAL_SERVICE_KEY = Deno.env.get("TEST_SUPABASE_SERVICE_ROLE_KEY");

  if (!LOCAL_SERVICE_KEY) {
    throw new Error(
      "Missing TEST_SUPABASE_SERVICE_ROLE_KEY. These are integration tests that require a running local Supabase stack (`supabase start`). See docs/testing.md for setup instructions.",
    );
  }

  Deno.env.set("INTERNAL_WEBHOOK_SECRET", "secure-internal-token");
  Deno.env.set("SUPABASE_URL", LOCAL_DB_URL);
  Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", LOCAL_SERVICE_KEY);
  Deno.env.set("OPENAI_API_KEY", "mock-openai-key");
  Deno.env.set("HUBSPOT_ACCESS_TOKEN", "mock-hubspot-token");
  Deno.env.set("HUBSPOT_DEFAULT_OWNER_ID", "mock-owner-999");

  const originalFetch = globalThis.fetch;
  const testDbClient = createClient<Database>(LOCAL_DB_URL, LOCAL_SERVICE_KEY);

  return {
    testDbClient,
    originalFetch,
    teardown: () => {
      globalThis.fetch = originalFetch;
      for (const [key, value] of Object.entries(envCache)) {
        if (value) Deno.env.set(key, value);
        else Deno.env.delete(key);
      }
    },
  };
}

/**
 * Builds a Responses API payload (the surface the adapter now calls) whose
 * output_text resolves to the given extraction object.
 */
export function openAiResponsesPayload(extraction: unknown): string {
  return JSON.stringify({
    id: "resp_mock",
    object: "response",
    created_at: 0,
    status: "completed",
    model: "gpt-5.4-mini",
    error: null,
    incomplete_details: null,
    output: [
      {
        id: "msg_mock",
        type: "message",
        role: "assistant",
        status: "completed",
        content: [
          {
            type: "output_text",
            text: JSON.stringify(extraction),
            annotations: [],
          },
        ],
      },
    ],
    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
  });
}

/**
 * The worker hands its batch to `EdgeRuntime.waitUntil`, which outside the edge
 * runtime would fire the promise into the void and leave every assertion racing
 * it. The trap captures it instead so a test can await the batch it triggered.
 *
 * Exported as a `let` on purpose: ES module live bindings mean importers see
 * each reassignment, so `await activeBackgroundTask` reads the current batch
 * rather than a stale snapshot.
 */
export let activeBackgroundTask: Promise<unknown> | null = null;

if (!("EdgeRuntime" in globalThis)) {
  (globalThis as Record<string, unknown>).EdgeRuntime = {
    waitUntil: (promise: Promise<unknown>) => {
      activeBackgroundTask = promise;
    },
  };
}
