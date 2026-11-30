-- ---------------------------------------------------------------------------
-- One checkout at a time per account (review L4, "two tabs"; 2026-11-30).
--
-- create-checkout checks the account's earlier payments with Paddle, reuses a
-- transaction that is still payable or creates a new one, and records it as a
-- pending purchase. Two taps of Buy at once — two tabs, two devices — would
-- both find nothing open in that second or two, both create a transaction, and
-- the buyer could pay twice for one unlock. A short lease per account makes
-- the second wait its turn: create-checkout claims it before the check and
-- releases it once the transaction is recorded, so the second tab is told to
-- try again, and its retry finds the first tab's transaction and reuses it.
--
-- A lease rather than a lock because the work spans several HTTP calls to
-- Paddle, longer than any one database transaction; it expires by itself, so
-- a function that dies before releasing it holds the account up for seconds,
-- not for good.
-- ---------------------------------------------------------------------------

create table if not exists public.checkout_leases (
  user_id    uuid primary key references auth.users (id) on delete cascade,
  expires_at timestamptz not null
);

-- Deliberately NOT given `replica identity full` and NOT published to Realtime:
-- nothing subscribes. create-checkout's working state, so service_role only —
-- and a readable lease would say which accounts are buying right now.
alter table public.checkout_leases enable row level security;
revoke all on public.checkout_leases from anon, authenticated;
grant select, insert, update, delete on public.checkout_leases to service_role;

-- True when the caller now holds the account's lease: there was none, or the
-- last one has run out. Two claims at once serialize on the row: the second
-- waits for the first to commit and then sees a lease that hasn't expired.
create or replace function public.claim_checkout(p_user_id uuid, p_seconds integer default 30)
returns boolean
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_claimed boolean;
begin
  insert into public.checkout_leases as l (user_id, expires_at)
  values (p_user_id, clock_timestamp() + make_interval(secs => p_seconds))
  on conflict (user_id) do update
     set expires_at = excluded.expires_at
   where l.expires_at <= clock_timestamp()
  returning true into v_claimed;

  return coalesce(v_claimed, false);
end;
$$;

create or replace function public.release_checkout(p_user_id uuid)
returns void
language sql
security invoker
set search_path = public
as $$
  delete from public.checkout_leases where user_id = p_user_id;
$$;

-- Postgres grants EXECUTE to PUBLIC by default and Supabase's default ACL adds
-- anon and authenticated by name; only service_role may call these.
revoke execute on function public.claim_checkout(uuid, integer) from public, anon, authenticated;
grant execute on function public.claim_checkout(uuid, integer) to service_role;
revoke execute on function public.release_checkout(uuid) from public, anon, authenticated;
grant execute on function public.release_checkout(uuid) to service_role;
