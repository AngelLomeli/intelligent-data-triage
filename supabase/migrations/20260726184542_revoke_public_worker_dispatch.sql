-- invoke_worker_webhook() is SECURITY DEFINER, reads vault secrets, and fires
-- net.http_post carrying the internal webhook secret. Functions in public are
-- executable by PUBLIC by default, so without this revoke any role that can
-- issue `select public.invoke_worker_webhook()` (e.g. anon via PostgREST RPC)
-- could trigger authenticated worker dispatches. Mirrors the treatment
-- worker_dispatch_config() received in 20260722183755.
--
-- service_role keeps execute because the on_event_inserted trigger runs as
-- the inserting role, which is service_role via the ingest function's client.
--
-- Verify with:
--   select has_function_privilege('anon', 'public.invoke_worker_webhook()', 'execute');
-- which must return false after this migration.
revoke all on function public.invoke_worker_webhook() from public;
grant execute on function public.invoke_worker_webhook() to service_role;
