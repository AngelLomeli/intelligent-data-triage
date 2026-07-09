# Intelligent Data Triage Platform (IDTP)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)
[![Tests: Passing](https://img.shields.io/badge/Tests-Passing-success.svg)](https://github.com/)


IDTP is designed to reliably ingest webhook requests from Telegram, use AI for spam classification and to extract structured business data from unstructured messages, and sync the resulting data if appropriate to HubSpot.

It handles network failures at every layer using a lightweight event-driven outbox pattern implemented in PostgreSQL to avoid the need for a more heavyweight message broker.

## Architecture: The Event-Driven Outbox
A common pitfall in webhook automation is treating it like a traditional API call and performing the work synchronously (including calling external services), and only responding after the work is complete. If an upstream service times out, typical retries can cascade and pollute the system with duplicate data.

In large-scale environments, it’s common to introduce a heavyweight message or event broker like RabbitMQ or Kafka. IDTP instead solves this problem directly in a Supabase database, allowing it to be added on to your existing database or spun up independently.

Here is how this **Event-Driven Outbox Pattern** works in practice:

1. **Secure Ingestion (`telegram-ingest`):** A message arrives, is validated, and immediately saved to the database. The webhook caller (Telegram) is released in milliseconds so it doesn't hang.
2. **The Asynchronous Wake-Up (`pg_net`):** Once safely saved, the database fires a lightweight background ping to wake up the worker.
3. **Atomic Checkout (`claim_pending_leads`):** The isolated `telegram-worker` wakes up and "checks out" a batch of rows, guaranteeing that if multiple workers wake up at once, they never process the same lead.
4. **AI Extraction & CRM Routing:** The worker safely stores any media attachments, uses OpenAI to extract the core business request, and routes the structured data cleanly into HubSpot CRM.

## Resiliency & High-Traffic Concurrency Control

IDTP acts as an intelligent pressure valve, keeping processing near-instant under normal conditions while safely absorbing sudden traffic spikes without crashing:

- **Jittered Exponential Backoff:** All downstream network interactions (HubSpot/OpenAI) are wrapped in custom circuit breakers (`withTimeout`) and exponential backoff retry algorithms to gracefully absorb transient API rate limits (HTTP 429).
- **Strict Idempotency:** The database enforces composite unique constraints (`telegram_chat_id`, `message_id`) to mathematically guarantee protection against webhook replay loops and duplication.
- **The Dead-Letter Queue (DLQ) Sweeper:** If a worker isolate suffers a catastrophic timeout, the row is safely flagged as `failed`. An out-of-band `pg_cron` daemon sweeps the database every 5 minutes, trickling stranded records back into the CRM using chunked `SKIP LOCKED` transactions to ensure eventual consistency without human intervention.
- **Token Memoization:** When a failed row is retried by the DLQ, the worker bypasses expensive OpenAI extractions and media transfers if the intermediate payload was successfully cached on the prior attempt.

## Enterprise Observability

All system operations bypass standard console outputs in favor of a unified JSON logging module (`$shared/utils.ts`). Every log uses a `{ level, service, message, context }` schema to easily support SIEM indexing and dead-letter auditing.

## Local Development & Testing

This platform prioritizes deterministic, black-box testing at the architectural boundaries over framework mocks. 

1. Ensure the Supabase CLI and Deno are installed.
2. Seed the local `.env` file (see `.env.example`).
3. Run the test suite:

```bash
deno task test
```

The testing pipeline actively intercepts external HTTP calls (OpenAI, HubSpot) via `globalThis.fetch` overrides to validate schema contracts, circuit-breaker routing, and poison-pill rejection logic entirely offline.
