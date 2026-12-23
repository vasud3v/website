-- 023-master-quota-multicopy.sql
-- Fleet-wide per-account master upload quota ledger + multi-copy journal support.
--
-- Uploadg and GoFile have multiple accounts. A master is only readable by the
-- account that uploaded it, so uploads must be admitted per account/day rather
-- than round-robin blindly:
--   * uploads_reserved / uploads_committed cap daily uploads per account
--   * downloads_used + outstanding unread upload_journal rows + reservations
--     reserve enough daily download headroom for every stored master
--   * byte counters support rolling traffic windows (GoFile 30d traffic)
--
-- The ledger RPCs are SECURITY DEFINER and service_role-only because recording
-- nodes use the service-role key and race each other for the last account slot.

alter table public.upload_journal
  add column if not exists account_key text;

alter table public.upload_journal
  add column if not exists downloaded_at timestamptz;

create table if not exists public.master_account_usage (
  provider text not null,
  account_key text not null,
  day date not null,
  uploads_reserved int not null default 0,
  uploads_committed int not null default 0,
  downloads_used int not null default 0,
  bytes_uploaded bigint not null default 0,
  bytes_downloaded bigint not null default 0,
  quota_exhausted_at timestamptz,
  updated_at timestamptz not null default now(),
  primary key (provider, account_key, day)
);

alter table public.master_account_usage
  add column if not exists quota_exhausted_at timestamptz;

create table if not exists public.master_account_reservations (
  id uuid primary key default gen_random_uuid(),
  provider text not null,
  account_key text not null,
  file_hash text not null default '',
  filename text not null default '',
  day date not null,
  bytes bigint not null default 0,
  state text not null default 'open', -- open | committed | released | expired
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  committed_at timestamptz
);

create index if not exists idx_master_quota_reservations_open
  on public.master_account_reservations (provider, state, expires_at);

create table if not exists public.master_download_events (
  id bigserial primary key,
  file_hash text not null default '',
  provider text not null,
  account_key text not null default '',
  host text not null default '',
  day date not null,
  bytes bigint not null default 0,
  created_at timestamptz not null default now()
);

create index if not exists idx_master_download_events_file
  on public.master_download_events (file_hash, created_at desc);

create index if not exists idx_upload_journal_master_outstanding
  on public.upload_journal (host, account_key)
  where status = 'success' and downloaded_at is null;

alter table public.master_account_usage enable row level security;
alter table public.master_account_reservations enable row level security;
alter table public.master_download_events enable row level security;

grant select, insert, update, delete on public.master_account_usage to service_role;
grant select, insert, update, delete on public.master_account_reservations to service_role;
grant select, insert, update, delete on public.master_download_events to service_role;
grant usage, select on sequence public.master_download_events_id_seq to service_role;

-- Release expired reservations for one provider and refund their reserved slot.
create or replace function public.master_quota_sweep_provider(p_provider text)
returns int
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  r record;
  n int := 0;
begin
  for r in
    select id, account_key, day
      from public.master_account_reservations
     where provider = p_provider
       and state = 'open'
       and expires_at < now()
     for update skip locked
  loop
    update public.master_account_usage
       set uploads_reserved = greatest(0, uploads_reserved - 1),
           updated_at = now()
     where provider = p_provider
       and account_key = r.account_key
       and day = r.day;
    update public.master_account_reservations
       set state = 'expired'
     where id = r.id;
    n := n + 1;
  end loop;
  return n;
end;
$$;

revoke all on function public.master_quota_sweep_provider(text) from public, anon, authenticated;
grant execute on function public.master_quota_sweep_provider(text) to service_role;

-- Atomically reserve one upload slot on the least-loaded eligible account.
-- Returns zero rows when every account is at cap / reserved.
drop function if exists public.reserve_master_upload(text, text[], int, int, int, text, text, bigint, bigint, int);

