// Will this video play smoothly on these TVs? And if not, make it TV-friendly: 1080p H.264 with a
// bitrate cap, swapped into every playlist that uses it, and sent to their TVs.
import { sb, state, h, q, toast, modal, mediaUrls, confirmBox, publishOrRequest, BUCKET } from './core.js';
import { videoCodec, toH264 } from './transcode.js';
import { uploadFile } from './pages/media.js';

export const mbps = (m) => (m?.size_bytes && Number(m.duration_s) > 0 ? (m.size_bytes * 8) / Number(m.duration_s) / 1e6 : 0);
const longEdge = (m) => Math.max(m?.width || 0, m?.height || 0);

/** Why a video may not play well on ordinary TV boxes ([] = fine). */
export function heavyReasons(m) {
  if (!m || m.kind !== 'video') return [];
  const r = [];
  if (m.codec === 'hevc') r.push('H.265 format');
  if (longEdge(m) > 2100) r.push('4K');
  const b = mbps(m);
  if (b > 15) r.push(`${Math.round(b)} Mbps`);
  return r;
}

const tvRes = (s) => { const x = String(s?.device_info?.resolution || '').match(/(\d+)\D+(\d+)/); return x ? Math.max(+x[1], +x[2]) : 0; };
/** Older / low-power boxes (e.g. RK3288 on Android 7). */
export function weakTv(s) {
  const d = s?.device_info || {};
  const android = Number((String(d.ua || '').match(/Android (\d+)/) || [])[1] || 0);
  return /rk3288|rk322[89]|rk3518|rk3528|h313|h616|h618|s905w\b|s905x\b|s905x2/i.test(d.model || '') || (android > 0 && android <= 7);
}
export const tv4k = (s) => tvRes(s) >= 3000 && !weakTv(s);

/** Is this video a risk on this TV? H.265 anywhere; 4K or very high bitrate on anything but a capable 4K TV. */
export function riskOn(m, s) {
  const r = heavyReasons(m);
  if (!r.length) return false;
  if (m.codec === 'hevc') return true;
  return !tv4k(s);
}

/** Short status for the media library tile. */
export function convertBadge(m) {
  if (m?.kind !== 'video') return null;
  if (m.convert_state === 'queued' || m.convert_state === 'converting') return '⏳ optimising for TVs';
  if (m.convert_state === 'failed') return '⚠ couldn’t optimise';
  if (heavyReasons(m).length && !m.convert_state) return '⚠ heavy for some TVs';
  return null;
}

/** Ask the server converter (migration 057) to check / convert this video again. */
export async function queueConvert(m, { quiet = false } = {}) {
  await q(sb.rpc('request_convert', { p_media: m.id }));
  m.convert_state = 'queued';
  if (!quiet) toast(`${m.name}: sent to our server to optimise for TVs. It usually takes 5–10 minutes, and TVs switch to the new version by themselves.`);
}

/**
 * Before publishing: warn about videos that may not play on the chosen TVs.
 * slides: the playlist's slides; screens: target TVs (with device_info).
 * Resolves true to go ahead (published as is, or after fixing), false to cancel.
 */
export async function checkBeforePublish(slides, screens) {
  const ids = [...new Set((slides || []).filter((x) => x.type === 'video' && x.media_id).map((x) => x.media_id))];
  if (!ids.length || !screens?.length) return true;
  const { data: media } = await sb.from('media').select('*').in('id', ids);
  const rows = [];
  for (const m of media || []) {
    if (m.convert_state === 'converted' || m.convert_state === 'queued' || m.convert_state === 'converting') continue;
    const tvs = screens.filter((s) => riskOn(m, s));
    if (tvs.length) rows.push({ m, tvs });
  }
  if (!rows.length) return true;
  return new Promise((resolve) => {
    let done = false;
    const end = (v) => { if (!done) { done = true; resolve(v); } };
    modal({
      title: 'Some videos may not play on these TVs',
      body: [
        h('p', { class: 'muted small', style: { margin: 0 } }, 'These videos are heavier than some of the chosen TVs can play smoothly. They may stutter, freeze or show a blank screen.'),
        h('div', { class: 'list card', style: { maxHeight: '36vh', overflow: 'auto' } }, rows.map(({ m, tvs }) => h('div', { class: 'list-row' },
          h('div', { class: 'grow' }, h('div', { style: { fontWeight: 600 } }, m.name),
            h('div', { class: 'tiny' }, heavyReasons(m).join(' · ') + ' → ' + tvs.map((s) => s.name + (weakTv(s) ? ' (older box)' : '')).join(', ')))))),
        h('p', { class: 'tiny muted', style: { margin: 0 } }, '“Fix and publish” publishes now and sends these videos to our server to convert for TVs. Within about 10 minutes the TVs switch to the fixed versions by themselves.'),
      ],
      onClose: () => end(false),
      actions: [
        { label: 'Cancel', onClick: () => end(false) },
        { label: 'Publish anyway', onClick: () => end(true) },
        { label: 'Fix and publish', class: 'primary', onClick: async () => {
          for (const { m } of rows) {
            try { if (m.convert_state !== 'queued' && m.convert_state !== 'converting') await queueConvert(m, { quiet: true }); }
            catch (e) { toast(`${m.name}: could not send it for converting (${e.message || e}).`, true); }
          }
          toast(`${rows.length} video${rows.length === 1 ? '' : 's'} sent to our server to convert: TVs switch to them within about 10 minutes.`);
          end(true);
        } },
      ],
    });
  });
}

