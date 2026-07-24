import { assertEquals, assertNotEquals } from "@std/assert";
import WorkerRouter from "./index.ts";
import { createClient } from "@supabase/supabase-js";
import type { Database } from "$shared/database.types.ts";

const LOCAL_STACK_URL = "http://127.0.0.1:54321";
const WORKER_URL = `${LOCAL_STACK_URL}/functions/v1/event-worker`;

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
async function assertNoRivalWorker(): Promise<void> {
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

await assertNoRivalWorker();

function setupWorkerEnvironment() {
  const envCache = {
    INTERNAL_WEBHOOK_SECRET: Deno.env.get("INTERNAL_WEBHOOK_SECRET"),
    SUPABASE_URL: Deno.env.get("SUPABASE_URL"),
    SUPABASE_SERVICE_ROLE_KEY: Deno.env.get("SUPABASE_SERVICE_ROLE_KEY"),
    OPENAI_API_KEY: Deno.env.get("OPENAI_API_KEY"),
    HUBSPOT_ACCESS_TOKEN: Deno.env.get("HUBSPOT_ACCESS_TOKEN"),
    HUBSPOT_DEFAULT_OWNER_ID: Deno.env.get("HUBSPOT_DEFAULT_OWNER_ID"),
    WORKER_TIMEOUT_MS: Deno.env.get("WORKER_TIMEOUT_MS"),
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
function openAiResponsesPayload(extraction: unknown): string {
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

// Add a variable to capture the background promise
let activeBackgroundTask: Promise<unknown> | null = null;

if (!("EdgeRuntime" in globalThis)) {
  (globalThis as Record<string, unknown>).EdgeRuntime = {
    waitUntil: (promise: Promise<unknown>) => {
      activeBackgroundTask = promise; // Trap the promise instead of firing it into the void
    },
  };
}

Deno.test("Worker Router - Rejects Unauthorized Webhook Pings", async (): Promise<void> => {
  const { teardown } = setupWorkerEnvironment();
  try {
    const request = new Request("http://localhost/event-worker", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-internal-webhook-secret": "wrong-token",
      },
      body: JSON.stringify({
        type: "WAKE_UP",
        table: "inbox_events",
        timestamp: new Date().toISOString(),
      }),
    });
    const response = await WorkerRouter.fetch(request);
    assertEquals(response.status, 401);
  } finally {
    teardown();
  }
});

Deno.test("Worker Router - Processes Lead, Hits APIs, and Updates DB", async (): Promise<void> => {
  const { testDbClient, originalFetch, teardown } = setupWorkerEnvironment();
  let testRowId: string | null = null;

  globalThis.fetch = (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : input.url;

    if (url.includes("127.0.0.1:54321") || url.includes("localhost:54321")) {
      return originalFetch(input, init);
    }

    if (url.includes("api.openai.com")) {
      const mockExtraction = {
        triage_category: "sales_lead",
        urgency: "high",
        lead_pain_point: "Needs robust automation.",
        confidence_score: 0.95,
        extracted_entities: {
          estimated_budget: 50000,
          estimated_timeline: "ASAP",
          company_name: "Test Corp",
          technical_tags: ["Supabase"],
          project_type: "cloud_architecture",
        },
      };
      return Promise.resolve(
        new Response(
          openAiResponsesPayload(mockExtraction),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        ),
      );
    }

    if (url.includes("api.hubapi.com")) {
      if (url.endsWith("/deals") && init?.body && init.method === "POST") {
        const payload = JSON.parse(init.body as string);
        const closeDateStr = payload.properties.closedate;
        const d = new Date(closeDateStr);
        const diffDays = (d.getTime() - new Date().getTime()) /
          (1000 * 3600 * 24);

        if (diffDays < 6 || diffDays > 8) {
          throw new Error(
            `[Strict Mock Violation] Expected closedate ~7 days out for high urgency, got ${diffDays}`,
          );
        }
        if (!/^\d{4}-\d{2}-\d{2}$/.test(closeDateStr)) {
          throw new Error(
            `[Strict Mock Violation] Expected closedate to be YYYY-MM-DD, got ${closeDateStr}`,
          );
        }
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({ id: "mock_deal_777" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
    }

    throw new Error(
      `[Strict Mock Violation] Unhandled network call to: ${url}`,
    );
  };

  try {
    const { data: seedData, error: seedError } = await testDbClient
      .from("inbox_events")
      .insert({
        source_actor_id: "88888",
        source_channel_id: "99999",
        source_message_id: "101",
        source_actor_name: "test_client",
        raw_payload: "We have a 50k budget for cloud architecture ASAP.",
        sync_status: "pending",
      })
      .select("id")
      .single();

    if (seedError) throw seedError;
    testRowId = seedData.id;

    const request = new Request("http://localhost/event-worker", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-internal-webhook-secret": "secure-internal-token",
      },
      body: JSON.stringify({
        type: "WAKE_UP",
        table: "inbox_events",
        timestamp: new Date().toISOString(),
      }),
    });

    const response = await WorkerRouter.fetch(request);
    assertEquals(response.status, 200);

    if (activeBackgroundTask) {
      await activeBackgroundTask;
    }
    const { data: finalRecord, error: fetchError } = await testDbClient
      .from("inbox_events")
      .select("*")
      .eq("id", testRowId)
      .single();

    if (fetchError) throw fetchError;

    assertEquals(finalRecord?.sync_status, "synced");
    assertEquals(finalRecord?.destination_record_id, "mock_deal_777");
    assertNotEquals(finalRecord?.extracted_entities, null);
  } finally {
    if (testRowId) {
      await testDbClient.from("inbox_events").delete().eq("id", testRowId);
    }
    teardown();
  }
});

Deno.test("Worker Router - Execution Timeout Tripping", async (): Promise<void> => {
  const { testDbClient, originalFetch, teardown } = setupWorkerEnvironment();
  Deno.env.set("WORKER_TIMEOUT_MS", "50"); // Fast-forward the execution timeout
  let testRowId: string | null = null;

  globalThis.fetch = (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : input.url;

    if (url.includes("127.0.0.1:54321") || url.includes("localhost:54321")) {
      return originalFetch(input, init);
    }

    // Simulate a hanging API call that takes longer than WORKER_TIMEOUT_MS
    return new Promise((r) => setTimeout(() => r(new Response()), 200));
  };

  try {
    const { data: seedData, error: seedError } = await testDbClient
      .from("inbox_events")
      .insert({
        source_actor_id: "timeout_test",
        source_channel_id: "99999",
        source_message_id: "101",
        source_actor_name: "test_client",
        raw_payload: "This will trigger a timeout.",
        sync_status: "pending",
        retry_count: 0,
      })
      .select("id")
      .single();

    if (seedError) throw seedError;
    testRowId = seedData.id;

    const request = new Request("http://localhost/event-worker", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-internal-webhook-secret": "secure-internal-token",
      },
      body: JSON.stringify({
        type: "WAKE_UP",
        table: "inbox_events",
        timestamp: new Date().toISOString(),
      }),
    });

    const response = await WorkerRouter.fetch(request);
    assertEquals(response.status, 200);

    if (activeBackgroundTask) {
      await activeBackgroundTask;
    }
    const { data: finalRecord, error: fetchError } = await testDbClient
      .from("inbox_events")
      .select("*")
      .eq("id", testRowId)
      .single();

    if (fetchError) throw fetchError;

    assertEquals(finalRecord?.sync_status, "failed");
    assertEquals(finalRecord?.sync_error_log?.includes("timed out"), true);
    assertEquals(finalRecord?.retry_count, 1);

    // Zombie-write guard: the hanging mock call resolves at 200ms, after the
    // 50ms execution timeout already marked the row failed. The abandoned
    // continuation must NOT write to the row when it finally settles —
    // before the AbortController fix it overwrote sync_error_log here.
    await new Promise((r) => setTimeout(r, 300));
    const { data: afterZombie, error: zombieFetchError } = await testDbClient
      .from("inbox_events")
      .select("sync_status, sync_error_log")
      .eq("id", testRowId)
      .single();

    if (zombieFetchError) throw zombieFetchError;
    assertEquals(afterZombie?.sync_status, "failed");
    assertEquals(afterZombie?.sync_error_log?.includes("timed out"), true);
  } finally {
    if (testRowId) {
      await testDbClient.from("inbox_events").delete().eq("id", testRowId);
    }
    teardown();
  }
});

Deno.test("Worker Router - Logs When the Failure Write Itself Fails", async (): Promise<void> => {
  const { testDbClient, originalFetch, teardown } = setupWorkerEnvironment();
  Deno.env.set("WORKER_TIMEOUT_MS", "50"); // force the batch-catch path
  let testRowId: string | null = null;

  // The failure write is the last thing standing between a crashed attempt and
  // a row stranded in 'processing'. If it fails silently, the only remaining
  // signal is the stale sweep minutes later. Capture stderr to prove the
  // reason survives the failed write.
  const capturedErrors: string[] = [];
  const originalConsoleError = console.error;
  console.error = (...args: unknown[]) => {
    capturedErrors.push(args.map(String).join(" "));
  };

  globalThis.fetch = (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : input.url;

    if (url.includes("127.0.0.1:54321") || url.includes("localhost:54321")) {
      // Reject only the row-state write; seeding, the claim RPC, reads and
      // cleanup must reach the real stack.
      if (init?.method === "PATCH" && url.includes("inbox_events")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({ message: "simulated write failure" }),
            { status: 500, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      return originalFetch(input, init);
    }

    // Hang past the 50ms budget so the execution timeout trips.
    return new Promise((r) => setTimeout(() => r(new Response()), 200));
  };

  try {
    const { data: seedData, error: seedError } = await testDbClient
      .from("inbox_events")
      .insert({
        source_actor_id: "failure_write_test",
        source_channel_id: "99999",
        source_message_id: "112",
        source_actor_name: "test_client",
        raw_payload: "The failure write will be rejected.",
        sync_status: "pending",
      })
      .select("id")
      .single();

    if (seedError) throw seedError;
    testRowId = seedData.id;

    const request = new Request("http://localhost/event-worker", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-internal-webhook-secret": "secure-internal-token",
      },
      body: JSON.stringify({
        type: "WAKE_UP",
        table: "inbox_events",
        timestamp: new Date().toISOString(),
      }),
    });

    const response = await WorkerRouter.fetch(request);
    assertEquals(response.status, 200);

    if (activeBackgroundTask) {
      await activeBackgroundTask;
    }

    const { data: finalRecord, error: fetchError } = await testDbClient
      .from("inbox_events")
      .select("*")
      .eq("id", testRowId)
      .single();
    if (fetchError) throw fetchError;

    // The write was rejected, so the row is genuinely stranded -- that part is
    // the recovery sweep's problem, and retry_count still bounds it.
    assertEquals(finalRecord?.sync_status, "processing");
    assertEquals(finalRecord?.retry_count, 1);

    // ...but the reason must not vanish with it.
    const report = capturedErrors.find((line) =>
      line.includes("Failed to record failure")
    );
    assertNotEquals(report, undefined);
    assertEquals(report!.includes(testRowId!), true);
    assertEquals(report!.includes("timed out"), true);
  } finally {
    console.error = originalConsoleError;
    if (testRowId) {
      await testDbClient.from("inbox_events").delete().eq("id", testRowId);
    }
    teardown();
  }
});

Deno.test("Worker Router - Claims Pending Events Oldest-First (FIFO)", async (): Promise<void> => {
  const { testDbClient, teardown } = setupWorkerEnvironment();
  const seededIds: string[] = [];

  // claim_pending_events must hand out the oldest pending rows first, or a row
  // can be starved indefinitely under a sustained backlog. Seed three rows
  // whose created_at order is the reverse of their insertion order, and far
  // enough in the past to sort ahead of any incidental pending row, so the
  // assertion turns on ordering rather than insertion sequence.
  const now = Date.now();
  const ages = {
    newest: new Date(now - 1 * 3600_000).toISOString(),
    middle: new Date(now - 2 * 3600_000).toISOString(),
    oldest: new Date(now - 3 * 3600_000).toISOString(),
  };

  try {
    // Insert newest-first so physical/insertion order != created_at order.
    for (
      const [label, created_at] of [
        ["newest", ages.newest],
        ["middle", ages.middle],
        ["oldest", ages.oldest],
      ] as const
    ) {
      const { data, error } = await testDbClient
        .from("inbox_events")
        .insert({
          source_actor_id: "fifo_claim_test",
          source_channel_id: "99123",
          source_message_id: label,
          source_actor_name: "test_client",
          raw_payload: `fifo ${label}`,
          sync_status: "pending",
          created_at,
        })
        .select("id")
        .single();
      if (error) throw error;
      seededIds.push(data.id);
    }
    const [newestId, middleId, oldestId] = seededIds;

    // Claim two: FIFO must return the two oldest (oldest, middle) -- which are
    // also the two oldest rows in the table -- not the two most recently
    // inserted.
    const { data: firstClaim, error: firstError } = await testDbClient
      .rpc("claim_pending_events", { batch_size: 2 });
    if (firstError) throw firstError;

    const firstIds = (firstClaim ?? []).map((r) => r.id);
    assertEquals(firstIds.length, 2);
    assertEquals(firstIds.includes(oldestId), true);
    assertEquals(firstIds.includes(middleId), true);
    assertEquals(
      firstIds.includes(newestId),
      false,
      "the newest row must not be claimed before the two older ones",
    );

    // The newest row is only reached on the next claim.
    const { data: secondClaim, error: secondError } = await testDbClient
      .rpc("claim_pending_events", { batch_size: 2 });
    if (secondError) throw secondError;
    assertEquals((secondClaim ?? []).map((r) => r.id).includes(newestId), true);
  } finally {
    if (seededIds.length > 0) {
      await testDbClient.from("inbox_events").delete().in("id", seededIds);
    }
    teardown();
  }
});

Deno.test("Worker Router - Poison Pill Routing", async (): Promise<void> => {
  const { testDbClient, originalFetch, teardown } = setupWorkerEnvironment();
  let testRowId: string | null = null;

  globalThis.fetch = (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : input.url;

    if (url.includes("127.0.0.1:54321") || url.includes("localhost:54321")) {
      return originalFetch(input, init);
    }

    if (url.includes("api.openai.com")) {
      // Mock an OpenAI content policy violation
      return Promise.resolve(
        new Response(
          JSON.stringify({
            error: {
              message: "The message was filtered due to policy violations.",
              type: "invalid_request_error",
              code: "content_policy_violation",
            },
          }),
          {
            status: 400,
            headers: { "Content-Type": "application/json" },
          },
        ),
      );
    }

    throw new Error(
      `[Strict Mock Violation] Unhandled network call to: ${url}`,
    );
  };

  try {
    const { data: seedData, error: seedError } = await testDbClient
      .from("inbox_events")
      .insert({
        source_actor_id: "poison_test",
        source_channel_id: "99999",
        source_message_id: "101",
        source_actor_name: "test_client",
        raw_payload: "Toxic message.",
        sync_status: "pending",
      })
      .select("id")
      .single();

    if (seedError) throw seedError;
    testRowId = seedData.id;

    const request = new Request("http://localhost/event-worker", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-internal-webhook-secret": "secure-internal-token",
      },
      body: JSON.stringify({
        type: "WAKE_UP",
        table: "inbox_events",
        timestamp: new Date().toISOString(),
      }),
    });

    const response = await WorkerRouter.fetch(request);
    assertEquals(response.status, 200);

    if (activeBackgroundTask) {
      await activeBackgroundTask;
    }
    const { data: finalRecord, error: fetchError } = await testDbClient
      .from("inbox_events")
      .select("*")
      .eq("id", testRowId)
      .single();

    if (fetchError) throw fetchError;

    assertEquals(finalRecord?.sync_status, "ignored");
    assertEquals(finalRecord?.sync_error_log?.includes("IGNORE_EVENT"), true);
  } finally {
    if (testRowId) {
      await testDbClient.from("inbox_events").delete().eq("id", testRowId);
    }
    teardown();
  }
});

