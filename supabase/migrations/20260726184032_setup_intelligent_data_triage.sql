-- IDTP baseline schema.
--
-- Consolidates the five incremental migrations that preceded the public
-- release into a single setup script. Applying this file to an empty database
-- produces the same schema, privileges, cron job, and storage bucket as
-- applying those five in order.

create extension if not exists moddatetime with schema extensions;
create extension if not exists pg_net with schema extensions;
create extension if not exists pg_cron;

-- Terminal states are distinct on purpose: 'synced' means a destination record
-- exists, 'ignored' means the event was discarded (spam / low confidence), and
-- 'no_action' means the event was processed successfully but intentionally
-- produced no destination record. The recovery cron only requeues
-- failed/processing/pending rows, so all three are terminal.
create table public.inbox_events (
    id uuid default gen_random_uuid() primary key,

    -- Source
    source_actor_id text not null,
    source_channel_id text not null,
    source_message_id text not null,
    source_actor_name text,
    raw_payload text not null,
    source_media_ref text,
    attachment_url text,

    -- LLM
    intent text,
    urgency text check (urgency in ('low', 'medium', 'high')),
    extracted_entities jsonb default '{}'::jsonb,

    -- internal
    sync_status text default 'pending' check (sync_status in ('pending', 'processing', 'synced', 'failed', 'ignored', 'no_action')),
    retry_count int default 0,
    destination_record_id text,
    sync_error_log text,

    created_at timestamp with time zone default timezone('utc'::text, now()) not null,
    updated_at timestamp with time zone default timezone('utc'::text, now()) not null,
    unique (source_channel_id, source_message_id)
);

create trigger handle_updated_at
  before update on public.inbox_events
  for each row execute function moddatetime(updated_at);

alter table public.inbox_events enable row level security;
grant select, insert, update, delete on table public.inbox_events to service_role;

create index idx_events_sync_status on public.inbox_events(sync_status) where sync_status in ('pending', 'processing', 'failed');

-- Serves the oldest-first claim below directly. Without it, the claim filters
-- pending rows through idx_events_sync_status and then sorts them by
-- created_at on every call -- exactly the wasteful path under the large
-- backlog the ordering exists to handle. Partial so it stays small (only live
-- 'pending' rows) and is maintained only while a row is pending, not for its
-- whole life.
create index if not exists idx_events_pending_created_at
  on public.inbox_events (created_at)
  where sync_status = 'pending';

-- Attempt accounting happens here, at the single choke point every retry must
-- pass through. retry_count means "processing attempts started"; a row is
-- claimed at most 5 times in total (the recovery cron only requeues rows with
-- retry_count < 5) regardless of how the attempt later ends -- error path,
-- timeout, or a hard isolate crash that never writes a status. The worker
-- must never increment the counter itself (see .agents/AGENTS.md).
--
-- The claim is oldest-first. Without the ORDER BY, Postgres is free to return
-- pending rows in physical/heap order, which under a sustained backlog is no
-- fairness guarantee: a row can sit unclaimed indefinitely while newer rows
-- are repeatedly picked ahead of it. Because a retried row keeps its original
-- created_at, a requeued failure is prioritized over fresh arrivals rather
-- than starved by them.
--
-- for update skip locked still applies after the ordering: Postgres walks rows
-- in created_at order, skips those a concurrent isolate already holds, and
-- locks the first batch_size it can. Ordering adds fairness without giving up
-- the concurrency guarantee.
--
-- The ORDER BY governs *which* rows are claimed (the oldest batch_size), not
-- the order the outer UPDATE ... RETURNING emits them -- RETURNING order is
-- unspecified. That is fine: the worker processes a claimed batch concurrently
-- via Promise.allSettled and does not depend on their order.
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

comment on column public.inbox_events.retry_count is
  'Processing attempts started, incremented by claim_pending_events at claim time. The recovery cron only requeues rows with retry_count < 5, bounding a row at 5 total attempts.';

-- Dispatch refuses to guess when it is unconfigured: a missing (or blank)
-- secret raises a warning naming it, and the ping is skipped. An earlier
-- version substituted a local development URL and a well-known token on a
-- vault miss, which turned a misconfigured production deploy into a silent
-- stall -- every ping went to a host that does not resolve, rows accumulated
-- in 'pending', and the recovery cron re-pinged the same dead address every
-- five minutes with nothing in the logs to explain why. It also coupled
-- environments: any database carrying this schema pinged port 54321 on the
-- Docker host, whether or not that worker belonged to it.
--
-- It deliberately does NOT raise an exception. This runs inside the
-- on_event_inserted AFTER INSERT trigger, in the ingest transaction, so
-- raising would roll back the insert and drop the event entirely -- strictly
-- worse than the stall being reported. Durable ingestion is the property this
-- architecture exists to provide; dispatch is an optimization on top of it,
-- and the pg_cron sweeper is the correctness backstop either way.
--
-- Local development must configure both secrets explicitly (see
-- supabase/seed.sql).
create or replace function public.invoke_worker_webhook()
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  webhook_payload jsonb;
  request_id bigint;
  scoped_token text;
  worker_url text;
  missing text[] := '{}';
