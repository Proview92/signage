-- 056: TV playback problems + video format.
--   media.codec          'h264' | 'hevc' | 'vp9' | 'av1', recorded at upload (null = not checked yet).
--   check_tv_health()    adds 'cant_play': a TV reports (device_info.play_problem) a picture or video it
--                        couldn't play (would not load, playback error, frozen). Alert after 3 minutes;
--                        closes when the TV stops reporting it.

alter table public.media add column if not exists codec text;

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

  -- ---------------------------------------------------------------- cant_play
  -- The TV reports pictures / videos it couldn't play (would not load, error, frozen) in its heartbeat.
  insert into public.tv_issues (screen_id, client_id, kind, detail)
  select s.id, s.client_id, 'cant_play', s.device_info->'play_problem'
    from public.screens s
   where s.claimed
     and s.last_seen > now() - interval '10 minutes'
     and jsonb_typeof(s.device_info->'play_problem') = 'object'
     and coalesce(s.device_info->'play_problem'->>'at', '') ~ '^\d{4}-\d\d-\d\dT'
     and (s.device_info->'play_problem'->>'at')::timestamptz > now() - interval '15 minutes'
     and public.tv_licence_ok(s.license_type, s.license_expires_at, s.site_license_type, s.site_license_expires_at)
  on conflict (screen_id, kind) where resolved_at is null do update set detail = excluded.detail;
  update public.tv_issues i set resolved_at = now()
    from public.screens s
   where i.kind = 'cant_play' and i.resolved_at is null and s.id = i.screen_id
     and (jsonb_typeof(s.device_info->'play_problem') is distinct from 'object'
          or coalesce(s.device_info->'play_problem'->>'at', '') !~ '^\d{4}-\d\d-\d\dT'
          or (s.device_info->'play_problem'->>'at')::timestamptz < now() - interval '20 minutes');

  -- ---------------------------------------------------------------- notify (once per issue)
  for r in
    select i.*, s.name as tv, c.name as biz
      from public.tv_issues i
      join public.screens s on s.id = i.screen_id
      left join public.clients c on c.id = i.client_id
     where i.resolved_at is null and i.notified_at is null
       and i.opened_at < now() - case i.kind when 'blank' then interval '15 minutes'
                                             when 'cant_play' then interval '3 minutes'
                                             when 'old_app' then interval '3 days'
                                             else interval '0' end
  loop
    insert into public.notifications (client_id, screen_id, kind, title, body, emailed)
    values (r.client_id, r.screen_id, 'tv_' || r.kind,
      case r.kind
        when 'lost_login' then r.tv || ' is showing a pairing code'
        when 'blank' then r.tv || ' is on but showing nothing'
        when 'cant_play' then r.tv || ' can''t play ' || coalesce(nullif(r.detail->>'name', ''), 'a ' || coalesce(r.detail->>'type', 'file'))
        else r.tv || ' needs an app update' end,
      case r.kind
        when 'lost_login' then coalesce(r.biz, 'This TV') || '. The box lost its saved login'
             || coalesce(' and is showing code ' || (r.detail->>'code'), '')
             || '. Its licence and playlists are safe: don''t pair it as a new TV. Proview can re-link it (Platform settings → TV health).'
             || case when (r.detail->>'candidates')::int > 1 then ' Several TVs share this box''s hardware ID, so check which one it is.' else '' end
        when 'blank' then coalesce(r.biz, 'This TV') || '. The TV is online but has had nothing to play for 15 minutes. Check a playlist is published to it and scheduled for now.'
        when 'cant_play' then coalesce(r.biz, 'This TV') || '. The TV tried to show ' || coalesce(nullif(r.detail->>'name', ''), 'a file')
             || ' but it ' || case when r.detail->>'why' = 'frozen' then 'froze on the first frame'
                                   when r.detail->>'why' like 'error%' then 'gave a playback error'
                                   else 'would not load' end
             || '. It is probably too heavy for this box or in a format it can''t play (e.g. H.265 or 4K): open it in Media and press Make TV-friendly, which converts it and sends it to the TVs again.'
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

-- the TV health list shows 'cant_play' after lost logins and blank screens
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
   order by case i.kind when 'lost_login' then 0 when 'cant_play' then 1 when 'blank' then 2 when 'old_app' then 3 else 4 end, i.opened_at desc;
$$;
