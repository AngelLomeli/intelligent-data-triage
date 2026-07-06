create extension if not exists moddatetime with schema extensions;
create extension if not exists pg_net with schema extensions;
create extension if not exists pg_cron;

create table public.telegram_leads (
    id uuid default gen_random_uuid() primary key,
    
    -- Telegram
    telegram_user_id text not null,
    telegram_chat_id text not null,
    message_id text not null,
    username text,
    raw_message text not null,
    telegram_file_id text,
    attachment_url text,
    
    -- LLM
    intent text,
    urgency text check (urgency in ('low', 'medium', 'high')),
    extracted_entities jsonb default '{}'::jsonb,
    
    -- internal
    sync_status text default 'pending' check (sync_status in ('pending', 'processing', 'synced', 'failed', 'ignored')),
    retry_count int default 0,
    crm_deal_id text,
    sync_error_log text,
    
    created_at timestamp with time zone default timezone('utc'::text, now()) not null,
    updated_at timestamp with time zone default timezone('utc'::text, now()) not null,
    unique (telegram_chat_id, message_id)
);

create trigger handle_updated_at
  before update on public.telegram_leads
  for each row execute function moddatetime(updated_at);

alter table public.telegram_leads enable row level security;
grant select, insert, update, delete on table public.telegram_leads to service_role;

create index idx_leads_sync_status on public.telegram_leads(sync_status) where sync_status in ('pending', 'processing', 'failed');

create or replace function public.claim_pending_leads(batch_size int default 5)
returns setof public.telegram_leads
language sql
as $$
  with claimed as (
    select id 
    from public.telegram_leads
    where sync_status = 'pending'
    limit batch_size
    for update skip locked
  )
  update public.telegram_leads
  set sync_status = 'processing',
      updated_at = timezone('utc'::text, now())
  where id in (select id from claimed)
  returning *;
$$;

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
  where name = 'telegram_worker_token';

  if scoped_token is null then
    scoped_token := 'local_dev_fallback_unsecured';
  end if;

  select decrypted_secret into worker_url
  from vault.decrypted_secrets
  where name = 'telegram_worker_url';

  if worker_url is null then
    worker_url := 'http://host.docker.internal:54321/functions/v1/telegram-worker';
  end if;

  webhook_payload := jsonb_build_object(
    'type', 'WAKE_UP',
    'table', 'telegram_leads',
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

create or replace function public.trigger_telegram_worker()
returns trigger language plpgsql security definer
as $$
begin
  perform public.invoke_worker_webhook();
  return NEW;
end;
$$;

drop trigger if exists on_lead_inserted on public.telegram_leads;
drop trigger if exists on_lead_retried on public.telegram_leads;

create trigger on_lead_inserted
  after insert on public.telegram_leads
  for each row
  execute function public.trigger_telegram_worker();

--DLQ sweep
select cron.schedule(
  'requeue_stale_leads', 
  '*/5 * * * *',        
  $$
    with updated as (
      update public.telegram_leads
      set sync_status = 'pending'
      where id in (
        select id 
        from public.telegram_leads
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
values ('lead_attachments', 'lead_attachments', false)
on conflict (id) do nothing;