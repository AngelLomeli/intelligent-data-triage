# Roadmap

This is the reference implementation of IDTP: a database-native inbox pipeline
demonstrated end-to-end with Telegram (source), OpenAI (cognitive), and HubSpot
(destination) adapters. The near-term direction:

## Album grouping

**The remaining piece of ingest coverage, and the recommended next release.**
The accountability work below closed the silent-loss half of this; what is left
is the part that was always the hard part.

`media_group_id` is now carried on the parsed message but nothing groups by it.
Telegram delivers an album as N separate updates, typically with the caption on
only the first, so one album still becomes N rows: each pays for its own OpenAI
extraction, the caption-less siblings now land in `no_action` with their media
stored rather than being scored as noise, and no single CRM record carries the
whole post. The idempotency key (`source_channel_id`, `source_message_id`) is
per-message, which is the wrong granularity for what a user experiences as one
lead.

This is genuinely harder than the rest of ingest coverage, which is why it was
deliberately deferred rather than rushed in alongside it:

- **Telegram sends no "album complete" signal.** Grouping needs a debounce
  window, which means a row can no longer be processed the moment it arrives — a
  real change to the claim path, not just the adapter.
- **The idempotency key has to become coarser** for grouped rows without
  breaking the per-message uniqueness the rest of the pipeline depends on.
- **Partial albums have to be handled.** If the debounce fires before every
  sibling arrives, the group must either be extended or reconciled later.

The telemetry to size this now exists: `inbox_unsupported_summary` and a
`media_group_id`-aware query over `inbox_events` show how common albums actually
are in a given deployment, so the debounce window can be chosen from data.

### Resolved: unsupported updates were dropped without a trace

