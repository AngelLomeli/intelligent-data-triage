# Intelligent Data Triage Platform (IDTP) Agent Rules

## 1. Telemetry & Console Standards

All edge functions must use the centralized `logger` utility from
`$shared/utils.ts`. Do NOT use standard `console.log`, `console.warn`, or
`console.error`.

**Format:** Every structural log entry must adhere to this exact JSON layout to
ensure seamless SIEM ingestion:

```typescript
logger({
  level: "info" | "warn" | "error",
  service: "ServiceName_Component",
  message: "Action description...",
  context: { optional: "metadata" },
});
```

## 2. API Design & External Services

- All external API interactions (HubSpot, OpenAI, Telegram) must be wrapped in
  `fetchWithRetry` to implement jittered exponential backoff for rate limit
  protection.
- Network and database operations must use timeouts (`withTimeout`) to prevent
  hanging promises from exhausting edge function runtime limits. (`withTimeout`
  is a per-call timeout with cancellation, not a circuit breaker — it holds no
  cross-call failure state.)
- **HubSpot Date Properties:** HubSpot CRM is notoriously strict with date
  properties. Always use the `YYYY-MM-DD` string format (e.g.,
  `date.toISOString().split('T')[0]`) for Date-type properties to avoid
  cross-platform timezone offsets and validation rejections.
- **Failures must carry their evidence.** When an external call fails, the error
  a worker records ends up in `sync_error_log` and is often the only forensic
  trace. Include the HTTP status and the response body (these APIs return a
  `message`/`category` naming the offending field) rather than a generic label
  like "Failed to create X" — the difference is a diagnosable row versus an
  undiagnosable one. Cap the length so a stray HTML gateway page can't bloat the
  row.

## 3. Database & State Machine

- Never perform bulk status updates without `FOR UPDATE SKIP LOCKED` to prevent
  concurrent isolates from executing duplicate workloads.
- **Claim oldest-first:** a batch-claim query that selects `pending` rows must
  `ORDER BY created_at` before `LIMIT ... FOR UPDATE SKIP LOCKED`. Without it
  the claim runs in heap order, which under a sustained backlog can starve a row
  indefinitely while newer rows are drained ahead of it. The ordering decides
  _which_ rows are claimed, not the order they are returned.
- **Attempt accounting:** `retry_count` counts processing attempts and is
  incremented in exactly one place — `claim_pending_events`, at claim time.
  Never add increments to individual failure paths in the worker: per-path
  accounting misses paths (a crashed isolate writes nothing at all), and any
  missed path lets the DLQ sweeper requeue the row forever.
- Avoid deleting rows. Always utilize terminal states (`synced`, `failed`,
  `ignored`, `no_action`, `dead_letter`) for accurate observability and
  dead-letter queue sweeps. `synced` means a destination record exists;
  `no_action` means the event was processed successfully but intentionally
  produced no destination record.
- **`dead_letter` is written by the sweep alone.** It means "exhausted the
  attempt cap", which only the component that counts attempts can know. The
  worker's terminal writes stay compare-and-set out of `processing` and must
  never assign it — a worker that dead-letters its own row would do so without
  knowing whether the sweep intended to grant it another attempt. Keeping the
  two separate is also what makes `failed` honest: it now means "will be
  retried", so a row sitting there is mid-recovery rather than lost.
- **A recovery predicate must tolerate a NULL counter.** `retry_count` is
  nullable, and `retry_count < 5` is NULL-false — a predicate written that way
  silently excludes the row from its own sweep while `claim_pending_events`
  (which coalesces) still counts it. Use `coalesce(retry_count, 0)` on both
  sides of any attempt-cap comparison.
- **Keep the redundant `sync_status in (...)` on the sweep's claim.** It exists
  so the planner can use the partial index for ordering; without it a bare
  `(A and X) or (B and Y)` is not provably implied by the index predicate and
  the plan degrades to a BitmapOr that materializes and sorts the entire
  eligible set. Measured on a 50k backlog: 16.8 ms and scaling with the backlog,
  versus 0.057 ms and constant. It looks removable and is not; verify with
  `EXPLAIN` before touching it.
- **Terminal writes are compare-and-set.** Any worker write that moves a row to
  a terminal state must include `.eq("sync_status", "processing")`. The worker
  runs in a warm isolate whose timed-out continuation can outlive its budget; a
  bare `.eq("id", …)` update lets that abandoned attempt clobber the terminal
  state the batch handler already wrote on timeout. The predicate makes terminal
  state write-once — first writer out of `processing` wins, and a stale write
  no-ops instead of racing.
- **Dead-Letter Queue (DLQ) Amplification:** Never use `FOR EACH ROW` triggers
  to invoke `pg_net` webhook pings on status updates (e.g., `failed` ->
  `pending`). This creates a rate-limit amplification loop (DDoS effect) during
  `pg_cron` sweeps. `pg_cron` jobs must explicitly call the worker wake-up
  function exactly _once_ per batch after sweeping.
