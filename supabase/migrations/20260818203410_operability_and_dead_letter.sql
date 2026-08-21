-- Operability & dead-letter surface.
--
-- Two properties this schema claimed but did not deliver:
--
--   1. A row that exhausted its attempt budget left the recovery predicate
--      (retry_count < 5) and stayed in 'failed' forever -- no view, no counter,
--      no way to replay it. A row that exhausted its budget while stranded in
--      'processing' was worse: equally dead, but indistinguishable from one
--      still being worked.
--   2. The recovery sweep requeued at most 10 rows and sent exactly one wake-up,
--      while a worker isolate claimed MAX_BATCH_SIZE (5) once and returned. A
--      backlog therefore drained at ~5 rows per 5-minute sweep -- roughly 60
--      rows/hour, which is a correctness backstop being asked to do a
--      throughput job. The matching worker-side fix is the drain loop in
--      supabase/functions/event-worker/index.ts.
--
-- This migration is additive. The baseline
-- (20260726184032_setup_intelligent_data_triage.sql) is published and applied;
-- it is not rewritten.

-- 'failed' meant two things at once -- "will be retried" and "permanently
-- dead" -- and that ambiguity is precisely why dead rows were invisible.
-- 'dead_letter' is terminal and is written by the sweep alone; the worker's
-- three compare-and-set writes still only ever move a row out of 'processing'.
alter table public.inbox_events
  drop constraint inbox_events_sync_status_check,
  add constraint inbox_events_sync_status_check
    check (sync_status in ('pending', 'processing', 'synced', 'failed', 'ignored', 'no_action', 'dead_letter'));

-- A redrive resets retry_count so the row is claimable again, which destroys
-- the evidence that it ever died. This column keeps it: a row that has been
-- redriven three times and died again is a very different diagnosis from a
-- first-time failure, and the row is the only audit trail this system keeps.
alter table public.inbox_events
  add column redrive_count int not null default 0;

comment on column public.inbox_events.redrive_count is
  'Times an operator has replayed this row out of dead_letter via redrive_dead_letters(). Survives the retry_count reset that a redrive performs.';

-- Serves the sweep's eligibility scan below. idx_events_sync_status is partial
-- on the same three statuses but carries no ordering, and
-- idx_events_pending_created_at is ordered but partial on 'pending' alone --
-- so neither serves an oldest-first scan across failed/processing/pending, and
-- the sweep would sort the whole eligible set on every run.
create index if not exists idx_events_recoverable_created_at
  on public.inbox_events (created_at)
  where sync_status in ('pending', 'processing', 'failed');

-- Kept separate from the index above rather than folded into it. Dead letters
-- are never claimed and never expire on their own, so they accumulate --
-- including them in the sweep's index would make its ordered scan walk past a
-- growing run of rows it can never act on. This one serves the operator
-- surface instead: inbox_dead_letters and redrive_dead_letters(), both of
-- which order by created_at.
create index if not exists idx_events_dead_letter_created_at
  on public.inbox_events (created_at)
  where sync_status = 'dead_letter';

-- The sweep used to be an anonymous string inside cron.schedule(), which is the
-- reason it had no test coverage: there was nothing to call. As a function it
-- is directly callable from the integration tier, and it can report what it
-- did instead of working silently.
--
-- Note this uses now() rather than the baseline's timezone('utc', now()). The
-- latter yields a `timestamp` that Postgres then casts back to timestamptz
-- using the session TimeZone to compare against updated_at -- identical on
-- Supabase (server TZ is UTC) and subtly wrong anywhere else. Comparing
-- timestamptz to timestamptz has no such dependence.
create or replace function public.sweep_stale_events(
  p_limit int default 100,
  p_max_attempts int default 5
)
returns table (requeued int, dead_lettered int)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_requeued int;
  v_dead int;
