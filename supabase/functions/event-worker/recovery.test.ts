/**
 * Recovery-path integration tests: the drain loop and the SQL lifecycle
 * (sweep_stale_events, redrive_dead_letters, and the operator views).
 *
 * These cover the layer that previously had none. The sweep used to be an
 * anonymous string inside cron.schedule(), so it could not be called from a
 * test at all — the suite simulated it with a hand-written UPDATE, which is
 * exactly why its defects survived review.
 */
import { assert, assertEquals } from "@std/assert";
import WorkerRouter from "./index.ts";
import {
  activeBackgroundTask,
  assertNoRivalWorker,
  openAiResponsesPayload,
  setupWorkerEnvironment,
} from "./test_support.ts";

await assertNoRivalWorker();

type SeedRow = {
  source_message_id: string;
  sync_status: string;
  retry_count?: number | null;
  created_at?: string;
  updated_at?: string;
  sync_error_log?: string;
};

/**
 * `handle_updated_at` (moddatetime) fires BEFORE UPDATE only, so a backdated
 * `updated_at` has to be supplied on the INSERT itself — updating it afterwards
 * would be overwritten by the trigger and silently produce a non-stale row.
 *
 * Both timestamps are always set, never left to the column default, because
 * supabase-js builds one INSERT per batch whose column list is the union of the
 * row keys: a row omitting `created_at` alongside a sibling that sets it is
 * sent an explicit null and trips the NOT NULL constraint rather than falling
 * back to the default.
 */
function seedPayload(channel: string, rows: SeedRow[]) {
  const now = new Date().toISOString();
  return rows.map((row) => ({
    source_actor_id: "recovery_test",
    source_channel_id: channel,
    source_actor_name: "recovery_client",
    raw_payload: "Recovery fixture.",
    created_at: now,
    updated_at: now,
    ...row,
  }));
}

function minutesAgo(minutes: number): string {
  return new Date(Date.now() - minutes * 60_000).toISOString();
}