create or replace function public.reserve_master_upload(
  p_provider text,
  p_accounts text[],
  p_upload_cap int,
  p_provider_limit int,
  p_safety_reserve int,
  p_file_hash text,
  p_filename text,
  p_bytes bigint,
  p_traffic_limit_bytes bigint,
  p_window_days int
) returns table (
  reservation_id uuid,
  reserved_account_key text,
  quota_day date
)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_day date := (now() at time zone 'UTC')::date;
  v_now timestamptz := now();
  v_acct text;
  v_load bigint;
  v_outstanding bigint;
  v_window_bytes bigint;
  v_reserved_bytes bigint;
  v_rec_id uuid;
  v_eff_limit int;
  v_row record;
  jhost text;
begin
  perform pg_advisory_xact_lock(hashtext('master_quota:' || p_provider));
  perform public.master_quota_sweep_provider(p_provider);

  if p_provider = 'uploadg' then
    jhost := 'Uploadg';
  elsif p_provider = 'gofile' then
    jhost := 'GoFileMaster';
  else
    jhost := p_provider;
  end if;

  insert into public.master_account_usage (provider, account_key, day)
  select p_provider, a, v_day from unnest(coalesce(p_accounts, '{}'::text[])) a
  on conflict (provider, account_key, day) do nothing;

  for v_acct, v_load in
    select a, coalesce(u.uploads_committed, 0) + coalesce(u.uploads_reserved, 0) as load
      from unnest(coalesce(p_accounts, '{}'::text[])) a
      left join public.master_account_usage u
        on u.provider = p_provider and u.account_key = a and u.day = v_day
     order by load asc, a asc
  loop
    select mau.* into v_row
      from public.master_account_usage mau
     where mau.provider = p_provider and mau.account_key = v_acct and mau.day = v_day
     for update;

    if v_row.quota_exhausted_at is not null
       and v_row.quota_exhausted_at >= (v_day::timestamp at time zone 'UTC') then
      continue;
    end if;

    if p_upload_cap > 0 and (v_row.uploads_committed + v_row.uploads_reserved) >= p_upload_cap then
      continue;
    end if;

    select count(*) into v_outstanding
      from public.upload_journal uj
     where uj.host = jhost
       and uj.account_key = v_acct
       and uj.status = 'success'
       and uj.downloaded_at is null;

    if p_provider_limit > 0 then
      v_eff_limit := greatest(0, p_provider_limit - greatest(0, coalesce(p_safety_reserve, 0)));
      if (v_row.downloads_used + v_outstanding + v_row.uploads_reserved + 1) > v_eff_limit then
        continue;
      end if;
    end if;

    if coalesce(p_traffic_limit_bytes, 0) > 0 and coalesce(p_window_days, 0) > 0 then
      select coalesce(sum(mau.bytes_uploaded + mau.bytes_downloaded), 0)
        into v_window_bytes
        from public.master_account_usage mau
       where mau.provider = p_provider
         and mau.account_key = v_acct
         and mau.day > (v_day - p_window_days);
      select coalesce(sum(r.bytes), 0)
        into v_reserved_bytes
        from public.master_account_reservations r
       where r.provider = p_provider
         and r.account_key = v_acct
         and r.state = 'open'
         and r.expires_at > v_now;
      if v_window_bytes + v_reserved_bytes + coalesce(p_bytes, 0) > p_traffic_limit_bytes then
        continue;
      end if;
    end if;

    insert into public.master_account_reservations
      (provider, account_key, file_hash, filename, day, bytes, state, expires_at)
    values
      (p_provider, v_acct, coalesce(p_file_hash, ''), coalesce(p_filename, ''),
       v_day, coalesce(p_bytes, 0), 'open', v_now + interval '6 hours')
    returning id into v_rec_id;

    update public.master_account_usage mau
       set uploads_reserved = mau.uploads_reserved + 1,
           updated_at = v_now
     where mau.provider = p_provider and mau.account_key = v_acct and mau.day = v_day;

    reservation_id := v_rec_id;
    reserved_account_key := v_acct;
    quota_day := v_day;
    return next;
    return;
  end loop;
  return;
