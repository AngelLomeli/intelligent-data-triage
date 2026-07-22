-- Dispatch config for local development. invoke_worker_webhook() has no
-- built-in fallback: if either secret is absent it warns and skips dispatch,
-- so both must be present for the trigger and the pg_cron sweeper to reach a
-- locally served event-worker.
select vault.create_secret('local_dev_fallback_unsecured', 'event_worker_token');
select vault.create_secret(
  'http://host.docker.internal:54321/functions/v1/event-worker',
  'event_worker_url'
);
