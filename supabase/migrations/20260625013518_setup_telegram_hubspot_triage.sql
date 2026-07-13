create extension if not exists moddatetime with schema extensions;
create extension if not exists pg_net with schema extensions;
create extension if not exists pg_cron;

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
    sync_status text default 'pending' check (sync_status in ('pending', 'processing', 'synced', 'failed', 'ignored')),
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

-- Attempt accounting happens here, at the single choke point every retry must
-- pass through. retry_count means "processing attempts started"; a row is
-- claimed at most 5 times in total (the recovery cron only requeues rows with
-- retry_count < 5) regardless of how the attempt later ends -- error path,
-- timeout, or a hard isolate crash that never writes a status. The worker
-- must never increment the counter itself (see .agents/AGENTS.md).
create or replace function public.claim_pending_events(batch_size int default 5)
returns setof public.inbox_events
language sql
as $$
  with claimed as (
    select id
    from public.inbox_events
    where sync_status = 'pending'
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

create or replace function public.invoke_worker_webhook()
returns void language plpgsql security definer
as $$
declare
  webhook_payload jsonb;
  request_id bigint;
  scoped_token text;
  worker_url text;
begin
  select decrypted_secret into scoped_token
  from vault.decrypted_secrets
  where name = 'event_worker_token';

  if scoped_token is null then
    scoped_token := 'local_dev_fallback_unsecured';
  end if;

  select decrypted_secret into worker_url
  from vault.decrypted_secrets
  where name = 'event_worker_url';

  if worker_url is null then
    worker_url := 'http://host.docker.internal:54321/functions/v1/event-worker';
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

create or replace function public.trigger_event_worker()
returns trigger language plpgsql security definer
as $$
begin
  perform public.invoke_worker_webhook();
  return NEW;
end;
$$;

drop trigger if exists on_event_inserted on public.inbox_events;
drop trigger if exists on_event_retried on public.inbox_events;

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