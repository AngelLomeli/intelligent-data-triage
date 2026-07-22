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
- API keys for OpenAI, HubSpot, and a Telegram Bot token.

---

## 1. Link Your Project & Push the Database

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

---

## 2. Configure HubSpot Custom Properties

The pipeline extracts specific metadata (like Project Type, Urgency, and
Telegram identifiers) and maps them to custom properties in HubSpot. **If these
properties do not exist in your HubSpot portal, the synchronization will fail.**

We have provided an automated script to provision these properties via the
HubSpot API.

1. Ensure your `.env` file (or terminal environment) contains your
   `HUBSPOT_ACCESS_TOKEN`.
2. Run the setup script:

```bash
deno run -A scripts/setup-hubspot.ts
```

This script is idempotent and will safely skip properties that already exist. It
configures `telegram_user_id` as a unique identifier to prevent duplicate
contact creation.

---

## 3. Set Production Secrets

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

1. Go to your Supabase Dashboard -> **Settings** -> **API**. Note your **Project
   URL**.
2. Go to the **SQL Editor** in the dashboard and execute the following to store
   the secrets in the Vault. The token value **must match** the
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

3. Verify both landed before moving on:

```sql
select * from public.worker_dispatch_config();
```

Both rows must report `configured = t`. If either is missing or blank,
`invoke_worker_webhook()` logs a warning and skips dispatch rather than guessing
at a URL — the worker is never signaled, and rows sit in `pending` until this is
corrected. This check is the cheapest way to catch a typo'd secret name, which
is otherwise only visible in the Postgres logs.

---

## 4. Deploy Edge Functions

Deploy both the ingestion endpoint and the background worker to the edge:

```bash
supabase functions deploy ingest-webhook --no-verify-jwt
supabase functions deploy event-worker --no-verify-jwt
```

_Note: `ingest-webhook` requires the `--no-verify-jwt` flag because Telegram
cannot natively sign payloads with a Supabase JWT. It authenticates using the
`X-Telegram-Bot-Api-Secret-Token` header instead. `event-worker` likewise
authenticates via the `X-Internal-Webhook-Secret` header injected by `pg_net`
from the Vault._

---

## 5. Connect Telegram

Configure the Telegram webhook endpoint. Execute the following `curl` command to
register your deployed `ingest-webhook` function with the Telegram API, passing
the secret token you defined earlier.

```bash
curl -F "url=https://<your-project-ref>.supabase.co/functions/v1/ingest-webhook" \
     -F "secret_token=your_custom_webhook_secret" \
     https://api.telegram.org/bot<your_bot_token>/setWebhook
```

### Verification

Send a test message to your Telegram bot. You should see a successful run in the
Supabase Edge Function logs, and the structured lead should appear in your
HubSpot pipeline within seconds.