end;
$$;

revoke all on function public.reserve_master_upload(text, text[], int, int, int, text, text, bigint, bigint, int) from public, anon, authenticated;
grant execute on function public.reserve_master_upload(text, text[], int, int, int, text, text, bigint, bigint, int) to service_role;

drop function if exists public.commit_master_upload(uuid, text, text, text, bigint);

create or replace function public.commit_master_upload(
  p_reservation_id uuid,
  p_file_hash text,
  p_filename text,
  p_link text,
  p_bytes bigint
) returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  r record;
  v_bytes bigint;
begin
  select * into r
    from public.master_account_reservations
   where id = p_reservation_id
   for update;
  if not found then
    return false;
  end if;
  if r.state = 'committed' then
    return true;
  end if;
  if r.state <> 'open' and r.state <> 'expired' then
    return false;
  end if;

  v_bytes := coalesce(p_bytes, r.bytes, 0);
  if r.state = 'open' then
    update public.master_account_usage
       set uploads_reserved = greatest(0, uploads_reserved - 1),
           uploads_committed = uploads_committed + 1,
           bytes_uploaded = bytes_uploaded + v_bytes,
           updated_at = now()
     where provider = r.provider and account_key = r.account_key and day = r.day;
  else
    -- The sweep already refunded uploads_reserved for an expired lease; count
    -- the completed upload as committed so daily usage is not undercounted.
    update public.master_account_usage
       set uploads_committed = uploads_committed + 1,
           bytes_uploaded = bytes_uploaded + v_bytes,
           updated_at = now()
     where provider = r.provider and account_key = r.account_key and day = r.day;
  end if;

  update public.master_account_reservations
     set state = 'committed',
         file_hash = coalesce(nullif(p_file_hash, ''), file_hash),
         filename = coalesce(nullif(p_filename, ''), filename),
         bytes = v_bytes,
         committed_at = now()
   where id = r.id;

  return true;
end;
$$;

revoke all on function public.commit_master_upload(uuid, text, text, text, bigint) from public, anon, authenticated;
grant execute on function public.commit_master_upload(uuid, text, text, text, bigint) to service_role;

drop function if exists public.release_master_upload(uuid);

create or replace function public.release_master_upload(p_reservation_id uuid)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  r record;
begin
  select * into r
    from public.master_account_reservations
   where id = p_reservation_id
   for update;
  if not found then
    return false;
  end if;
  if r.state <> 'open' then
    return false;
  end if;

  update public.master_account_usage
     set uploads_reserved = greatest(0, uploads_reserved - 1),
         updated_at = now()
   where provider = r.provider and account_key = r.account_key and day = r.day;

  update public.master_account_reservations
     set state = 'released'
   where id = r.id;
  return true;
end;
$$;

revoke all on function public.release_master_upload(uuid) from public, anon, authenticated;
grant execute on function public.release_master_upload(uuid) to service_role;

drop function if exists public.record_master_download(text, text, text, text, bigint);

create or replace function public.record_master_download(
  p_file_hash text,
  p_provider text,
  p_journal_host text,
  p_account_key text,
  p_bytes bigint
) returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_day date := (now() at time zone 'UTC')::date;
begin
  insert into public.master_download_events
    (file_hash, provider, account_key, host, day, bytes)
  values
    (coalesce(p_file_hash, ''), coalesce(p_provider, ''),
     coalesce(p_account_key, ''), coalesce(p_journal_host, ''),
     v_day, coalesce(p_bytes, 0));

  if coalesce(p_account_key, '') <> '' and coalesce(p_provider, '') <> '' then
    insert into public.master_account_usage (provider, account_key, day)
    values (p_provider, p_account_key, v_day)
    on conflict (provider, account_key, day) do nothing;

    update public.master_account_usage
       set downloads_used = downloads_used + 1,
           bytes_downloaded = bytes_downloaded + coalesce(p_bytes, 0),
           updated_at = now()
     where provider = p_provider and account_key = p_account_key and day = v_day;
  end if;

  -- A recording has multiple master copies now; once any copy has been
  -- downloaded successfully, every copy's unread reserve is satisfied (the
  -- content is safely on the processor/handoff and no longer needs a same-day
  -- provider download from the other copies). Keep the per-copy event row for
  -- actual download attribution.
  if coalesce(p_file_hash, '') <> '' then
    update public.upload_journal
       set downloaded_at = coalesce(downloaded_at, now())
     where file_hash = p_file_hash
       and status = 'success'
       and host in ('Uploadg','GoFileMaster','AnonDrop','Yukisbox','MewPocket','Origrid','FreeDL','Hxfile');
  end if;

  return true;
