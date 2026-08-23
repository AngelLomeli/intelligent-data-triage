# Deployment Guide

This guide outlines the steps required to deploy the Intelligent Data Triage
Platform (IDTP) to a production environment using Supabase and Deno Edge
Functions.

> **Note:** This guide covers deploying the default **Telegram-to-HubSpot
> Reference Implementation**. The core inbox architecture remains the same for
> custom ingestion or sync adapters.

## Prerequisites

- A [Supabase](https://supabase.com/) account and a new, empty project.
- The [Supabase CLI](https://supabase.com/docs/guides/cli) installed locally.
- [Deno](https://deno.land/) (≥ 2.0) installed locally.
- API keys for third-party services:
  - **HubSpot**: Create a Private App (or a Service Key) in your HubSpot portal
    to obtain an access token, and grant the scopes listed under
    [HubSpot scopes](#hubspot-scopes) below. Two families are needed: the worker
    writes CRM _records_, while `scripts/setup-hubspot.ts` writes CRM _property
    definitions_.
  - **OpenAI**: Generate a secret key from the
    [OpenAI platform dashboard](https://platform.openai.com/api-keys).
  - **Telegram**: A Telegram bot token — see Step 1 below if you don't have one
    yet.

### HubSpot scopes

Grant all of the following. The scope names are identical whether the token
comes from a Private App or from a Service Key.

| Scope                                   | Needed by                                     |
| --------------------------------------- | --------------------------------------------- |
| `crm.objects.contacts.read` / `.write`  | worker — search/create contacts               |
| `crm.objects.companies.read` / `.write` | worker — search/create companies              |
| `crm.objects.deals.read` / `.write`     | worker — search/create deals                  |
| `crm.schemas.contacts.read` / `.write`  | `scripts/setup-hubspot.ts`                    |
| `crm.schemas.deals.read` / `.write`     | `scripts/setup-hubspot.ts`                    |
| `tickets`                               | both — ticket records _and_ ticket properties |

Two things routinely go wrong here:

- **Object scopes and schema scopes are not the same permission.**
  `crm.objects.deals.write` lets the worker create a _deal_; it does not let
  `setup-hubspot.ts` define the custom deal _properties_ that deal is populated
  with. That needs `crm.schemas.deals.write`. Granting only the object scopes
  provisions nothing and fails with `MISSING_SCOPES`.
- **Tickets have no granular scopes.** There is no `crm.objects.tickets.write`
  or `crm.schemas.tickets.write` — the single `tickets` scope covers both ticket
  records and ticket property definitions. Without it, reads fail with
  `requires one of [tickets-read, tickets-access]` before any write is even
  attempted.

A token is also capped by the permissions of the user who created it, so
property creation additionally requires that user to be a Super Admin, or to
have **Edit property settings** enabled under Settings → Users & Teams.

---

## 1. Create Your Telegram Bot

If you already have a bot token, skip to Step 2.

1. In Telegram, open a chat with [@BotFather](https://t.me/BotFather) — the
   official bot-creation account (verified with a blue checkmark; there are
   impersonators, so confirm you're talking to the real one).
2. Send `/newbot`. BotFather will ask for:
   - A **display name** — shown to users, changeable later.
   - A **username** — must end in `bot` (e.g. `my_project_bot`). This cannot be
     changed later, so pick carefully.
3. BotFather replies with an API token shaped like
   `123456789:REDACTED_PASTE_YOUR_OWN_TOKEN_HERE`. This is your
   `TELEGRAM_BOT_TOKEN` — save it now; you'll set it as a secret in Step 4 (see
   also [docs/secrets.md](secrets.md)).

   **Treat this token as a password.** Anyone who has it can control the bot.
   Never commit it, paste it into a group chat, or check it into git — see Step
   4 for how it's injected as a runtime secret instead.

### If the bot will run in a group, not just DMs

By default, a new bot only receives messages that start with a slash command or
`@mention` it directly — it can't see the rest of a group's conversation. If
you're pointing this at a community/group chat rather than 1:1 DMs, disable that
restriction:

1. In BotFather, send `/setprivacy`, select your bot, choose **Disable**.
2. Remove the bot from the group and re-add it. Telegram only applies a
   privacy-mode change on re-join, not retroactively to an existing membership.

---

## 2. Link Your Project & Push the Database

First, connect your local CLI to your remote Supabase project and apply the
database schema.

```bash
# Login to the CLI (if you haven't already)
supabase login

# Link your local repository to the remote project
supabase link --project-ref <your-project-ref>

# Push the database schema, tables, and pg_cron triggers
supabase db push
```

This schedules two `pg_cron` jobs. Confirm both after pushing:

```sql
select jobname, schedule from cron.job;
```

- `requeue_stale_events` (every 5 minutes) — the recovery sweep. It requeues
  stale rows and promotes attempt-exhausted ones to `dead_letter`.
- `redact_expired_payloads` (daily, 03:17 UTC) — **retention, and it destroys
  data by design.** Ninety days after a row reaches `synced`, `ignored`,
  `no_action`, or `unsupported`, its `raw_payload` is overwritten with
  `[REDACTED]`. The row, its state, its attempt history and its extracted fields
  all survive; the original message text does not, and it is not recoverable.

That default is deliberate — `raw_payload` holds the full text of every message
the bot has seen — but it is a data-handling policy, so decide it rather than
inherit it. To change the window or turn it off:

```sql
-- A different window (the job body calls the function with its defaults).
select cron.alter_job(
  (select jobid from cron.job where jobname = 'redact_expired_payloads'),
  command => $$select public.redact_expired_payloads(p_retention_days => 365)$$);

-- Or disable retention entirely and keep payloads indefinitely.
select cron.unschedule('redact_expired_payloads');
```

Dead-lettered and mid-flight rows are never redacted; the reasoning and the
trade-off are in [operations.md](operations.md#payload-retention).

---

## 3. Configure HubSpot Custom Properties

The pipeline extracts specific metadata (like Project Type, Urgency, and
Telegram identifiers) and maps them to custom properties in HubSpot. **If these
properties do not exist in your HubSpot portal, the synchronization will fail.**

Provision them with:

1. Ensure your `.env` file (or terminal environment) contains your
   `HUBSPOT_ACCESS_TOKEN`.
2. Run the setup script:

```bash
deno run -A scripts/setup-hubspot.ts
```

This script is idempotent and skips properties that already exist. It configures
`telegram_user_id` as a unique identifier to prevent duplicate contact creation.

---

## 4. Set Production Secrets

The architecture relies on environment variables for external APIs and the
Supabase Vault for internal `pg_net` webhooks.

### Edge Function Secrets

Set the external API keys for the Edge Functions:

```bash
supabase secrets set TELEGRAM_BOT_TOKEN="your_bot_token"
supabase secrets set TELEGRAM_BOT_WEBHOOK_SECRET="your_custom_webhook_secret"
supabase secrets set INTERNAL_WEBHOOK_SECRET="your_internal_webhook_secret"
supabase secrets set OPENAI_API_KEY="sk-..."
supabase secrets set HUBSPOT_ACCESS_TOKEN="pat-..."
supabase secrets set HUBSPOT_DEFAULT_OWNER_ID="12345678"
supabase secrets set ENVIRONMENT="production"
```

_(See `docs/secrets.md` for a comprehensive breakdown of all required
variables)._

### Supabase Vault (Internal Webhook Secrets)

The `pg_net` extension uses the Supabase Vault to securely store the URL and
token required to ping the worker function.

_(Note: You do not need to deploy the functions before this step; we are simply
storing the expected URL string in the database. Functions are deployed in Step
5.)_

1. Go to the **SQL Editor** in the Supabase Dashboard and execute the following
   to store the secrets in the Vault. Replace `<your-project-ref>` with the
   project reference you used in Step 2. The token value **must match** the
   `INTERNAL_WEBHOOK_SECRET` you set as an Edge Function secret above —
   otherwise the worker will reject the database's wake-up pings and the
   pipeline will stall silently:

```sql
-- Store the URL of your worker function
select vault.create_secret(
  'https://<your-project-ref>.supabase.co/functions/v1/event-worker',
  'event_worker_url'
);

-- Store your INTERNAL_WEBHOOK_SECRET so pg_net can authenticate to the worker
select vault.create_secret(
  '<your-INTERNAL_WEBHOOK_SECRET-value>',
  'event_worker_token'
);
```

2. Verify both landed before moving on:

```sql
select * from public.worker_dispatch_config();
```

Both rows must report `configured=true`. If either is missing or blank,
`invoke_worker_webhook()` logs a warning and skips dispatch rather than guessing
at a URL — the worker is never signaled, and rows sit in `pending` until this is
corrected. This check is the cheapest way to catch a typo'd secret name, which
is otherwise only visible in the Postgres logs.

---

## 5. Deploy Edge Functions

Deploy both the ingestion endpoint and the background worker to the edge:

```bash
supabase functions deploy ingest-webhook --no-verify-jwt
supabase functions deploy event-worker --no-verify-jwt
```

_Note: JWT verification for both functions is disabled at the source of truth —
`verify_jwt = false` under `[functions.ingest-webhook]` and
`[functions.event-worker]` in `supabase/config.toml`. The `--no-verify-jwt` flag
above is belt-and-braces for older CLI versions that don't read that setting.
`ingest-webhook` can't rely on Supabase JWTs because Telegram cannot natively
sign payloads with one; it authenticates using the
`X-Telegram-Bot-Api-Secret-Token` header instead. `event-worker` likewise
authenticates via the `X-Internal-Webhook-Secret` header injected by `pg_net`
from the Vault._

---

## 6. Connect Telegram

Configure the Telegram webhook endpoint. Execute the following `curl` command to
register your deployed `ingest-webhook` function with the Telegram API, passing
the secret token you defined earlier.

```bash
curl -F "url=https://<your-project-ref>.supabase.co/functions/v1/ingest-webhook" \
     -F "secret_token=your_custom_webhook_secret" \
     https://api.telegram.org/bot<your_bot_token>/setWebhook
```

Or use the bundled helper script, which wraps the same call —
`scripts/setup-webhook.sh`. It also works against a local dev tunnel (ngrok,
pinggy, Cloudflare Tunnel, etc.) if you're testing against `supabase start`
instead of a deployed project:

```bash
TELEGRAM_BOT_TOKEN="your_bot_token" \
TELEGRAM_BOT_WEBHOOK_SECRET="your_custom_webhook_secret" \
  ./scripts/setup-webhook.sh https://<your-project-ref>.supabase.co
```

### Verification

Send a test message to your Telegram bot. You should see a successful run in the
Supabase Edge Function logs, and the structured lead should appear in your
HubSpot pipeline within seconds.

Then confirm the pipeline agrees:

```sql
select * from public.inbox_pipeline_health;
```

Your test message should be counted under `synced` (or `no_action` / `ignored`,
depending on what you sent). What you are checking for is that nothing is
sitting in `pending` with a climbing `oldest_age_seconds` — that means the
database is not reaching the worker, and the cause is almost always the Vault
secrets in step 4. `docs/operations.md` covers reading this view, triaging
`dead_letter` rows, and replaying them.

Then check what the boundary could not process:

```sql
select * from public.inbox_unsupported_summary order by row_count desc;
```

An empty result means every update the bot received became a work item. Rows
here are not errors — they are inbound traffic the source adapter cannot yet
represent, recorded so the gap is countable instead of silent. See
`docs/operations.md` for what each reason means.

Three knobs worth setting deliberately before you carry real traffic:

- `WORKER_TIMEOUT_MS` (default `25000`) — the budget for a single row.
- `WORKER_DRAIN_BUDGET_MS` (default `120000`) — how long one woken isolate keeps
  draining the queue. This is what governs how fast a backlog clears after an
  outage; it must stay under your platform's wall-clock ceiling for background
  (`waitUntil`) tasks.
- `TELEGRAM_ALLOWED_CHAT_IDS` (unset by default, meaning **open**) — the chats
  this bot will accept traffic from. The webhook secret proves a request came
  from Telegram; it does not prove the sender may spend your OpenAI budget.
  Unless the bot is genuinely meant to serve any chat that adds it, set this:

  ```bash
  supabase secrets set TELEGRAM_ALLOWED_CHAT_IDS="-1001234567890,987654321"
  ```

  An unlisted chat is refused before anything is persisted or extracted. Note
  this bounds _who_ can spend, not how much — there is no per-sender rate limit
  and no daily extraction cap yet ([ROADMAP.md](../ROADMAP.md)).
