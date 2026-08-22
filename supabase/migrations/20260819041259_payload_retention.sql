-- Payload retention.
--
-- inbox_events is an append-only ledger by policy (.agents/AGENTS.md: "avoid
-- deleting rows"), which is right for the audit trail and wrong for the message
-- body: raw_payload holds the full text of every Telegram message the bot has
-- ever seen, including the ones triaged as spam, and it held them forever.
-- docs/costs.md and docs/security.md both name a retention policy as the lever
-- and neither shipped one.
--
-- This redacts rather than deletes: the row, its state, its attempt history and
-- its extraction all survive, so the ledger and the DLQ sweep are unaffected.
-- Only the personal data goes.

create or replace function public.redact_expired_payloads(
  p_retention_days int default 90,
  p_limit int default 1000
)
returns int
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_count int;
begin
  with expired as (
    select id
    from public.inbox_events
    -- Finished states only. 'pending', 'processing' and 'failed' are all
    -- mid-flight -- raw_payload is the worker's input, so redacting one of
    -- those would destroy the row's own work item.
    --
    -- 'dead_letter' is excluded on purpose, and it is the interesting
    -- omission: those rows are unresolved, and a redrive re-reads
    -- raw_payload whenever the cached extraction is absent or stale. Holding
    -- their payloads indefinitely is a deliberate trade of retention against
    -- recoverability. If that is the wrong trade for your deployment, add
    -- 'dead_letter' here -- but redrive them or accept the loss first,
    -- because redaction makes a failed extraction unrepeatable.
    where sync_status in ('synced', 'ignored', 'no_action')
      and created_at < now() - make_interval(days => p_retention_days)
      and raw_payload <> '[REDACTED]'
    -- Deliberately unordered, unlike sweep_stale_events. Redaction is
    -- genuinely self-limiting: a redacted row fails `raw_payload <>
    -- '[REDACTED]'` forever after, so every pass permanently removes p_limit
    -- rows from the eligible set and no row can be starved by heap order. (The
    -- sweep cannot make that argument -- a requeued row re-enters its
    -- predicate five minutes later, which is why it must order.) Ordering here
    -- would buy nothing and cost a full sort of every expired row on each run:
    -- measured at 100k rows, 31 ms with a 3.9 MB external merge versus 0.43 ms
    -- without, and the sorted plan scales with the table while this one does
    -- not.
    limit p_limit
    for update skip locked
  ),
  redacted as (
    update public.inbox_events e
    set raw_payload = '[REDACTED]'
    from expired x
    where e.id = x.id
    returning e.id
  )
  select count(*)::int into v_count from redacted;

  return v_count;
end;
$$;

comment on function public.redact_expired_payloads(int, int) is
  'Retention: replaces raw_payload with [REDACTED] on finished rows older than p_retention_days, leaving the row and its audit trail intact. Skips dead_letter, whose payloads a redrive may still need. Returns the number of rows redacted.';

revoke all on function public.redact_expired_payloads(int, int) from public;
grant execute on function public.redact_expired_payloads(int, int) to service_role;

-- Daily, off the hour so it does not contend with the every-5-minutes sweep.
-- The p_limit bound means a large backlog drains over several days rather than
-- in one long-running statement; raise it for a one-off cleanup.
select cron.schedule(
  'redact_expired_payloads',
  '17 3 * * *',
  $$select public.redact_expired_payloads()$$
);
