-- PAL Suite: QuickBooks connection storage (run once in Supabase > SQL Editor)
-- Holds the QuickBooks sign-in tokens. Row Level Security is ON with no
-- policies, so the browser can never read these rows. Only the 'quickbooks'
-- Edge Function (which uses the secret key) can.

create table if not exists public.qb_connection (
  id                  int primary key default 1 check (id = 1),
  realm_id            text,
  company_name        text,
  access_token        text,
  refresh_token       text,
  access_expires_at   timestamptz,
  refresh_expires_at  timestamptz,
  connected_by        text,
  updated_at          timestamptz default now()
);

create table if not exists public.qb_oauth_state (
  state       text primary key,
  user_id     uuid,
  created_at  timestamptz default now()
);

alter table public.qb_connection  enable row level security;
alter table public.qb_oauth_state enable row level security;
-- No policies on purpose: nobody but the Edge Function can read or write these.
revoke all on public.qb_connection  from anon, authenticated;
revoke all on public.qb_oauth_state from anon, authenticated;
