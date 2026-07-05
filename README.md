# Intelligent Data Triage Platform (IDTP)

An enterprise-grade B2B data triage framework designed to securely decouple unpredictable inbound messaging traffic (Telegram) from heavy, rate-limited CRM synchronization blocks (HubSpot) and cognitive processing layers (OpenAI). 

This project demonstrates advanced backend automation, distributed system resiliency, and self-healing cloud architectures using a "Supabase-native" stack.

## 🏗️ Architecture: The Event-Driven Outbox

Traditional automation scripts often ingest a webhook and immediately execute downstream API calls in the same HTTP response cycle. If an external API hangs, the webhook fails, the caller retries, and data duplication cascades. 

IDTP circumvents this entirely using an **Event-Driven Outbox Pattern**:

1. **Secure Ingestion (`telegram-ingest`):** Validates cryptographic tokens, enforces payload limits, and immediately writes the raw inbound lead to Postgres with a 4-second circuit breaker. The webhook caller (Telegram) is safely released in milliseconds.
2. **The Asynchronous Wake-Up (`pg_net`):** Upon successful database commit, a Postgres trigger fires a lightweight HTTP ping to the worker environment.
3. **Atomic Checkout (`claim_pending_leads`):** The isolated `telegram-worker` Edge Function wakes up and uses a Postgres RPC with `FOR UPDATE SKIP LOCKED` to atomically claim a batch of rows, guaranteeing concurrent workers never process the same lead.
4. **Cognitive Enrichment & CRM Routing:** The worker proxy-transfers media attachments to secure Object Storage, extracts structured intent via OpenAI (`gpt-5.4-mini` strict JSON Schema), and routes the normalized entities to HubSpot CRM via custom properties.

## 🛡️ Resiliency & High-Traffic Concurrency Control

To balance sub-second real-time processing with enterprise-grade durability during sudden traffic spikes, the platform acts as an intelligent pressure valve:

- **Jittered Exponential Backoff:** All downstream network interactions (HubSpot/OpenAI) are wrapped in custom circuit breakers (`withTimeout`) and exponential backoff retry algorithms to gracefully absorb transient API rate limits (HTTP 429).
- **Strict Idempotency:** The database enforces composite unique constraints (`telegram_chat_id`, `message_id`) to mathematically guarantee protection against webhook replay loops and duplication.
- **The Dead-Letter Queue (DLQ) Sweeper:** If a worker isolate suffers a catastrophic timeout, the row is safely flagged as `failed`. An out-of-band `pg_cron` daemon sweeps the database every 5 minutes, trickling stranded records back into the CRM using chunked `SKIP LOCKED` transactions to ensure eventual consistency without human intervention.
- **Token Memoization:** When a failed row is retried by the DLQ, the worker bypasses expensive OpenAI extractions and media transfers if the intermediate payload was successfully cached on the prior attempt.

## 📊 Enterprise Observability

All system operations bypass standard console outputs in favor of a strictly normalized, unified JSON logging module (`$shared/utils.ts`). Every log adheres to `{ level, service, message, context }` specifications for streamlined SIEM indexing and dead-letter auditing.

## 💻 Local Development & Testing

This platform prioritizes deterministic, black-box testing at the architectural boundaries without relying on brittle framework mocks. 

1. Ensure the Supabase CLI and Deno are installed.
2. Seed the local `.env` file (see `.env.example`).
3. Run the test suite:

```bash
deno task test
```

The testing pipeline actively intercepts external HTTP calls (OpenAI, HubSpot) via `globalThis.fetch` overrides to validate schema contracts, circuit-breaker routing, and poison-pill rejection logic entirely offline.
