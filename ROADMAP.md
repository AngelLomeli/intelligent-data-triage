# Roadmap

This is the reference implementation of IDTP: a database-native inbox pipeline
demonstrated end-to-end with Telegram (source), OpenAI (cognitive), and HubSpot
(destination) adapters. The near-term direction:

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
queue, not a ledger. The current implementation is preserved under the `v0.1`
tag as the from-primitives reference.

## Pluggable intelligence layer

The `CognitiveAdapter` interface already isolates the LLM. Planned: an Anthropic
adapter and a configurable base URL on the OpenAI adapter (enabling any
OpenAI-compatible endpoint), so the extraction layer is demonstrably not
vendor-locked.

## Hardening backlog

Known rough edges, tracked honestly rather than hidden:

- Constant-time comparison for webhook secrets.
- `is_recurring_revenue` is sent to HubSpot as a boolean where the provisioned
  property is a string enum; coerce explicitly.
- `general_inquiry` events are marked `synced` although no destination record is
  created; a distinct terminal state would be more truthful.
- `fetchWithRetry` fabricates a partial `Response` object on network-layer
  errors; replace with a proper synthetic response.
- Remove the unused `@supabase/server` import mapping.
