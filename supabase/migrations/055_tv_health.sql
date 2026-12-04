-- 055: TV health checks ("error service").
-- Every 5 minutes (from check_alerts) public.check_tv_health() looks at every TV and opens an issue
-- when something is wrong, then closes it by itself once it is fixed. New issues go out through the
-- normal notifications (bell + email). Open issues are listed for the Proview master in
-- Platform settings → TV health.
--
--   lost_login  A licensed TV went quiet and the same box (same hardware ID) came back as a new,
--               unpaired TV showing a pairing code. If exactly one TV matches and its licence is
--               valid, the box is put back on that TV automatically (and you're told). Otherwise it
--               is flagged with a one-click Re-link.
--   blank       A licensed TV is online and awake but has played nothing for 15 minutes.
--   old_app     A TV has had a newer app version waiting for 3 days (bell only, no email).

create table if not exists public.tv_issues (
  id          bigserial primary key,
  screen_id   uuid not null references public.screens(id) on delete cascade,
  client_id   uuid,
  kind        text not null,
  detail      jsonb not null default '{}'::jsonb,
  opened_at   timestamptz not null default now(),
  notified_at timestamptz,
  resolved_at timestamptz
);
create unique index if not exists tv_issues_open on public.tv_issues (screen_id, kind) where resolved_at is null;
create index if not exists tv_issues_recent on public.tv_issues (opened_at desc);
alter table public.tv_issues enable row level security;
drop policy if exists tv_issues_master on public.tv_issues;
create policy tv_issues_master on public.tv_issues for select using (public.is_admin());

-- Move a box back onto the licensed TV it came from: same hardware ID required.
-- _relink_screen: internal (health checker); relink_screen: the master's Re-link button.
create or replace function public._relink_screen(p_screen uuid, p_new uuid)
returns void
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  old_s public.screens;
  new_s public.screens;
begin
  select * into old_s from public.screens where id = p_screen for update;
  select * into new_s from public.screens where id = p_new for update;
  if old_s.id is null or not old_s.claimed then raise exception 'That TV could not be found.'; end if;
  if new_s.id is null or new_s.claimed then raise exception 'The pairing-code screen has gone or is already paired.'; end if;
  if coalesce(new_s.hardware_id, '') = '' or new_s.hardware_id is distinct from old_s.hardware_id then
    raise exception 'These are not the same box (hardware IDs differ).';
  end if;
  delete from public.screens where id = new_s.id;
  update public.screens set device_user_id = new_s.device_user_id, reload_at = now(), offline_since = null
   where id = old_s.id;
  update public.tv_issues set resolved_at = now() where screen_id = old_s.id and kind = 'lost_login' and resolved_at is null;
end;
$$;
revoke all on function public._relink_screen(uuid, uuid) from public, anon, authenticated;

create or replace function public.relink_screen(p_screen uuid, p_new uuid)
returns void
language plpgsql
security definer
set search_path to 'public'
as $$
begin
  if not public.is_admin() then raise exception 'Only Proview can re-link a TV.'; end if;
  perform public._relink_screen(p_screen, p_new);
end;
$$;
grant execute on function public.relink_screen(uuid, uuid) to authenticated;

create or replace function public.check_tv_health()
returns integer
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  r record;
  cand uuid;
  n int := 0;
  cands uuid[];
begin
  -- ---------------------------------------------------------------- lost_login
  for r in
    select u.id, u.pairing_code, u.hardware_id, u.created_at
      from public.screens u
     where not u.claimed
       and u.hardware_id is not null and u.hardware_id <> ''
       and u.last_seen > now() - interval '15 minutes'
       and u.created_at > now() - interval '3 days'
  loop
    -- licensed TVs on the same box that stopped reporting before (or as) it appeared
    cands := array(
      select s.id from public.screens s
       where s.claimed and s.hardware_id = r.hardware_id
         and s.last_seen <= r.created_at + interval '1 minute'
         and s.last_seen > r.created_at - interval '3 days'
       order by s.last_seen desc);
    -- exactly one match with a valid licence: put the box back on its TV automatically
    if cardinality(cands) = 1 and exists (
         select 1 from public.screens s where s.id = cands[1]
            and public.tv_licence_ok(s.license_type, s.license_expires_at, s.site_license_type, s.site_license_expires_at)) then
      begin
        perform public._relink_screen(cands[1], r.id);
      exception when others then
        raise warning 'auto re-link of % failed: %', cands[1], sqlerrm;
        continue;
      end;
      insert into public.tv_issues (screen_id, client_id, kind, detail, notified_at, resolved_at)
      select s.id, s.client_id, 'relinked', jsonb_build_object('code', r.pairing_code, 'since', r.created_at), now(), now()
        from public.screens s where s.id = cands[1];
      insert into public.notifications (client_id, screen_id, kind, title, body)
      select s.client_id, s.id, 'tv_relinked', s.name || ' was re-linked automatically',
             coalesce(c.name, 'This TV') || '. The box lost its saved login and showed pairing code ' || coalesce(r.pairing_code, '?')
             || '. It has been put back on its TV with its licence and playlists, and will start playing in a moment.'
             || ' If this keeps happening, check the box for a cleaner app or a scheduled restart.'
        from public.screens s left join public.clients c on c.id = s.client_id where s.id = cands[1];
      n := n + 1;
      continue;
    end if;
    -- several TVs (boxes sharing a hardware ID) or no valid licence: flag each, the master picks
    foreach cand in array cands loop
      insert into public.tv_issues (screen_id, client_id, kind, detail)
      select s.id, s.client_id, 'lost_login',
             jsonb_build_object('new_screen_id', r.id, 'code', r.pairing_code, 'since', r.created_at,
                                'candidates', cardinality(cands))
        from public.screens s where s.id = cand
      on conflict (screen_id, kind) where resolved_at is null do update
        set detail = excluded.detail;
    end loop;
  end loop;
  -- fixed: the TV is reporting again, or the unpaired copy has gone (paired, re-linked or removed)
  update public.tv_issues i set resolved_at = now()
    from public.screens s
   where i.kind = 'lost_login' and i.resolved_at is null and s.id = i.screen_id
     and (s.last_seen > i.opened_at
          or not exists (select 1 from public.screens u where u.id = (i.detail->>'new_screen_id')::uuid and not u.claimed));

  -- ---------------------------------------------------------------- blank
  insert into public.tv_issues (screen_id, client_id, kind, detail)
  select s.id, s.client_id, 'blank', jsonb_build_object('app', s.device_info->>'app')
    from public.screens s
   where s.claimed
     and s.last_seen > now() - interval '5 minutes'
     and coalesce(s.device_info->>'playing', '') = ''
     and coalesce((s.device_info->>'sleeping')::boolean, false) = false
     and public.tv_licence_ok(s.license_type, s.license_expires_at, s.site_license_type, s.site_license_expires_at)
  on conflict (screen_id, kind) where resolved_at is null do nothing;
  update public.tv_issues i set resolved_at = now()
    from public.screens s
   where i.kind = 'blank' and i.resolved_at is null and s.id = i.screen_id
     and (coalesce(s.device_info->>'playing', '') <> '' or coalesce((s.device_info->>'sleeping')::boolean, false)
          or s.last_seen < now() - interval '5 minutes');

  -- ---------------------------------------------------------------- old_app
  insert into public.tv_issues (screen_id, client_id, kind, detail)
  select s.id, s.client_id, 'old_app', jsonb_build_object('app', s.device_info->>'app', 'latest', s.device_info->>'app_update')
    from public.screens s
   where s.claimed and s.last_seen > now() - interval '1 day'
     and coalesce(s.device_info->>'app_update', '') <> ''
     and coalesce(s.device_info->>'app', '') not like '% ' || (s.device_info->>'app_update')
  on conflict (screen_id, kind) where resolved_at is null do update set detail = excluded.detail;
  update public.tv_issues i set resolved_at = now()
    from public.screens s
   where i.kind = 'old_app' and i.resolved_at is null and s.id = i.screen_id
     and (coalesce(s.device_info->>'app_update', '') = ''
          or coalesce(s.device_info->>'app', '') like '% ' || (s.device_info->>'app_update'))
     and s.last_seen > now() - interval '1 day';

  -- ---------------------------------------------------------------- notify (once per issue)
  for r in
    select i.*, s.name as tv, c.name as biz
      from public.tv_issues i
      join public.screens s on s.id = i.screen_id
      left join public.clients c on c.id = i.client_id
     where i.resolved_at is null and i.notified_at is null
       and i.opened_at < now() - case i.kind when 'blank' then interval '15 minutes'
                                             when 'old_app' then interval '3 days'
                                             else interval '0' end
  loop
    insert into public.notifications (client_id, screen_id, kind, title, body, emailed)
    values (r.client_id, r.screen_id, 'tv_' || r.kind,
      case r.kind
        when 'lost_login' then r.tv || ' is showing a pairing code'
        when 'blank' then r.tv || ' is on but showing nothing'
        else r.tv || ' needs an app update' end,
      case r.kind
        when 'lost_login' then coalesce(r.biz, 'This TV') || '. The box lost its saved login'
             || coalesce(' and is showing code ' || (r.detail->>'code'), '')
             || '. Its licence and playlists are safe: don''t pair it as a new TV. Proview can re-link it (Platform settings → TV health).'
             || case when (r.detail->>'candidates')::int > 1 then ' Several TVs share this box''s hardware ID, so check which one it is.' else '' end
        when 'blank' then coalesce(r.biz, 'This TV') || '. The TV is online but has had nothing to play for 15 minutes. Check a playlist is published to it and scheduled for now.'
        else coalesce(r.biz, 'This TV') || '. App ' || coalesce(r.detail->>'latest', '') || ' has been waiting for 3 days (TV has '
             || coalesce(r.detail->>'app', 'an older version') || '). Press Update TVs, then OK on the TV.' end,
      r.kind = 'old_app');   -- app reminders: bell only, no email
    update public.tv_issues set notified_at = now() where id = r.id;
    n := n + 1;
  end loop;
  return n;
end;
$$;
revoke all on function public.check_tv_health() from public, anon, authenticated;

-- Open issues (and automatic re-links from the last 7 days) for the master's TV health list.
create or replace function public.list_tv_issues()
returns table (id bigint, kind text, opened_at timestamptz, notified boolean, detail jsonb,
               screen_id uuid, tv text, business text, last_seen timestamptz, app text)
language sql
stable
security definer
set search_path to 'public'
as $$
  select i.id, i.kind, i.opened_at, i.notified_at is not null, i.detail,
         s.id, s.name, c.name, s.last_seen, s.device_info->>'app'
    from public.tv_issues i
    join public.screens s on s.id = i.screen_id
    left join public.clients c on c.id = s.client_id
   where public.is_admin()
     and (i.resolved_at is null or (i.kind = 'relinked' and i.opened_at > now() - interval '7 days'))
   order by case i.kind when 'lost_login' then 0 when 'blank' then 1 when 'old_app' then 2 else 3 end, i.opened_at desc;
$$;
grant execute on function public.list_tv_issues() to authenticated;

-- Run the health checks from the existing 5-minute alert job, before its emails go out.
do $do$
declare d text;
begin
  d := pg_get_functiondef('public.check_alerts'::regproc);
  if d not like '%check_tv_health%' then
    d := replace(d, '  -- emails for new notifications',
                    '  perform public.check_tv_health();' || chr(10) || chr(10) || '  -- emails for new notifications');
    if d not like '%check_tv_health%' then raise exception 'check_alerts layout changed: add check_tv_health() by hand'; end if;
    execute d;
  end if;
end
$do$;