Deno.test("Worker Router - Idempotency Cache Bypass", async (): Promise<void> => {
  const { testDbClient, originalFetch, teardown } = setupWorkerEnvironment();
  let testRowId: string | null = null;
  let openaiCalled = false;
  let hubspotCalled = false;

  globalThis.fetch = (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : input.url;

    if (url.includes("127.0.0.1:54321") || url.includes("localhost:54321")) {
      return originalFetch(input, init);
    }

    if (url.includes("api.openai.com")) {
      openaiCalled = true;
      const mockExtraction = {
        triage_category: "sales_lead",
        urgency: "high",
        lead_pain_point: "Needs automation.",
        confidence_score: 0.95,
        extracted_entities: {
          estimated_budget: 50000,
          estimated_timeline: "ASAP",
          company_name: "Test Cache Corp",
          technical_tags: [],
          project_type: "other",
          is_recurring_revenue: true,
        },
      };
      return Promise.resolve(
        new Response(
          openAiResponsesPayload(mockExtraction),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        ),
      );
    }

    if (url.includes("api.hubapi.com")) {
      hubspotCalled = true;
      if (url.endsWith("/deals") && init?.body && init.method === "POST") {
        const payload = JSON.parse(init.body as string);
        const closeDateStr = payload.properties.closedate;
        const d = new Date(closeDateStr);
        const diffDays = (d.getTime() - new Date().getTime()) /
          (1000 * 3600 * 24);

        if (diffDays < 6 || diffDays > 8) {
          throw new Error(
            `[Strict Mock Violation] Expected closedate ~7 days out for high urgency, got ${diffDays}`,
          );
        }
        if (!/^\d{4}-\d{2}-\d{2}$/.test(closeDateStr)) {
          throw new Error(
            `[Strict Mock Violation] Expected closedate to be YYYY-MM-DD, got ${closeDateStr}`,
          );
        }
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({ id: "mock_deal_cache" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
    }

    throw new Error(
      `[Strict Mock Violation] Unhandled network call to: ${url}`,
    );
  };

  try {
    // Seed with pre-extracted data!
    const { data: seedData, error: seedError } = await testDbClient
      .from("inbox_events")
      .insert({
        source_actor_id: "cache_test",
        source_channel_id: "99999",
        source_message_id: "101",
        source_actor_name: "test_client",
        raw_payload: "We have a 50k budget.",
        sync_status: "pending",
        extracted_entities: {
          schema_version: "0.9", // Intentionally stale to force re-extraction
          triage_category: "sales_lead",
          urgency: "high",
          lead_pain_point: "Needs automation.",
          confidence_score: 0.95,
          extracted_entities: {
            estimated_budget: 50000,
            estimated_timeline: "ASAP",
            company_name: "Test Cache Corp",
            technical_tags: [],
            project_type: "other",
          },
        },
      })
      .select("id")
      .single();

    if (seedError) throw seedError;
    testRowId = seedData.id;

    const request = new Request("http://localhost/event-worker", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-internal-webhook-secret": "secure-internal-token",
      },
      body: JSON.stringify({
        type: "WAKE_UP",
        table: "inbox_events",
        timestamp: new Date().toISOString(),
      }),
    });

    const response = await WorkerRouter.fetch(request);
    assertEquals(response.status, 200);

    if (activeBackgroundTask) {
      await activeBackgroundTask;
    }

    const { data: finalRecord, error: fetchError } = await testDbClient
      .from("inbox_events")
      .select("*")
      .eq("id", testRowId)
      .single();

    if (fetchError) throw fetchError;

    assertEquals(finalRecord?.sync_status, "synced");
    assertEquals(finalRecord?.destination_record_id, "mock_deal_cache");
    assertEquals(
      openaiCalled,
      true,
      "OpenAI should have been called because schema_version was 0.9 (mismatch).",
    );
    assertEquals(hubspotCalled, true);

    // Now test a valid current-version cache
    openaiCalled = false;
    hubspotCalled = false;

    await testDbClient
      .from("inbox_events")
      .update({
        sync_status: "pending",
        extracted_entities: {
          schema_version: "1.0",
          triage_category: "sales_lead",
          urgency: "high",
          lead_pain_point: "Needs automation.",
          confidence_score: 0.95,
          extracted_entities: {
            estimated_budget: 50000,
            estimated_timeline: "ASAP",
            company_name: "Test Cache Corp v2",
            technical_tags: [],
            project_type: "other",
            is_recurring_revenue: false,
          },
        },
      })
      .eq("id", testRowId);

    const request2 = new Request("http://localhost/event-worker", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-internal-webhook-secret": "secure-internal-token",
      },
      body: JSON.stringify({
        type: "WAKE_UP",
        table: "inbox_events",
        timestamp: new Date().toISOString(),
      }),
    });

    const response2 = await WorkerRouter.fetch(request2);
    assertEquals(response2.status, 200);

    if (activeBackgroundTask) {
      await activeBackgroundTask;
    }

    const { data: finalRecord2, error: fetchError2 } = await testDbClient
      .from("inbox_events")
      .select("*")
      .eq("id", testRowId)
      .single();

    if (fetchError2) throw fetchError2;

    assertEquals(finalRecord2?.sync_status, "synced");
    assertEquals(
      openaiCalled,
      false,
      "OpenAI should NOT have been called because schema_version was 1.0 (match).",
    );
    assertEquals(hubspotCalled, true);
  } finally {
    if (testRowId) {
      await testDbClient.from("inbox_events").delete().eq("id", testRowId);
    }
    teardown();
  }
});