begin
  -- Eligibility no longer filters on retry_count. That single change closes
  -- three holes at once: `retry_count < 5` was NULL-false, so a row with a
  -- NULL counter was swept by neither this predicate nor claim_pending_events
  -- (which coalesces); exhausted rows were silently excluded rather than
  -- promoted; and the ordering below now decides fairness for both outcomes.
  --
  -- order by created_at is the same rule claim_pending_events follows
  -- (.agents/AGENTS.md): an unordered LIMIT runs in heap order, and once the
  -- worker falls behind, a requeued row that is not claimed re-enters this
  -- predicate on the next sweep -- so an unordered limit can starve a row
  -- indefinitely rather than self-limiting.
  --
  -- The leading `sync_status in (...)` looks redundant against the OR below
  -- and is not: it is what lets the planner use
  -- idx_events_recoverable_created_at as an *ordered* scan. Postgres will not
  -- prove that a bare `(A and X) or (B and Y)` implies the partial index's
  -- predicate, so without it the plan degrades to a BitmapOr that materializes
  -- the entire eligible set and sorts it to satisfy the ORDER BY. Measured
  -- against a 50k-row backlog: 49,925 rows scanned and a 3.7 MB quicksort at
  -- 16.8 ms, versus an ordered index scan reading exactly p_limit rows at
  -- 0.057 ms. The bad plan's cost scales with the backlog, so it degrades
  -- precisely during the incident this sweep exists to clean up. Re-check with
  -- EXPLAIN before simplifying this clause away.
  with eligible as (
    select id
    from public.inbox_events
    where sync_status in ('failed', 'processing', 'pending')
      and ((sync_status = 'failed'
              and updated_at < now() - interval '2 minutes')
        or (sync_status in ('processing', 'pending')
              and updated_at < now() - interval '5 minutes'))
    order by created_at
    limit p_limit
    for update skip locked
  ),
  swept as (
    update public.inbox_events e
    set sync_status = case
          when coalesce(e.retry_count, 0) >= p_max_attempts then 'dead_letter'
          else 'pending'
        end
    from eligible x
    where e.id = x.id
    returning e.sync_status as new_status
  )
  select count(*) filter (where new_status = 'pending')::int,
         count(*) filter (where new_status = 'dead_letter')::int
    into v_requeued, v_dead
  from swept;

  -- Exactly one ping per swept batch, and only when something is actually
  -- claimable -- dead-lettered rows are not. Pinging per row is the DLQ
  -- amplification failure documented in docs/pgnet_vs_cdc.md.
  if v_requeued > 0 then
    perform public.invoke_worker_webhook();
  end if;

  -- The closest thing to an alert available inside the database. A row
  -- reaching dead_letter is a lead this pipeline will never deliver, so it
  -- should not be discoverable only by someone who thinks to go looking.
  if v_dead > 0 then
    raise warning 'IDTP dead-lettered % event(s) after % attempts', v_dead, p_max_attempts
      using hint = 'Inspect public.inbox_dead_letters; replay with public.redrive_dead_letters() once the cause is fixed.';
  end if;

  return query select v_requeued, v_dead;
end;
$$;

comment on function public.sweep_stale_events(int, int) is
  'Recovery sweep: requeues stale rows under the attempt cap and promotes exhausted ones to dead_letter. Pings the worker once per batch. Returns (requeued, dead_lettered).';

revoke all on function public.sweep_stale_events(int, int) from public;
grant execute on function public.sweep_stale_events(int, int) to service_role;

-- Replays dead-lettered rows. Deliberately manual: a row reached dead_letter
-- because five attempts failed, so replaying it before fixing the cause just
-- spends the budget again.
--
-- sync_error_log is preserved, not cleared. It is the forensic record of why
-- the row died, the next attempt overwrites it on failure anyway, and
-- .agents/AGENTS.md is explicit that a failure must carry its evidence.
-- Split across two overloads rather than one function with a nullable p_ids.
-- With `p_ids uuid[] default null` and `p_ids is null` meaning "all", the
-- targeted and untargeted forms become the same call whenever the caller's
-- filter matches nothing: `array_agg` over zero rows returns NULL, so
--
--   select public.redrive_dead_letters(
--     p_ids => (select array_agg(id) from public.inbox_dead_letters
--               where sync_error_log like '%429%'));
--
-- -- a completely natural way to redrive one class of failure -- would replay
-- the *entire* dead-letter queue on the day no row matched. Splitting on arity
-- makes the targeted form inherently safe with no null-handling at all: both
-- `id = any(null)` and `id = any('{}')` select no rows, so a filter that
-- matches nothing redrives nothing.
create or replace function public.redrive_dead_letters(
  p_ids uuid[],
  p_limit int default 100
)
returns int
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_count int;
begin
  with target as (
    select id
    from public.inbox_events
    where sync_status = 'dead_letter'
      and id = any(p_ids)
    order by created_at
    limit p_limit
    for update skip locked
  ),
  redriven as (
    update public.inbox_events e
    set sync_status = 'pending',
        retry_count = 0,
        redrive_count = e.redrive_count + 1
    from target t
    where e.id = t.id
    returning e.id
  )
  select count(*)::int into v_count from redriven;

  if v_count > 0 then
    perform public.invoke_worker_webhook();
  end if;

  return v_count;