`TelegramAdapter.normalizePayload` read only `payload.message` and accepted only
a message carrying `text`, `caption`, `photo`, or `document`. Everything else —
`edited_message`, `callback_query`, `channel_post`, `my_chat_member`, reactions,
polls, and any message whose content it could not represent — was answered with
`{"success": true, "note": "Ignored event"}` and no row. The loss was therefore
both unmeasurable and unrecoverable: unlike a dead-lettered row there was
nothing to count and nothing to redrive. It also violated the project's own rule
(`.agents/AGENTS.md`: "avoid deleting rows; use terminal states for accurate
observability") at the one hop where it was not applied, and contradicted
`README.md`'s claim that every inbound webhook became a durable record.

The fix is an `unsupported` terminal state written by the ingestion boundary and
never by the worker, plus a `NormalizationResult` contract that forces an
adapter to distinguish "I cannot process this" (`record`) from "there is nothing
here" (`discard`) — collapsing both into `null` is what made the loss silent in
the first place. Identity for updates with no `message_id` comes from Telegram's
`update_id`, which is present on every Update and stable across redelivery, so
the idempotency constraint still holds. `inbox_unsupported_summary` groups the
result by reason so coverage is prioritized by volume rather than guesswork.

Three things had to move with it, each of which would have quietly broken:

- **The insert trigger became conditional**
  (`when new.sync_status = 'pending'`). It fired for every insert, which was
  correct only while every insert was claimable; an unsupported row would
  otherwise have woken an isolate to find an empty queue, once per junk update.
- **Retention had to cover the new state.** `redact_expired_payloads` listed the
  three finished states explicitly, so the state added to make loss visible
  would have become the state retaining the most personal data forever.
- **The health view enumerates states explicitly**, so a state missing from its
  `VALUES` list is invisible in the one place an operator looks.

Media coverage came with it: `video`, `voice`, `audio`, `animation` and
`video_note` now set `source_media_ref`, so a captioned video no longer syncs
its caption to the CRM while dropping the video with no log line.

### Resolved: media-only messages paid for an extraction that read a marker

A caption-less photo built `raw_payload` as the literal string
`[MEDIA ATTACHED]` and sent that to OpenAI as the entire input, which cost a
real request per media-only post and reliably scored as noise — so the event
landed in `ignored` and its attachment was never transferred. `raw_payload` is
now empty when there is no human text, and the worker treats empty as "nothing
to extract": it transfers the attachment, records `attachment_url`, and finishes
the row in `no_action` without a cognitive or destination call. Pinned by an
integration test that fails against the previous worker with "extraction was
called for an event with no text".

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

**Scoped against the extension, not the brochure.** Read against pgmq 1.5.1's
own source (27 functions; `grep -ci 'dead.?letter|dlq'` returns 0), the delta is
narrower than the paragraph above implies:

- **There is no dead-lettering.** `pgmq.read` claims on
  `where vt <= clock_timestamp()` with **no predicate on `read_ct`**, so a
  poison message is redelivered forever until a consumer explicitly archives it.
  The bounded-attempt guarantee this pipeline already has —
  `coalesce(retry_count, 0) >= p_max_attempts` promoting a row to `dead_letter`
  — would have to be reimplemented on top of pgmq, not inherited from it.
- **It does not fix drain throughput.** That ceiling came from the consumer's
  shape (one claim per wake-up), not the queue's, and was fixed here with a
  drain loop. `pgmq.read_with_poll` is a nicer primitive for the same job, not a
  different outcome.
- **`pgmq.metrics()`** covers queue depth and message age — the backlog tile of
  `inbox_pipeline_health`, and none of the failure analysis, which reads
  `sync_error_log` on a table pgmq never sees.
- **The real prize is the `vt` column**, which replaces the stale-`processing`
  branch of the sweep with something better than an `updated_at` heuristic.

Compare the claim CTEs side by side and the shape is already the same: ordered
select, `for update skip locked`, counter incremented in the same `UPDATE`.

Operational note: pgmq is present-but-uninstalled on the Supabase Postgres
image, and there is **no `pgmq_public` schema** — that PostgREST wrapper comes
from a dashboard toggle, outside `supabase db push`, which conflicts with
`docs/deployment.md`'s promise that the whole schema lands via push. Expect to
hand-write `SECURITY DEFINER` wrappers.

## Pluggable intelligence layer

The `CognitiveAdapter` interface already isolates the LLM. Planned: an Anthropic
adapter and a configurable base URL on the OpenAI adapter (enabling any
OpenAI-compatible endpoint), so the extraction layer is demonstrably not
vendor-locked.

**Prerequisite: the extraction type has to come out of the OpenAI adapter
first.** The interfaces are generic, but the wiring is not — `LeadExtraction` is
declared in `implementations/openai.ts`, and:

- `hubspot.ts` imports it from there and declares
  `implements DestinationAdapter<LeadExtraction>`, so the destination is
  compile-time coupled to the cognitive implementation.
- `event-worker/index.ts` pins the same type in its own signature
  (`cognitive: CognitiveAdapter<LeadExtraction>`), imports `isLeadExtraction`,
  and its routing policy (`evaluateEventSyncState`) reads `triage_category` and
  `confidence_score` — so the engine knows the extraction schema and owns the
  business rules that interpret it.

A second cognitive adapter dropped in today would either re-export
`LeadExtraction` from `openai.ts` or force an edit to `hubspot.ts`, which
defeats the point of the exercise. The work is to lift the extraction type, its
runtime guard, and the routing policy into a domain module that all three
adapters depend on and none of them owns.

Note also that adapters are selected by direct import and `new` in both
entrypoints (commented `// Static Dependency Injection`). That is honest DI for
testability, not runtime pluggability: there is no registry or factory, and
swapping any leg is a code edit plus a redeploy. Worth saying plainly rather
than letting "pluggable" over-promise.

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

### Resolved: exhausted rows died invisibly, and recovery drained at ~60 rows/hour

Two defects that contradicted the README's own claims, neither of which the
roadmap had identified.

A row reaching `retry_count = 5` left the sweep predicate and stayed in `failed`
forever — no view, no counter, no replay path. `failed` meant both "will be
retried" and "permanently dead", and that ambiguity is exactly what made the
dead rows invisible. Worse, a row that exhausted its budget while stranded in
`processing` was equally dead but indistinguishable from one still being worked.
There were zero database views in the project; the only triage surface was
ad-hoc SQL in `supabase/snippets/`.

Separately, the sweep requeued at most 10 rows and sent exactly one wake-up,
while a worker isolate claimed `MAX_BATCH_SIZE` (5) once and returned. A backlog
therefore drained at ~5 rows per 5-minute sweep — roughly 60 rows/hour, so a
ten-minute outage during a busy window took hours to clear, silently.

The fix is a `dead_letter` terminal state written by the sweep alone, a
`redrive_count` column that survives the `retry_count` reset a replay performs,
`public.sweep_stale_events()` (the sweep lifted out of the anonymous
`cron.schedule` string, which is why it had no test coverage — the suite
simulated it with a hand-written `UPDATE`), `public.redrive_dead_letters()`, the
`inbox_pipeline_health` and `inbox_dead_letters` views, and a deadline-bounded
drain loop in the worker.

Three smaller defects fell out of the same rewrite. The eligibility predicate no
longer filters on `retry_count`, which closed a NULL hole (`retry_count < 5` is
NULL-false, so a NULL-counter row was swept by neither the sweep nor — with its
`coalesce` — `claim_pending_events`) and let exhausted rows be promoted instead
of silently excluded. The claim is now `order by created_at`, closing a
starvation gap the previous note had judged self-limiting; that reasoning
assumed requeued rows leave the predicate immediately, which stops being true
once the worker falls behind and unclaimed rows re-enter it every five minutes.
And the redundant leading `sync_status in (...)` is load-bearing: without it the
planner cannot prove the partial index applies and falls back to a BitmapOr that
materializes and sorts the whole eligible set — 16.8 ms and scaling with the
backlog, against 0.057 ms and constant, measured at 50k rows.

Pinned by ten integration tests in `recovery.test.ts`, the first SQL-lifecycle
coverage in the suite. Both drain tests were verified failing against the
previous worker.

A review pass before merge caught two more, both in the new code. The drain
loop's budget check ran before the first claim, so a `WORKER_DRAIN_BUDGET_MS`
below `WORKER_TIMEOUT_MS` made the worker answer every wake-up by doing nothing
— reachable just by raising the row timeout past the drain default, and silent
except for one info log. One batch per wake-up is now a floor, which also makes
the change a strict superset of the previous behavior however the budget is set.
And `redrive_dead_letters` took a single nullable `p_ids` where null meant
"all", so redriving from a filter that matched no rows replayed the entire
dead-letter queue (`array_agg` over zero rows is null); it is now two overloads,
and the targeted one needs no null handling because `id = any(null)` and
`id = any('{}')` both select nothing.

### Open: no rate limit or daily cap on the Telegram→OpenAI path

Telegram webhook auth (the shared secret token) proves a request came from
Telegram, not that a given sender is authorized to spend OpenAI budget.

`TELEGRAM_ALLOWED_CHAT_IDS` now closes the strongest version of this for a bot
that is not meant to be open: an unlisted chat is refused at the boundary before
anything is persisted or extracted. **It is unset by default**, because
defaulting it closed would silently break every existing deployment on upgrade —
so a deployment that has not set it is still open.

Two bounds are still missing, and both matter for a bot that _is_ meant to face
a public group:

- **No per-sender rate limit.** An allowlisted chat can still contain one
  enthusiastic (or malicious) sender, and nothing throttles them.
- **No global daily extraction cap.** The only remaining cost bound is per-call
  input truncation (`text.slice(0, 10000)` in the OpenAI adapter), which caps
  the cost of a single extraction at roughly 2,500 input tokens but says nothing
  about how many extractions happen.

The media-only change removes one class of waste here — a caption-less photo no
longer buys an extraction — but that is a side effect, not a bound.

### Open: Storage attachments have no retention

`redact_expired_payloads()` covers `raw_payload`, but the objects in the
`event_attachments` bucket are never cleaned up, and their signed URLs are
issued with a one-year TTL. `docs/costs.md` already names a bucket retention
policy as the lever if storage cost ever matters; the reason it wasn't built
alongside payload redaction is mechanical, not an oversight — deleting rows from
`storage.objects` in SQL orphans the backing files, so correct deletion has to
go through the Storage API. That means a scheduled function rather than a
`pg_cron` job, which is a different unit of work.

Note the coupling: the one-year signed-URL TTL was chosen on the assumption that
a retention policy would exist. Until one does, an attachment and a bearer link
to it both live indefinitely.

### Open: no deploy automation or release tagging

Deploy is the six-step manual runbook in `docs/deployment.md`; `.github/` holds
a single `ci.yml` with two test jobs and no deploy step. There is no staging
project and no promotion path — the only environment axis is the `ENVIRONMENT`
variable, used in exactly one place to rewrite local Storage URLs.

The most consequential unautomated step is that `INTERNAL_WEBHOOK_SECRET` (an
Edge Function secret) must equal the `event_worker_token` Vault secret, and
nothing verifies the equality: `worker_dispatch_config()` only checks that both
secrets are present and non-blank. A mismatch stalls the pipeline silently, with
the worker 401ing every wake-up while the database keeps sending them. A
post-deploy check that proves the two agree — rather than that both exist —
would close the gap that guide currently papers over with a warning.

Separately, `CHANGELOG.md` is written to Keep a Changelog against SemVer and
there are no git tags at all, so nothing has ever been released under a version.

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

`invoke_worker_webhook()` no longer carries either fallback: a missing or blank
secret now raises a warning naming it and skips dispatch. Crucially it does not
raise an exception — the function runs inside the `on_event_inserted` trigger,
so raising would roll back the ingest and drop the event, which is worse than
the stall it would report. (The first draft of the fix did exactly that:
`missing || 'event_worker_url'` resolved to `anyarray || anyarray` and aborted
the insert with "malformed array literal", caught by testing the misconfigured
path rather than only the happy one.) `public.worker_dispatch_config()` gives
operators a presence check for the deploy guide, and `supabase/seed.sql` now
provisions both secrets so local development is explicitly configured rather
than relying on a fallback.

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
ahead of it. `claim_pending_events` therefore applies `order by created_at` so
the claim is oldest-first (and because a retried row keeps its original
`created_at`, a requeued failure is prioritized over fresh arrivals rather than
starved by them), backed by a partial index
`idx_events_pending_created_at on (created_at) where sync_status = 'pending'` so
the ordered scan doesn't sort the whole backlog on every claim — confirmed via
`EXPLAIN` (an ordered index scan with no `Sort` node). The `ORDER BY` decides
_which_ rows are claimed, not the order `RETURNING` emits them; the worker
processes a batch concurrently and does not depend on order. Pinned by an
integration test that seeds rows whose `created_at` order is the reverse of
their insertion order and asserts the oldest are claimed first (verified failing
against the previous implementation). The DLQ sweep in the base migration had a
milder cousin of this (its `LIMIT 10` requeue was also unordered), judged
self-limiting at the time and left as-is to keep that change scoped to the
claim. **That judgment was wrong**, and the sweep has since been rewritten — see
"Resolved: exhausted rows died invisibly" above. The reasoning assumed requeued
rows leave the stale predicate immediately, which stops holding once the worker
falls behind and unclaimed rows re-enter the predicate every five minutes.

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
