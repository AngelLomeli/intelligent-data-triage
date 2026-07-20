-- Add the 'no_action' terminal state.
--
-- Previously, general_inquiry events were marked 'synced' even though no
-- destination record was created, making 'synced' ambiguous. After this
-- migration: 'synced' means a destination record exists, 'ignored' means the
-- event was discarded (spam / low confidence), and 'no_action' means the
-- event was processed successfully but intentionally produced no destination
-- record. 'no_action' is terminal: the recovery cron only requeues
-- failed/processing/pending rows, so it never touches these.

alter table public.inbox_events
  drop constraint inbox_events_sync_status_check;

alter table public.inbox_events
  add constraint inbox_events_sync_status_check
  check (sync_status in ('pending', 'processing', 'synced', 'failed', 'ignored', 'no_action'));
