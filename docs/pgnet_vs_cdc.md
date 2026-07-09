# CDC vs. pg_net: Architectural Analysis for IDTP Phase 1

## The Core Question

> Did we implement an antipattern by using `pg_net` triggers as the event
> dispatch mechanism?

## What We Actually Built

Looking at
[the migration](file:///Users/angel/sandbox/analysis/supabase/migrations/20260625013518_setup_telegram_hubspot_triage.sql),
our event dispatch has three layers:

```text
Layer 1: on_lead_inserted (AFTER INSERT, FOR EACH ROW)
         → trigger_telegram_worker() → pg_net HTTP POST

Layer 2: on_lead_retried (AFTER UPDATE, FOR EACH ROW)
         → trigger_telegram_worker() → pg_net HTTP POST

Layer 3: pg_cron (every 1 minute)
         → UPDATE failed/stale rows to 'pending'
         → (which fires Layer 2 FOR EACH ROW)
```

The worker at
[index.ts](file:///Users/angel/sandbox/analysis/supabase/functions/telegram-worker/index.ts)
then receives the wake-up ping, calls `claim_pending_leads` via RPC, and
processes a batch.

---

## How Debezium Would Replace This

With a CDC tailer like Debezium, the architecture would look fundamentally
different:

```text
[telegram-ingest] → INSERT into telegram_leads → Transaction commits
                                                        │
                                                   (WAL written)
                                                        │
                                              [Debezium CDC tailer]
                                                        │
                                                   [Kafka topic]
                                                        │
                                              [telegram-worker consumer]
```

**Key difference:** No triggers exist at all. The database does nothing after
the commit except write to its own WAL (which it does anyway). Debezium reads
the WAL asynchronously and pushes change events to Kafka. The worker consumes
from Kafka.

---

## The Honest Assessment: Three Real Problems

### 1. `pg_net` Has At-Most-Once Delivery

This is the finding that matters most. `pg_net` uses **unlogged internal
tables** (`net.http_request_queue`). Unlogged tables are not crash-safe—they are
wiped on database restart or unclean shutdown. If the Supabase Postgres instance
restarts between the transaction commit and `pg_net`'s background worker
flushing the HTTP request, **the wake-up ping is silently lost**.

Our `pg_cron` sweeper recovers from this (it will eventually pick up the
orphaned `pending` row), but there is a gap of up to 1 minute where a committed
lead simply sits invisible with no wake-up event ever dispatched. For a
portfolio demo, this is fine. For a client's production revenue pipeline, a
silent 1-minute black hole during infrastructure events is a real concern.

> **Debezium impact:** CDC reads from the WAL, which _is_ crash-safe by
> definition. If the database restarts, Debezium resumes from its last committed
> offset. Zero events are lost. This is **at-least-once** delivery by default.

### 2. The `FOR EACH ROW` Amplification Is Real (and We Already Caught It)

Looking at
[lines 111–115](file:///Users/angel/sandbox/analysis/supabase/migrations/20260625013518_setup_telegram_hubspot_triage.sql#L111-L115)
of the migration:

```sql
create trigger on_lead_retried
  after update of sync_status on public.telegram_leads
  for each row
  when (old.sync_status in ('failed', 'processing', 'pending') and new.sync_status = 'pending')
  execute function public.trigger_telegram_worker();
```

Combined with the cron at
[lines 117–134](file:///Users/angel/sandbox/analysis/supabase/migrations/20260625013518_setup_telegram_hubspot_triage.sql#L117-L134):

```sql
select cron.schedule(
  'requeue_stale_leads', 
  '* * * * *',        
  $$ update public.telegram_leads set sync_status = 'pending' where id in (...limit 10...) $$
);
```

The cron updates up to 10 rows to `pending`. Each row fires `on_lead_retried`.
Each trigger invocation calls `pg_net`. So every minute, the DLQ sweep can
inject up to **10 concurrent HTTP requests** into `pg_net`'s internal queue,
each waking up a separate worker isolate, each calling `claim_pending_leads`.
The first worker gets the rows; the other 9 wake up, find nothing, and
terminate. That is wasteful but survivable at this scale.

**The catastrophic version:** If the cron `LIMIT` were raised, or if a spike
caused 100+ failures, the amplification becomes genuinely dangerous. `pg_net`
has a practical throughput ceiling of ~200 requests/second. A large DLQ sweep
could saturate that budget, crowding out the `on_lead_inserted` triggers from
_new_ legitimate inserts.

> **Debezium impact:** CDC doesn't have this problem at all. Debezium streams
> row changes as Kafka events. The consumer controls its own pull rate with
> backpressure. There is no trigger firing, no HTTP request per row, no
> amplification possible.

### 3. The Database Is Tightly Coupled to the Worker's Network Address

In
[trigger_telegram_worker()](file:///Users/angel/sandbox/analysis/supabase/migrations/20260625013518_setup_telegram_hubspot_triage.sql#L59-L101),
the Postgres database directly knows:

- The worker's full URL
- The authentication token format
- The HTTP content type
- The payload shape (`WAKE_UP`)

If the worker moves to a different hosting provider, gets a new URL structure,
or needs load balancing across multiple workers, you must update the database
secrets and redeploy a migration. The database has become an HTTP client with
opinions about your application layer.

> **Debezium impact:** The database has zero knowledge of any downstream
> consumer. It just writes data. Debezium reads the WAL. Kafka handles routing.
> You can add 50 new consumers without touching the database.

---

## What Is NOT an Antipattern

Despite the above, the **`claim_pending_leads` RPC pattern itself is excellent**
and would survive a migration to CDC completely intact. Look at
[the worker's fetch handler](file:///Users/angel/sandbox/analysis/supabase/functions/telegram-worker/index.ts#L260-L312):

```typescript
const { data: leads, error: claimError } = await supabaseAdmin
  .rpc("claim_pending_leads", { batch_size: MAX_BATCH_SIZE });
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

| Concern                                  | Is it an antipattern?                                                 | Severity for this project                                     |
| :--------------------------------------- | :-------------------------------------------------------------------- | :------------------------------------------------------------ |
| `pg_net` at-most-once delivery           | Yes, in general. Mitigated by `pg_cron` sweeper.                      | **Low** — the cron backstop catches lost pings within 1–5 min |
| `FOR EACH ROW` trigger on DLQ sweep      | **Yes, unambiguously.** Already flagged for Phase 2 removal.          | **Medium** — can amplify pressure under spike load            |
| DB coupled to worker URL/auth            | Architectural smell, not antipattern. Standard in Supabase ecosystem. | **Low** — acceptable for single-tenant MVP                    |
| Using `pg_net` instead of CDC (Debezium) | **No.** It is a deliberate scope trade-off.                           | **N/A** — Debezium requires Kafka infrastructure              |

### The Bottom Line

The **foundation** is not an antipattern. The `claim_pending_leads` + `pg_cron`
sweeper + `Promise.allSettled` batch isolation forms a sound transactional
outbox. `pg_net` is used correctly as a _latency optimization_ on top of a
polling-based consistency model.

What _is_ an antipattern is the `on_lead_retried` trigger firing `FOR EACH ROW`
during DLQ sweeps—which we already identified and scheduled for removal in
Phase 2.

If this system ever needs to scale beyond ~200 events/second sustained, or if a
client requires zero-event-loss SLA guarantees, the migration path is:

1. Drop all `pg_net` triggers
2. Keep `pg_cron` as the sole dispatch mechanism (poll-only model), OR
3. Introduce Debezium/Kafka and let the worker consume from a topic instead of
   being HTTP-pinged

Critically, **options 1 and 2 require zero changes to the worker's internal
logic.** The `claim_pending_leads` RPC, the `Promise.allSettled` batch, the
`withTimeout` circuit breaker—all of it stays exactly as-is. The only thing that
changes is _how the worker gets woken up_.
