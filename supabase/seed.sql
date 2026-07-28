-- Dispatch config for local development. invoke_worker_webhook() has no
-- built-in fallback: if either secret is absent it warns and skips dispatch,
-- so both must be present for the trigger and the pg_cron sweeper to reach a
-- locally served event-worker.
do $$
declare
  wanted record;
  existing_id uuid;
begin
  for wanted in
    select * from (values
      ('event_worker_token', 'local_dev_fallback_unsecured'),
      ('event_worker_url', 'http://host.docker.internal:54321/functions/v1/event-worker')
    ) as t(name, value)
  loop
    select s.id into existing_id from vault.secrets s where s.name = wanted.name;

    if existing_id is null then
      perform vault.create_secret(wanted.value, wanted.name);
    else
      perform vault.update_secret(existing_id, wanted.value);
    end if;
  end loop;
end;
$$;
