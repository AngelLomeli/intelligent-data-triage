# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Initial public release of the Telegram → HubSpot triage pipeline:
  `ingest-webhook` (Telegram webhook ingestion with payload cap and timing-safe
  auth), `event-worker` (batched enrichment via OpenAI structured extraction and
  HubSpot record creation), database-native dispatch via Postgres triggers and
  pg_cron, and a bounded per-row retry model.
