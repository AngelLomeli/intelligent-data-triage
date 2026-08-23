# Architecture Change Log

How the pipeline came to be shaped the way it is, and what the test suite proves
about it. For how to _run_ the tests, see [testing.md](testing.md); for
day-to-day operation, see [operations.md](operations.md).

## Phase 1

> **Naming note:** Phase 1 began with Telegram-specific naming
> (`telegram-ingest`, `telegram-worker`, `telegram_leads`). The generalization
> refactor renamed these to `ingest-webhook`, `event-worker`, and
> `inbox_events`, with source/cognitive/destination integrations abstracted
> behind adapter interfaces. This document reflects the final names.

### Changes Made

#### 1. Ingestion & Worker Decoupling (Event-Driven Inbox Pattern)

- Split the monolithic logic into `ingest-webhook` and `event-worker` Edge
  Functions.
- Implemented `claim_pending_events` RPC utilizing `FOR UPDATE SKIP LOCKED` to
  process events concurrently without race conditions.
- Implemented cryptographic signature verification
  (`X-Telegram-Bot-Api-Secret-Token`) for ingestion security.

#### 2. Relational Hardening & Idempotency

- Added composite unique constraints `(source_channel_id, source_message_id)` to
  the `inbox_events` table.
- Gracefully handled unique constraint violations in `ingest-webhook` to prevent
  duplicates from throwing runtime errors.
- Structured a Dead-Letter Queue (DLQ) sweeper using `pg_cron` to recover
  orphaned processing records.

#### 3. Media Proxying & Memory Safety

- Setup private `event_attachments` Supabase Storage bucket.
- Refactored Telegram media fetching to pipe `ReadableStream` directly into
  Storage, bypassing V8 memory exhaustion crashes.
- Implemented one-year Signed URLs injected into HubSpot Deal descriptions
  (lifetime rationale in `docs/security.md` §6).

#### 4. Logging & Configuration Hardening

- Implemented a unified, structured JSON `logger` mapped to
  `{ level, service, message, context }` specifications for SIEM ingestion.
- Centralized Supabase client initialization into `$shared/utils.ts` and
  refactored configurations to follow strict Dependency Injection, removing
  module-level singleton leaks.
- Codified strict development standards into `.agents/AGENTS.md` (HubSpot date
  formatting, V8 client scoping, DLQ webhook dampening).

#### 5. Open-Core Adapter Refactor

- Abstracted the Telegram, OpenAI, and HubSpot integrations behind
  `SourceAdapter`, `CognitiveAdapter`, and `DestinationAdapter` interfaces in
  `_shared/adapters/`, so the inbox engine is decoupled from any specific source
  or destination.
- Renamed the Edge Functions, database table, and RPC to source-agnostic names
  (`ingest-webhook`, `event-worker`, `inbox_events`, `claim_pending_events`).
- Improved overall Separation of Concerns (SoC) for code readability.

---

## What the Suite Verifies

The suite is split into offline unit tests and stack-backed integration tests
(see [testing.md](testing.md)):

```bash
deno task test:unit
deno task test:integration
```

### Coverage by tier

- **Ingestion Unit Tests:** Rejects unauthorized webhooks, rejects bloated
  payloads (by `Content-Length`, and by a streamed byte cap for a chunked body
  that carries no `Content-Length`), coerces 64-bit user/chat identifiers
  cleanly, and correctly acknowledges unique constraint violations
  (idempotency). Ingest accountability is pinned here too: an edited message, an
  unknown update type, and a message with neither text nor media each become an
  `unsupported` row carrying the reason rather than a silent 200; an update with
  no `update_id` is discarded because there is no stable idempotency key for it;
  a captioned video carries its `source_media_ref` (previously only `photo` and
  `document` did); a caption-less voice note persists with an empty
  `raw_payload`, the signal the worker reads to skip extraction; and the chat
  allowlist refuses an unlisted chat **before** any insert, while admitting a
  listed one.
- **Telegram Adapter Unit Tests:** `fetchMediaStream` retries transient Telegram
  failures (429/5xx) and throws once backoff is exhausted so the row fails and
  the bounded retry redoes the transfer, while permanent refusals (an
  `ok: false` payload such as the 20 MB `getFile` ceiling) return null so the
  event still syncs without its attachment.
- **OpenAI Adapter Unit Tests:** Pin the exact SDK surface the adapter depends
  on — `responses.create`, the `output_text` accessor, and
  `OpenAI.APIError.code` — so a future SDK bump that changes any of it fails
  offline here rather than in production: output_text is parsed into a
  `LeadExtraction`, empty output throws, both ignorable error codes
  (`content_policy_violation`, `context_length_exceeded`) map to `IGNORE_EVENT`,
  and any other API error propagates as a real failure.
- **HubSpot Adapter Unit Tests:** A failed create surfaces the HTTP status and
  HubSpot's own error body (the `message`/`category` naming the offending
  property) in the thrown error, so it lands in `sync_error_log` as something an
  operator can act on; a non-JSON error body falls back to status plus raw text.
- **Shared Utility Unit Tests:** Pin `withTimeout`'s subscribe-exactly-once
  contract with counting thenables, covering both the resolved and timed-out
  paths (PostgREST builders are bare thenables that re-issue their request on
  every subscription).
- **Worker Integration Tests:** Locks pending events, claims them oldest-first
  (FIFO, so no row is starved under a sustained backlog), hits OpenAI structured
  extraction, performs Contact/Company checks in HubSpot, creates deals, handles
  cache bypasses, safely enforces execution timeouts (and verifies a timed-out
  attempt's abandoned work cannot write row state after the fact), routes
  support requests to the tickets API, handles HubSpot 409 conflict resolutions
  (TOCTOU), successfully processes media attachments into Supabase Storage,
  ignores terminal states on replay, respects the retry ceiling, counts every
  processing attempt at claim time (bounding persistent failures at 5 attempts
  while reusing cached extractions), marks media-transfer failures as `failed`
  and recovers them on the next bounded attempt, immediately discards
  low-confidence LLM extractions, reuses an existing HubSpot Deal on retry
  instead of creating a duplicate (destination dedupe by source message), and
  lands processed general inquiries in the `no_action` terminal state without
  touching the CRM, and reports the reason in the logs when the failure write
  itself is rejected and the row is left stranded.
- **Recovery Integration Tests:** Cover the recovery path itself, which
  previously had no coverage because the sweep lived as an anonymous string
  inside `cron.schedule` and could not be called: one wake-up drains a backlog
  larger than a single batch (and still drains exactly one batch when the drain
  budget is too small to fit a row, so a misconfigured budget cannot stall the
  worker outright); the sweep requeues rows under the attempt cap, promotes
  exhausted ones to `dead_letter` from both `failed` and `processing`, reclaims
  a row whose `retry_count` is NULL, leaves terminal states alone, and claims
  oldest-first; a redrive returns dead letters to `pending` with `retry_count`
  reset, `redrive_count` incremented and `sync_error_log` preserved, while a
  redrive targeting an empty selection replays nothing; retention redacts
  finished payloads only, leaving mid-flight and dead-lettered rows intact; and
  the health view reports every status including the ones with no rows. The
  ingest-accountability states are covered on the same path: an `unsupported`
  row is never claimed and never consumes an attempt, its payload _is_ redacted
  by retention (unlike a dead letter, nothing will reprocess it), and
  `inbox_unsupported_summary` groups coverage gaps by reason. A media-only event
  finishes in `no_action` with its attachment transferred and **no** cognitive
  call — that one fails against the previous worker with "extraction was called
  for an event with no text".

For current test counts and how to run each tier, see [testing.md](testing.md).
