-- Make claim_pending_events FIFO.
--
-- The claim CTE selected pending rows with no ORDER BY, so Postgres was free to
-- return them in physical/heap order. Under a sustained backlog that is no
-- fairness guarantee: a row can sit unclaimed indefinitely while newer rows are
-- repeatedly picked ahead of it. Ordering by created_at makes the claim
-- oldest-first, the right semantic for lead triage -- and because a retried row
-- keeps its original created_at, a requeued failure is prioritized over fresh
-- arrivals rather than starved by them.
--
-- for update skip locked still applies after the ordering: Postgres walks rows
-- in created_at order, skips those a concurrent isolate already holds, and locks
-- the first batch_size it can. Ordering adds fairness without giving up the
-- concurrency guarantee.
--
-- The ORDER BY governs *which* rows are claimed (the oldest batch_size), not the
-- order the outer UPDATE ... RETURNING emits them -- RETURNING order is
-- unspecified. That is fine: the worker processes a claimed batch concurrently
-- via Promise.allSettled and does not depend on their order. The fairness
-- property is that the oldest pending rows are the ones selected, so none is
-- left behind while newer rows are drained ahead of it.

create or replace function public.claim_pending_events(batch_size int default 5)
returns setof public.inbox_events
language sql
as $$
  with claimed as (
    select id
    from public.inbox_events
    where sync_status = 'pending'
    order by created_at
    limit batch_size
    for update skip locked
  )
  update public.inbox_events
  set sync_status = 'processing',
      retry_count = coalesce(retry_count, 0) + 1,
      updated_at = timezone('utc'::text, now())
  where id in (select id from claimed)
  returning *;
$$;

-- Serve the ordered claim directly. Without this, the oldest-first scan filters
-- pending rows through idx_events_sync_status and then sorts them by created_at
-- on every claim -- exactly the wasteful path under the large backlog this
-- ordering exists to handle. Partial so it stays small (only live 'pending'
-- rows) and is maintained only while a row is pending, not for its whole life.
create index if not exists idx_events_pending_created_at
  on public.inbox_events (created_at)
  where sync_status = 'pending';
