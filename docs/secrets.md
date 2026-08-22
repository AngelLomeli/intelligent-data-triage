# Environment & Secrets Guide

This project relies on several external APIs and internal security tokens.

Because this architecture bridges local development, edge computing, and
background database triggers (`pg_net`), it is critical to understand **where**
each secret needs to be stored depending on your environment.

> **Note:** This guide covers the secrets required for the default
> **Telegram-to-HubSpot Reference Implementation**.

---

## 1. The Secrets (`.env.example`)

Below is a breakdown of the variables found in `supabase/functions/.env.example`
and what they do:

| Variable                      | Purpose                                                                                                                                                             |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TELEGRAM_BOT_TOKEN`          | Used by the worker to download media attachments from Telegram servers. Don't have one? See [Creating Your Telegram Bot](deployment.md#1-create-your-telegram-bot). |
| `TELEGRAM_BOT_WEBHOOK_SECRET` | A user-defined cryptographic secret. Used to verify that inbound webhooks originated from Telegram.                                                                 |
| `INTERNAL_WEBHOOK_SECRET`     | A user-defined cryptographic secret. Used by the database (`pg_net`) to signal the worker edge function.                                                            |
| `OPENAI_API_KEY`              | Your standard OpenAI API key (`sk-proj-...`). Required for the extraction engine.                                                                                   |
| `HUBSPOT_ACCESS_TOKEN`        | Your HubSpot Private App token (`pat-na...`). Used to sync extracted data into your CRM.                                                                            |
| `HUBSPOT_DEFAULT_OWNER_ID`    | The numeric ID of the HubSpot user who should be assigned new Deals and Contacts by default.                                                                        |

These six are required for the pipeline to run. `.env.example` also carries a
few non-secret entries:

- `ENVIRONMENT` — optional; `development` (default) or `production`. In
  development the worker rewrites local Storage URLs to `127.0.0.1`; set it to
  `production` when deployed.
- `WORKER_TIMEOUT_MS` — optional; the execution budget for a **single row** in
  milliseconds (default `25000`). When it expires, that row's in-flight
  OpenAI/HubSpot/Telegram calls are cancelled and the row is marked `failed`.
- `WORKER_DRAIN_BUDGET_MS` — optional; the total wall-clock budget one woken
  isolate spends draining the queue across successive claims (default `120000`).
  The worker keeps claiming while each batch comes back full and a further
  `WORKER_TIMEOUT_MS` still fits inside this budget. Raise it to clear large
  backlogs faster; it must stay under the platform's wall-clock ceiling for
  background (`waitUntil`) tasks. **One batch per wake-up is a floor** — a
  budget smaller than `WORKER_TIMEOUT_MS` still drains a batch, it just drains
  no more than one, and the worker logs a warning saying so. Setting this below
  `WORKER_TIMEOUT_MS` is almost always accidental, and the most likely way in is
  raising `WORKER_TIMEOUT_MS` past `120000` without touching this.
- `TELEGRAM_ALLOWED_CHAT_IDS` — optional; a comma-separated allowlist of
  Telegram chat IDs this bot will accept traffic from (whitespace around entries
  is ignored). **Unset or blank means open**, which is the pre-existing
  behavior, so an upgrade cannot silently start refusing a working deployment's
  traffic. Set it whenever the bot is not meant to be open: webhook
  authentication proves a request came from Telegram, not that a given sender
  may spend OpenAI budget, and an unlisted chat is refused before anything is
  persisted or extracted. This is the only bound on _who_ can spend; it is not a
  rate limit, and there is still no global daily extraction cap
  ([ROADMAP.md](../ROADMAP.md)). One side effect to know about: only a `message`
  carries a readable chat id, so with an allowlist set, message-less updates
  (`callback_query`, `my_chat_member`, `poll_answer`) have no verifiable origin
  and are refused rather than recorded — fail-closed by design, at the cost of
  narrowing `inbox_unsupported_summary` to message-shaped traffic.
- `TEST_SUPABASE_SERVICE_ROLE_KEY` — integration tests only; the local stack's
  service-role key (see [testing.md](testing.md)). Not a deployed secret.
- `HUBSPOT_API_BASE_URL` — optional; defaults to
  `https://api.hubapi.com/crm/objects/2026-03`. Pins the HubSpot CRM API version
  the adapter targets.

---

## 2. Local Development

When testing locally, **all** of these secrets simply go into a single file at
`supabase/functions/.env`.

The local Supabase emulator automatically loads this file when you run
`supabase functions serve` or `cd supabase/functions && deno task start`. There
is no bypass of webhook authentication in local development — `event-worker`
always enforces `x-internal-webhook-secret`. `supabase/seed.sql` seeds the vault
token as `local_dev_fallback_unsecured`, so `INTERNAL_WEBHOOK_SECRET` in
`supabase/functions/.env` must be set to that same value, or the database's
wake-up pings will 401.

---

## 3. Production Deployment

When deploying to a live Supabase project, secrets are split between the Edge
Functions and the Database Vault. **Do not upload your `.env` file.** The
variable reference above (§1) applies unchanged; for the full procedure —
`supabase secrets set` for each Edge Function variable, then storing
`event_worker_url` and `event_worker_token` in the Vault so `pg_net` can signal
the worker — see [deployment.md](deployment.md#4-set-production-secrets).
