-- Video walls: each TV plays only its own piece of a big wall video.
--
-- A wall video wider/taller than one screen (e.g. 3840x1080 across four TVs) used to be played whole on
-- every TV, which then showed only its part. Cheap boxes (RK3566 and similar) can't play H.264 wider
-- than 1920, so the whole wall stayed black. Now the server converter (tools/convert-videos.mjs) cuts
-- such a video into one 1920x1080 (or 1080x1920) piece per TV, exactly as the player would have shown
-- it, and each TV's content points at its own piece:
--   slide.path = the TV's piece, slide.full_path = the original, slide.tile = { key }
-- The player (WallPlayer) places a piece over that TV's part of the wall. Everything is filled in by a
-- trigger on screens, so any way of publishing gets it, and a TV whose piece isn't ready yet plays the
-- original as before.

create table if not exists public.wall_tile_jobs (
  media_id   uuid not null references public.media(id) on delete cascade,
  key        text not null,               -- cols x rows | bezel | l/p | fit
  cols       int not null,
  rows       int not null,
  bezel      text not null default 'none',
  portrait   boolean not null default false,
  fit        text not null default 'cover',
  state      text not null default 'queued',   -- queued | working | done | failed
  paths      jsonb,                       -- { "x,y": storage path }
  error      text,
  claimed_at timestamptz,
  created_at timestamptz not null default now(),
  primary key (media_id, key)
);
alter table public.wall_tile_jobs enable row level security;   -- service role / definer functions only

create or replace function public._wall_tile_key(p_wall jsonb, p_portrait boolean, p_fit text)
returns text language sql immutable as $$
  select format('%sx%s|%s|%s|%s', p_wall->>'cols', p_wall->>'rows', coalesce(nullif(p_wall->>'bezel', ''), 'none'),
                case when p_portrait then 'p' else 'l' end, coalesce(nullif(p_fit, ''), 'cover'));
$$;

-- Rewrite a screen's content so its big wall videos point at this TV's piece (or queue the cutting).
create or replace function public._wall_fill_tiles(p_content jsonb, p_wall jsonb)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  pid text; pl jsonb; s jsonb; out_slides jsonb; res jsonb := p_content;
  v_portrait boolean; v_key text; v_fit text; v_tile text;
  m record; j record;