Deno.test("Worker Router - Routes Support Requests to Tickets API", async (): Promise<void> => {
  const { testDbClient, originalFetch, teardown } = setupWorkerEnvironment();
  let testRowId: string | null = null;
  let dealsApiCalled = false;
  let ticketsApiCalled = false;

  globalThis.fetch = (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : input.url;

    if (url.includes("127.0.0.1:54321") || url.includes("localhost:54321")) {
      return originalFetch(input, init);
    }

    if (url.includes("api.openai.com")) {
      const mockExtraction = {
        triage_category: "support_request",
        urgency: "high",
        lead_pain_point: "I cannot log into my account.",
        confidence_score: 0.95,
        extracted_entities: {
          estimated_budget: null,
          estimated_timeline: null,
          company_name: null,
          technical_tags: [],
          project_type: null,
          is_recurring_revenue: null,
        },
      };
      return Promise.resolve(
        new Response(
          openAiResponsesPayload(mockExtraction),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        ),
      );
    }

    if (url.includes("api.hubapi.com")) {
      // Destination dedupe search: no pre-existing ticket/deal.
      if (url.endsWith("/tickets/search") || url.endsWith("/deals/search")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({ results: [] }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }

      if (url.endsWith("/deals") && init?.method === "POST") {
        dealsApiCalled = true;
      }

      if (url.endsWith("/tickets") && init?.method === "POST") {
        ticketsApiCalled = true;
        return Promise.resolve(
          new Response(
            JSON.stringify({ id: "mock_ticket_123" }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }

      // Allow contacts search/create
      if (url.includes("/contacts")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              id: "mock_contact_123",
              results: [{ id: "mock_contact_123" }],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      // Allow companies search/create
      if (url.includes("/companies")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({ id: "mock_company_123", results: [] }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
    }

    throw new Error(
      `[Strict Mock Violation] Unhandled network call to: ${url}`,
    );
  };

  try {
    const { data: seedData, error: seedError } = await testDbClient
      .from("inbox_events")
      .insert({
        source_actor_id: "support_test",
        source_channel_id: "99999",
        source_message_id: "102",
        source_actor_name: "test_client_support",
        raw_payload: "I need help with my account.",
        sync_status: "pending",
      })
      .select("id")
      .single();

    if (seedError) throw seedError;
    testRowId = seedData.id;

    const request = new Request("http://localhost/event-worker", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-internal-webhook-secret": "secure-internal-token",
      },
      body: JSON.stringify({
        type: "WAKE_UP",
        table: "inbox_events",
        timestamp: new Date().toISOString(),
      }),
    });

    const response = await WorkerRouter.fetch(request);
    assertEquals(response.status, 200);

    if (activeBackgroundTask) {
      await activeBackgroundTask;
    }

    const { data: finalRecord, error: fetchError } = await testDbClient
      .from("inbox_events")
      .select("*")
      .eq("id", testRowId)
      .single();

    if (fetchError) throw fetchError;

    assertEquals(finalRecord?.sync_status, "synced");
    assertEquals(finalRecord?.destination_record_id, "mock_ticket_123");
    assertEquals(
      dealsApiCalled,
      false,
      "Deals API should not be called for support requests.",
    );
    assertEquals(
      ticketsApiCalled,
      true,
      "Tickets API should be called for support requests.",
    );
  } finally {
    if (testRowId) {
      await testDbClient.from("inbox_events").delete().eq("id", testRowId);
    }
    teardown();
  }
});

Deno.test("Worker Router - Empty Queue Termination", async (): Promise<void> => {
  const { teardown } = setupWorkerEnvironment();

  try {
    const request = new Request("http://localhost/event-worker", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-internal-webhook-secret": "secure-internal-token",
      },
      body: JSON.stringify({
        type: "WAKE_UP",
        table: "inbox_events",
        timestamp: new Date().toISOString(),
      }),
    });

    const response = await WorkerRouter.fetch(request);
    assertEquals(response.status, 200);

    if (activeBackgroundTask) {
      await activeBackgroundTask;
    }
  } finally {
    teardown();
  }
});

Deno.test("Worker Router - Low Confidence Discard", async (): Promise<void> => {
  const { testDbClient, originalFetch, teardown } = setupWorkerEnvironment();
  let testRowId: string | null = null;

  globalThis.fetch = (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : input.url;

    if (url.includes("127.0.0.1:54321") || url.includes("localhost:54321")) {
      return originalFetch(input, init);
    }

    if (url.includes("api.openai.com")) {
      const mockExtraction = {
        triage_category: "sales_lead",
        urgency: "high",
        lead_pain_point: "Garbage.",
        confidence_score: 0.2,
        extracted_entities: {
          estimated_budget: null,
          estimated_timeline: null,
          company_name: null,
          technical_tags: [],
          project_type: null,
          is_recurring_revenue: null,
        },
      };
      return Promise.resolve(
        new Response(
          openAiResponsesPayload(mockExtraction),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        ),
      );
    }

    throw new Error(
      `[Strict Mock Violation] Unhandled network call to: ${url}`,
    );
  };

  try {
    const { data: seedData, error: seedError } = await testDbClient
      .from("inbox_events")
      .insert({
        source_actor_id: "low_conf_test",
        source_channel_id: "99999",
        source_message_id: "103",
        source_actor_name: "test_client",
        raw_payload: "Some weird ambiguous message.",
        sync_status: "pending",
      })
      .select("id")
      .single();

    if (seedError) throw seedError;
    testRowId = seedData.id;

    const request = new Request("http://localhost/event-worker", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-internal-webhook-secret": "secure-internal-token",
      },
      body: JSON.stringify({
        type: "WAKE_UP",
        table: "inbox_events",
        timestamp: new Date().toISOString(),
      }),
    });

    const response = await WorkerRouter.fetch(request);
    assertEquals(response.status, 200);

    if (activeBackgroundTask) {
      await activeBackgroundTask;
    }
    const { data: finalRecord, error: fetchError } = await testDbClient
      .from("inbox_events")
      .select("*")
      .eq("id", testRowId)
      .single();

    if (fetchError) throw fetchError;

    assertEquals(finalRecord?.sync_status, "ignored");
  } finally {
    if (testRowId) {
      await testDbClient.from("inbox_events").delete().eq("id", testRowId);
    }
    teardown();
  }
});

Deno.test("Worker Router - HubSpot 409 Conflict Resolution", async (): Promise<void> => {
  const { testDbClient, originalFetch, teardown } = setupWorkerEnvironment();
  let testRowId: string | null = null;
  let createContactCalls = 0;

  globalThis.fetch = (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : input.url;

    if (url.includes("127.0.0.1:54321") || url.includes("localhost:54321")) {
      return originalFetch(input, init);
    }

    if (url.includes("api.openai.com")) {
      const mockExtraction = {
        triage_category: "sales_lead",
        urgency: "high",
        lead_pain_point: "Test",
        confidence_score: 0.95,
        extracted_entities: {
          estimated_budget: 50000,
          estimated_timeline: "ASAP",
          company_name: null,
          technical_tags: [],
          project_type: "other",
          is_recurring_revenue: null,
        },
      };
      return Promise.resolve(
        new Response(
          openAiResponsesPayload(mockExtraction),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        ),
      );
    }

    if (url.includes("api.hubapi.com")) {
      if (url.endsWith("/contacts/search")) {
        if (createContactCalls === 0) {
          return Promise.resolve(
            new Response(JSON.stringify({ results: [] }), { status: 200 }),
          );
        } else {
          return Promise.resolve(
            new Response(
              JSON.stringify({ results: [{ id: "recovered_contact_123" }] }),
              { status: 200 },
            ),
          );
        }
      }
      if (url.endsWith("/contacts") && init?.method === "POST") {
        createContactCalls++;
        return Promise.resolve(
          new Response(JSON.stringify({ message: "Contact already exists" }), {
            status: 409,
          }),
        );
      }
      if (url.endsWith("/deals/search")) {
        return Promise.resolve(
          new Response(JSON.stringify({ results: [] }), { status: 200 }),
        );
      }
      if (url.endsWith("/deals") && init?.method === "POST") {
        return Promise.resolve(
          new Response(JSON.stringify({ id: "mock_deal_123" }), {
            status: 200,
          }),
        );
      }
    }

    throw new Error(
      `[Strict Mock Violation] Unhandled network call to: ${url}`,
    );
  };

  try {
    const { data: seedData, error: seedError } = await testDbClient
      .from("inbox_events")
      .insert({
        source_actor_id: "conflict_test",
        source_channel_id: "99999",
        source_message_id: "104",
        source_actor_name: "test_client",
        raw_payload: "Test message.",
        sync_status: "pending",
      })
      .select("id")
      .single();

    if (seedError) throw seedError;
    testRowId = seedData.id;

    const request = new Request("http://localhost/event-worker", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-internal-webhook-secret": "secure-internal-token",
      },
      body: JSON.stringify({
        type: "WAKE_UP",
        table: "inbox_events",
        timestamp: new Date().toISOString(),
      }),
    });

    const response = await WorkerRouter.fetch(request);
    assertEquals(response.status, 200);

    if (activeBackgroundTask) {
      await activeBackgroundTask;
    }
    const { data: finalRecord, error: fetchError } = await testDbClient
      .from("inbox_events")
      .select("*")
      .eq("id", testRowId)
      .single();

    if (fetchError) throw fetchError;

    assertEquals(finalRecord?.sync_status, "synced");
    assertEquals(finalRecord?.destination_record_id, "mock_deal_123");
    assertEquals(createContactCalls, 1);
  } finally {
    if (testRowId) {
      await testDbClient.from("inbox_events").delete().eq("id", testRowId);
    }
    teardown();
  }
});

