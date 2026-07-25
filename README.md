# Intelligent Data Triage Platform (IDTP)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)

IDTP is an event-driven integration pipeline that ingests webhook events,
enriches unstructured data with AI, and synchronizes structured business records
to downstream systems. The reference implementation demonstrates this workflow
using Telegram as the inbound source and HubSpot as the destination CRM.

It handles network failures at every layer using lightweight Database-Native
Inbox Processing implemented in PostgreSQL without introducing a more
heavyweight message broker.

## Architecture: Database-Native Inbox Processing

A common pitfall in webhook automation is treating it like a traditional API
call and performing the work synchronously (including calling external
services), and only responding after the work is complete. If an upstream
service times out, typical retries can cascade and pollute the system with
duplicate data.

In large-scale environments, it’s common to introduce a heavyweight message or
event broker like RabbitMQ or Kafka. IDTP instead solves this problem directly
in a Supabase database, allowing it to coexist with an existing
PostgreSQL/Supabase deployment or be deployed independently. This approach keeps
the operational footprint small by relying only on PostgreSQL and Supabase
primitives while still providing durable ingestion, retry handling, idempotency,
and crash recovery.

Rather than introducing a dedicated message broker, IDTP stores every inbound
webhook as a durable inbox record in PostgreSQL. Each record progresses through
a state machine (pending → processing → synced, failed, ignored, or no_action —
the last for events processed successfully that intentionally produce no
destination record, such as general inquiries). Records remain durable in the
inbox throughout their lifecycle. Failed and stale `processing` records are
periodically reclaimed by the recovery loop, providing broker-like retry
semantics while keeping the architecture entirely database-native.

```text
  Telegram
      │
      ▼
ingest-webhook
      │
      ▼
Durable Inbox (Postgres)
      │
      ├───────────────┐
      │               │
      ▼               │
   pg_net             │
      │               │
      ▼               │
 event-worker         │
      │               │
      ▼               │
   HubSpot            │
                      │
          pg_cron Recovery Loop
                      │
                      └──────► reprocess failed/stale rows
```

Here is how this **Database-Native Inbox Processing** works in practice:

1. **Secure Ingestion (`ingest-webhook`):** A message arrives, is validated, and
   immediately saved to the database. The webhook caller (Telegram) is released
   in milliseconds so it doesn't hang.
2. **The Asynchronous Wake-Up (`pg_net`):** Once safely saved, the database
   fires a lightweight background ping to signal the background worker.
3. **Atomic Checkout (`claim_pending_events`):** The isolated `event-worker`
   receives the signal and atomically claims a batch of rows
   (`FOR UPDATE SKIP LOCKED`), ensuring concurrent workers cannot process the
   same lead.
4. **AI Extraction & CRM Routing:** The worker safely stores any media
   attachments, uses OpenAI to extract the core business request, and routes the
   structured data cleanly into HubSpot CRM.

### Why this architecture?

| Conventional approach       | IDTP                                   |
| --------------------------- | -------------------------------------- |
| Synchronous webhook handler | Durable inbox + background worker      |
| RabbitMQ/Kafka              | PostgreSQL inbox + `pg_net`            |
| Broker-backed retries       | Database state machine + recovery loop |
| Long webhook latency        | Immediate acknowledgement              |
| Duplicate retry risk        | Idempotent processing                  |

## Operating Cost

**$25/month flat, plus roughly $1.50 per 1,000 leads processed.** The Supabase
Pro plan is the floor and the per-lead LLM cost is a fraction of a cent — unlike
per-operation automation platforms, cost does not scale with every step of every
run. Full methodology, scenarios, and sources in [docs/costs.md](docs/costs.md).

## Roadmap

This release is the database-native reference implementation. The dispatch
internals are planned to migrate to Supabase Queues (pgmq) — the reasoning is
documented in [docs/pgnet_vs_cdc.md](docs/pgnet_vs_cdc.md) and the plan in
[ROADMAP.md](ROADMAP.md).

## Resiliency & High-Traffic Concurrency Control

The processing pipeline is designed to remain responsive under burst traffic
while preventing duplicate processing and safely recovering from transient
failures:

