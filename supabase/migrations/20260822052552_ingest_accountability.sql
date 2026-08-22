-- Ingest accountability.
--
-- The ingestion boundary answered any update it could not represent with HTTP
-- 200 and no row. That is the one hop in this pipeline where a lost event
-- leaves nothing behind: unlike a dead letter there is no row to inspect, no
-- reason recorded, and nothing to redrive. The loss was therefore both
-- unmeasurable and unrecoverable, and it contradicted the project's own rule
-- (.agents/AGENTS.md: "avoid deleting rows; use terminal states for accurate
-- observability") at the only place that rule was not applied.
--
-- This adds the terminal state that makes an honest record possible, and
-- closes the three places that would otherwise misbehave once rows in that
-- state exist.

-- 1. The state.
--
-- 'unsupported' is terminal at birth: written by the ingestion boundary, never
-- by the worker, and never claimed. It is deliberately distinct from 'ignored'
-- -- 'ignored' means the cognitive layer read the event and judged it noise,
-- which is a conclusion; 'unsupported' means nothing ever read it, which is a
-- gap in coverage. Collapsing the two would destroy exactly the signal this
-- release exists to produce.
alter table public.inbox_events
  drop constraint inbox_events_sync_status_check,
  add constraint inbox_events_sync_status_check
    check (
      sync_status in (
        'pending', 'processing', 'synced', 'failed',
        'ignored', 'no_action', 'dead_letter', 'unsupported'
      )
    );

comment on column public.inbox_events.sync_status is
  'Lifecycle state. Terminal: synced, ignored, no_action, dead_letter, unsupported. ''ignored'' is a judgement the cognitive layer reached; ''unsupported'' means the ingestion boundary could not turn the update into a work item and recorded it instead of dropping it.';

-- 2. The insert trigger must stop firing for rows that can never be claimed.
--
-- on_event_inserted pinged the worker for every insert, which was correct
-- while every insert was claimable. An 'unsupported' row never is, so an
-- unconditional ping would wake an isolate to find an empty queue -- once per
-- junk update, which is precisely the traffic this release starts persisting.
-- The WHEN clause is evaluated by Postgres before the function is called, so
-- the dispatch cost disappears rather than moving into the function body.
drop trigger if exists on_event_inserted on public.inbox_events;
create trigger on_event_inserted
  after insert on public.inbox_events
  for each row
  when (new.sync_status = 'pending')
  execute function public.trigger_event_worker();

-- 3. Retention has to cover the new state, or this release reopens the hole
--    the last one closed.
--
-- Unsupported rows are the high-volume, low-value end of the traffic -- exactly
-- the payloads least worth keeping and most numerous. Leaving them out of the
-- retention predicate would mean the state added to make loss visible became
-- the state that retained the most personal data indefinitely.
--
-- Body is otherwise unchanged from 20260819041259_payload_retention.sql; see
-- that migration for why the scan is deliberately unordered.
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
    -- omission: those rows are unresolved, and a redrive re-reads raw_payload
    -- whenever the cached extraction is absent or stale. Holding their
    -- payloads indefinitely is a deliberate trade of retention against
    -- recoverability. If that is the wrong trade for your deployment, add
    -- 'dead_letter' here -- but redrive them or accept the loss first, because
    -- redaction makes a failed extraction unrepeatable.
    --
    -- 'unsupported' is included: nothing will ever reprocess one of those rows
    -- from its payload, so there is no recoverability to trade away. The row,
    -- its coordinates and its reason survive redaction, which is all the
    -- coverage telemetry needs.
    where sync_status in ('synced', 'ignored', 'no_action', 'unsupported')
      and created_at < now() - make_interval(days => p_retention_days)
      and raw_payload <> '[REDACTED]'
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
  'Retention: replaces raw_payload with [REDACTED] on finished rows older than p_retention_days, leaving the row and its audit trail intact. Covers synced, ignored, no_action and unsupported. Skips dead_letter, whose payloads a redrive may still need. Returns the number of rows redacted.';

revoke all on function public.redact_expired_payloads(int, int) from public;
grant execute on function public.redact_expired_payloads(int, int) to service_role;

-- 4. The health view enumerates states explicitly so a state with no rows still
--    reports zero. A new state absent from that list would be invisible in the
--    one place an operator looks to see whether anything is wrong.
create or replace view public.inbox_pipeline_health
with (security_invoker = true) as
select s.sync_status,
       count(e.id) as row_count,
       min(e.created_at) as oldest_created_at,
       extract(epoch from (now() - min(e.created_at)))::int as oldest_age_seconds,
       max(e.updated_at) as latest_activity
from (values
        ('pending'), ('processing'), ('synced'),
        ('failed'), ('ignored'), ('no_action'),
        ('dead_letter'), ('unsupported')
     ) as s(sync_status)
left join public.inbox_events e on e.sync_status = s.sync_status
group by s.sync_status;

comment on view public.inbox_pipeline_health is
  'Per-status row counts and backlog age. oldest_age_seconds against sync_status = ''pending'' is the queue-latency signal; a non-zero dead_letter count is undelivered leads; a growing unsupported count is ingest coverage the adapter does not have yet.';

revoke all on public.inbox_pipeline_health from public, anon, authenticated;
grant select on public.inbox_pipeline_health to service_role;

-- 5. The coverage question, answerable.
--
-- The reason for persisting unsupported updates is to decide which of them are
-- worth supporting, and that decision needs counts per reason rather than a
-- pile of rows. sync_error_log carries a stable machine-readable token for
-- these rows (e.g. 'unsupported_update_type:callback_query'), so grouping by it
-- turns the backlog into a ranked worklist. raw_payload is deliberately absent:
-- deciding what to build next needs the shape of the traffic, not its contents.
create or replace view public.inbox_unsupported_summary
with (security_invoker = true) as
select coalesce(sync_error_log, 'unknown') as reason,
       count(*) as row_count,
       min(created_at) as first_seen,
       max(created_at) as last_seen
from public.inbox_events
where sync_status = 'unsupported'
group by coalesce(sync_error_log, 'unknown');

comment on view public.inbox_unsupported_summary is
  'Inbound updates the source adapter could not turn into work items, grouped by reason and ranked by volume. This is the input to deciding which update types to support next.';

revoke all on public.inbox_unsupported_summary from public, anon, authenticated;
grant select on public.inbox_unsupported_summary to service_role;
