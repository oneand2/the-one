-- Persistent device sessions for native mobile auto-login.
-- Raw device tokens are never stored in Postgres; only their SHA-256 hex digest is persisted.
create table if not exists public.mobile_device_sessions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  token_hash text not null unique,
  client_platform text not null default 'ios',
  device_id text,
  created_at timestamptz not null default now(),
  last_used_at timestamptz not null default now(),
  revoked_at timestamptz,
  revoke_reason text
);

create index if not exists mobile_device_sessions_user_active_idx
  on public.mobile_device_sessions(user_id)
  where revoked_at is null;

create index if not exists mobile_device_sessions_device_active_idx
  on public.mobile_device_sessions(user_id, device_id)
  where revoked_at is null and device_id is not null;

alter table public.mobile_device_sessions enable row level security;

revoke all on public.mobile_device_sessions from public, anon, authenticated;
grant select, insert, update, delete on public.mobile_device_sessions to service_role;

create schema if not exists private;

-- Any password change on auth.users (OTP reset, reset link, admin API, or dashboard)
-- immediately invalidates all persistent mobile device sessions for that user.
create or replace function private.revoke_mobile_sessions_on_password_change()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if old.encrypted_password is distinct from new.encrypted_password then
    update public.mobile_device_sessions
    set revoked_at = now(),
        revoke_reason = 'password_changed'
    where user_id = new.id
      and revoked_at is null;
  end if;
  return new;
end;
$$;

revoke all on function private.revoke_mobile_sessions_on_password_change() from public, anon, authenticated, service_role;

drop trigger if exists revoke_mobile_sessions_on_password_change on auth.users;
create trigger revoke_mobile_sessions_on_password_change
  after update of encrypted_password on auth.users
  for each row
  when (old.encrypted_password is distinct from new.encrypted_password)
  execute function private.revoke_mobile_sessions_on_password_change();
