# CDC vs. pg_net: Architectural Analysis for IDTP Phase 1

## The Core Question

> Did we implement an antipattern by using `pg_net` triggers as the event
> dispatch mechanism?

> **Status note:** This analysis was written against the original Phase 1
> design, which included a `FOR EACH ROW` update trigger on requeue. The
> remediation described in the Verdict has since been implemented: the current
> schema has no update trigger, and the `pg_cron` sweeper calls
> `invoke_worker_webhook()` exactly once per swept batch. The analysis is
> preserved because the reasoning is the point.
>
> Two things have changed since, both of which sharpen rather than contradict
> the conclusion. The sweep now lives in `public.sweep_stale_events()` and
> promotes attempt-exhausted rows to a `dead_letter` terminal state instead of
> leaving them ambiguous in `failed`. And the worker drains in a loop rather
> than claiming one batch per wake-up — which matters here because it relocates
> recovery throughput out of the dispatch layer entirely: the ping frequency no
> longer bounds how fast a backlog clears, so "how the worker gets woken up" is
> now a latency question rather than a throughput one.

## What We Built

The current event dispatch has two layers:

```text
Layer 1: on_event_inserted (AFTER INSERT, FOR EACH ROW)
         → trigger_event_worker() → pg_net HTTP POST

Layer 2: pg_cron "requeue_stale_events" (every 5 minutes)
         → UPDATE failed/stale rows back to 'pending'
         → invoke_worker_webhook() exactly once per batch
```

The worker (`event-worker/index.ts`) then receives the wake-up ping, calls
`claim_pending_events` via RPC, and processes a batch.

The original Phase 1 draft had a third layer — an `AFTER UPDATE FOR EACH ROW`
trigger (`on_lead_retried`) that fired a `pg_net` ping for every row the cron
requeued. That layer is analyzed (and condemned) below; it has been removed.

---

## How Debezium Would Replace This

With a CDC tailer like Debezium, the architecture would look fundamentally
different:

```text
[ingest-webhook] → INSERT into inbox_events → Transaction commits
                                                        │
                                                   (WAL written)
                                                        │
                                              [Debezium CDC tailer]
                                                        │
                                                   [Kafka topic]
                                                        │
                                              [event-worker consumer]
```

**Key difference:** No triggers exist at all. The database does nothing after
the commit except write to its own WAL (which it does anyway). Debezium reads
the WAL asynchronously and pushes change events to Kafka. The worker consumes
from Kafka.

---

## Three Problems

### 1. `pg_net` Has At-Most-Once Delivery

This is the finding that matters most. `pg_net` uses **unlogged internal
tables** (`net.http_request_queue`). Unlogged tables are not crash-safe—they are
wiped on database restart or unclean shutdown. If the Supabase Postgres instance
restarts between the transaction commit and `pg_net`'s background worker
flushing the HTTP request, **the wake-up ping is silently lost**.

Our `pg_cron` sweeper recovers from this (it will eventually pick up the
orphaned `pending` row), but there is a gap of up to one sweep interval where a
committed event simply sits invisible with no wake-up event ever dispatched. In
a low-volume or development context, this is fine. In a production revenue
pipeline, a silent multi-minute black hole during infrastructure events is a
real concern.

> **Debezium impact:** CDC reads from the WAL, which _is_ crash-safe by
> definition. If the database restarts, Debezium resumes from its last committed
> offset. Zero events are lost. This is **at-least-once** delivery by default.

### 2. The `FOR EACH ROW` Amplification Was Real (and Has Been Removed)

The original Phase 1 draft included:

```sql
create trigger on_lead_retried
  after update of sync_status on public.inbox_events
  for each row
  when (old.sync_status in ('failed', 'processing', 'pending') and new.sync_status = 'pending')
  execute function public.trigger_event_worker();
```

Combined with a requeue cron, every sweep of up to 10 rows injected up to **10
concurrent HTTP requests** into `pg_net`'s internal queue, each waking up a
separate worker isolate, each calling `claim_pending_events`. The first worker
gets the rows; the other 9 wake up, find nothing, and terminate. Wasteful but
survivable at this scale.

**The catastrophic version:** If the cron `LIMIT` were raised, or if a spike
caused 100+ failures, the amplification becomes genuinely dangerous. `pg_net`
has a practical throughput ceiling of ~200 requests/second. A large DLQ sweep
could saturate that budget, crowding out the `on_event_inserted` triggers from
_new_ legitimate inserts.

**The fix (now in the migration):** the update trigger is gone. The cron sweep
performs the requeue `UPDATE` and then calls `invoke_worker_webhook()` exactly
once per batch, guarded by `where exists (select 1 from updated)`. This rule is
also codified in `.agents/AGENTS.md` ("DLQ webhook dampening").