function wakeUpRequest(): Request {
  return new Request("http://localhost/event-worker", {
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
}

/**
 * Routes local-stack traffic through and answers OpenAI with an extraction that
 * routes to `ignored`. That keeps the drain tests honest about the loop while
 * costing one mocked call per row: `ignored` short-circuits before media
 * transfer and before any destination call, so no HubSpot fixture is needed.
 */
function installIgnoreRouteMock(originalFetch: typeof globalThis.fetch): void {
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
      return Promise.resolve(
        new Response(
          openAiResponsesPayload({
            triage_category: "spam_or_noise",
            urgency: "low",
            lead_pain_point: null,
            confidence_score: 0.95,
            extracted_entities: {
              estimated_budget: null,
              estimated_timeline: null,
              company_name: null,
              technical_tags: [],
              project_type: null,
              is_recurring_revenue: null,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
    }

    throw new Error(
      `[Strict Mock Violation] Unhandled network call to: ${url}`,
    );
  };
}

Deno.test("Recovery - Drain Loop Clears a Backlog Larger Than One Batch", async (): Promise<void> => {
  const { testDbClient, originalFetch, teardown } = setupWorkerEnvironment();
  const channel = "rec_drain_1";

  // MAX_BATCH_SIZE is 5, so 12 rows is three claims: 5, 5, then a partial 2
  // that ends the loop. Before the drain loop a single wake-up claimed 5 and
  // returned, leaving 7 rows for the 5-minute cron to re-ping.
  const ROW_COUNT = 12;
  Deno.env.set("WORKER_TIMEOUT_MS", "5000");
  Deno.env.set("WORKER_DRAIN_BUDGET_MS", "60000");
  installIgnoreRouteMock(originalFetch);

  try {
    const { error: seedError } = await testDbClient
      .from("inbox_events")
      .insert(
        seedPayload(
          channel,
          Array.from({ length: ROW_COUNT }, (_, i) => ({
            source_message_id: `drain_${i}`,
            sync_status: "pending",
          })),
        ),
      );
    assertEquals(seedError, null);

    const response = await WorkerRouter.fetch(wakeUpRequest());
    assertEquals(response.status, 200);
    if (activeBackgroundTask) await activeBackgroundTask;

    const { data: rows } = await testDbClient
      .from("inbox_events")
      .select("sync_status, retry_count")
      .eq("source_channel_id", channel);

    assertEquals(rows?.length, ROW_COUNT);
    const stillQueued = rows!.filter((r) =>
      r.sync_status === "pending" || r.sync_status === "processing"
    );
    assertEquals(
      stillQueued.length,
      0,
      `${stillQueued.length} of ${ROW_COUNT} rows were left unprocessed — the isolate claimed one batch and stopped.`,
    );
    // Every row was claimed exactly once; the loop must not re-claim a row it
    // has already driven to a terminal state.
    assert(rows!.every((r) => r.retry_count === 1));
  } finally {
    await testDbClient.from("inbox_events").delete().eq(
      "source_channel_id",
      channel,
    );
    teardown();
  }
});

Deno.test("Recovery - Drain Budget Bounds the Loop but Never Below One Batch", async (): Promise<void> => {
  const { testDbClient, originalFetch, teardown } = setupWorkerEnvironment();
  const channel = "rec_drain_2";

  // A budget smaller than one row's timeout must still drain exactly one batch
  // and then stop. Bounding it at zero instead would make the worker answer
  // every wake-up by doing nothing — rows piling up in 'pending' while the
  // sweep re-pings a worker that has silently opted out — and that state is
  // reachable just by raising WORKER_TIMEOUT_MS past the drain default. One
  // batch per wake-up is the pre-drain-loop behavior, so it is the floor.
  const ROW_COUNT = 8;
  Deno.env.set("WORKER_TIMEOUT_MS", "5000");
  Deno.env.set("WORKER_DRAIN_BUDGET_MS", "1");
  installIgnoreRouteMock(originalFetch);

  try {
    const { error: seedError } = await testDbClient
      .from("inbox_events")
      .insert(
        seedPayload(
          channel,
          Array.from({ length: ROW_COUNT }, (_, i) => ({
            source_message_id: `budget_${i}`,
            sync_status: "pending",
          })),
        ),
      );
    assertEquals(seedError, null);

    const response = await WorkerRouter.fetch(wakeUpRequest());
    assertEquals(response.status, 200);
    if (activeBackgroundTask) await activeBackgroundTask;

    const { data: rows } = await testDbClient
      .from("inbox_events")
      .select("sync_status, retry_count")
      .eq("source_channel_id", channel);

    const processed = rows!.filter((r) => r.sync_status === "ignored");
    const untouched = rows!.filter((r) =>
      r.sync_status === "pending" && r.retry_count === 0
    );

    // Exactly one batch: MAX_BATCH_SIZE claimed and driven terminal, the rest
    // left for the next wake-up with their attempt budget unspent.
    assertEquals(processed.length, 5);
    assertEquals(untouched.length, ROW_COUNT - 5);
  } finally {
    await testDbClient.from("inbox_events").delete().eq(
      "source_channel_id",
      channel,
    );
    teardown();
  }
});

Deno.test("Recovery - Sweep Requeues Under the Cap and Dead-Letters At It", async (): Promise<void> => {
  const { testDbClient, teardown } = setupWorkerEnvironment();
  const channel = "rec_sweep_1";

  try {
    const { error: seedError } = await testDbClient
      .from("inbox_events")
      .insert(
        seedPayload(channel, [
          // Under the cap, past their staleness windows: requeued.
          {
            source_message_id: "s_failed",
            sync_status: "failed",
            retry_count: 1,
            updated_at: minutesAgo(10),
          },
          {
            source_message_id: "s_processing",
            sync_status: "processing",
            retry_count: 2,
            updated_at: minutesAgo(10),
          },
          // At the cap: promoted to dead_letter from both states. The
          // 'processing' case is the one that used to be invisible — equally
          // dead, but indistinguishable from a row still being worked.
          {
            source_message_id: "s_exhausted_failed",
            sync_status: "failed",
            retry_count: 5,
            updated_at: minutesAgo(10),
            sync_error_log: "HubSpot VALIDATION_ERROR",
          },
          {
            source_message_id: "s_exhausted_processing",
            sync_status: "processing",
            retry_count: 9,
            updated_at: minutesAgo(10),
          },
          // Inside its window: must not be touched.
          {
            source_message_id: "s_fresh",
            sync_status: "failed",
            retry_count: 1,
            updated_at: new Date().toISOString(),
          },
        ]),
      );
    assertEquals(seedError, null);

    const { data: result, error: sweepError } = await testDbClient.rpc(
      "sweep_stale_events",
      { p_limit: 500 },
    );
    assertEquals(sweepError, null);
    // The sweep is table-wide, so the counters are asserted as lower bounds —
    // a row seeded by another test would otherwise make this flaky. The
    // per-row states below are the exact contract.
    assert(result![0].requeued >= 2);
    assert(result![0].dead_lettered >= 2);

    const { data: rows } = await testDbClient
      .from("inbox_events")
      .select("source_message_id, sync_status, retry_count, sync_error_log")
      .eq("source_channel_id", channel);

    const byId = new Map(rows!.map((r) => [r.source_message_id, r]));
    assertEquals(byId.get("s_failed")?.sync_status, "pending");
    assertEquals(byId.get("s_processing")?.sync_status, "pending");
    assertEquals(byId.get("s_exhausted_failed")?.sync_status, "dead_letter");
    assertEquals(
      byId.get("s_exhausted_processing")?.sync_status,
      "dead_letter",
    );
    assertEquals(byId.get("s_fresh")?.sync_status, "failed");

    // The reason the row died is the whole point of the dead-letter surface.
    assertEquals(
      byId.get("s_exhausted_failed")?.sync_error_log,
      "HubSpot VALIDATION_ERROR",
    );
  } finally {
    await testDbClient.from("inbox_events").delete().eq(
      "source_channel_id",
      channel,
    );
    teardown();
  }
});

Deno.test("Recovery - Sweep Reclaims a NULL retry_count Row", async (): Promise<void> => {
  const { testDbClient, teardown } = setupWorkerEnvironment();
  const channel = "rec_sweep_null";

  // retry_count is nullable. The previous predicate filtered on
  // `retry_count < 5`, which is NULL-false, while claim_pending_events
  // coalesces — so a NULL-counter row was swept by neither and stalled
  // permanently in a non-terminal state.
  try {
    const { error: seedError } = await testDbClient
      .from("inbox_events")
      .insert(
        seedPayload(channel, [{
          source_message_id: "null_rc",
          sync_status: "failed",
          retry_count: null,
          updated_at: minutesAgo(10),
        }]),
      );
    assertEquals(seedError, null);

    const { error: sweepError } = await testDbClient.rpc("sweep_stale_events", {
      p_limit: 500,
    });
    assertEquals(sweepError, null);

    const { data: rows } = await testDbClient
      .from("inbox_events")
      .select("sync_status")
      .eq("source_channel_id", channel);

    assertEquals(rows?.[0].sync_status, "pending");
  } finally {
    await testDbClient.from("inbox_events").delete().eq(
      "source_channel_id",
      channel,
    );
    teardown();
  }
});

Deno.test("Recovery - Sweep Leaves Terminal States Alone", async (): Promise<void> => {
  const { testDbClient, teardown } = setupWorkerEnvironment();
  const channel = "rec_sweep_terminal";
  const terminal = ["synced", "ignored", "no_action", "dead_letter"];

  try {
    const { error: seedError } = await testDbClient
      .from("inbox_events")
      .insert(
        seedPayload(
          channel,
          terminal.map((status) => ({
            source_message_id: `t_${status}`,
            sync_status: status,
            retry_count: 1,
            updated_at: minutesAgo(60),
          })),
        ),
      );
    assertEquals(seedError, null);

    const { error: sweepError } = await testDbClient.rpc("sweep_stale_events", {
      p_limit: 500,
    });
    assertEquals(sweepError, null);

    const { data: rows } = await testDbClient
      .from("inbox_events")
      .select("source_message_id, sync_status")
      .eq("source_channel_id", channel);

    for (const row of rows!) {
      assertEquals(row.sync_status, row.source_message_id.replace("t_", ""));
    }
  } finally {
    await testDbClient.from("inbox_events").delete().eq(
      "source_channel_id",
      channel,
    );
    teardown();
  }
});

Deno.test("Recovery - Sweep Claims Oldest-First", async (): Promise<void> => {
  const { testDbClient, teardown } = setupWorkerEnvironment();
  const channel = "rec_sweep_fifo";

  // created_at order is the reverse of insertion order, and the fixtures are
  // dated far enough back to be the oldest eligible rows in the table — so a
  // limited sweep must take them before anything else, oldest first. An
  // unordered LIMIT runs in heap order and can starve a row indefinitely once
  // the worker falls behind and requeued rows keep re-entering the predicate.
  try {
    const { error: seedError } = await testDbClient
      .from("inbox_events")
      .insert(
        seedPayload(channel, [
          {
            source_message_id: "f_newest",
            sync_status: "failed",
            retry_count: 1,
            created_at: "2020-01-03T00:00:00Z",
            updated_at: minutesAgo(10),
          },
          {
            source_message_id: "f_oldest",
            sync_status: "failed",
            retry_count: 1,
            created_at: "2020-01-01T00:00:00Z",
            updated_at: minutesAgo(10),
          },
          {
            source_message_id: "f_middle",
            sync_status: "failed",
            retry_count: 1,
            created_at: "2020-01-02T00:00:00Z",
            updated_at: minutesAgo(10),
          },
        ]),
      );
    assertEquals(seedError, null);

    const { error: sweepError } = await testDbClient.rpc("sweep_stale_events", {
      p_limit: 2,
    });
    assertEquals(sweepError, null);

    const { data: rows } = await testDbClient
      .from("inbox_events")
      .select("source_message_id, sync_status")
      .eq("source_channel_id", channel);

    const byId = new Map(
      rows!.map((r) => [r.source_message_id, r.sync_status]),
    );
    assertEquals(byId.get("f_oldest"), "pending");
    assertEquals(byId.get("f_middle"), "pending");
    assertEquals(byId.get("f_newest"), "failed");
  } finally {
    await testDbClient.from("inbox_events").delete().eq(
      "source_channel_id",
      channel,
    );
    teardown();
  }
});

Deno.test("Recovery - Redrive Returns Dead Letters to Pending", async (): Promise<void> => {
  const { testDbClient, teardown } = setupWorkerEnvironment();
  const channel = "rec_redrive";

  try {
    const { data: seeded, error: seedError } = await testDbClient
      .from("inbox_events")
      .insert(
        seedPayload(channel, [
          {
            source_message_id: "d_dead",
            sync_status: "dead_letter",
            retry_count: 5,
            sync_error_log: "429 rate limited by HubSpot",
          },
          // Not dead-lettered: a redrive must not touch it.
          {
            source_message_id: "d_synced",
            sync_status: "synced",
            retry_count: 2,
          },
        ]),
      )
      .select("id, source_message_id");
    assertEquals(seedError, null);

    const deadId = seeded!.find((r) => r.source_message_id === "d_dead")!.id;

    const { data: count, error: redriveError } = await testDbClient.rpc(
      "redrive_dead_letters",
      { p_ids: [deadId] },
    );
    assertEquals(redriveError, null);
    assertEquals(count, 1);

    const { data: rows } = await testDbClient
      .from("inbox_events")
      .select(
        "source_message_id, sync_status, retry_count, redrive_count, sync_error_log",
      )
      .eq("source_channel_id", channel);

    const byId = new Map(rows!.map((r) => [r.source_message_id, r]));
    const dead = byId.get("d_dead")!;
    assertEquals(dead.sync_status, "pending");
    // Reset so the row is claimable again, with the replay recorded separately
    // — otherwise the sweep would dead-letter it again on the next pass.
    assertEquals(dead.retry_count, 0);
    assertEquals(dead.redrive_count, 1);
    // Preserved on purpose: it is the forensic record of why the row died, and
    // resetting retry_count already erased the other evidence.
    assertEquals(dead.sync_error_log, "429 rate limited by HubSpot");

    assertEquals(byId.get("d_synced")?.sync_status, "synced");
    assertEquals(byId.get("d_synced")?.redrive_count, 0);
  } finally {
    await testDbClient.from("inbox_events").delete().eq(
      "source_channel_id",
      channel,
    );
    teardown();
  }
});

Deno.test("Recovery - Redrive of an Empty Selection Replays Nothing", async (): Promise<void> => {
  const { testDbClient, teardown } = setupWorkerEnvironment();
  const channel = "rec_redrive_empty";

  // The regression this guards: with a single `p_ids uuid[] default null`
  // signature, `p_ids is null` meant "all", and `array_agg` over zero rows is
  // null — so scripting a redrive from a filter that happened to match nothing
  // replayed the entire dead-letter queue. The targeted overload now selects on
  // `id = any(p_ids)`, which matches no rows for both null and empty input.
  try {
    const { error: seedError } = await testDbClient
      .from("inbox_events")
      .insert(
        seedPayload(
          channel,
          Array.from({ length: 4 }, (_, i) => ({
            source_message_id: `e_${i}`,
            sync_status: "dead_letter",
            retry_count: 5,
          })),
        ),
      );
    assertEquals(seedError, null);

    const { data: count, error: redriveError } = await testDbClient.rpc(
      "redrive_dead_letters",
      { p_ids: [] },
    );
    assertEquals(redriveError, null);
    assertEquals(count, 0);

    const { data: rows } = await testDbClient
      .from("inbox_events")
      .select("sync_status, retry_count, redrive_count")
      .eq("source_channel_id", channel);

    assertEquals(rows?.length, 4);
    assert(
      rows!.every((r) =>
        r.sync_status === "dead_letter" && r.retry_count === 5 &&
        r.redrive_count === 0
      ),
    );
  } finally {
    await testDbClient.from("inbox_events").delete().eq(
      "source_channel_id",
      channel,
    );
    teardown();
  }
});

Deno.test("Recovery - Retention Redacts Finished Payloads Only", async (): Promise<void> => {
  const { testDbClient, teardown } = setupWorkerEnvironment();
  const channel = "rec_retention";
  const old = new Date(Date.now() - 200 * 24 * 60 * 60_000).toISOString();

  try {
    const { error: seedError } = await testDbClient
      .from("inbox_events")
      .insert(
        seedPayload(channel, [
          // Finished and past the window: redacted.
          {
            source_message_id: "r_synced",
            sync_status: "synced",
            created_at: old,
          },
          {
            source_message_id: "r_ignored",
            sync_status: "ignored",
            created_at: old,
          },
          // Old but unresolved — a redrive may still need the payload.
          {
            source_message_id: "r_dead",
            sync_status: "dead_letter",
            retry_count: 5,
            created_at: old,
          },
          // Old but mid-flight: raw_payload is the worker's own input.
          {
            source_message_id: "r_failed",
            sync_status: "failed",
            retry_count: 1,
            created_at: old,
          },
          // Recorded-but-never-processed, past the window: redacted. Nothing
          // will ever reprocess one of these from its payload, so unlike a
          // dead letter there is no recoverability being traded away — and
          // these are the highest-volume payloads in the table.
          {
            source_message_id: "r_unsupported",
            sync_status: "unsupported",
            created_at: old,
            sync_error_log: "unsupported_update_type:callback_query",
          },
          // Finished but inside the window.
          { source_message_id: "r_recent", sync_status: "synced" },
        ]),
      );
    assertEquals(seedError, null);

    const { data: count, error: redactError } = await testDbClient.rpc(
      "redact_expired_payloads",
    );
    assertEquals(redactError, null);
    assert(count! >= 2);

    const { data: rows } = await testDbClient
      .from("inbox_events")
      .select("source_message_id, raw_payload")
      .eq("source_channel_id", channel);

    const byId = new Map(
      rows!.map((r) => [r.source_message_id, r.raw_payload]),
    );
    assertEquals(byId.get("r_synced"), "[REDACTED]");
    assertEquals(byId.get("r_ignored"), "[REDACTED]");
    assertEquals(byId.get("r_unsupported"), "[REDACTED]");
    assertEquals(byId.get("r_dead"), "Recovery fixture.");
    assertEquals(byId.get("r_failed"), "Recovery fixture.");
    assertEquals(byId.get("r_recent"), "Recovery fixture.");

    // Redaction must not disturb the ledger the DLQ sweep and audit trail read.
    const { data: dead } = await testDbClient
      .from("inbox_events")
      .select("sync_status, retry_count")
      .eq("source_channel_id", channel)
      .eq("source_message_id", "r_synced");
    assertEquals(dead?.[0].sync_status, "synced");
  } finally {
    await testDbClient.from("inbox_events").delete().eq(
      "source_channel_id",
      channel,
    );
    teardown();
  }
});

Deno.test("Recovery - Health View Reports Every Status", async (): Promise<void> => {
  const { testDbClient, teardown } = setupWorkerEnvironment();
  const channel = "rec_health";
  const DEAD_COUNT = 3;

  try {
    const { data: before, error: viewError } = await testDbClient
      .from("inbox_pipeline_health")
      .select("sync_status, row_count");
    assertEquals(viewError, null);

    // Every state is always present, including with a count of zero: a
    // monitoring check that alerts on a missing row goes quiet exactly when
    // the pipeline stops producing that state. Asserting the exact count also
    // catches a state added to the CHECK constraint but not to this view.
    assertEquals(before?.length, 8);
    assertEquals(
      before!.map((r) => r.sync_status).sort(),
      [
        "dead_letter",
        "failed",
        "ignored",
        "no_action",
        "pending",
        "processing",
        "synced",
        "unsupported",
      ],
    );
    const baseline = Number(
      before!.find((r) => r.sync_status === "dead_letter")!.row_count,
    );

    const { error: seedError } = await testDbClient
      .from("inbox_events")
      .insert(
        seedPayload(
          channel,
          Array.from({ length: DEAD_COUNT }, (_, i) => ({
            source_message_id: `h_${i}`,
            sync_status: "dead_letter",
            retry_count: 5,
          })),
        ),
      );
    assertEquals(seedError, null);

    const { data: after } = await testDbClient
      .from("inbox_pipeline_health")
      .select("sync_status, row_count, oldest_age_seconds");

    const deadRow = after!.find((r) => r.sync_status === "dead_letter")!;
    assertEquals(Number(deadRow.row_count) - baseline, DEAD_COUNT);
    assert(deadRow.oldest_age_seconds !== null);

    // The triage view carries the failure reason and the source coordinates,
    // and deliberately omits raw_payload.
    const { data: deadLetters } = await testDbClient
      .from("inbox_dead_letters")
      .select("*")
      .eq("source_channel_id", channel);
    assertEquals(deadLetters?.length, DEAD_COUNT);
    assert(!Object.hasOwn(deadLetters![0], "raw_payload"));
  } finally {
    await testDbClient.from("inbox_events").delete().eq(
      "source_channel_id",
      channel,
    );
    teardown();
  }
});

Deno.test("Recovery - Unsupported Rows Are Never Claimed", async (): Promise<void> => {
  const { testDbClient, teardown } = setupWorkerEnvironment();
  const channel = "rec_unsupported_claim";

  try {
    const { error: seedError } = await testDbClient
      .from("inbox_events")
      .insert(
        seedPayload(channel, [
          {
            source_message_id: "u_unsupported",
            sync_status: "unsupported",
            sync_error_log: "unsupported_update_type:my_chat_member",
          },
          { source_message_id: "u_pending", sync_status: "pending" },
        ]),
      );
    assertEquals(seedError, null);

    const { data: claimed, error: claimError } = await testDbClient.rpc(
      "claim_pending_events",
      { batch_size: 10 },
    );
    assertEquals(claimError, null);

    // 'unsupported' is terminal at birth. The claim takes only 'pending', so a
    // recorded-but-unprocessable row can never consume an attempt, and its
    // presence in the table cannot slow the queue down.
    const claimedIds = (claimed ?? []).map((r: { source_message_id: string }) =>
      r.source_message_id
    );
    assert(claimedIds.includes("u_pending"));
    assert(!claimedIds.includes("u_unsupported"));

    const { data: after } = await testDbClient
      .from("inbox_events")
      .select("source_message_id, sync_status, retry_count")
      .eq("source_channel_id", channel);

    const row = after!.find((r) => r.source_message_id === "u_unsupported")!;
    assertEquals(row.sync_status, "unsupported");
    assertEquals(row.retry_count, 0);
  } finally {
    await testDbClient.from("inbox_events").delete().eq(
      "source_channel_id",
      channel,
    );
    teardown();
  }
});

Deno.test("Recovery - Unsupported Summary Ranks Coverage Gaps by Reason", async (): Promise<void> => {
  const { testDbClient, teardown } = setupWorkerEnvironment();
  const channel = "rec_unsupported_summary";
  const reason = `unsupported_update_type:test_${Date.now()}`;

  try {
    const { error: seedError } = await testDbClient
      .from("inbox_events")
      .insert(
        seedPayload(
          channel,
          Array.from({ length: 3 }, (_, i) => ({
            source_message_id: `s_${i}`,
            sync_status: "unsupported",
            sync_error_log: reason,
          })),
        ),
      );
    assertEquals(seedError, null);

    // The view is the whole reason these rows are persisted: it turns silent
    // loss into a ranked worklist of which update types to support next.
    const { data: summary, error: viewError } = await testDbClient
      .from("inbox_unsupported_summary")
      .select("reason, row_count, first_seen, last_seen")
      .eq("reason", reason);
    assertEquals(viewError, null);
    assertEquals(summary?.length, 1);
    assertEquals(Number(summary![0].row_count), 3);
    assert(summary![0].first_seen !== null);
    assert(summary![0].last_seen !== null);
  } finally {
    await testDbClient.from("inbox_events").delete().eq(
      "source_channel_id",
      channel,
    );
    teardown();
  }
});

Deno.test("Recovery - Media-Only Event Skips Extraction and Keeps Its Attachment", async (): Promise<void> => {
  const { testDbClient, originalFetch, teardown } = setupWorkerEnvironment();
  const channel = "rec_media_only";
  let openAiCalled = false;

  Deno.env.set("WORKER_TIMEOUT_MS", "15000");
  // Without a token the adapter skips the transfer entirely, which would make
  // this test pass its no_action assertion while proving nothing about media.
  Deno.env.set("TELEGRAM_BOT_TOKEN", "mock-bot-token");

  // Strict mock: the local stack and Telegram are allowed, OpenAI is recorded
  // rather than refused so the assertion below names the real failure ("we
  // paid for an extraction") instead of surfacing as an opaque mock violation.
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
      openAiCalled = true;
      return Promise.resolve(
        new Response(
          openAiResponsesPayload({
            triage_category: "spam_or_noise",
            urgency: "low",
            lead_pain_point: null,
            confidence_score: 0.1,
            extracted_entities: {
              estimated_budget: null,
              estimated_timeline: null,
              company_name: null,
              technical_tags: [],
              project_type: null,
              is_recurring_revenue: null,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
    }
    if (url.includes("api.telegram.org")) {
      if (url.includes("/getFile")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              ok: true,
              result: { file_path: "voice/note.ogg" },
            }),
            { status: 200 },
          ),
        );
      }
      if (url.includes("/file/bot")) {
        return Promise.resolve(
          new Response("mock voice note", {
            status: 200,
            headers: { "Content-Type": "audio/ogg" },
          }),
        );
      }
    }
    throw new Error(
      `[Strict Mock Violation] Unhandled network call to: ${url}`,
    );
  };

  try {
    // A voice note posted with no caption: empty raw_payload is how the
    // ingestion boundary reports "real event, no words in it".
    const { error: seedError } = await testDbClient
      .from("inbox_events")
      .insert(
        seedPayload(channel, [
          { source_message_id: "mo_1", sync_status: "pending" },
        ]).map((row) => ({
          ...row,
          raw_payload: "",
          source_media_ref: "VOICE_FILE_ID",
        })),
      );
    assertEquals(seedError, null);

    const response = await WorkerRouter.fetch(wakeUpRequest());
    assertEquals(response.status, 200);
    if (activeBackgroundTask) await activeBackgroundTask;

    const { data: rows } = await testDbClient
      .from("inbox_events")
      .select("sync_status, attachment_url, extracted_entities, intent")
      .eq("source_channel_id", channel);

    assertEquals(rows?.length, 1);
    const row = rows![0];

    // The point of the whole branch: no words means nothing to extract, so the
    // request is never made. Previously this row reached OpenAI with a bare
    // "[MEDIA ATTACHED]" marker as its entire input and was scored as noise.
    assertEquals(
      openAiCalled,
      false,
      "extraction was called for an event with no text",
    );
    assertEquals(row.sync_status, "no_action");
    assertEquals(row.intent, null);

    // The attachment is still transferred and addressable — that is what makes
    // this different from discarding the event.
    assert(
      typeof row.attachment_url === "string" && row.attachment_url.length > 0,
      "media-only event lost its attachment",
    );
  } finally {
    await testDbClient.from("inbox_events").delete().eq(
      "source_channel_id",
      channel,
    );
    teardown();
  }
});