Deno.test("Worker Router - Processes Media Attachments", async (): Promise<void> => {
  const { testDbClient, originalFetch, teardown } = setupWorkerEnvironment();
  Deno.env.set("TELEGRAM_BOT_TOKEN", "mock-bot-token");

  let testRowId: string | null = null;
  let telegramGetFileCalled = false;
  let telegramDownloadCalled = false;

  globalThis.fetch = (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : input.url;

    if (url.includes("127.0.0.1:54321") || url.includes("localhost:54321")) {
      return originalFetch(input, init);
    }

    if (url.includes("api.openai.com")) {
      const mockExtraction = {
        triage_category: "sales_lead",
        urgency: "high",
        lead_pain_point: "Test",
        confidence_score: 0.95,
        extracted_entities: {
          estimated_budget: null,
          estimated_timeline: null,
          company_name: null,
          technical_tags: [],
          project_type: null,
          is_recurring_revenue: null,
        },
      };
      return Promise.resolve(
        new Response(openAiResponsesPayload(mockExtraction), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
    }

    if (url.includes("api.hubapi.com")) {
      if (url.endsWith("/contacts/search")) {
        return Promise.resolve(
          new Response(JSON.stringify({ results: [{ id: "mock_contact" }] }), {
            status: 200,
          }),
        );
      }
      if (url.endsWith("/deals/search")) {
        return Promise.resolve(
          new Response(JSON.stringify({ results: [] }), { status: 200 }),
        );
      }
      if (url.endsWith("/deals")) {
        return Promise.resolve(
          new Response(JSON.stringify({ id: "mock_deal" }), { status: 200 }),
        );
      }
    }

    if (url.includes("api.telegram.org")) {
      if (url.includes("/getFile")) {
        telegramGetFileCalled = true;
        return Promise.resolve(
          new Response(
            JSON.stringify({
              ok: true,
              result: { file_path: "documents/test.pdf" },
            }),
            { status: 200 },
          ),
        );
      }
      if (url.includes("/file/bot")) {
        telegramDownloadCalled = true;
        return Promise.resolve(
          new Response("mock file content", {
            status: 200,
            headers: { "Content-Type": "application/pdf" },
          }),
        );
      }
    }

    throw new Error(
      `[Strict Mock Violation] Unhandled network call to: ${url}`,
    );
  };

  try {
    const { data: seedData, error: seedError } = await testDbClient
      .from("inbox_events")
      .insert({
        source_actor_id: "attachment_test",
        source_channel_id: "99999",
        source_message_id: "105",
        source_actor_name: "test_client",
        raw_payload: "Test message with file.",
        source_media_ref: "mock_file_id_123",
        sync_status: "pending",
      })
      .select("id")
      .single();

    if (seedError) throw seedError;
    testRowId = seedData.id;

    const request = new Request("http://localhost/event-worker", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-internal-webhook-secret": "secure-internal-token",
      },
      body: JSON.stringify({
        type: "WAKE_UP",
        table: "inbox_events",
        timestamp: new Date().toISOString(),
      }),
    });

    const response = await WorkerRouter.fetch(request);
    assertEquals(response.status, 200);

    if (activeBackgroundTask) {
      await activeBackgroundTask;
    }

    const { data: finalRecord, error: fetchError } = await testDbClient
      .from("inbox_events")
      .select("*")
      .eq("id", testRowId)
      .single();

    if (fetchError) throw fetchError;

    assertEquals(finalRecord?.sync_status, "synced");
    assertNotEquals(finalRecord?.attachment_url, null);
    assertEquals(telegramGetFileCalled, true);
    assertEquals(telegramDownloadCalled, true);
  } finally {
    if (testRowId) {
      await testDbClient.storage.from("event_attachments").remove([
        `${testRowId}/mock_file_id_123`,
      ]);
      await testDbClient.from("inbox_events").delete().eq("id", testRowId);
    }
    teardown();
  }
});

