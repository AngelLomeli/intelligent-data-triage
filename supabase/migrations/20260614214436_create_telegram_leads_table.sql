create table public.telegram_leads (
    id uuid default gen_random_uuid() primary key,
    
    -- Telegram Routing Data
    telegram_user_id bigint not null,
    telegram_chat_id bigint not null,
    message_id bigint not null,
    username text,
    raw_message text not null,
    
    -- AI Extraction Payload
    intent text,
    urgency text check (urgency in ('low', 'medium', 'high')),
    extracted_entities jsonb default '{}'::jsonb,
    
    -- Robust Sync State Machine
    sync_status text default 'pending' check (sync_status in ('pending', 'synced', 'failed', 'ignored')),
    crm_deal_id text,
    sync_error_log text,
    
    created_at timestamp with time zone default timezone('utc'::text, now()) not null,
    updated_at timestamp with time zone default timezone('utc'::text, now()) not null
);

-- Protect system security by explicitly dropping global client-side access
alter table public.telegram_leads enable row level security;

-- Explicitly grant full API access to the server-side administrative role to clear modern DDL privilege gates
grant select, insert, update, delete on table public.telegram_leads to service_role;

-- Index the pending sync state to maintain sub-millisecond query execution speeds via a partial index profile
create index idx_leads_sync_status on public.telegram_leads(sync_status) where sync_status = 'pending';