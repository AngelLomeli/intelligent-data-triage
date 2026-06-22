-- 1. Ensure the pg_net extension is active
create extension if not exists pg_net with schema extensions;

-- 2. Create the trigger function
create or replace function public.trigger_telegram_worker()
returns trigger
language plpgsql
security definer
as $$
declare
  webhook_payload jsonb;
  request_id bigint;
  scoped_token text;
begin
  -- 1. Look up the custom token by its unique name descriptor
  select decrypted_secret into scoped_token
  from vault.decrypted_secrets
  where name = 'telegram_worker_token';

  -- 2. Defensive guard for local development workflow
  if scoped_token is null then
    scoped_token := 'local_dev_fallback_unsecured';
  end if;

  -- Build the JSON payload
  webhook_payload := jsonb_build_object(
    'type', 'INSERT',
    'table', TG_TABLE_NAME,
    'record', row_to_json(NEW)
  );

  -- Fire the asynchronous HTTP POST
  select net.http_post(
    url := 'http://host.docker.internal:54321/functions/v1/telegram-worker',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'X-Internal-Webhook-Secret', scoped_token
    ),
    body := webhook_payload
  ) into request_id;

  return NEW;
end;
$$;

-- 3. Bind the trigger to your table
drop trigger if exists on_lead_inserted on public.telegram_leads;
create trigger on_lead_inserted
  after insert on public.telegram_leads
  for each row
  execute function public.trigger_telegram_worker();
