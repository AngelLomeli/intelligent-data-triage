INSERT INTO public.telegram_leads (
    telegram_user_id, 
    telegram_chat_id, 
    message_id, 
    username, 
    raw_message, 
    sync_status,
    updated_at
) VALUES (
    12345, 
    67890, 
    111, 
    'test_user', 
    'I need an AWS architect to migrate our monolithic backend.', 
    'failed',
    timezone('utc'::text, now()) - interval '6 minutes' -- Force older than 5m
);