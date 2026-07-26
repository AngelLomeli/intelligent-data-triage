# Roadmap

This is the reference implementation of IDTP: a database-native inbox pipeline
demonstrated end-to-end with Telegram (source), OpenAI (cognitive), and HubSpot
(destination) adapters. The near-term direction:

## Queue dispatch → pgmq

The current release dispatches work with a hand-rolled state machine:
`FOR UPDATE SKIP LOCKED` claims, a `pg_cron` recovery sweep, and claim-time
attempt accounting. It works, it's tested, and building it made its failure
modes legible — several of which we found and fixed the hard way (see
[docs/pgnet_vs_cdc.md](docs/pgnet_vs_cdc.md) for the full analysis).

The lesson from that analysis: the failure classes of a bespoke queue are
exactly the feature list of [pgmq](https://supabase.com/docs/guides/queues/pgmq)
(visibility timeouts, crash-safe delivery, a native `read_ct` attempt counter).
A planned release migrates dispatch internals to pgmq while keeping
`inbox_events` as the system of record — the idempotency constraint, audit
trail, and extraction cache stay exactly where they are, because pgmq is a
queue, not a ledger. The current implementation is preserved in `main`'s history
as the from-primitives reference.

## Pluggable intelligence layer

The `CognitiveAdapter` interface already isolates the LLM. Planned: an Anthropic
adapter and a configurable base URL on the OpenAI adapter (enabling any
OpenAI-compatible endpoint), so the extraction layer is demonstrably not
vendor-locked.

The OpenAI SDK is on `openai@6` (resolved 6.45.0). The v6 major drops
`node-fetch` for builtin `fetch` and ships zero dependencies, which suits the
Deno edge runtime; the adapter's surface (`responses.create`, `output_text`,
`OpenAI.APIError.code`) was unchanged by the bump. `openai.test.ts` pins that
surface offline and passed identically against v5 and v6, which is how the
upgrade was verified to be non-breaking. Both lockfiles (root and
`supabase/functions/`) were updated; see the two-lockfile note in
`.agents/AGENTS.md`. Note `@supabase/functions-js` pulls in `openai@4.104.0`
transitively (type-only, unused at runtime) — the adapter's `openai@6` (6.45.0)
is the version actually in the module graph; confirm with `deno info`.

## Hardening backlog

The original backlog is fully resolved: constant-time webhook-secret comparison
(`timingSafeEqual`), `is_recurring_revenue` coerced to HubSpot's `"true"`/
`"false"` enum strings, `general_inquiry` events now land in a dedicated
`no_action` terminal state instead of a hollow `synced`, `fetchWithRetry`
synthesizes a real `Response` on network-layer errors, and the unused
`@supabase/server` import mapping was removed. New rough edges should be tracked
here as they are found.

### Open: no rate limit on the uncredentialed Telegram→OpenAI path

Telegram webhook auth (the shared secret token) proves a request came from
Telegram, not that a given sender is authorized to spend OpenAI budget. The only
cost bound today is per-call input truncation — there is no per-sender rate
limit and no global daily extraction budget, so an open bot facing a public
group is one enthusiastic (or malicious) sender away from an unbounded OpenAI
bill. Pre-GA, add per-sender rate limiting and a global daily extraction cap; if
the bot isn't meant to be open, an allowlist of permitted Telegram chat IDs is
the stronger fix.

### Resolved: `withTimeout` double-executed PostgREST builders