- **Views over `inbox_events` must set `security_invoker = true`.** A view
  defaults to running with its owner's privileges, which reads straight through
  the deny-by-default RLS on the table and hands any role holding `select` on
  the view a readable copy of the inbox. Pair it with an explicit
  `revoke ... from public, anon, authenticated` and a grant to `service_role`;
  the default ACL happens to withhold `select` today, but that depends on which
  role applies the migration.
- **The ingestion boundary records what it cannot process; it does not drop
  it.** A source adapter returns `discard` only when there is genuinely nothing
  to record — an empty or unparseable body, traffic refused by the allowlist, or
  an update with no stable idempotency key. Anything recognized as a real
  inbound event but not turnable into a work item is `record`, which persists it
  as `unsupported` with a machine-readable reason. Collapsing "cannot process"
  and "nothing here" into one return value is what made ingest loss invisible: a
  dropped update leaves nothing to count and nothing to replay, unlike a dead
  letter.
- **Adding a `sync_status` value means touching four places, not one.** The
  CHECK constraint, the `inbox_pipeline_health` `VALUES` list (states are
  enumerated so a state with no rows still reports zero — one missing from the
  list is invisible), the `redact_expired_payloads` state list if the state is
  terminal (or its payloads are retained forever), and the `on_event_inserted`
  trigger's `WHEN` clause if rows can be born in it. Each of these fails
  silently rather than loudly.

## 4. Edge Function Architecture

- **A wake-up is a doorbell, not a work item.** The ping carries no row IDs, and
  the sweeper sends exactly one per run. A worker that claims a single batch and
  returns therefore caps recovery at the cron interval no matter how idle it is.
  Drain in a loop instead: keep claiming while each batch comes back full, and
  stop when a batch is partial (the queue is empty) or when the remaining budget
  can no longer fit another full-row timeout. Bound the loop with a batch-level
  deadline — never let per-row budgets multiply into an unbounded isolate.
- **One batch per wake-up is the floor.** Evaluate that budget check only after
  a batch has already run. Checking it first means a budget smaller than one
  row's timeout claims nothing at all, and the worker answers every ping by
  doing nothing while rows pile up in `pending` — a total stall whose only trace
  is a log line. Keeping the first batch unconditional also makes the loop a
  strict superset of the single-claim behavior it replaced, so no budget value
  can make throughput worse than not having it. Warn when a budget is set below
  the row timeout; it is nearly always accidental.
- **Dependency Injection & V8 Isolates:** Never use module-level singletons
  (e.g., `let supabaseAdminInstance`) for database clients that rely on
  environment variables directly inside the module. In a warm V8 isolate pool,
  this state can leak across concurrent invocations. Always pass environment
  configurations into centralized factory functions or use strict Dependency
  Injection.
- **Two lockfiles:** there are two `deno.lock` files. The root one governs the
  test tasks; `supabase/functions/deno.lock` governs `supabase functions serve`
  and the edge deploy (`config.toml` sets
  `import_map = "./functions/deno.json"`). A dependency version change in
  `functions/deno.json` must update **both** — a root-only update leaves
  production pinned to the old version while the tests pass on the new one.
  Verify with `deno info <entrypoint>` that the intended version is actually in
  the module graph, not just present in the lock. Note `@supabase/functions-js`
  pulls in `openai@4.104.0` transitively (type-only, unused at runtime); the
  adapter's `openai@6` (6.45.0) is the version actually in the module graph.
- **External SDK contracts get an offline unit test.** Each adapter pins the
  exact third-party surface it depends on with a `*.test.ts` beside it
  (`openai.test.ts`, `telegram.test.ts`, `hubspot.test.ts`) that stubs
  `globalThis.fetch`. These are the drift detectors for an SDK major bump: run
  them against the new version before trusting it, and keep them green.

## 5. Version Control Workflow

- **Branch-first on `main`.** When starting any change while on `main`, create a
  feature branch _before_ the first edit. `main` does not take direct commits;
  work lands through a pull request. This is not a style preference — a ruleset
  on the default branch enforces it with an empty bypass list, so a direct push
  is rejected rather than merely discouraged, and discovering that after the
  work is done means moving commits off `main` by hand.
- **Land via squash-merge.** Squash is the only merge method the ruleset allows,
  and the branch history is required to be linear. Write the squash commit
  message for the reader of `git log`, not as a concatenation of the branch's
  work-in-progress subjects.
- **Both CI checks are required, on purpose.** `Lint, Format, and Unit Tests`
  and `Integration Tests (local Supabase stack)` are both required status
  checks. The integration job declares `needs: lint-and-unit`, so a lint failure
  _skips_ integration — and GitHub counts a skipped required check as passing.
  Requiring only the integration check would let lint failures through.
- **Never rewrite published history.** Rewriting `main` was a legitimate tool
  while the repository was unpublished and had no downstream consumers; once it
  is public that becomes a hard no. Force pushes to the default branch are
  already blocked by the ruleset, so anything pushed gets corrected by a
  follow-up commit rather than an amended or re-chained one.
