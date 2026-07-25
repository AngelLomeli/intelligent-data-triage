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

| Variable                      | Purpose                                                                                                                                                                      |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TELEGRAM_BOT_TOKEN`          | Used by the worker to securely download media attachments from Telegram servers. Don't have one? See [Creating Your Telegram Bot](deployment.md#1-create-your-telegram-bot). |
| `TELEGRAM_BOT_WEBHOOK_SECRET` | A user-defined cryptographic secret. Used to verify that inbound webhooks securely originated from Telegram.                                                                 |
| `INTERNAL_WEBHOOK_SECRET`     | A user-defined cryptographic secret. Used by the database (`pg_net`) to securely signal the worker edge function.                                                            |
| `OPENAI_API_KEY`              | Your standard OpenAI API key (`sk-proj-...`). Required for the extraction engine.                                                                                            |
| `HUBSPOT_ACCESS_TOKEN`        | Your HubSpot Private App token (`pat-na...`). Used to sync extracted data into your CRM.                                                                                     |
| `HUBSPOT_DEFAULT_OWNER_ID`    | The numeric ID of the HubSpot user who should be assigned new Deals and Contacts by default.                                                                                 |

These six are required for the pipeline to run. `.env.example` also carries a
few non-secret entries:

- `ENVIRONMENT` — optional; `development` (default) or `production`. In
  development the worker rewrites local Storage URLs to `127.0.0.1`; set it to
  `production` when deployed.
- `WORKER_TIMEOUT_MS` — optional; the per-batch worker execution budget in
  milliseconds (default `25000`).
- `TEST_SUPABASE_SERVICE_ROLE_KEY` — integration tests only; the local stack's
  service-role key (see [docs/testing.md](docs/testing.md)). Not a deployed
  secret.

---

## 2. Local Development

When testing locally, **all** of these secrets simply go into a single file at
`supabase/functions/.env`.

The local Supabase emulator automatically loads this file when you run
`supabase functions serve` or `deno task start`. The local `pg_net` trigger is
configured to bypass strict webhook authentication during local development.

---

## 3. Production Deployment

When deploying to a live Supabase project, secrets are split between the Edge
Functions and the Database Vault. **Do not upload your `.env` file.**

### A. Edge Function Secrets

Set the external API keys and your webhook secrets directly in the Supabase CLI
so they are securely injected into the edge runtime:

```bash
supabase secrets set TELEGRAM_BOT_TOKEN="your_bot_token"
supabase secrets set TELEGRAM_BOT_WEBHOOK_SECRET="your_custom_string"
supabase secrets set INTERNAL_WEBHOOK_SECRET="your_other_custom_string"
supabase secrets set OPENAI_API_KEY="sk-..."
supabase secrets set HUBSPOT_ACCESS_TOKEN="pat-..."
supabase secrets set HUBSPOT_DEFAULT_OWNER_ID="12345678"
supabase secrets set ENVIRONMENT="production"
```

### B. The Database Vault (`pg_net`)

In production, the database uses `pg_net` to signal the worker function
asynchronously. To do this securely, the database needs to know the worker's URL
and the authorization token (`INTERNAL_WEBHOOK_SECRET`).

You must store these in the Supabase Vault so the database can access them:

1. Go to your Supabase Dashboard -> **Settings** -> **API**. Note your **Project
   URL**.
2. Go to the **SQL Editor** and run:

```sql
-- Store the URL of your worker function
select vault.create_secret(
  'https://<your-project-ref>.supabase.co/functions/v1/event-worker',
  'event_worker_url'
);

-- Store your INTERNAL_WEBHOOK_SECRET here so pg_net can use it to signal the worker
select vault.create_secret(
  '<your-INTERNAL_WEBHOOK_SECRET-value>',
  'event_worker_token'
);
```

> **Important:** The vault secret names must be exactly `event_worker_url` and
> `event_worker_token` — these are the names the
> `public.invoke_worker_webhook()` function looks up.

If either secret is missing or blank, the function does not guess. It logs a
warning naming the missing secret and skips dispatch entirely, so the worker is
never signaled and rows accumulate in `pending` until the configuration is
fixed. (It deliberately does not raise: the function runs inside the ingest
transaction, so raising would roll back the insert and drop the event.)

Confirm the configuration after deploying:

```sql
select * from public.worker_dispatch_config();
```

```text
    secret_name     | configured
--------------------+------------
 event_worker_token | t
 event_worker_url   | t
```

Both must report `t`. The check reports presence only and never returns secret
values.
