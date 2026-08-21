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

Because of this, the `ingest-webhook` function is explicitly deployed with the
`--no-verify-jwt` flag.

### How it remains secure:

Instead of standard JWTs, Telegram utilizes a custom cryptographic handshake.

1. When you configure the webhook with Telegram, you provide a secret string
   (`TELEGRAM_BOT_WEBHOOK_SECRET`).
2. Telegram injects this string into the `X-Telegram-Bot-Api-Secret-Token`
   header of every outbound webhook.
3. The `ingest-webhook` function (via the `TelegramAdapter`) immediately reads
   this header and compares it against your environment variable. If they do not
   match, the request is immediately rejected with a `401 Unauthorized`.

**Defense-in-Depth Recommendation:** For strict enterprise deployments, you can
place the Supabase project behind a reverse proxy (like Cloudflare) or configure
network-level IP allow-lists to restrict inbound traffic exclusively to
Telegram's known IP subnets.

---

## 2. Payload Validation & Memory Protection

Public webhooks are vulnerable to Denial of Service (DoS) attacks via massive
payloads designed to crash the V8 runtime environment.

The ingestion endpoint enforces strict boundaries before processing:

- **Payload Size Limit:** Incoming payloads are capped at 5 MB. A
  `Content-Length` header over the limit is rejected immediately as a fast-path;
  a request without one (e.g. `Transfer-Encoding: chunked`) is read through a
  streaming byte counter that aborts once the cap is exceeded, so an oversized
  body cannot be fully buffered into memory regardless of headers.
- **64-bit ID Coercion:** Telegram relies on massive 64-bit integers for User
  and Chat IDs. To prevent silent data corruption (where standard JavaScript
  JSON parsers truncate large integers), the ingestion script utilizes
  `json-bigint` to safely cast these IDs to strings immediately.

---

## 3. Internal Asynchronous Security (`pg_net`)

Once a message is securely ingested into PostgreSQL, the database fires an
asynchronous `pg_net` webhook to signal the `event-worker` Edge Function.

Even though this is an internal database trigger, the `event-worker` does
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

Row Level Security (RLS) is enabled on the `inbox_events` table with no
permissive policies defined. This is a deny-by-default posture: no client-side
role (`anon`, `authenticated`) can read or write inbox rows. The Edge Functions
operate through the Service Role Key, which bypasses RLS.

If you expand the platform to include a public or client-facing dashboard, you
must write appropriate RLS policies to expose only the rows each tenant or user
should see.

The operator views (`inbox_pipeline_health`, `inbox_dead_letters`) are declared
`with (security_invoker = true)`, which is what keeps that posture intact: a
view defaults to running with its owner's privileges and would otherwise read
straight through RLS, handing any role that can select the view a readable copy
of the inbox. Both are additionally revoked from `public`, `anon`, and
`authenticated`, and granted only to `service_role`. `inbox_dead_letters` also
omits `raw_payload` — triage needs the failure reason and the source
coordinates, not the message body. Any new view over `inbox_events` must follow
the same three rules.

---

## 5. Secret Hygiene (pre-commit guard)

The repository ships a pre-commit hook at `.githooks/pre-commit` that rejects
commits which stage a raw `.env` file or any added line matching known
credential shapes (OpenAI `sk-...`, HubSpot `pat-na...`, Telegram bot tokens,
Supabase `sb_secret_...`, JWTs). Placeholder values (e.g. `REDACTED`,
`PASTE_YOUR_OWN`) are ignored so `.env.example` remains committable.

Enable it once per clone:

```bash
git config core.hooksPath .githooks
```

The hook is a guard, not a guarantee — it only sees staged diffs. If a real
credential ever lands in a commit (even one later deleted), treat it as
compromised and rotate it; history rewrites are secondary to rotation.

---

## 6. Attachment Links (Signed URL lifetime)

Media attachments are stored in the private `event_attachments` bucket, and a
**signed URL valid for one year** is embedded in the corresponding HubSpot
Deal/Ticket description. Understand the tradeoff:

- A signed URL is bearer access: anyone holding the link can fetch the file
  until it expires. Individual links cannot be revoked — only deleting the
  underlying object kills them.
- One year covers the realistic sales/support lifecycle the attachment supports,
  while capping the exposure tail. It also aligns with applying a storage
  retention policy (see `docs/costs.md`): purged objects and expired links die
  together instead of leaving a decade of dead references.
- If a client requires revocable or shorter-lived access, replace the embedded
  link with a small authenticated redirect endpoint that re-signs on demand.
