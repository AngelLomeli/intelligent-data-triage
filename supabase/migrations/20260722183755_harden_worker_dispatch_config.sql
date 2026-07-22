-- Stop guessing when worker dispatch is unconfigured.
--
-- invoke_worker_webhook() used to substitute a local development URL
-- ('http://host.docker.internal:54321/...') and the well-known token
-- 'local_dev_fallback_unsecured' whenever a vault lookup missed. In production
-- that turned a misconfigured deploy into a silent stall: every ping went to a
-- host that does not resolve, rows accumulated in 'pending', and the recovery
-- cron re-pinged the same dead address every five minutes with nothing in the
-- logs to explain why. The fallback also coupled environments -- any database
-- carrying this schema pinged port 54321 on the Docker host, whether or not
-- that worker belonged to it.
--
-- The function now refuses to guess: a missing (or blank) secret raises a
-- warning naming it, and dispatch is skipped.
--
-- It deliberately does NOT raise an exception. This runs inside the
-- on_event_inserted AFTER INSERT trigger, in the ingest transaction, so
-- raising would roll back the insert and drop the event entirely -- strictly
-- worse than the stall being reported. Durable ingestion is the property this
-- architecture exists to provide; dispatch is an optimization on top of it,
-- and the pg_cron sweeper is the correctness backstop either way.
--
-- Local development must now configure both secrets explicitly (see
-- supabase/seed.sql). Databases created before that seed line have only
-- event_worker_token; run `supabase db reset`, or add the URL directly:
--
--   select vault.create_secret(
--     'http://host.docker.internal:54321/functions/v1/event-worker',
--     'event_worker_url'
--   );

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