/**
 * Convert one media video to 1080p H.264 (if it needs it), swap it into every playlist of this business
 * that uses it, and (publish: true) send those playlists to their TVs. Returns the updated media row,
 * or null when nothing was done.
 */
export async function makeTvFriendly(m, { ask = true, publish = true, onProgress } = {}) {
  const url = (await mediaUrls([m.path]))[m.path];
  const blob = await (await fetch(url)).blob();
  const codec = await videoCodec(blob);
  const needs = codec === 'hevc' || longEdge(m) > 2100 || mbps(m) > 15;
  if (!needs) {
    if (!m.codec && codec) await sb.from('media').update({ codec }).eq('id', m.id);
    toast(`${m.name} is already TV-friendly: it plays on every TV.`);
    return null;
  }
  const { data: playlists } = await sb.from('playlists').select('id,name,slides').eq('client_id', m.client_id || state.clientId);
  const used = (playlists || []).filter((p) => (p.slides || []).some((s) => s.media_id === m.id || s.path === m.path));
  if (ask) {
    const why = [codec === 'hevc' ? 'H.265 format' : null, longEdge(m) > 2100 ? '4K' : null, mbps(m) > 15 ? `${Math.round(mbps(m))} Mbps` : null].filter(Boolean).join(', ');
    const ok = await confirmBox('Make this video TV-friendly?',
      `It’s ${why}, which many TV boxes can’t play smoothly. It will be converted to 1080p H.264 here in your browser (about a minute for a short video: keep this page open)${used.length ? `, then updated in ${used.length} playlist(s)${publish ? ' and sent to their TVs' : ''}` : ''}.`, 'Convert', false);
    if (!ok) return null;
  }
  let shown = -1;
  const file = await toH264(blob, { maxEdge: 1920, name: m.name }, (x, step) => {
    onProgress?.(x, step);
    const pct = Math.floor(x * 10) * 10;
    if (step === 'Converting' && pct !== shown) { shown = pct; toast(`Converting ${m.name}: ${pct}%`); }
    if (step !== 'Converting' && shown === -1) { shown = -2; toast('Preparing the converter (first time only)…'); }
  });
  // New size: the converter shrinks the long side to at most 1920 (same sum as transcode.js's scale filter;
  // reading it back from the file isn't reliable in every browser).
  const dims = {};
  if (m.width && m.height) {
    const k = Math.min(1, 1920 / Math.max(m.width, m.height));
    const even = (x) => Math.max(2, Math.round(x / 2) * 2);
    dims.width = m.width >= m.height ? Math.round(m.width * k) : even(m.width * k);
    dims.height = m.width >= m.height ? even(m.height * k) : Math.round(m.height * k);
  }
  const path = `${m.client_id || state.clientId}/${crypto.randomUUID()}.mp4`;
  await uploadFile(file, path, () => {});
  const old = m.path;
  const upd = { path, mime: 'video/mp4', size_bytes: file.size, codec: 'h264', ...dims };
  await q(sb.from('media').update(upd).eq('id', m.id));
  Object.assign(m, upd);
  let sent = 0, pending = 0;
  for (const pl of used) {
    const slides = (pl.slides || []).map((x) => (x.media_id === m.id || x.path === old ? { ...x, path } : x));
    await q(sb.from('playlists').update({ slides }).eq('id', pl.id));
    pl.slides = slides;
    if (publish) { try { const r = await publishOrRequest('playlist', pl.id, pl.name); if (r.pending) pending++; else sent++; } catch {} }
  }
  await sb.storage.from(BUCKET).remove([old]).catch(() => {});
  toast(`${m.name} is now 1080p H.264` + (sent ? ` and was sent to the TVs of ${sent} playlist(s)` : '') + (pending ? ` · ${pending} waiting for approval` : ''));
  return m;
}