begin
  -- Blank counts as missing: an empty secret is a misconfiguration, not a value.
  select nullif(trim(decrypted_secret), '') into scoped_token
  from vault.decrypted_secrets
  where name = 'event_worker_token';

  select nullif(trim(decrypted_secret), '') into worker_url
  from vault.decrypted_secrets
  where name = 'event_worker_url';

  -- array_append, not `||`: with an unknown-typed literal on the right, `||`
  -- resolves to anyarray || anyarray and fails with "malformed array literal",
  -- which would abort the ingest transaction on the very path meant to report
  -- the misconfiguration.
  if scoped_token is null then
    missing := array_append(missing, 'event_worker_token');
  end if;

  if worker_url is null then
    missing := array_append(missing, 'event_worker_url');
  end if;

  if array_length(missing, 1) is not null then
    raise warning 'IDTP dispatch is not configured: missing vault secret(s) %',
      array_to_string(missing, ', ')
      using hint =
        'The event-worker will not be signaled and rows will accumulate in pending. See docs/secrets.md.';
    return;
  end if;

  webhook_payload := jsonb_build_object(
    'type', 'WAKE_UP',
    'table', 'inbox_events',
    'timestamp', timezone('utc'::text, now())
  );

  select net.http_post(
    url := worker_url,
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'X-Internal-Webhook-Secret', scoped_token
    ),
    body := webhook_payload
  ) into request_id;
end;
$$;

-- invoke_worker_webhook() is SECURITY DEFINER, reads vault secrets, and fires
-- net.http_post carrying the internal webhook secret. Functions in public are
-- executable by PUBLIC by default, so without this revoke any role that can
-- issue `select public.invoke_worker_webhook()` (e.g. anon via PostgREST RPC)
-- could trigger authenticated worker dispatches.
--
-- service_role keeps execute because the on_event_inserted trigger runs as
-- the inserting role, which is service_role via the ingest function's client.
--
-- Verify with:
--   select has_function_privilege('anon', 'public.invoke_worker_webhook()', 'execute');
-- which must return false.
revoke all on function public.invoke_worker_webhook() from public;
grant execute on function public.invoke_worker_webhook() to service_role;

-- Operator check for the deploy guide: confirms dispatch is configured without
-- exposing the secret values. Returns one row per required secret.
create or replace function public.worker_dispatch_config()
returns table (secret_name text, configured boolean)
language sql
security definer
set search_path = ''
as $$
  select required.secret_name,
         exists (
           select 1
           from vault.decrypted_secrets v
           where v.name = required.secret_name
             and nullif(trim(v.decrypted_secret), '') is not null
         )
  from (values ('event_worker_token'), ('event_worker_url'))
    as required(secret_name);
$$;

comment on function public.worker_dispatch_config() is
  'Post-deploy check: reports whether each vault secret required by invoke_worker_webhook() is present and non-blank. Never returns secret values.';

-- Not a client-facing surface; the deploy guide runs it as the project owner.
revoke all on function public.worker_dispatch_config() from public;
grant execute on function public.worker_dispatch_config() to service_role;

create or replace function public.trigger_event_worker()
returns trigger language plpgsql security definer
as $$
begin
  perform public.invoke_worker_webhook();
  return NEW;
end;
$$;

create trigger on_event_inserted
  after insert on public.inbox_events
  for each row
  execute function public.trigger_event_worker();

--DLQ sweep
select cron.schedule(
  'requeue_stale_events',
  '*/5 * * * *',
  $$
    with updated as (
      update public.inbox_events
      set sync_status = 'pending'
      where id in (
        select id 
        from public.inbox_events
        where retry_count < 5
          and (
             (sync_status = 'failed' and updated_at < timezone('utc'::text, now()) - interval '2 minutes')
             or (sync_status = 'processing' and updated_at < timezone('utc'::text, now()) - interval '5 minutes')
             or (sync_status = 'pending' and updated_at < timezone('utc'::text, now()) - interval '5 minutes')
          )
        limit 10 
        for update skip locked
      )
      returning id
    )
    select public.invoke_worker_webhook()
    where exists (select 1 from updated);
  $$
);

insert into storage.buckets (id, name, public)
values ('event_attachments', 'event_attachments', false)
on conflict (id) do nothing;