Deno.test("Worker Router - HubSpot 409 Company Conflict Fallback", async (): Promise<void> => {
  const { testDbClient, originalFetch, teardown } = setupWorkerEnvironment();
  let testRowId: string | null = null;
  let createCompanyCalls = 0;

  globalThis.fetch = (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : input.url;

    if (url.includes("127.0.0.1:54321") || url.includes("localhost:54321")) {
      return originalFetch(input, init);
    }

    if (url.includes("api.openai.com")) {
      const mockExtraction = {
        triage_category: "sales_lead",
        urgency: "high",
        lead_pain_point: "Test Company Conflict",
        confidence_score: 0.95,
        extracted_entities: {
          estimated_budget: 50000,
          estimated_timeline: "ASAP",
          company_name: "Conflict Corp",
          technical_tags: [],
          project_type: "other",
          is_recurring_revenue: null,
        },
      };
      return Promise.resolve(
        new Response(openAiResponsesPayload(mockExtraction), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
    }

    if (url.includes("api.hubapi.com")) {
      if (url.endsWith("/contacts/search")) {
        return Promise.resolve(
          new Response(JSON.stringify({ results: [{ id: "mock_contact" }] }), {
            status: 200,
          }),
        );
      }
      if (url.endsWith("/deals/search")) {
        return Promise.resolve(
          new Response(JSON.stringify({ results: [] }), { status: 200 }),
        );
      }
      if (url.endsWith("/deals")) {
        return Promise.resolve(
          new Response(JSON.stringify({ id: "mock_deal_comp_conflict" }), {
            status: 200,
          }),
        );
      }

      if (url.endsWith("/companies/search")) {
        if (createCompanyCalls === 0) {
          return Promise.resolve(
            new Response(JSON.stringify({ results: [] }), { status: 200 }),
          );
        } else {
          return Promise.resolve(
            new Response(
              JSON.stringify({ results: [{ id: "recovered_company_123" }] }),
              { status: 200 },
            ),
          );
        }
      }
      if (url.endsWith("/companies") && init?.method === "POST") {
        createCompanyCalls++;
        return Promise.resolve(
          new Response(JSON.stringify({ message: "Company already exists" }), {
            status: 409,
          }),
        );
      }
    }

    throw new Error(
      `[Strict Mock Violation] Unhandled network call to: ${url}`,
    );
  };

  try {
    const { data: seedData, error: seedError } = await testDbClient
      .from("inbox_events")
      .insert({
        source_actor_id: "comp_conflict_test",
        source_channel_id: "99999",
        source_message_id: "106",
        source_actor_name: "test_client",
        raw_payload: "Test message.",
        sync_status: "pending",
      })
      .select("id")
      .single();

    if (seedError) throw seedError;
    testRowId = seedData.id;

    const request = new Request("http://localhost/event-worker", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-internal-webhook-secret": "secure-internal-token",
      },
      body: JSON.stringify({
        type: "WAKE_UP",
        table: "inbox_events",
        timestamp: new Date().toISOString(),
      }),
    });

    const response = await WorkerRouter.fetch(request);
    assertEquals(response.status, 200);

    if (activeBackgroundTask) {
      await activeBackgroundTask;
    }
    const { data: finalRecord, error: fetchError } = await testDbClient
      .from("inbox_events")
      .select("*")
      .eq("id", testRowId)
      .single();

    if (fetchError) throw fetchError;

    assertEquals(finalRecord?.sync_status, "synced");
    assertEquals(finalRecord?.destination_record_id, "mock_deal_comp_conflict");
    assertEquals(createCompanyCalls, 1);
  } finally {
    if (testRowId) {
      await testDbClient.from("inbox_events").delete().eq("id", testRowId);
    }
    teardown();
  }
});