end;
$$;

comment on function public.redrive_dead_letters(uuid[], int) is
  'Replays the named dead-lettered rows: resets sync_status to pending and retry_count to 0, increments redrive_count, preserves sync_error_log, and pings the worker once. A null or empty p_ids replays nothing.';

revoke all on function public.redrive_dead_letters(uuid[], int) from public;
grant execute on function public.redrive_dead_letters(uuid[], int) to service_role;

-- The untargeted form: oldest p_limit dead letters. Delegates rather than
-- duplicating the write, and returns 0 explicitly when there is nothing to
-- replay -- which is the case the single-function version got wrong.
create or replace function public.redrive_dead_letters(p_limit int default 100)
returns int
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ids uuid[];
begin
  select array_agg(t.id) into v_ids
  from (
    select id
    from public.inbox_events
    where sync_status = 'dead_letter'
    order by created_at
    limit p_limit
  ) t;

  if v_ids is null then
    return 0;
  end if;

  return public.redrive_dead_letters(v_ids, p_limit);
end;
$$;

comment on function public.redrive_dead_letters(int) is
  'Replays the oldest p_limit dead-lettered rows. See redrive_dead_letters(uuid[], int) to target specific rows.';

revoke all on function public.redrive_dead_letters(int) from public;
grant execute on function public.redrive_dead_letters(int) to service_role;

-- Left-joined against the status list so every state is always present, including
-- with a count of zero. A monitoring check that alerts on a missing row is a
-- check that goes quiet exactly when the pipeline stops producing that state.
create view public.inbox_pipeline_health
with (security_invoker = true) as
select s.sync_status,
       count(e.id) as row_count,
       min(e.created_at) as oldest_created_at,
       extract(epoch from (now() - min(e.created_at)))::int as oldest_age_seconds,
       max(e.updated_at) as latest_activity
from (values
        ('pending'), ('processing'), ('synced'),
        ('failed'), ('ignored'), ('no_action'), ('dead_letter')
     ) as s(sync_status)
left join public.inbox_events e on e.sync_status = s.sync_status
group by s.sync_status;

comment on view public.inbox_pipeline_health is
  'Per-status row counts and backlog age. oldest_age_seconds against sync_status = ''pending'' is the queue-latency signal; a non-zero dead_letter count is undelivered leads.';

-- raw_payload is deliberately absent: triaging a dead letter needs the failure
-- reason and the source coordinates, not the message body. Everything a
-- reader needs to find the original message is here.
create view public.inbox_dead_letters
with (security_invoker = true) as
select id,
       source_channel_id,
       source_message_id,
       source_actor_name,
       retry_count,
       redrive_count,
       sync_error_log,
       created_at,
       updated_at
from public.inbox_events
where sync_status = 'dead_letter';

comment on view public.inbox_dead_letters is
  'Events that exhausted their attempt budget and will never be delivered without intervention. Excludes raw_payload by design.';

-- security_invoker is the control that matters: a view defaults to running as
-- its owner, which would read straight through the deny-by-default RLS on
-- inbox_events and hand anon a readable copy of the table. The revokes are
-- defence in depth -- the default ACL for a relation created by `postgres`
-- already withholds select from anon/authenticated, but that depends on who
-- applies the migration, and this should not.
revoke all on public.inbox_pipeline_health from public, anon, authenticated;
revoke all on public.inbox_dead_letters from public, anon, authenticated;
grant select on public.inbox_pipeline_health to service_role;
grant select on public.inbox_dead_letters to service_role;

-- cron.schedule() is keyed by job name, so this replaces the baseline's inline
-- body rather than adding a second job.
select cron.schedule(
  'requeue_stale_events',
  '*/5 * * * *',
  $$select public.sweep_stale_events()$$
);
