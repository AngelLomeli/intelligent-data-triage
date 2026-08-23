# Operations

Running IDTP day to day: what to look at, what the numbers mean, and what to do
when events stop arriving in the CRM.

Everything here is plain SQL against the pipeline database — the Supabase SQL
Editor, `psql`, or any monitoring tool that can run a query on a schedule.

## The one query worth alerting on

```sql
select * from public.inbox_pipeline_health;
```

One row per state, always all seven, including states with a count of zero. (A
check that alerts on a missing row goes quiet exactly when the pipeline stops
producing that state — hence the zeros.)

| Column               | Meaning                                       |
| -------------------- | --------------------------------------------- |
| `sync_status`        | The lifecycle state.                          |
| `row_count`          | Rows currently in it.                         |
| `oldest_created_at`  | Arrival time of the oldest row in that state. |
| `oldest_age_seconds` | How long that row has been in the system.     |
| `latest_activity`    | Most recent write to any row in that state.   |

Two signals matter:

- **`oldest_age_seconds` where `sync_status = 'pending'`** is queue latency. In
  a healthy pipeline this is seconds. Sustained minutes means wake-up pings are
  not arriving (see [Nothing is being processed](#nothing-is-being-processed)).
- **`row_count` where `sync_status = 'dead_letter'`** is undelivered leads.
  Anything above zero is a business loss that has already happened. Alert on it.

## The states

| State         | Terminal | Meaning                                                                     |
| ------------- | -------- | --------------------------------------------------------------------------- |
| `pending`     | no       | Accepted and durable, waiting to be claimed.                                |
| `processing`  | no       | Claimed by a worker isolate. An attempt has been counted.                   |
| `synced`      | yes      | A destination record exists in the CRM.                                     |
| `ignored`     | yes      | Discarded deliberately — spam, or an extraction below the confidence floor. |
| `no_action`   | yes      | Processed successfully; the category intentionally produces no CRM record.  |
| `failed`      | no       | An attempt failed. Still under the cap, so the sweep will retry it.         |
| `dead_letter` | yes      | Exhausted five attempts. Will never be retried without intervention.        |
| `unsupported` | yes      | Recorded at ingest; the adapter could not turn it into a work item.         |

`failed` is transient by design — a row sitting there is mid-retry, not lost.
`dead_letter` is where you look for actual losses.

`unsupported` is not a failure — nothing went wrong, and no attempt was ever
made. It is written by the ingestion boundary, never by the worker, and never
claimed (`claim_pending_events` takes only `pending`), so these rows cost
nothing beyond storage. A growing count is a statement about **coverage**, not
health: it means real traffic is arriving that the source adapter cannot yet
represent.

## Which updates are being dropped

```sql
select * from public.inbox_unsupported_summary order by row_count desc;
```

This is the worklist for what to support next, ranked by how often it actually
happens in your deployment rather than by guesswork. Typical reasons:

| Reason                           | What it means                                             |
| -------------------------------- | --------------------------------------------------------- |
| `unsupported_update_type:<type>` | A whole Telegram update type nothing reads (e.g. a poll). |
| `unsupported_message_content`    | A message with neither text nor any media we can fetch.   |
| `malformed_message_identity`     | A message missing `message_id`, `from.id`, or `chat.id`.  |

The payload is kept, so once coverage lands you can decide whether to backfill
by reprocessing those rows. Note the retention job redacts these after 90 days
like any other finished row — if you intend to replay them, do it inside that
window.

One case is deliberately _not_ recorded: an update carrying no `update_id`. That
is the only identity available for a message-less update, and without it a
redelivery would insert a duplicate row every time, so it is discarded and
logged instead. Traffic refused by `TELEGRAM_ALLOWED_CHAT_IDS` is also discarded
rather than persisted — recording it would hand an unlisted sender a write
amplifier.

## Triaging dead letters

```sql
select * from public.inbox_dead_letters order by updated_at desc;
```

`sync_error_log` carries the HTTP status and the response body from whatever
refused the write, which is usually enough to name the cause without leaving the
query. The most common ones:

| What you see in `sync_error_log`                     | Cause                                                                                      |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `400 ... PROPERTY_DOESNT_EXIST` / `VALIDATION_ERROR` | A custom property is missing in the portal. Re-run `scripts/setup-hubspot.ts`.             |
| `401` / `403` from HubSpot                           | The private-app token expired or lacks a scope. See [deployment.md](deployment.md).        |
| `400 ... hubspot_owner_id`                           | `HUBSPOT_DEFAULT_OWNER_ID` points at a user who no longer exists.                          |
| `Worker execution timed out`                         | The row's work exceeded `WORKER_TIMEOUT_MS`. Usually a large attachment.                   |
| `Media processing failed`                            | Telegram refused the transfer, or the file exceeded the Bot API's 20 MB `getFile` ceiling. |

The view deliberately excludes `raw_payload` — triage needs the failure and the
source coordinates, not the message body. `source_channel_id` and
`source_message_id` locate the original message if you need it, and the full row
is in `inbox_events` by `id`.

## Replaying them

Fix the cause first. A redrive spends five fresh attempts against the same
condition that already consumed five.

```sql
-- Everything, oldest first (capped at 100 per call).
select public.redrive_dead_letters();

-- Or specific rows, once you have triaged them.
select public.redrive_dead_letters(p_ids => array['<uuid>','<uuid>']::uuid[]);
```

It resets the rows to `pending`, zeroes `retry_count` so they are claimable
again, increments `redrive_count`, and pings the worker once. It returns how
many rows it moved.

Building the id list from a query is safe — targeting nothing replays nothing:

```sql
select public.redrive_dead_letters(
  p_ids => (select array_agg(id) from public.inbox_dead_letters
            where sync_error_log like '%429%'));
```

(These are two overloads, on purpose. A single function taking a nullable
`p_ids` would make the query above replay the _entire_ queue on the day its
filter matched no rows, because `array_agg` over zero rows is null.)

`sync_error_log` is left in place on purpose: it is the record of why the row
died, and the next attempt overwrites it only if the row fails again. A row with
`redrive_count > 1` has now failed twice through five attempts each — that is a
systematic problem, not a transient one, and replaying it a third time is
unlikely to be the answer.

Extractions are cached on the row, so a redrive does **not** re-run the paid
OpenAI call. It resumes at the step that failed.

## Nothing is being processed

Rows accumulate in `pending` and `oldest_age_seconds` keeps climbing.

1. **Check dispatch is configured.** The single most common cause is a typo'd or
   missing Vault secret:

   ```sql
   select * from public.worker_dispatch_config();
   ```

   Both rows must be `configured = true`. If either is false, the database has
   nothing to ping and says so with a warning in the Postgres logs rather than
   guessing at a URL. Fix it per [secrets.md](secrets.md).

2. **Check the sweep is running.**

   ```sql
   select jobname, schedule, active from cron.job;
   select jobid, status, return_message, start_time
   from cron.job_run_details order by start_time desc limit 10;
   ```

3. **Force a pass by hand.** This is the same work the cron job does, and it
   reports what it moved:

   ```sql
   select * from public.sweep_stale_events();
   ```

   It returns `(requeued, dead_lettered)`. A non-zero `requeued` with rows still
   stuck afterwards means the worker is being pinged and failing, so the answer
   is in the edge function logs, not here.

4. **Check the worker's secret matches.** `INTERNAL_WEBHOOK_SECRET` on the edge
   function must equal the `event_worker_token` Vault secret. Nothing verifies
   this equality automatically — `worker_dispatch_config()` only checks that the
   secret is present. A mismatch shows up as the worker returning 401 to every
   ping while the database happily keeps sending them.

## Throughput and the drain budget

A wake-up ping carries no row IDs — it is a doorbell, not a work item. One woken
isolate claims a batch of `MAX_BATCH_SIZE` (5), processes it, and keeps claiming
while each batch comes back full and another `WORKER_TIMEOUT_MS` still fits
inside `WORKER_DRAIN_BUDGET_MS`. A partial batch means the queue is drained and
the loop ends.

This is why the drain budget matters after an incident. The recovery sweep
requeues up to 100 rows and pings **once** per run, by design — pinging per row
is a rate-limit amplification loop against `pg_net`. Clearing a backlog is
therefore the isolate's job, not the cron's, and `WORKER_DRAIN_BUDGET_MS`
(default 120000) sets how much of it one wake-up can clear. Raise it to drain
faster; keep it under the platform's wall-clock ceiling for background tasks.

If a backlog is draining more slowly than expected, check that budget before
suspecting the queue. One batch per wake-up is a floor, so the loop can never
reduce throughput below what it was before it existed; a budget below
`WORKER_TIMEOUT_MS` drains a single batch and logs a warning naming both values.
Seeing that warning means the drain loop is effectively off — the usual cause is
`WORKER_TIMEOUT_MS` having been raised past the drain default.

## Payload retention

`inbox_events` is an append-only ledger, which is right for the audit trail and
wrong for the message body: `raw_payload` holds the full text of every message
the bot has seen. A daily job redacts it once a row is old enough.

```sql
-- What the cron job runs, with defaults (90 days, 1000 rows per pass).
select public.redact_expired_payloads();

-- One-off cleanup with a tighter window and a larger batch.
select public.redact_expired_payloads(p_retention_days => 30, p_limit => 50000);
```

It replaces `raw_payload` with `[REDACTED]` and touches nothing else — state,
attempt history, extraction and destination record all survive, so the ledger
and the sweep are unaffected. It returns the number of rows redacted.

Two carve-outs, both deliberate:

- **Mid-flight rows are never redacted** (`pending`, `processing`, `failed`).
  `raw_payload` is the worker's input; redacting one would destroy the row's own
  work item.
- **`dead_letter` rows are never redacted**, which means unresolved failures
  keep their payloads indefinitely. That is a trade of retention against
  recoverability: a redrive re-reads `raw_payload` whenever the cached
  extraction is absent or stale. If your retention obligations outweigh that,
  add `'dead_letter'` to the state list in `redact_expired_payloads` — but
  triage and redrive them first, because after redaction a failed extraction can
  never be repeated.

`unsupported` rows **are** covered, deliberately: nothing will ever reprocess
one from its payload, so there is no recoverability being traded away, and they
are the highest-volume payloads in the table. The row, its coordinates and its
reason survive redaction, which is everything the coverage summary needs. The
consequence to know about: if you plan to backfill an update type once you
support it, the raw bodies are only there for 90 days.

Attachments in the `event_attachments` bucket are **not** covered. Deleting rows
from `storage.objects` in SQL orphans the underlying files; correct deletion
goes through the Storage API, which needs a scheduled function rather than a
cron job. The signed URLs on those objects last a year.

## Attempt accounting

`retry_count` counts **attempts started**, and it is incremented in exactly one
place: `claim_pending_events`, at claim time. That is deliberate — a worker that
crashes outright writes nothing at all, so per-failure-path accounting would
undercount and let the sweep requeue a row forever.

A row is claimed at most five times. On the sweep pass after the fifth, it moves
to `dead_letter`. Nothing decrements the counter except a redrive.