Deno.test("Worker Router - Poison Pill Retry Limit Exhaustion", async (): Promise<void> => {
  const { testDbClient, teardown } = setupWorkerEnvironment();
  let testRowId: string | null = null;

  try {
    const { data: seedData, error: seedError } = await testDbClient
      .from("inbox_events")
      .insert({
        source_actor_id: "poison_limit_test",
        source_channel_id: "99999",
        source_message_id: "107",
        source_actor_name: "test_client",
        raw_payload: "Toxic message.",
        sync_status: "failed",
        retry_count: 5,
        updated_at: new Date(Date.now() - 1000 * 60 * 10).toISOString(),
      })
      .select("id")
      .single();

    if (seedError) throw seedError;
    testRowId = seedData.id;

    // Simulate the DLQ sweep condition
    const { error: updateError } = await testDbClient
      .from("inbox_events")
      .update({ sync_status: "pending" })
      .lt("retry_count", 5)
      .eq("sync_status", "failed");

    if (updateError) throw updateError;

    const { data: finalRecord, error: fetchError } = await testDbClient
      .from("inbox_events")
      .select("*")
      .eq("id", testRowId)
      .single();

    if (fetchError) throw fetchError;

    assertEquals(finalRecord?.sync_status, "failed");
  } finally {
    if (testRowId) {
      await testDbClient.from("inbox_events").delete().eq("id", testRowId);
    }
    teardown();
  }
});

Deno.test("Worker Router - Ignore Terminal States on Replay", async (): Promise<void> => {
  const { testDbClient, teardown } = setupWorkerEnvironment();
  let testRowId: string | null = null;

  try {
    const { data: seedData, error: seedError } = await testDbClient
      .from("inbox_events")
      .insert({
        source_actor_id: "terminal_test",
        source_channel_id: "99999",
        source_message_id: "108",
        source_actor_name: "test_client",
        raw_payload: "Terminal state test.",
        sync_status: "synced",
      })
      .select("id")
      .single();

    if (seedError) throw seedError;
    testRowId = seedData.id;

    const request = new Request("http://localhost/event-worker", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-internal-webhook-secret": "secure-internal-token",
      },
      body: JSON.stringify({
        type: "WAKE_UP",
        table: "inbox_events",
        timestamp: new Date().toISOString(),
      }),
    });

    const response = await WorkerRouter.fetch(request);
    assertEquals(response.status, 200);

    if (activeBackgroundTask) {
      await activeBackgroundTask;
    }

    const { data: finalRecord, error: fetchError } = await testDbClient
      .from("inbox_events")
      .select("*")
      .eq("id", testRowId)
      .single();

    if (fetchError) throw fetchError;

    assertEquals(finalRecord?.sync_status, "synced");
  } finally {
    if (testRowId) {
      await testDbClient.from("inbox_events").delete().eq("id", testRowId);
    }
    teardown();
  }
});

