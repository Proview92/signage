// Proview master: TV health. Problems found by the 5-minute health checks (migration 055) on every
// TV of every business, with a one-click Re-link for TVs that lost their login, plus the automatic
// re-links of the last 7 days.
import { h, rpc, toast, timeAgo } from '../core.js';

const KIND = {
  lost_login: { label: 'Showing a pairing code', cls: 'bad', help: 'The box lost its saved login and came back as a new TV. Its licence and playlists are safe.' },
  cant_play: { label: 'Can’t play a file', cls: 'bad', help: 'The TV couldn’t play this picture or video. Open it in the business’s Media and press Make TV-friendly.' },
  blank: { label: 'On but showing nothing', cls: 'warn', help: 'Online and awake, but nothing to play. Check a playlist is published and scheduled for now.' },
  old_app: { label: 'App update waiting', cls: 'plain', help: 'A newer TV app is available. Press Update TVs, then OK on the TV.' },
  relinked: { label: 'Re-linked automatically', cls: 'ok', help: 'The box lost its login and was put back on its TV by itself. If one TV keeps appearing here, check the box for a cleaner app or scheduled restart.' },
};

export async function tvHealthCard(rerender) {
  let rows;
  try { rows = await rpc('list_tv_issues'); } catch { return h('div', { class: 'notice' }, 'TV health needs the latest database update (migration 055).'); }
  const urgent = rows.filter((r) => r.kind === 'lost_login' || r.kind === 'blank' || r.kind === 'cant_play');
  const head = h('div', { class: 'card-head' },
    h('div', {}, h('h2', {}, 'TV health'),
      h('div', { class: 'tiny' }, 'Checked every 5 minutes on every TV. A licensed TV that loses its login is re-linked automatically; anything else is listed here and under 🔔.')),
    h('span', { class: 'badge ' + (urgent.length ? 'bad' : 'ok') }, urgent.length ? `${urgent.length} need attention` : 'All OK'));
  if (!rows.length) return h('div', { class: 'card' }, head, h('div', { class: 'pad muted small' }, 'No problems found on any TV.'));

  const item = (r) => {
    const k = KIND[r.kind] || { label: r.kind, cls: 'plain', help: '' };
    const d = r.detail || {};
    let action = null;
    if (r.kind === 'lost_login' && d.new_screen_id) {
      action = h('button', { class: 'btn sm primary', onclick: async (e) => {
        e.target.disabled = true;
        try { await rpc('relink_screen', { p_screen: r.screen_id, p_new: d.new_screen_id }); toast(`${r.tv} re-linked: it will start playing in a moment`); rerender(); }
        catch (err) { e.target.disabled = false; toast(err.message || 'Could not re-link', true); }
      } }, 'Re-link');
    }
    const extra = r.kind === 'lost_login'
      ? `Code on screen: ${d.code || '?'}` + (d.candidates > 1 ? ' · several TVs share this box’s ID: check the code on the TV first' : '')
      : r.kind === 'relinked' ? `Code it showed: ${d.code || '?'}`
      : r.kind === 'cant_play' ? `${d.name || 'A file'}: ${d.why === 'frozen' ? 'froze on the first frame' : /^error/.test(d.why || '') ? 'playback error' : 'would not load'}`
      : r.kind === 'old_app' ? `Has ${r.app || '?'}, latest ${d.latest || '?'}` : (r.app || '');
    return h('div', { class: 'row', style: { padding: '10px 16px', borderTop: '1px solid var(--line)', alignItems: 'center', gap: '12px', flexWrap: 'wrap' } },
      h('div', { style: { flex: '1 1 260px', minWidth: 0 } },
        h('div', {}, h('b', {}, r.tv), h('span', { class: 'muted small' }, ' · ' + (r.business || ''))),
        h('div', { class: 'small' }, h('span', { class: 'badge ' + k.cls }, k.label), ' ', h('span', { class: 'muted' }, timeAgo(r.opened_at))),
        h('div', { class: 'tiny muted' }, [extra, k.help].filter(Boolean).join(' · '))),
      action);
  };
  return h('div', { class: 'card' }, head, ...rows.map(item));
}

// Platform settings → Video converter: the GitHub token that starts the server converter straight away
// (migration 057), and what it has done.
export async function converterCard(rerender) {
  let st;
  try { st = await rpc('get_converter_status'); } catch { return h('div', { class: 'notice' }, 'The video converter needs the latest database update (migration 057).'); }
  const input = h('input', { type: 'password', placeholder: st.has_token ? 'Saved · paste a new token to replace it' : 'github_pat_…', autocomplete: 'off' });
  const save = async (val) => { await rpc('set_converter_token', { p_token: val }); toast(val ? 'Token saved: uploads now start the converter straight away' : 'Token removed'); rerender(); };
  return h('div', { class: 'card' },
    h('div', { class: 'card-head' },
      h('div', {}, h('h2', {}, 'Video converter'),
        h('div', { class: 'tiny' }, 'Every uploaded video is checked on our server (GitHub) and converted to H.264 if TVs would struggle with it. TVs switch to the new file by themselves.')),
      h('span', { class: 'badge ' + (st.has_token ? 'ok' : 'warn') }, st.has_token ? 'Instant' : 'Every 5 min')),
    h('div', { class: 'pad', style: { display: 'grid', gap: '10px' } },
      h('div', { class: 'small' }, `${st.waiting} waiting · ${st.converted_7d} converted and ${st.failed_7d} failed in the last 7 days` + (st.last_done ? ` · last check ${timeAgo(st.last_done)}` : '')),
      h('div', { class: 'tiny muted' }, 'GitHub token (so uploads start the converter at once, about 1–2 minutes): GitHub → Settings → Developer settings → Fine-grained tokens → Generate. Repository: Proview92/signage only. Permission: Actions → Read and write. Without it the converter still runs every 5 minutes.'),
      h('div', { class: 'row', style: { gap: '8px' } }, input,
        h('button', { class: 'btn primary', onclick: async () => { if (!input.value.trim()) return toast('Paste the token first', true); await save(input.value.trim()); } }, 'Save'),
        st.has_token ? h('button', { class: 'btn', onclick: () => save('') }, 'Remove') : null)));
}
