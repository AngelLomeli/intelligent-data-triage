# Security Architecture

The Intelligent Data Triage Platform (IDTP) is designed to operate securely as a
public-facing webhook receiver while protecting internal systems from
unauthorized access, rate-limit exhaustion, and memory overflow.

This document outlines the core security boundaries.

---

## 1. Public Ingestion Endpoint (`auth: "none"`)

By default, Supabase Edge Functions require a valid JSON Web Token (JWT) in the
`Authorization` header. However, third-party services like Telegram cannot
dynamically sign payloads with your Supabase JWT when firing webhooks.

Because of this, the `telegram-ingest` function is explicitly deployed with the
`--no-verify-jwt` flag.

### How it remains secure:

Instead of standard JWTs, Telegram utilizes a custom cryptographic handshake.

1. When you configure the webhook with Telegram, you provide a secret string
   (`TELEGRAM_BOT_WEBHOOK_SECRET`).
2. Telegram injects this string into the `X-Telegram-Bot-Api-Secret-Token`
   header of every outbound webhook.
3. The `telegram-ingest` function immediately reads this header and compares it
   against your environment variable. If they do not match, the request is
   immediately rejected with a `401 Unauthorized`.

**Defense-in-Depth Recommendation:** For strict enterprise deployments, you can
place the Supabase project behind a reverse proxy (like Cloudflare) or configure
network-level IP allow-lists to restrict inbound traffic exclusively to
Telegram's known IP subnets.

---

## 2. Payload Validation & Memory Protection

Public webhooks are vulnerable to Denial of Service (DoS) attacks via massive
payloads designed to crash the V8 runtime environment.

The ingestion endpoint enforces strict boundaries before processing:

- **Content-Length Limit:** Incoming payloads are strictly capped at 5MB.
  Requests exceeding this size are rejected before memory allocation occurs.
- **64-bit ID Coercion:** Telegram relies on massive 64-bit integers for User
  and Chat IDs. To prevent silent data corruption (where standard JavaScript
  JSON parsers truncate large integers), the ingestion script utilizes
  `json-bigint` to safely cast these IDs to strings immediately.

---

## 3. Internal Asynchronous Security (`pg_net`)

Once a message is securely ingested into PostgreSQL, the database fires an
asynchronous `pg_net` webhook to wake up the `telegram-worker` Edge Function.

Even though this is an internal database trigger, the `telegram-worker` does
**not** trust inbound requests blindly.

- The worker expects a cryptographic token (`INTERNAL_WEBHOOK_SECRET`) to be
  present in the request.
- The database injects this token using the secure Supabase Vault (configured
  during deployment).
- If the token is missing or invalid, the worker immediately shuts down,
  preventing malicious actors who discover the worker URL from manually
  triggering the pipeline.

---

## 4. Database Access (Row Level Security)

Because this architecture does not currently serve data directly to front-end
web clients, Row Level Security (RLS) on the `telegram_leads` table is not
strictly required for the core pipeline to function (Edge Functions utilize the
bypassed Service Role Key).

However, if you expand the platform to include a public or client-facing
dashboard, you must enable RLS and write appropriate policies to isolate tenant
data.