Deno.test("Worker Router - Attempt Accounting on Persistent Destination Failure", async (): Promise<void> => {
  const { testDbClient, originalFetch, teardown } = setupWorkerEnvironment();
  let testRowId: string | null = null;
  let openaiCalls = 0;

  globalThis.fetch = (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : input.url;

    if (url.includes("127.0.0.1:54321") || url.includes("localhost:54321")) {
      return originalFetch(input, init);
    }

    if (url.includes("api.openai.com")) {
      openaiCalls++;
      const mockExtraction = {
        triage_category: "sales_lead",
        urgency: "high",
        lead_pain_point: "Persistent failure test",
        confidence_score: 0.95,
        extracted_entities: {
          estimated_budget: 50000,
          estimated_timeline: "ASAP",
          company_name: null,
          technical_tags: [],
          project_type: "other",
          is_recurring_revenue: null,
        },
      };
      return Promise.resolve(
        new Response(openAiResponsesPayload(mockExtraction), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
    }

    if (url.includes("api.hubapi.com")) {
      // Persistent, non-retryable destination failure: 400 on everything.
      // (fetchWithRetry only retries 429/5xx, so no backoff delays here.)
      return Promise.resolve(
        new Response(JSON.stringify({ message: "Bad request" }), {
          status: 400,
        }),
      );
    }

    throw new Error(
      `[Strict Mock Violation] Unhandled network call to: ${url}`,
    );
  };

  const wakeUp = async (): Promise<void> => {
    const request = new Request("http://localhost/event-worker", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-internal-webhook-secret": "secure-internal-token",
      },
      body: JSON.stringify({
        type: "WAKE_UP",
        table: "inbox_events",
        timestamp: new Date().toISOString(),
      }),
    });
    const response = await WorkerRouter.fetch(request);
    assertEquals(response.status, 200);
    if (activeBackgroundTask) {
      await activeBackgroundTask;
    }
  };

  try {
    const { data: seedData, error: seedError } = await testDbClient
      .from("inbox_events")
      .insert({
        source_actor_id: "attempt_accounting_test",
        source_channel_id: "99999",
        source_message_id: "109",
        source_actor_name: "test_client",
        raw_payload: "This destination will keep rejecting the sync.",
        sync_status: "pending",
      })
      .select("id")
      .single();

    if (seedError) throw seedError;
    testRowId = seedData.id;

    // --- Attempt 1: claim increments to 1, destination fails, row -> failed
    await wakeUp();

    const { data: afterFirst, error: firstError } = await testDbClient
      .from("inbox_events")
      .select("*")
      .eq("id", testRowId)
      .single();
    if (firstError) throw firstError;

    assertEquals(afterFirst?.sync_status, "failed");
    assertEquals(
      afterFirst?.retry_count,
      1,
      "First attempt must be counted by the claim, even though the failure path writes no increment.",
    );
    assertEquals(
      afterFirst?.sync_error_log?.includes("Failed to create Contact"),
      true,
    );
    assertEquals(openaiCalls, 1);

    // --- Simulate the DLQ sweeper: requeue without touching retry_count
    const { error: requeueError } = await testDbClient
      .from("inbox_events")
      .update({ sync_status: "pending" })
      .eq("id", testRowId);
    if (requeueError) throw requeueError;

    // --- Attempt 2: claim increments to 2; cached extraction skips OpenAI
    await wakeUp();

    const { data: afterSecond, error: secondError } = await testDbClient
      .from("inbox_events")
      .select("*")
      .eq("id", testRowId)
      .single();
    if (secondError) throw secondError;

    assertEquals(afterSecond?.sync_status, "failed");
    assertEquals(
      afterSecond?.retry_count,
      2,
      "Each retry must consume attempt budget, or persistent failures loop forever.",
    );
    assertEquals(
      openaiCalls,
      1,
      "Retry must reuse the cached extraction instead of paying for a new one.",
    );
  } finally {
    if (testRowId) {
      await testDbClient.from("inbox_events").delete().eq("id", testRowId);
    }
    teardown();
  }
});

Deno.test("Worker Router - Media Failure Marks Row Failed and Recovers on Retry", async (): Promise<void> => {
  const { testDbClient, originalFetch, teardown } = setupWorkerEnvironment();
  Deno.env.set("TELEGRAM_BOT_TOKEN", "mock-bot-token");

  let testRowId: string | null = null;
  let openaiCalls = 0;
  let dealsCalls = 0;
  let downloadShouldFail = true;

  globalThis.fetch = (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : input.url;

    if (url.includes("127.0.0.1:54321") || url.includes("localhost:54321")) {
      return originalFetch(input, init);
    }

    if (url.includes("api.openai.com")) {
      openaiCalls++;
      const mockExtraction = {
        triage_category: "sales_lead",
        urgency: "high",
        lead_pain_point: "Media recovery test",
        confidence_score: 0.95,
        extracted_entities: {
          estimated_budget: null,
          estimated_timeline: null,
          company_name: null,
          technical_tags: [],
          project_type: null,
          is_recurring_revenue: null,
        },
      };
      return Promise.resolve(
        new Response(openAiResponsesPayload(mockExtraction), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
    }

    if (url.includes("api.hubapi.com")) {
      if (url.endsWith("/contacts/search")) {
        return Promise.resolve(
          new Response(JSON.stringify({ results: [{ id: "mock_contact" }] }), {
            status: 200,
          }),
        );
      }
      if (url.endsWith("/deals/search")) {
        return Promise.resolve(
          new Response(JSON.stringify({ results: [] }), { status: 200 }),
        );
      }
      if (url.endsWith("/deals")) {
        dealsCalls++;
        return Promise.resolve(
          new Response(JSON.stringify({ id: "mock_deal_media_retry" }), {
            status: 200,
          }),
        );
      }
    }

    if (url.includes("api.telegram.org")) {
      if (url.includes("/getFile")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              ok: true,
              result: { file_path: "documents/retry.pdf" },
            }),
            { status: 200 },
          ),
        );
      }
      if (url.includes("/file/bot")) {
        if (downloadShouldFail) {
          // A 200 with no body: fetchMediaStream throws
          // "Failed to open stream from Telegram".
          return Promise.resolve(new Response(null, { status: 200 }));
        }
        return Promise.resolve(
          new Response("mock file content", {
            status: 200,
            headers: { "Content-Type": "application/pdf" },
          }),
        );
      }
    }

    throw new Error(
      `[Strict Mock Violation] Unhandled network call to: ${url}`,
    );
  };

  const wakeUp = async (): Promise<void> => {
    const request = new Request("http://localhost/event-worker", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-internal-webhook-secret": "secure-internal-token",
      },
      body: JSON.stringify({
        type: "WAKE_UP",
        table: "inbox_events",
        timestamp: new Date().toISOString(),
      }),
    });
    const response = await WorkerRouter.fetch(request);
    assertEquals(response.status, 200);
    if (activeBackgroundTask) {
      await activeBackgroundTask;
    }
  };

  try {
    const { data: seedData, error: seedError } = await testDbClient
      .from("inbox_events")
      .insert({
        source_actor_id: "media_retry_test",
        source_channel_id: "99999",
        source_message_id: "110",
        source_actor_name: "test_client",
        raw_payload: "Message with an attachment that fails to transfer.",
        source_media_ref: "mock_file_id_456",
        sync_status: "pending",
      })
      .select("id")
      .single();

    if (seedError) throw seedError;
    testRowId = seedData.id;

    // --- Attempt 1: media download fails -> row must land in 'failed',
    // not sit in 'processing', with the extraction cached and no CRM write.
    await wakeUp();

    const { data: afterFirst, error: firstError } = await testDbClient
      .from("inbox_events")
      .select("*")
      .eq("id", testRowId)
      .single();
    if (firstError) throw firstError;

    assertEquals(
      afterFirst?.sync_status,
      "failed",
      "Media failure must mark the row failed, not strand it in 'processing'.",
    );
    assertEquals(
      afterFirst?.sync_error_log?.includes("Media processing failed"),
      true,
    );
    assertEquals(afterFirst?.retry_count, 1);
    assertEquals(afterFirst?.attachment_url, null);
    assertEquals(
      (afterFirst?.extracted_entities as { schema_version?: string })
        ?.schema_version,
      "1.0",
      "Extraction must be cached on media failure so the retry skips OpenAI.",
    );
    assertEquals(
      dealsCalls,
      0,
      "No CRM record may be created for an attempt whose media transfer failed.",
    );

    // --- Simulate the DLQ sweeper, then let the download succeed.
    downloadShouldFail = false;
    const { error: requeueError } = await testDbClient
      .from("inbox_events")
      .update({ sync_status: "pending" })
      .eq("id", testRowId);
    if (requeueError) throw requeueError;

    await wakeUp();

    const { data: afterSecond, error: secondError } = await testDbClient
      .from("inbox_events")
      .select("*")
      .eq("id", testRowId)
      .single();
    if (secondError) throw secondError;

    assertEquals(afterSecond?.sync_status, "synced");
    assertEquals(afterSecond?.destination_record_id, "mock_deal_media_retry");
    assertNotEquals(afterSecond?.attachment_url, null);
    assertEquals(afterSecond?.retry_count, 2);
    assertEquals(
      openaiCalls,
      1,
      "The retry must reuse the cached extraction from the failed attempt.",
    );
    assertEquals(dealsCalls, 1);
  } finally {
    if (testRowId) {
      await testDbClient.storage.from("event_attachments").remove([
        `${testRowId}/mock_file_id_456`,
      ]);
      await testDbClient.from("inbox_events").delete().eq("id", testRowId);
    }
    teardown();
  }
});