end;
$$;

revoke all on function public.record_master_download(text, text, text, text, bigint) from public, anon, authenticated;
grant execute on function public.record_master_download(text, text, text, text, bigint) to service_role;

drop function if exists public.mark_master_account_exhausted(text, text);
create or replace function public.mark_master_account_exhausted(
  p_provider text,
  p_account_key text
) returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_day date := (now() at time zone 'UTC')::date;
begin
  if coalesce(p_provider, '') = '' or coalesce(p_account_key, '') = '' then
    return false;
  end if;
  insert into public.master_account_usage (provider, account_key, day)
  values (p_provider, p_account_key, v_day)
  on conflict (provider, account_key, day) do nothing;

  update public.master_account_reservations
     set state = 'expired'
   where provider = p_provider
     and account_key = p_account_key
     and state = 'open'
     and day = v_day;

  update public.master_account_usage
     set uploads_reserved = 0,
         quota_exhausted_at = now(),
         updated_at = now()
   where provider = p_provider
     and account_key = p_account_key
     and day = v_day;
  return true;
end;
$$;
revoke all on function public.mark_master_account_exhausted(text, text) from public, anon, authenticated;
grant execute on function public.mark_master_account_exhausted(text, text) to service_role;

drop function if exists public.record_provider_traffic(text, text, bigint, boolean);
create or replace function public.record_provider_traffic(
  p_provider text,
  p_account_key text,
  p_bytes bigint,
  p_upload boolean
) returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_day date := (now() at time zone 'UTC')::date;
begin
  if coalesce(p_provider, '') = '' or coalesce(p_account_key, '') = '' then
    return false;
  end if;
  insert into public.master_account_usage (provider, account_key, day)
  values (p_provider, p_account_key, v_day)
  on conflict (provider, account_key, day) do nothing;
  update public.master_account_usage
     set bytes_uploaded = bytes_uploaded + case when coalesce(p_upload, false) then greatest(0, coalesce(p_bytes, 0)) else 0 end,
         bytes_downloaded = bytes_downloaded + case when coalesce(p_upload, false) then 0 else greatest(0, coalesce(p_bytes, 0)) end,
         updated_at = now()
   where provider = p_provider and account_key = p_account_key and day = v_day;
  return true;
end;
$$;
revoke all on function public.record_provider_traffic(text, text, bigint, boolean) from public, anon, authenticated;
grant execute on function public.record_provider_traffic(text, text, bigint, boolean) to service_role;

drop function if exists public.reconcile_master_outstanding();
create or replace function public.reconcile_master_outstanding()
returns int
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  n int := 0;
begin
  update public.upload_journal uj
     set downloaded_at = coalesce(uj.downloaded_at, now())
   where uj.status = 'success'
     and uj.downloaded_at is null
     and uj.account_key is not null
     and uj.host in ('Uploadg','GoFileMaster','AnonDrop','Yukisbox','MewPocket')
     and exists (
       select 1 from public.processing_queue q
        where q.file_hash = uj.file_hash
          and q.status = 'done'
     );
  get diagnostics n = row_count;
  return n;
end;
$$;
revoke all on function public.reconcile_master_outstanding() from public, anon, authenticated;
grant execute on function public.reconcile_master_outstanding() to service_role;
