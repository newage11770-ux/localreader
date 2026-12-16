-- ============================================================================
-- LocalReader Studio — Supabase Database Setup (50-Student Beta + Waitlist)
-- Paste this entire script into Supabase Dashboard -> SQL Editor -> Run
-- ============================================================================

-- 1. Approved Beta Students Table
create table if not exists public.beta_users (
  id uuid primary key,
  email text unique not null,
  full_name text,
  avatar_url text,
  created_at timestamptz not null default now(),
  last_active_at timestamptz not null default now(),
  chunks_played integer not null default 0,
  docs_uploaded integer not null default 0
);

create index if not exists idx_beta_users_email_lower on public.beta_users (lower(email));
create index if not exists idx_beta_users_last_active on public.beta_users (last_active_at desc);

-- 2. Waitlist Table (Overflow when beta_users reaches MAX_BETA_USERS)
create table if not exists public.beta_waitlist (
  id uuid primary key default gen_random_uuid(),
  email text unique not null,
  full_name text,
  created_at timestamptz not null default now()
);

create index if not exists idx_beta_waitlist_email_lower on public.beta_waitlist (lower(email));
create index if not exists idx_beta_waitlist_created on public.beta_waitlist (created_at asc);

-- 3. Strict Row Level Security (RLS): ZERO public read/write policies.
-- Only the FastAPI backend using SUPABASE_SERVICE_ROLE_KEY can read or write.
alter table public.beta_users enable row level security;
alter table public.beta_waitlist enable row level security;

revoke all on table public.beta_users from anon, authenticated;
revoke all on table public.beta_waitlist from anon, authenticated;

grant usage on schema public to service_role;
grant all privileges on table public.beta_users to service_role;
grant all privileges on table public.beta_waitlist to service_role;

-- 4. Atomic usage counter helper (callable ONLY by service_role)
create or replace function public.increment_beta_usage(
  p_email text,
  p_chunks integer default 0,
  p_docs integer default 0
)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.beta_users
  set
    chunks_played = chunks_played + greatest(0, coalesce(p_chunks, 0)),
    docs_uploaded = docs_uploaded + greatest(0, coalesce(p_docs, 0)),
    last_active_at = now()
  where lower(email) = lower(p_email);
end;
$$;

revoke all on function public.increment_beta_usage(text, integer, integer) from public, anon, authenticated;
grant execute on function public.increment_beta_usage(text, integer, integer) to service_role;
