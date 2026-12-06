-- 057: video conversion queue for the server converter (GitHub Actions, .github/workflows/convert-videos.yml).
-- Every uploaded video is queued; the worker checks it with ffprobe and, if it's H.265 / another format
-- TVs struggle with, too big or too high a bitrate, converts it to H.264 with ffmpeg, then swaps the file
-- in everywhere (media row, playlists, and what TVs already have) so TVs update straight away.
--
--   media.convert_state  null (not checked) | 'queued' | 'converting' | 'ok' | 'converted' | 'failed'
--   media.convert_error  why it failed
--   media.convert_at     when the state last changed (a stuck 'converting' is retried after 30 min)

alter table public.media add column if not exists convert_state text;
alter table public.media add column if not exists convert_error text;
alter table public.media add column if not exists convert_at timestamptz;
create index if not exists media_convert_queue on public.media (convert_at) where convert_state in ('queued', 'converting');

-- New videos are queued automatically.
create or replace function public._media_queue_video()
returns trigger
language plpgsql
set search_path to 'public'
as $$
begin
  if new.kind = 'video' and new.convert_state is null then
    new.convert_state := 'queued';
    new.convert_at := now();
  end if;
  return new;
end;
$$;
drop trigger if exists media_queue_video on public.media;
create trigger media_queue_video before insert on public.media
  for each row execute function public._media_queue_video();

-- "Make TV-friendly" in the dashboard: queue one video again (members of its business, or Proview).
create or replace function public.request_convert(p_media uuid)
returns void
language plpgsql
security definer
set search_path to 'public'
as $$
declare c uuid;
begin
  select client_id into c from public.media where id = p_media and kind = 'video';
  if c is null or not (public.is_member(c) or public.is_admin()) then raise exception 'Video not found'; end if;
  update public.media set convert_state = 'queued', convert_error = null, convert_at = now()
   where id = p_media and coalesce(convert_state, '') <> 'converting';
end;
$$;
grant execute on function public.request_convert(uuid) to authenticated;

-- ---- worker side (service role only) -------------------------------------------------------------

-- Take up to p_limit videos to work on (oldest first; stuck jobs after 30 minutes).
create or replace function public.claim_convert_jobs(p_limit int default 3)
returns setof public.media
language plpgsql
security definer
set search_path to 'public'
as $$
begin
  return query
  update public.media m set convert_state = 'converting', convert_at = now()
   where m.id in (
     select id from public.media
      where kind = 'video'
        and (convert_state = 'queued' or (convert_state = 'converting' and convert_at < now() - interval '30 minutes'))
      order by convert_at nulls first
      limit p_limit
      for update skip locked)
  returning m.*;
end;
$$;

-- The video was fine as it was: record what it is.
create or replace function public.finish_convert_ok(p_media uuid, p_codec text, p_width int, p_height int, p_duration numeric)
returns void
language sql
security definer
set search_path to 'public'
as $$
  update public.media
     set convert_state = 'ok', convert_error = null, convert_at = now(), codec = coalesce(p_codec, codec),
         width = coalesce(p_width, width), height = coalesce(p_height, height),
         duration_s = coalesce(p_duration, duration_s)
   where id = p_media;
$$;

create or replace function public.finish_convert_failed(p_media uuid, p_error text)
returns void
language sql
security definer
set search_path to 'public'
as $$
  update public.media set convert_state = 'failed', convert_error = left(p_error, 500), convert_at = now() where id = p_media;
$$;

-- Converted: point the media row, every playlist slide and every TV's published content at the new
-- file. Only the file is swapped (unpublished playlist edits are not sent). Returns the old path.
create or replace function public.apply_converted_media(p_media uuid, p_path text, p_size bigint,
                                                       p_width int, p_height int, p_duration numeric)
