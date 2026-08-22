# Operating Costs

> Prices verified **2026-07-12**. Two vendors bill for this pipeline: OpenAI
> (per token) and Supabase (flat plan + overages). Re-check the linked pricing
> pages before quoting these numbers in a proposal.

## The short version

**$25/month flat, plus roughly $1.50 per 1,000 leads processed.** The Supabase
Pro plan is the floor; the marginal cost of each lead is a fraction of a cent.
Per-operation automation platforms (Zapier, Make) charge for every step of every
run, so their bills scale linearly with volume — this pipeline's costs are
dominated by a flat platform fee instead.

## Per-lead LLM cost

Model: `gpt-5.4-mini` at **$0.75 per 1M input tokens / $4.50 per 1M output
tokens** ([OpenAI pricing](https://developers.openai.com/api/docs/pricing),
[reference](https://pricepertoken.com/pricing-page/model/openai-gpt-5.4-mini)).

Each extraction call sends the system prompt and the strict JSON schema along
with the (usually short) message, so input dominates:

| Component              | Estimate                                         |
| ---------------------- | ------------------------------------------------ |
| Input tokens per lead  | ~1,000 (prompt + schema + message)               |
| Output tokens per lead | ~150 (structured extraction)                     |
| Cost per lead          | (1,000 × $0.75 + 150 × $4.50) / 1M ≈ **$0.0014** |
| Cost per 1,000 leads   | **≈ $1.43**                                      |

Failed attempts do not multiply this: extractions are cached on the row
(`schema_version: "1.0"`), so bounded retries (max 5 attempts) reuse the first
successful extraction instead of re-calling OpenAI.

Two things bound _how many_ extractions happen at all:

- **Only events with text are extracted.** A media-only message (a photo or
  voice note with no caption) skips the cognitive layer entirely and finishes in
  `no_action` with its attachment stored. It previously bought a full request
  whose entire input was a `[MEDIA ATTACHED]` marker.
- **Updates the adapter cannot process never reach OpenAI.** They land in
  `unsupported` at ingest, costing a table row and no tokens.

Neither is a spend _limit_. The only bound on who can trigger extractions is
`TELEGRAM_ALLOWED_CHAT_IDS`, and it is unset (open) by default; there is still
no per-sender rate limit and no daily cap. For an open bot on a public group,
that remains the dominant cost risk — see [ROADMAP.md](../ROADMAP.md).

## Supabase platform cost

Pro plan: **$25/month**, including 2M Edge Function invocations ($2/1M after), 8
GB database, and 100 GB file storage
([Supabase pricing](https://supabase.com/pricing),
[functions pricing](https://supabase.com/docs/guides/functions/pricing)).

- **Invocations:** ~2 per lead (ingest + worker) plus ~9k/month of cron
  wake-ups. The 2M quota covers roughly 1M leads/month before overage.
- **Database:** ~2 KB per lead row incl. index/MVCC overhead. 100k leads/month
  grows the DB ~0.2 GB/month — years of headroom inside 8 GB.
- **Storage:** bounded by mechanism. The Bot API caps `getFile` downloads at
  **20 MB** ([Telegram docs](https://core.telegram.org/api/files)), so nothing
  larger can enter storage through this pipeline. Photos sent as photos are
  recompressed by Telegram to ~100–500 KB (screenshots are the most common
  business attachment); documents (PDF briefs, specs) typically run 1–5 MB.
  **Planning assumption: 10% of leads carry an attachment averaging ~1 MB**
  (~0.1 GB per 1,000 leads/month). There is no citable industry figure for
  attachment incidence — replace this with real telemetry once a pilot runs (the
  `inbox_events.source_media_ref` column and bucket usage measure it directly).
  Overage is $0.021/GB-month; a retention policy on `event_attachments` is the
  lever if it ever matters. Note the payload retention job added alongside the
  dead-letter work does **not** cover the bucket — it redacts
  `inbox_events.raw_payload` and leaves stored objects untouched, because
  deleting them correctly requires the Storage API rather than SQL. Attachment
  retention is still the open lever; see
  [operations.md](operations.md#payload-retention).

## Scenarios (steady monthly cost, first year)

| Leads/month | LLM    | Supabase                                    | Total     | Per lead |
| ----------- | ------ | ------------------------------------------- | --------- | -------- |
| 1,000       | ~$1.50 | $25                                         | **~$27**  | ~2.7¢    |
| 10,000      | ~$14   | $25 (storage quota lasts ~8 years)          | **~$39**  | ~0.4¢    |
| 100,000     | ~$143  | $25 + storage overage from ~mo. 10 (<$1/mo) | **~$168** | ~0.17¢   |

Notes on method: storage/DB figures are growth curves, not fixed monthly fees —
the table shows where they stand across the first year rather than averaging
them into a fake constant. Sensitivity: even a pessimistic attachment profile
(25% incidence at ~3 MB average) only reaches ~$17/month of storage overage by
month 12 at 100k leads/month — still small next to the LLM line. HubSpot itself
is not included (a client running this pipeline already has a HubSpot
subscription).

## Versus per-operation automation platforms

A comparable Zapier/Make workflow spends several billable operations per lead
(trigger, AI step, contact lookup, deal/ticket creation, branching). At
thousands of leads per month that lands in mid-to-upper paid tiers, and the bill
keeps scaling linearly with volume; the AI usage is billed on top either way.
This pipeline's equivalent marginal cost is ~$1.50 per 1,000 leads on a flat $25
floor — and it comes with database-native durability, bounded retries, and full
code ownership rather than per-task metering. (Platform tiers change often;
compare against current [Zapier](https://zapier.com/pricing) and
[Make](https://www.make.com/en/pricing) pricing rather than hardcoded figures.)
