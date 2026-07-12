INSERT INTO public.inbox_events (
    source_actor_id,
    source_channel_id,
    source_message_id,
    source_actor_name,
    raw_payload,
    sync_status,
    updated_at
) VALUES (
    '12345',
    '67890',
    '111',
    'test_user',
    'I need an AWS architect to migrate our monolithic backend.',
    'failed',
    timezone('utc'::text, now()) - interval '6 minutes' -- Force older than the 2m failed-row sweep threshold
);