`withTimeout` (`supabase/functions/_shared/utils.ts`) used to subscribe to its
input twice: once in the late-rejection swallow and once inside the
`Promise.race`. Harmless for a native `Promise`, but PostgREST query builders
are bare thenables whose `then()` starts a fresh HTTP request on every
subscription (verified against the pinned `postgrest-js@2.108.2` with a
counting-fetch probe), so the ingest insert in `ingest-webhook/index.ts` ran its
`INSERT` twice per accepted webhook — absorbed by the composite unique
constraint, at the cost of doubled ingest write load and occasional spurious
"Idempotency hit" logs for brand-new events. `withTimeout` now resolves its
input exactly once and shares that single promise between the swallow and the
race; `supabase/functions/_shared/utils.test.ts` pins the subscribe-once
contract with counting thenables, and the `test:unit` tier now also discovers
`_shared` tests. Wrapping further PostgREST builders in `withTimeout` (e.g. the
worker's `claim_pending_events` RPC) is safe again.

### Resolved: integration suite raced by a served worker

The integration tier seeds rows that fire the real `on_event_inserted` trigger,
and the `pg_net` wake-up ping carries no row IDs — so any worker reachable on
the local stack answered it and claimed the batch via `claim_pending_events`,
racing the in-process worker under test. Running `supabase functions serve`
(`cd supabase/functions && deno task start`) alongside the suite was enough to
trigger it: 3 of 10 runs failed, versus 0 of 15 with nothing served. The rival
worker runs unmocked against the real `supabase/functions/.env`, so stolen rows
cost real OpenAI extractions and would have written real CRM records had the
local HubSpot token authenticated. The symptom — a row left in `processing` —
misdirects toward `SKIP LOCKED` or `withTimeout` rather than the environment.
`event-worker.test.ts` now probes the worker URL at module load and refuses to
run unless Kong returns 503 (no edge-runtime upstream); 401, 500, and 502 all
indicate a live worker. Note this is detection, not isolation: the structural
fix is a dedicated test stack.

### Resolved: `invoke_worker_webhook()` failed open on missing vault secrets

The dispatch function substituted a local development URL and the well-known
token `local_dev_fallback_unsecured` whenever a vault lookup missed, so a
production deploy with a typo'd secret name stalled silently: pings went to a
host that does not resolve, rows accumulated in `pending`, and the recovery cron
re-pinged the same dead address every five minutes with nothing in the logs. The
fallback also coupled environments — any database carrying this schema pinged
port 54321 on the Docker host regardless of whose worker was there, which is
what made a second local stack leak into a dev environment.

`20260722183755_harden_worker_dispatch_config.sql` removes both fallbacks: a
missing or blank secret now raises a warning naming it and skips dispatch.
Crucially it does not raise an exception — the function runs inside the
`on_event_inserted` trigger, so raising would roll back the ingest and drop the
event, which is worse than the stall it would report. (The first draft of the
fix did exactly that: `missing || 'event_worker_url'` resolved to
`anyarray || anyarray` and aborted the insert with "malformed array literal",
caught by testing the misconfigured path rather than only the happy one.)
`public.worker_dispatch_config()` gives operators a presence check for the
deploy guide, and `supabase/seed.sql` now provisions both secrets so local
development is explicitly configured rather than relying on a fallback.

### Resolved: failure writes discarded their own errors

`supabase-js` reports write failures in-band rather than throwing, and the two
failure paths in `event-worker/index.ts` — the cognitive-error DLQ write and the
batch handler's last-resort write — ignored the returned error. Both are the
code whose entire job is recording why an attempt failed, which made them the
only paths in the system that could fail without a trace: the row stayed in
`processing`, the reason was discarded, and the `pg_cron` stale sweep reclaimed
it minutes later with nothing in the logs connecting the two. Both now check the
error and log the row id, the state they were trying to record, and the
underlying write error. The sweep remains the recovery mechanism — the fix is
about the trail, not the recovery. `event-worker.test.ts` pins it by rejecting
the row-state `PATCH` while letting the claim, reads and cleanup through, then
asserting the row is genuinely stranded in `processing` _and_ that the reason
reached the logs (verified failing against the previous implementation).

### Resolved: media fetch bypassed `fetchWithRetry`, losing attachments on 429

`TelegramAdapter.fetchMediaStream` called bare `fetch`, contrary to the
`.agents/AGENTS.md` rule that all external calls go through `fetchWithRetry`.
The cost was not just inconsistency: Telegram answers a rate-limited `getFile`
with `ok: false`, which the adapter mapped to `null`, so the worker synced the
row as `synced` with no attachment and no log line — a transient 429 silently
and permanently dropped the file. Both calls now use `fetchWithRetry`, and
failures are split by kind: transient statuses (429/5xx) throw after backoff is
exhausted, so the row fails and the bounded retry redoes only the transfer (the
extraction is already cached); permanent refusals (4xx or an `ok: false`
payload, most often the Bot API's 20 MB `getFile` ceiling) return null so the
event still reaches the CRM without its attachment rather than burning the retry
budget on a transfer that can never succeed. Pinned by four adapter-level unit
tests in the offline tier (`telegram.test.ts`), which collapse the retry backoff
so they stay fast; two of them fail against the previous bare-`fetch`
implementation.

### Resolved: `claim_pending_events` was not FIFO

The claim CTE selected `pending` rows with no `ORDER BY`, leaving Postgres free
to return them in heap order. Under a sustained backlog that is no fairness
guarantee — a row can sit unclaimed indefinitely while newer rows are drained
ahead of it. `20260723000429_claim_pending_events_fifo.sql` adds
`order by created_at` so the claim is oldest-first (and because a retried row
keeps its original `created_at`, a requeued failure is prioritized over fresh
arrivals rather than starved by them), backed by a partial index
`idx_events_pending_created_at on (created_at) where sync_status = 'pending'` so
the ordered scan doesn't sort the whole backlog on every claim — confirmed via
`EXPLAIN` (an ordered index scan with no `Sort` node). The `ORDER BY` decides
_which_ rows are claimed, not the order `RETURNING` emits them; the worker
processes a batch concurrently and does not depend on order. Pinned by an
integration test that seeds rows whose `created_at` order is the reverse of
their insertion order and asserts the oldest are claimed first (verified failing
against the previous implementation). The DLQ sweep in the base migration has a
milder, self-limiting cousin of this (its `LIMIT 10` requeue is also unordered),
but requeued rows leave the stale predicate immediately and rows exit at
`retry_count = 5`, so it cannot starve a row the way an unordered claim could;
left as-is to keep this change scoped to the claim.

### Resolved: functions config could not be type-checked

`deno check --config supabase/functions/deno.json` failed with
`TS2304: Cannot find name 'EdgeRuntime'`. The `EdgeRuntime` global is declared
in `_shared/globals.d.ts`, which the root `deno.json` wires in via
`compilerOptions.types` but `functions/deno.json` did not — so the config that
governs `supabase functions serve` and the edge deploy could not type-check the
worker at all. (The test tasks run under the root config, so the suite never
surfaced it.) Adding the same `compilerOptions.types` entry to
`functions/deno.json`, with the path relative to that file
(`./_shared/globals.d.ts`), makes both configs type-check clean. Runtime is
unaffected — `types` only supplies ambient declarations for the checker, and the
edge runtime provides `EdgeRuntime` regardless.

### Resolved: HubSpot failures recorded no status or body

Every HubSpot create failure threw a bare `Failed to create X in HubSpot`, and
that string is what the worker writes to `sync_error_log` — so a real
misconfiguration (a wrong `hubspot_owner_id`, an unprovisioned custom property)
was undiagnosable from the row: no HTTP status, none of HubSpot's own
`message`/`category` error detail. A `describeFailure` helper now reads the
error body (safe on the failure path — `parseJsonResponse` only runs on
success), extracts HubSpot's `message` and `category` for JSON bodies, falls
back to raw text for non-JSON (gateway) responses, caps the length so a stray
HTML page can't bloat the row, and prefixes the HTTP status. The five throw
sites (contact/company/deal/ticket creates and the 409-fallback) append it while
keeping their original prefixes, so existing assertions still hold. Pinned by
`hubspot.test.ts` (offline, stubbed fetch), verified failing against the
previous bare-message implementation. The general rule — failures must carry the
status and body, not a generic label — is codified in `.agents/AGENTS.md`.

### Resolved: the payload cap could be bypassed by a chunked body

The 5 MB limit was enforced only against the `Content-Length` header. A request
using `Transfer-Encoding: chunked` carries no `Content-Length`, so it slipped
past the check and `normalizePayload`'s `req.text()` buffered the whole body,
defeating the memory protection the cap exists to provide (post-auth and
Telegram-only in practice, but the security doc's "rejected before memory
allocation" claim was not actually true for a chunked body). The ingestion
boundary now reads the body through `readBodyCapped`, which streams it chunk by
chunk and aborts once the running total exceeds the cap; the `Content-Length`
check stays as a fast-path. `normalizePayload` was changed to take the
already-read body string rather than the `Request`, so the size policy lives at
the boundary and the adapter never touches the stream. A unit test sends a 7 MiB
streamed body with no `Content-Length` and asserts `413` (verified red against
the header-only implementation, which returned `200`).

### Resolved: final write gate had a TOCTOU window

The worker's final write checked `signal.aborted` and then wrote, so a
continuation that passed the check could still have its write land after the
batch handler had already marked the row `failed` on timeout — clobbering the
terminal state. All three worker row-state writes now compare-and-set on
`.eq("sync_status", "processing")`, making terminal state write-once: whichever
path first moves the row out of `processing` wins, and a stale write no-ops. The
timing-based zombie-write guard becomes a deterministic DB-level guarantee, and
the slow-worker-vs-cron case (a late write after the sweep requeued the row)
resolves cleanly too. The rule is codified in `.agents/AGENTS.md`; the race is
timing-dependent to trigger, so it rests on the existing zombie-write test plus
the predicate being correct by construction.