> **Debezium impact:** CDC doesn't have this problem at all. Debezium streams
> row changes as Kafka events. The consumer controls its own pull rate with
> backpressure. There is no trigger firing, no HTTP request per row, no
> amplification possible.

### 3. The Database Is Tightly Coupled to the Worker's Network Address

In `invoke_worker_webhook()`, the Postgres database directly knows:

- The worker's full URL (via the `event_worker_url` Vault secret)
- The authentication token format (via the `event_worker_token` Vault secret)
- The HTTP content type
- The payload shape (`WAKE_UP`)

If the worker moves to a different hosting provider, gets a new URL structure,
or needs load balancing across multiple workers, you must update the database
secrets. The database has become an HTTP client with opinions about your
application layer.

> **Debezium impact:** The database has zero knowledge of any downstream
> consumer. It just writes data. Debezium reads the WAL. Kafka handles routing.
> You can add 50 new consumers without touching the database.

---

## What Is NOT an Antipattern

Despite the above, the **`claim_pending_events` RPC pattern itself is
excellent** and would survive a migration to CDC completely intact. The worker's
fetch handler:

```typescript
const { data: events, error: claimError } = await supabaseAdmin
  .rpc("claim_pending_events", { batch_size: CONFIG.MAX_BATCH_SIZE });
```

The worker doesn't trust the wake-up ping for data. It doesn't read row IDs from
the webhook payload. It treats every incoming request as a generic "go check the
queue" signal and atomically locks its own batch. This means:

- **The trigger is just a notification, not a data carrier.** If the ping is
  lost, data isn't lost.
- **The `SKIP LOCKED` checkout is the real consistency mechanism.** Multiple
  workers can't process the same row.
- **The `pg_cron` sweeper is the real durability mechanism.** It catches
  anything the trigger missed.

This is actually a well-known pattern called the **"poll with notify
optimization"**—you poll on a schedule for correctness, and use notifications to
reduce latency. The trigger is an optimization, not a requirement.

---

## Verdict

| Concern                                  | Is it an antipattern?                                                 | Severity for this project                                       |
| :--------------------------------------- | :-------------------------------------------------------------------- | :-------------------------------------------------------------- |
| `pg_net` at-most-once delivery           | Yes, in general. Mitigated by `pg_cron` sweeper.                      | **Low** — the cron backstop catches lost pings within one sweep |
| `FOR EACH ROW` trigger on DLQ sweep      | **Yes, unambiguously.** Removed in the current migration.             | **Resolved** — cron now pings once per batch                    |
| DB coupled to worker URL/auth            | Architectural smell, not antipattern. Standard in Supabase ecosystem. | **Low** — acceptable for single-tenant MVP                      |
| Using `pg_net` instead of CDC (Debezium) | **No.** It is a deliberate scope trade-off.                           | **N/A** — Debezium requires Kafka infrastructure                |

### The Bottom Line

The **foundation** is not an antipattern. The `claim_pending_events` + `pg_cron`
sweeper + `Promise.allSettled` batch isolation forms a sound durable inbox.
`pg_net` is used correctly as a _latency optimization_ on top of a polling-based
consistency model.

If this system ever needs to scale beyond ~200 events/second sustained, or if
zero-event-loss SLA guarantees are required, the migration path is:

1. Drop all `pg_net` triggers
2. Keep `pg_cron` as the sole dispatch mechanism (poll-only model), OR
3. Introduce Debezium/Kafka — or, staying within Supabase primitives, move the
   inbox to Supabase Queues (`pgmq`), which provides visibility timeouts and a
   `read_ct` counter — and let the worker consume from a queue instead of being
   HTTP-pinged

Critically, **options 1 and 2 require zero changes to the worker's internal
logic.** The `claim_pending_events` RPC, the `Promise.allSettled` batch, the
`withTimeout` guard—all of it stays exactly as-is. The only thing that changes
is _how the worker gets woken up_.

> **Correction on option 3.** An earlier draft of this section credited pgmq
> with "built-in retry accounting", which overstates it. `pgmq.read` increments
> `read_ct` but claims on `where vt <= clock_timestamp()` with no predicate on
> it, so nothing bounds redelivery — a poison message is redelivered forever
> until a consumer explicitly archives it, and pgmq ships no dead-lettering of
> any kind. The attempt cap and `dead_letter` promotion this pipeline has would
> have to be rebuilt on top of pgmq rather than inherited from it. The scoping
> note in [ROADMAP.md](../ROADMAP.md) works through the rest of the delta.