begin
  if p_content is null or jsonb_typeof(p_content->'playlists') is distinct from 'object' then return p_content; end if;
  for pid, pl in select * from jsonb_each(p_content->'playlists') loop
    if jsonb_typeof(pl->'slides') is distinct from 'array' then continue; end if;
    v_portrait := coalesce(pl#>>'{settings,orientation}', 'landscape') = 'portrait';
    out_slides := '[]'::jsonb;
    for s in select * from jsonb_array_elements(pl->'slides') loop
      -- start from the original every time
      if s ? 'full_path' then s := jsonb_set(s, '{path}', s->'full_path'); end if;
      s := s - 'full_path' - 'tile';
      v_fit := coalesce(nullif(s->>'fit', ''), 'cover');
      if p_wall is not null and s->>'type' = 'video' and v_fit in ('cover', 'stretch')
         and coalesce(s->>'media_id', '') ~ '^[0-9a-f-]{36}$' then
        select id, path, width, height into m from public.media where id = (s->>'media_id')::uuid;
        if found and m.path = s->>'path' and greatest(coalesce(m.width, 0), coalesce(m.height, 0)) > 2016 then
          v_key := public._wall_tile_key(p_wall, v_portrait, v_fit);
          select * into j from public.wall_tile_jobs w where w.media_id = m.id and w.key = v_key;
          if not found then
            insert into public.wall_tile_jobs (media_id, key, cols, rows, bezel, portrait, fit)
            values (m.id, v_key, (p_wall->>'cols')::int, (p_wall->>'rows')::int,
                    coalesce(nullif(p_wall->>'bezel', ''), 'none'), v_portrait, v_fit)
            on conflict do nothing;
          elsif j.state = 'done' then
            v_tile := j.paths->>((p_wall->>'x') || ',' || (p_wall->>'y'));
            if v_tile is not null then
              s := s || jsonb_build_object('full_path', s->'path', 'path', v_tile, 'tile', jsonb_build_object('key', v_key));
            end if;
          end if;
        end if;
      end if;
      out_slides := out_slides || jsonb_build_array(s);
    end loop;
    res := jsonb_set(res, array['playlists', pid, 'slides'], out_slides);
  end loop;
  return res;
end;
$$;
revoke all on function public._wall_fill_tiles(jsonb, jsonb) from public, anon, authenticated;

create or replace function public._screens_wall_tiles()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $$
begin
  if new.content is not null and (new.wall is not null or new.content::text like '%"full_path"%') then
    new.content := public._wall_fill_tiles(new.content, new.wall);
  end if;
  return new;
end;
$$;
drop trigger if exists screens_wall_tiles on public.screens;
create trigger screens_wall_tiles before insert or update of content, wall on public.screens
  for each row execute function public._screens_wall_tiles();

-- Start the converter as soon as a piece job is queued.
create or replace function public._wall_tile_kick()
returns trigger language plpgsql security definer set search_path to 'public' as $$
begin
  if new.state = 'queued' then perform public._kick_converter(); end if;
  return null;
end;
$$;
drop trigger if exists wall_tile_kick on public.wall_tile_jobs;
create trigger wall_tile_kick after insert or update of state on public.wall_tile_jobs
  for each row execute function public._wall_tile_kick();

-- Tell the wall TVs that use a video to look again (the screens trigger fills in / clears the pieces).
create or replace function public._wall_touch_screens(p_media uuid)
returns void language sql security definer set search_path to 'public' as $$
  update public.screens
     set content = jsonb_set(content, '{version}', to_jsonb(extract(epoch from clock_timestamp())))
   where content is not null and content::text like '%' || p_media::text || '%'
     and (wall is not null or content::text like '%"full_path"%');
$$;
revoke all on function public._wall_touch_screens(uuid) from public, anon, authenticated;

-- A replaced video (e.g. converted) needs new pieces.
create or replace function public._media_wall_tiles_reset()
returns trigger language plpgsql security definer set search_path to 'public' as $$
begin
  delete from public.wall_tile_jobs where media_id = new.id;
  return null;
end;
$$;
drop trigger if exists media_wall_tiles_reset on public.media;
create trigger media_wall_tiles_reset after update of path on public.media
  for each row when (old.path is distinct from new.path) execute function public._media_wall_tiles_reset();

-- ---- worker side (service role only) -------------------------------------------------------------
create or replace function public.claim_wall_tile_jobs(p_limit int default 2)
returns table (media_id uuid, key text, cols int, rows int, bezel text, portrait boolean, fit text,
               path text, client_id uuid, width int, height int)
language plpgsql security definer set search_path to 'public' as $$
begin
  return query
  with c as (
    update public.wall_tile_jobs w set state = 'working', claimed_at = now()
     where (w.media_id, w.key) in (
       select x.media_id, x.key from public.wall_tile_jobs x
        where x.state = 'queued' or (x.state = 'working' and x.claimed_at < now() - interval '30 minutes')
        order by x.created_at limit p_limit for update skip locked)
    returning w.*)
  select c.media_id, c.key, c.cols, c.rows, c.bezel, c.portrait, c.fit, m.path, m.client_id, m.width, m.height
    from c join public.media m on m.id = c.media_id;
end;
$$;

create or replace function public.finish_wall_tiles(p_media uuid, p_key text, p_paths jsonb)
returns void language plpgsql security definer set search_path to 'public' as $$
begin
  update public.wall_tile_jobs set state = 'done', paths = p_paths, error = null where media_id = p_media and key = p_key;
  perform public._wall_touch_screens(p_media);
end;
$$;

create or replace function public.fail_wall_tiles(p_media uuid, p_key text, p_error text)
returns void language sql security definer set search_path to 'public' as $$
  update public.wall_tile_jobs set state = 'failed', error = left(p_error, 500) where media_id = p_media and key = p_key;
$$;

revoke all on function public.claim_wall_tile_jobs(int) from public, anon, authenticated;
revoke all on function public.finish_wall_tiles(uuid, text, jsonb) from public, anon, authenticated;
revoke all on function public.fail_wall_tiles(uuid, text, text) from public, anon, authenticated;
grant execute on function public.claim_wall_tile_jobs(int) to service_role;
grant execute on function public.finish_wall_tiles(uuid, text, jsonb) to service_role;
grant execute on function public.fail_wall_tiles(uuid, text, text) to service_role;
grant select on public.wall_tile_jobs to service_role;

-- Queue pieces for walls that already exist.
update public.screens set content = content where wall is not null and content is not null;