Deno.test("Worker Router - Destination Dedupe Reuses Existing Deal on Retry", async (): Promise<void> => {
  const { testDbClient, originalFetch, teardown } = setupWorkerEnvironment();
  let testRowId: string | null = null;
  let dealCreateCalls = 0;

  // Simulates the lost-response retry: a prior attempt created the Deal in
  // HubSpot, but the worker timed out before persisting destination_record_id,
  // so the row was requeued. The dedupe search must find the existing Deal and
  // the worker must NOT create a second one.
  globalThis.fetch = (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : input.url;

    if (url.includes("127.0.0.1:54321") || url.includes("localhost:54321")) {
      return originalFetch(input, init);
    }

    if (url.includes("api.hubapi.com")) {
      if (url.endsWith("/contacts/search")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({ results: [{ id: "existing_contact_dd" }] }),
            { status: 200 },
          ),
        );
      }
      if (url.endsWith("/deals/search")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({ results: [{ id: "existing_deal_dd_42" }] }),
            { status: 200 },
          ),
        );
      }
      if (url.endsWith("/deals") && init?.method === "POST") {
        dealCreateCalls++;
        return Promise.resolve(
          new Response(
            JSON.stringify({ id: "duplicate_deal_should_not_exist" }),
            {
              status: 200,
            },
          ),
        );
      }
    }

    // No OpenAI handler: the seeded row carries a cached extraction, so any
    // OpenAI call is itself a violation.
    throw new Error(
      `[Strict Mock Violation] Unhandled network call to: ${url}`,
    );
  };

  const cachedExtraction = {
    schema_version: "1.0",
    triage_category: "sales_lead",
    urgency: "high",
    lead_pain_point: "Needs dedupe verification.",
    confidence_score: 0.95,
    extracted_entities: {
      estimated_budget: 50000,
      estimated_timeline: "ASAP",
      company_name: null,
      technical_tags: [],
      project_type: "other",
      is_recurring_revenue: null,
    },
  };

  try {
    const { data: seedData, error: seedError } = await testDbClient
      .from("inbox_events")
      .insert({
        source_actor_id: "dedupe_test",
        source_channel_id: "99999",
        source_message_id: "301",
        source_actor_name: "test_client",
        raw_payload: "Retry of a lead whose deal already exists.",
        sync_status: "pending",
        retry_count: 1,
        extracted_entities: cachedExtraction,
      })
      .select("id")
      .single();

    if (seedError) throw seedError;
    testRowId = seedData.id;

    const request = new Request("http://localhost/event-worker", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-internal-webhook-secret": "secure-internal-token",
      },
      body: JSON.stringify({
        type: "WAKE_UP",
        table: "inbox_events",
        timestamp: new Date().toISOString(),
      }),
    });

    const response = await WorkerRouter.fetch(request);
    assertEquals(response.status, 200);

    if (activeBackgroundTask) {
      await activeBackgroundTask;
    }

    const { data: finalRecord, error: fetchError } = await testDbClient
      .from("inbox_events")
      .select("*")
      .eq("id", testRowId)
      .single();

    if (fetchError) throw fetchError;

    assertEquals(finalRecord?.sync_status, "synced");
    assertEquals(
      finalRecord?.destination_record_id,
      "existing_deal_dd_42",
      "The retry must resolve to the Deal created by the prior attempt.",
    );
    assertEquals(
      dealCreateCalls,
      0,
      "No duplicate Deal may be created when one already exists for this source message.",
    );
  } finally {
    if (testRowId) {
      await testDbClient.from("inbox_events").delete().eq("id", testRowId);
    }
    teardown();
  }
});

Deno.test("Worker Router - General Inquiry Lands in no_action", async (): Promise<void> => {
  const { testDbClient, originalFetch, teardown } = setupWorkerEnvironment();
  let testRowId: string | null = null;

  globalThis.fetch = (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : input.url;

    if (url.includes("127.0.0.1:54321") || url.includes("localhost:54321")) {
      return originalFetch(input, init);
    }

    if (url.includes("api.openai.com")) {
      const mockExtraction = {
        triage_category: "general_inquiry",
        urgency: "low",
        lead_pain_point: "Asking about office hours.",
        confidence_score: 0.9,
        extracted_entities: {
          estimated_budget: null,
          estimated_timeline: null,
          company_name: null,
          technical_tags: [],
          project_type: null,
          is_recurring_revenue: null,
        },
      };
      return Promise.resolve(
        new Response(openAiResponsesPayload(mockExtraction), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
    }

    // No HubSpot handler: a general inquiry must never reach the CRM, so any
    // hubapi call is itself a violation.
    throw new Error(
      `[Strict Mock Violation] Unhandled network call to: ${url}`,
    );
  };

  try {
    const { data: seedData, error: seedError } = await testDbClient
      .from("inbox_events")
      .insert({
        source_actor_id: "inquiry_test",
        source_channel_id: "99999",
        source_message_id: "401",
        source_actor_name: "test_client",
        raw_payload: "Hey, what are your office hours?",
        sync_status: "pending",
      })
      .select("id")
      .single();

    if (seedError) throw seedError;
    testRowId = seedData.id;

    const request = new Request("http://localhost/event-worker", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-internal-webhook-secret": "secure-internal-token",
      },
      body: JSON.stringify({
        type: "WAKE_UP",
        table: "inbox_events",
        timestamp: new Date().toISOString(),
      }),
    });

    const response = await WorkerRouter.fetch(request);
    assertEquals(response.status, 200);

    if (activeBackgroundTask) {
      await activeBackgroundTask;
    }

    const { data: finalRecord, error: fetchError } = await testDbClient
      .from("inbox_events")
      .select("*")
      .eq("id", testRowId)
      .single();

    if (fetchError) throw fetchError;

    assertEquals(
      finalRecord?.sync_status,
      "no_action",
      "A processed general inquiry must land in 'no_action', not claim 'synced'.",
    );
    assertEquals(finalRecord?.destination_record_id, null);
    assertEquals(finalRecord?.intent, "general_inquiry");
  } finally {
    if (testRowId) {
      await testDbClient.from("inbox_events").delete().eq("id", testRowId);
    }
    teardown();
  }
});