returns text
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  m public.media;
begin
  select * into m from public.media where id = p_media for update;
  if m.id is null then raise exception 'media not found'; end if;
  update public.media
     set path = p_path, mime = 'video/mp4', size_bytes = p_size, codec = 'h264',
         width = coalesce(p_width, width), height = coalesce(p_height, height), duration_s = coalesce(p_duration, duration_s),
         convert_state = 'converted', convert_error = null, convert_at = now()
   where id = p_media;
  update public.playlists
     set slides = replace(slides::text, m.path, p_path)::jsonb
   where client_id = m.client_id and slides::text like '%' || m.path || '%';
  update public.screens
     set content = jsonb_set(replace(content::text, m.path, p_path)::jsonb, '{version}', to_jsonb(extract(epoch from clock_timestamp()))),
         published_at = now()
   where client_id = m.client_id and content::text like '%' || m.path || '%';
  return m.path;
end;
$$;

revoke all on function public.claim_convert_jobs(int) from public, anon, authenticated;
revoke all on function public.finish_convert_ok(uuid, text, int, int, numeric) from public, anon, authenticated;
revoke all on function public.finish_convert_failed(uuid, text) from public, anon, authenticated;
revoke all on function public.apply_converted_media(uuid, text, bigint, int, int, numeric) from public, anon, authenticated;
grant execute on function public.claim_convert_jobs(int) to service_role;
grant execute on function public.finish_convert_ok(uuid, text, int, int, numeric) to service_role;
grant execute on function public.finish_convert_failed(uuid, text) to service_role;
grant execute on function public.apply_converted_media(uuid, text, bigint, int, int, numeric) to service_role;

-- ---- start the converter straight away -----------------------------------------------------------
-- A GitHub token (fine-grained, only Proview92/signage, "Actions: read and write") saved by the master in
-- Platform settings → Video converter lets the database start the GitHub job the moment a video is
-- queued, instead of waiting for its 5-minute timer. Kept in Vault as 'github_convert_token'.
create or replace function public._kick_converter()
returns void
language plpgsql
security definer
set search_path to 'public', 'extensions'
as $$
declare k text := public._secret('github_convert_token');
begin
  if k is null then return; end if;
  perform net.http_post(
    url := 'https://api.github.com/repos/Proview92/signage/actions/workflows/convert-videos.yml/dispatches',
    body := jsonb_build_object('ref', 'main'),
    headers := jsonb_build_object('Authorization', 'Bearer ' || k, 'Accept', 'application/vnd.github+json',
                                  'X-GitHub-Api-Version', '2022-11-28', 'User-Agent', 'proview-signage', 'Content-Type', 'application/json'));
exception when others then null;   -- never block an upload because GitHub couldn't be reached
end;
$$;
revoke all on function public._kick_converter() from public, anon, authenticated;

create or replace function public._media_kick_converter()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $$
begin
  if new.kind = 'video' and new.convert_state = 'queued' then perform public._kick_converter(); end if;
  return null;
end;
$$;
drop trigger if exists media_kick_converter on public.media;
create trigger media_kick_converter after insert or update of convert_state on public.media
  for each row when (new.convert_state = 'queued') execute function public._media_kick_converter();

-- Platform settings → Video converter (master only)
create or replace function public.get_converter_status()
returns jsonb
language plpgsql
stable
security definer
set search_path to 'public'
as $$
begin
  if not public.is_admin() then raise exception 'Only Proview can see this.'; end if;
  return jsonb_build_object(
    'has_token', public._secret('github_convert_token') is not null,
    'waiting', (select count(*) from public.media where convert_state in ('queued', 'converting')),
    'converted_7d', (select count(*) from public.media where convert_state = 'converted' and convert_at > now() - interval '7 days'),
    'failed_7d', (select count(*) from public.media where convert_state = 'failed' and convert_at > now() - interval '7 days'),
    'last_done', (select max(convert_at) from public.media where convert_state in ('ok', 'converted')));
end;
$$;
grant execute on function public.get_converter_status() to authenticated;

create or replace function public.set_converter_token(p_token text)
returns void
language plpgsql
security definer
set search_path to 'public'
as $$
begin
  if not public.is_admin() then raise exception 'Only Proview can change this.'; end if;
  perform public._set_secret('github_convert_token', nullif(trim(p_token), ''));
end;
$$;
grant execute on function public.set_converter_token(text) to authenticated;