- **Jittered Exponential Backoff:** Downstream network calls (HubSpot/OpenAI) go
  through `fetchWithRetry`, which absorbs transient rate limits (HTTP 429) and
  5xx errors with jittered exponential backoff, while `withTimeout` caps each
  attempt's execution budget and cancels work that overruns it.
- **Strict Idempotency:** Composite unique constraints (`source_channel_id`,
  `source_message_id`) ensure duplicate webhook deliveries cannot create
  duplicate records. The same key enforces idempotency at the destination:
  before creating a Deal/Ticket, the worker searches HubSpot for a record
  already carrying this source message, so a retry whose prior attempt succeeded
  server-side (but whose response was lost to a timeout) reuses the existing
  record instead of duplicating it.
- **Cancellation on Timeout:** When the worker's execution budget expires, an
  `AbortController` cancels the attempt's in-flight OpenAI/HubSpot/Telegram
  calls, and the abandoned continuation is barred from writing row state —
  preventing stale writes from warm V8 isolates that outlive their timeout.
- **Database-Native Recovery Loop:** The asynchronous worker normally updates
  each record to a terminal state. If the worker process is terminated
  unexpectedly (deployment, runtime crash, infrastructure interruption), rows
  can remain stranded in the `processing` state. A scheduled `pg_cron` job
  periodically reconciles both failed and stale processing records, ensuring
  eventual completion and crash recovery without requiring an external queue.
- **Intermediate Result Caching:** When a failed row is retried by the recovery
  loop, the worker bypasses expensive OpenAI extractions and media transfers if
  the intermediate payload was successfully cached on the prior attempt.

## Structured Logging

All system operations use a unified JSON logging module (`$shared/utils.ts`)
instead of raw console output. Every log line is a
`{ level, service, message, context }` object — structured JSON that a
downstream log collector or SIEM can ingest for indexing and recovery auditing.

## Design Goals

- Respond to webhook requests in milliseconds.
- Prevent duplicate processing during webhook retries.
- Isolate long-running AI and CRM operations from the ingestion path.
- Recover automatically from transient failures and interrupted workers.
- Keep operational complexity low by relying on PostgreSQL and Supabase
  primitives instead of external messaging infrastructure.

## Quickstart (local)

Run the pipeline against a local Supabase stack. For a production deploy, see
[docs/deployment.md](docs/deployment.md).

**Prerequisites:** [Deno](https://deno.land/) ≥ 2.0,
[Docker](https://www.docker.com/) (running), and the
[Supabase CLI](https://supabase.com/docs/guides/cli).

```bash
# 1. Start the local stack (applies migrations + seed on first start).
supabase start

# 2. Capture the local service-role key for the integration tests. Copy
#    SERVICE_ROLE_KEY (or SB_SECRET_KEY on newer CLIs) into
#    supabase/functions/.env as TEST_SUPABASE_SERVICE_ROLE_KEY.
supabase status -o env

# 3. Run the tests.
deno task test:unit          # offline, no stack required
deno task test:integration   # exercises the worker against the local stack
```

What each tier covers is in
[Local Development & Testing](#local-development--testing) below.

## Local Development & Testing

> **IDE Support:** We highly recommend installing the
> [Deno IDE extension](https://marketplace.visualstudio.com/items?itemName=denoland.vscode-deno)
> (e.g., in VS Code) for a smooth development experience with Deno and `jsr:`
> specifiers.

The suite is split into two tiers:

- **Unit tests** (`deno task test:unit`) run fully offline and cover the
  ingestion boundary.
- **Integration tests** (`deno task test:integration`) exercise the worker
  against a real local Supabase stack (Postgres + Storage), while external SaaS
  calls (OpenAI, HubSpot, Telegram) are intercepted via `globalThis.fetch`
  overrides to validate schema contracts, timeout routing, and poison-pill
  rejection deterministically. This tier needs the local stack running (see
  Quickstart above) and no other `event-worker` being served.

See [docs/testing.md](docs/testing.md) for setup instructions, prerequisites,
and how CI runs both tiers.

## Contributing & Security

Bug reports and pull requests are welcome — see
[CONTRIBUTING.md](CONTRIBUTING.md) for the project layout, the test/lint
workflow, and coding standards.

Found a security issue? Please don't open a public issue — see
[SECURITY.md](SECURITY.md) for the private disclosure process.
