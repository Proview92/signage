-- 058: sleep hours are UK time, whatever time zone a TV box is set to. The player (web/js/sleep.js
-- SLEEP_TZ) and the dashboard now use Europe/London; offline alerts stay quiet during sleep hours
-- on the same clock. (p_tz is kept so existing callers keep working, but is ignored.)
create or replace function public.screen_sleep_quiet(p_sleep jsonb, p_override jsonb, p_tz text, p_grace int default 20)
returns boolean
language plpgsql
stable
as $$
declare
  loc timestamp;
  u timestamptz;
begin
  begin u := (p_override->>'until')::timestamptz; exception when others then u := null; end;
  if u is not null and p_override->>'state' in ('sleep', 'wake') and u > now() - make_interval(mins => p_grace) then
    if p_override->>'state' = 'sleep' then return true; end if;
    if u > now() then return false; end if;
  end if;
  loc := now() at time zone 'Europe/London';
  return public.sleep_window_at(p_sleep, loc) or public.sleep_window_at(p_sleep, loc - make_interval(mins => p_grace));
end
$$;
