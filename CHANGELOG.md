# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- `dead_letter` terminal state for events that exhaust the five-attempt cap,
  with `inbox_pipeline_health` and `inbox_dead_letters` views, a
  `redrive_dead_letters()` replay RPC, and a `redrive_count` column that
  survives the `retry_count` reset a replay performs.
- Drain loop in `event-worker`: one wake-up now keeps claiming batches until the
  queue empties or `WORKER_DRAIN_BUDGET_MS` (default `120000`) runs out, instead
  of claiming a single batch and returning.
- `docs/operations.md` — runbook for reading pipeline health, triaging dead
  letters, and diagnosing a stalled queue.
- `recovery.test.ts` — ten integration tests covering the drain loop and the SQL
  recovery lifecycle, the first coverage of that layer.
- Payload retention: `redact_expired_payloads()` plus a daily `pg_cron` job
  replaces `raw_payload` with `[REDACTED]` on finished rows past a 90-day
  window, leaving the row and its audit trail intact. Mid-flight and
  `dead_letter` rows are exempt — their payloads are still needed. Storage
  attachments are not covered.
- `unsupported` terminal state: an inbound update the source adapter cannot turn
  into a work item is now persisted with the reason it was not processed instead
  of being acknowledged and dropped. `inbox_unsupported_summary` groups these by
  reason so coverage gaps are ranked by volume.
- `TELEGRAM_ALLOWED_CHAT_IDS` — optional comma-separated allowlist of Telegram
  chat IDs, enforced at the ingestion boundary before anything is persisted.
  **Unset means open**, which is the prior behavior, so upgrades do not start
  refusing traffic.
- Media coverage for `video`, `voice`, `audio`, `animation` and `video_note`;
  these now set `source_media_ref` rather than being ignored.

### Changed

- The recovery sweep moved out of the inline `cron.schedule` string into
  `public.sweep_stale_events()`, which reports `(requeued, dead_lettered)` and
  can be called directly. Its per-sweep limit rose from 10 to 100.
- `WORKER_TIMEOUT_MS` is documented as the per-row budget it has always been;
  the batch-level budget is the new `WORKER_DRAIN_BUDGET_MS`.
- `SourceAdapter.normalizePayload` returns a `NormalizationResult` discriminated
  union (`process` / `record` / `discard`) instead of `NormalizedEvent | null`.
  **Breaking for custom source adapters**: a `null` return previously meant both
  "cannot process" and "nothing here", and conflating them is what made dropped
  updates invisible.
- A media-only message (media with no caption) no longer calls the cognitive
  adapter. Its `raw_payload` is empty rather than a bare `[MEDIA ATTACHED]`
  marker, and the worker transfers the attachment and finishes in `no_action`.
  Previously each one bought an OpenAI request whose entire input was the
  marker, scored it as noise, and landed in `ignored` without transferring the
  media.
- The `on_event_inserted` trigger now fires only for `pending` rows, so a row
  that is terminal at birth does not wake a worker isolate.

### Fixed

- Rows that exhausted the attempt cap stayed in `failed` (or, worse,
  `processing`) permanently, with no view, alert, or replay path.
- A backlog drained at roughly 60 rows/hour, because the sweep pinged once per
  run and the worker claimed one batch per ping.
- Rows with a NULL `retry_count` were swept by neither the recovery sweep nor
  `claim_pending_events`, stalling permanently in a non-terminal state.
- The sweep's `limit` was unordered and could starve a row indefinitely once the
  worker fell behind.
- The sweep's scan no longer degrades to a full sort of the eligible set under a
  large backlog (measured 16.8 ms → 0.057 ms at 50k rows).
- `database.types.ts` regenerated; it had drifted and was missing
  `worker_dispatch_config()`.

- Initial public release of the Telegram → HubSpot triage pipeline:
  `ingest-webhook` (Telegram webhook ingestion with payload cap and timing-safe
  auth), `event-worker` (batched enrichment via OpenAI structured extraction and
  HubSpot record creation), database-native dispatch via Postgres triggers and
  pg_cron, and a bounded per-row retry model.
