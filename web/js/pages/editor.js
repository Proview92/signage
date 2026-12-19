import { publishOrRequest } from '../core.js';
import { sb, state, h, icon, q, rpc, toast, modal, field, select, confirmBox, mediaUrl, fmtDuration, errMsg, canEditContent } from '../core.js';
import { loadSites, contentSitesPicker } from './sites-ui.js';
import { layoutWithTicker, ITEM_TYPES, newItem, areaPixels, createStage, paintTicker } from '../renderer.js';
import { SlidePlayer, LayoutPlayer, LAYOUTS, layoutLabel, normLayout, zoneCount, zonePlaylistIds, renderStill, newSlide, TRANSITIONS, EFFECTS, TEXT_ANIMS, TEXT_POSITIONS, BACKGROUNDS, DAY_NAMES } from '../renderer.js';
import { pickMedia } from './media.js';
import { playlistLength } from './playlists.js';
import { WIDGET_TYPES, widgetDefaults, isWidget } from '../widgets.js';
import { widgetFields, layoutPanel, layoutDiagram } from './widget-editor.js';
import { showOnTvsDialog } from './show-on-tvs.js';

export async function editorPage({ main, params: [id], go }) {
  const pl = await q(sb.from('playlists').select('*').eq('id', id).single());
  pl.settings = pl.settings || {};
  const allPlaylists = await q(sb.from('playlists').select('id,name,slides,settings').eq('client_id', state.clientId));
  const sites = await loadSites(state.clientId).catch(() => []);
  // Shared with other sites and this person is limited to some sites: they can look, not change it.
  const editable = canEditContent(pl);
  const lookup = (pid) => (pid === pl.id ? pl : allPlaylists.find((x) => x.id === pid)) || null;
  let sel = pl.slides.length ? 0 : -1;
  let selItem = null;   // id of the widget box being edited on the current slide
  // Step-by-step editor: 1 Screen & layout · 2 Add content · 3 Timing & schedule · 4 Choose TVs & publish
  const STEP_KEY = 'signage.editorStep.' + id;
  let step = Number(sessionStorage.getItem(STEP_KEY)) || 2;
  // Split-screen: which area of the layout we're editing (slides carry .zone = area index)
  let area = 0;
  const areaCount = () => zoneCount(normLayout(pl.settings).layout);
  const inArea = (s) => areaCount() < 2 || (s.zone || 0) === area;
  const areaIdx = () => pl.slides.map((s, i) => (inArea(s) ? i : -1)).filter((i) => i >= 0);
  const insertAt = () => (sel >= 0 && inArea(pl.slides[sel]) ? sel + 1 : (areaIdx().at(-1) ?? pl.slides.length - 1) + 1);
  const zoneProp = () => (areaCount() > 1 && area > 0 ? { zone: area } : {});
  // In a split layout, pictures and videos are fitted inside their area instead of being cut off.
  const areaFit = () => (areaCount() > 1 ? 'stretch' : 'cover');
  delete pl.settings.auto_publish;   // option removed: TVs update when you press Update TVs / Publish
  let saveTimer = null, saving = false, dirty = false, player = null, previewTimer = null;

  // ------------------------------------------------ saving
  const status = h('span', { class: 'tiny' }, editable ? 'All changes saved' : 'View only · shared with other locations');
  let warnedViewOnly = false;
  let savingP = null;
  const save = async () => {
    clearTimeout(saveTimer);
    while (savingP) await savingP.catch(() => {});   // let a save in progress finish first
    if (!dirty) return;
    if (!editable) {   // view only: don't keep trying (the database would refuse anyway)
      dirty = false; status.textContent = 'View only · changes not saved';
      if (!warnedViewOnly) { warnedViewOnly = true; toast('This playlist is shared with other locations, so only an owner or admin can change it. Duplicate it to make your own copy.', true); }
      return;
    }
    let done; savingP = new Promise((r) => (done = r));
    saving = true; dirty = false; status.textContent = 'Saving…';
    try {
      const rows = await q(sb.from('playlists').update({ name: pl.name, slides: pl.slides, settings: pl.settings }).eq('id', id).select('id'));
      if (!rows?.length) throw new Error('You can’t change this playlist. Ask your owner or admin.');
      status.textContent = 'All changes saved';
    } catch (e) { dirty = true; status.textContent = 'Not saved'; toast(errMsg(e), true); }
    saving = false; savingP = null; done();
    if (dirty) schedule();
  };
  const schedule = () => { syncLinked(); dirty = true; status.textContent = 'Unsaved changes…'; clearTimeout(saveTimer); saveTimer = setTimeout(save, 700); };
  const beforeUnload = (e) => { if (dirty) { save(); e.preventDefault(); e.returnValue = ''; } };
  window.addEventListener('beforeunload', beforeUnload);

  // ------------------------------------------------ actions
  async function addMedia() {
    const picked = await pickMedia({ multiple: true });
    if (!picked?.length) return;
    const slides = picked.map((m) => newSlide({
      type: m.kind, media_id: m.id, path: m.path, name: m.name,
      duration: m.kind === 'video' ? 0 : 8, video_duration: m.duration_s ? Number(m.duration_s) : undefined,
      effect: 'none', fit: areaFit(m.kind), text: { ...newSlide().text, title: '', subtitle: '' }, ...zoneProp(),
    }));
    const at = insertAt();
    pl.slides.splice(at, 0, ...slides);
    sel = at; schedule(); paint();
  }
  function addText() {
    const s = newSlide({ type: 'text', bg: 'linear-gradient(135deg,#1e3a8a,#7c3aed)', text: { title: 'Your headline', subtitle: 'Add a line of detail here', position: 'center', color: '#ffffff', size: 'l', box: false, anim: 'fade-up' }, ...zoneProp() });
    const at = insertAt();
    pl.slides.splice(at, 0, s);
    sel = at; schedule(); paint();
  }
  // A slide shows the text-overlay settings only once an overlay has been added (text slides always).
  const hasOverlay = (x) => x.type === 'text' || !!(x.text && (x.text.on || x.text.title || x.text.subtitle));
  function addWidget() {
    const cur = pl.slides[sel];
    // Widgets go on top of the selected slide (drag to place), or become a full-screen slide of their own.
    let where = cur ? 'on' : 'slide';
    let type = cur ? 'text' : 'clock';
    const desc = { text: 'Headline and a line of text', clock: 'Time and date', weather: 'Current weather + forecast (needs internet)', qr: 'Scan-to-open link',
      menu: 'Items with prices, in columns', web: 'Show a live web page', youtube: 'Play a YouTube video (needs internet)' };
    const list = h('div', { class: 'stack', style: { gap: '8px' } });
    const paintList = () => {
      const types = where === 'on' ? ITEM_TYPES : WIDGET_TYPES;
      if (!types[type]) type = Object.keys(types)[0];
      list.replaceChildren(...Object.entries(types).map(([k, l]) =>
        h('label', { class: 'row', style: { fontWeight: 600, gap: '10px' } }, h('input', { type: 'radio', name: 'wt', value: k, checked: k === type, onchange: () => (type = k) }), l,
          h('span', { class: 'tiny', style: { fontWeight: 400 } }, desc[k] || ''))));
    };
    paintList();
    modal({ title: 'Add a widget', body: [
      cur ? h('div', { class: 'seg', style: { marginBottom: '6px' } },
        ...[['on', 'On this slide (drag to place)'], ['slide', 'As a full-screen slide']].map(([v, l]) =>
          h('button', { type: 'button', class: where === v ? 'on' : '', onclick: (e) => { where = v; [...e.currentTarget.parentNode.children].forEach((b) => b.classList.toggle('on', b === e.currentTarget)); paintList(); } }, l))) : null,
      list],
    actions: [{ label: 'Cancel' }, { label: 'Add', class: 'primary', onClick: () => {
      if (where === 'on' && cur) {
        const it = newItem(type, widgetDefaults);
        (cur.items || (cur.items = [])).push(it);
        selItem = it.id;
        schedule(); paint();
        setTimeout(() => inspEl.querySelector('.items-section')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 60);
        toast('Drag the box on the preview to move it. Drag its corner to resize.');
        return;
      }
      const d = widgetDefaults(type);
      const s = newSlide({ type, transition: 'none', effect: 'none', duration: d.duration || 10, ...d,
        text: { ...newSlide().text, title: '', subtitle: '', ...(d.text || {}) }, ...zoneProp() });
      const at = insertAt();
      pl.slides.splice(at, 0, s); sel = at; schedule(); paint();
    } }] });
  }
  async function deleteSlide(i) {
    if (!(await confirmBox('Delete slide?', 'This removes the slide from the playlist (the file stays in your media library).'))) return;
    pl.slides.splice(i, 1);
    if (sel >= pl.slides.length) sel = pl.slides.length - 1;
    else if (i < sel) sel--;
    schedule(); paint();
  }
  function move(from, to) {
    if (to < 0 || to >= pl.slides.length || from === to) return;
    const [s] = pl.slides.splice(from, 1);
    pl.slides.splice(to, 0, s);
    sel = to; schedule(); paint();
  }
  let autoTimer = null;
  function autoPublish() {
    clearTimeout(autoTimer);
    autoTimer = setTimeout(async () => {
      try {
        const r = await publishOrRequest('playlist', id, pl.name);
        status.textContent = r.pending ? 'Saved · waiting for approval' : r.published ? `Saved · live on ${r.published} TV${r.published === 1 ? '' : 's'}` : 'Saved · not on any TV yet (use Publish)';
      } catch (e) { status.textContent = 'Saved · TVs not updated'; }
    }, 4000);
  }

  // ------------------------------------------------ preview
  const previewBox = h('div', { class: 'preview-box' });
  // The shape of the area a slide plays in (split layouts), sized like the TV lays it out (short side = 1080).
  function areaShape(s) {
    if (!s || areaCount() < 2) return null;
    const portrait = pl.settings.orientation === 'portrait';
    const { layout, ticker } = normLayout(pl.settings);
    const plan = layoutWithTicker(layout, portrait ? 1080 : 1920, portrait ? 1920 : 1080, ticker && pl.settings.ticker?.text ? pl.settings.ticker : null, pl.settings.layout_split);
    const r = plan.zones[s.zone || 0] || plan.zones[0];
    const k = 1080 / Math.max(1, Math.min(r[2], r[3]));
    return { w: Math.round(r[2] * k), h: Math.round(r[3] * k) };
  }
  // The whole TV screen: the selected slide plays in its own area (outlined); the other areas show
  // their first slide, slightly dimmed; tickers sit where they will on the TV.
  let comp = null;
  function refreshPreview(withTransition = false) {
    clearTimeout(previewTimer);
    previewTimer = setTimeout(() => {
      const portrait = pl.settings.orientation === 'portrait';
      const { layout, ticker } = normLayout(pl.settings);
      const t = ticker && pl.settings.ticker?.text ? pl.settings.ticker : null;
      const W = portrait ? 1080 : 1920, H = portrait ? 1920 : 1080;
      const plan = layoutWithTicker(layout, W, H, t, pl.settings.layout_split);
      const multi = plan.zones.length > 1;
      const s = pl.slides[sel];
      const z = multi ? (s ? (s.zone || 0) : area) : 0;
      previewBox.className = 'preview-box' + (portrait ? ' portrait' : '');
      Object.assign(previewBox.style, { aspectRatio: '', width: '', height: '' });
      player?.stop(); player?.host?.destroy(); comp?.destroy(); player = null;
      previewBox.replaceChildren();
      comp = createStage(previewBox, portrait ? 'portrait' : 'landscape');
      plan.zones.forEach(([x, y, w, hh], i) => {
        const k = 1080 / Math.max(1, Math.min(w, hh));
        const size = { w: Math.round(w * k), h: Math.round(hh * k) };
        const zEl = h('div', { class: 'pv-zone' + (i === z ? ' zone-sel' : ''), style: { position: 'absolute', left: x + 'px', top: y + 'px', width: w + 'px', height: hh + 'px', overflow: 'hidden', background: '#000' } });
        if (multi && i !== z && step !== 1 && step !== 4) { zEl.style.cursor = 'pointer'; zEl.title = `Select area ${i + 1}`; zEl.addEventListener('click', () => selectArea(i)); }
        comp.stage.appendChild(zEl);
        if (i === z) {
          player = new SlidePlayer(zEl, { resolveUrl: (x2) => mediaUrl(x2.path), mutedOverride: true, size });
          if (!s) return;
          const prev = pl.slides[sel - 1] || pl.slides[pl.slides.length - 1];
          const one = { ...s, schedule: null };
          if (withTransition && prev && prev !== s && (prev.zone || 0) === (s.zone || 0)) player.load({ slides: [{ ...prev, duration: 1.2, schedule: null, id: 'prev-' + prev.id }, one], settings: pl.settings });
          else player.load({ slides: [one], settings: pl.settings });
          player.start();
        } else {
          const first = pl.slides.find((x2) => (x2.zone || 0) === i);
          if (first) (first.path ? mediaUrl(first.path).catch(() => null) : Promise.resolve(null)).then((url) => { if (zEl.isConnected) { renderStill(zEl, first, url, 'landscape', size); zEl.appendChild(h('div', { class: 'pv-dim' })); } });
          else zEl.appendChild(h('div', { class: 'pv-empty' }, `Area ${i + 1}`));
        }
      });
      if (multi) { const [x, y, w, hh] = plan.zones[z]; comp.stage.appendChild(h('div', { class: 'pv-outline', style: { left: x + 'px', top: y + 'px', width: w + 'px', height: hh + 'px' } })); }
      plan.tickers.forEach((tk) => {
        const [x, y, w, hh] = tk.rect;
        const el = h('div', { style: { position: 'absolute', left: x + 'px', top: y + 'px', width: w + 'px', height: hh + 'px', overflow: 'hidden', zIndex: 3 } });
        comp.stage.appendChild(el);
        paintTicker(el, tk.edge === 'bottom' && plan.tickers.length > 1 && t.text2?.trim() ? { ...t, text: t.text2 } : t);
      });
      setTimeout(paintEditLayer, 80);
    }, 250);
  }

  function previewAll() {
    const box = h('div', { class: 'preview-box' + (pl.settings.orientation === 'portrait' ? ' portrait' : '') });
    const counter = h('span', { class: 'tiny' });
    const p = new LayoutPlayer(box, { resolveUrl: (s) => mediaUrl(s.path), lookup, onChange: ({ index, total }) => (counter.textContent = index >= 0 ? `Slide ${index + 1} of ${total}` : 'No slides are scheduled for right now') });
    p.load({ slides: pl.slides, settings: pl.settings });
    modal({ title: `Preview: ${pl.name}`, wide: true, body: [box, h('div', { class: 'row between' }, counter,
      h('div', { class: 'row' }, h('button', { class: 'btn sm', onclick: () => p.next() }, 'Next slide'),
        h('button', { class: 'btn sm', onclick: () => box.requestFullscreen?.() }, 'Full screen')))], onClose: () => p.stop() });
    p.start();
  }

  // ------------------------------------------------ slide list
  const listEl = h('div', { class: 'slides-list' });
  const areaEl = h('div', { class: 'area-wrap' });
  const rowThumbs = [];
  function slideTitle(s) {
    return s.text?.title || s.name || (s.type === 'text' ? 'Text slide' : s.type === 'video' ? 'Video' : WIDGET_TYPES[s.type] || 'Picture');
  }
  function areaTabs() {
    const n = areaCount();
    if (n < 2) return null;
    const portrait = pl.settings.orientation === 'portrait';
    const { layout, ticker } = normLayout(pl.settings);
    const zones = zonePlaylistIds(pl.settings);
    const px = areaPixels(layout, portrait, ticker && pl.settings.ticker?.text ? pl.settings.ticker : null, pl.settings.layout_split);
    return h('div', { class: 'area-tabs' },
      h('div', { class: 'tiny', style: { width: '100%' } }, 'Choose an area, then add slides to it:'),
      ...Array.from({ length: n }, (_, i) => {
        const count = pl.slides.filter((s) => (s.zone || 0) === i).length;
        const other = i > 0 && !count && zones[i - 1] ? allPlaylists.find((p) => p.id === zones[i - 1]) : null;
        return h('button', { type: 'button', class: 'area-tab' + (i === area ? ' on' : ''), onclick: () => { area = i; const first = areaIdx()[0]; sel = first ?? -1; paint(); } },
          layoutDiagram(layout, portrait, false, i, 40, null, pl.settings.layout_split),
          h('span', {}, h('b', {}, `Area ${i + 1}`), h('small', {}, other ? `Plays “${other.name}”` : `${count} slide${count === 1 ? '' : 's'}`),
            h('small', { class: 'area-px', title: 'Make pictures and videos for this area this size (double it for 4K)' }, `${px[i][0]} × ${px[i][1]} px`)));
      }));
  }
  const AREA_NAMES = {
    'split-v': ['left', 'right'], 'split-h': ['top', 'bottom'], 'main-two': ['large', 'small 1', 'small 2'], three: ['1st', '2nd', '3rd'],
    quad: ['top left', 'top right', 'bottom left', 'bottom right'], side: ['main', 'side panel'],
  };
  // Look at a slide on its own, full size: pictures as they are, videos with play controls, other slides as they play.
  async function viewSlide(s) {
    const body = h('div', { class: 'view-box' });
    let p = null;
    if ((s.type === 'image' || s.type === 'video') && s.path) {
      const url = await mediaUrl(s.path).catch(() => null);
      if (!url) return toast('This file could not be loaded', true);
      body.append(s.type === 'image' ? h('img', { src: url, alt: slideTitle(s) }) : h('video', { src: url, controls: true, autoplay: true, playsInline: true }));
    } else {
      const shape = areaShape(s);
      const box = h('div', { class: 'preview-box' + (!shape && pl.settings.orientation === 'portrait' ? ' portrait' : '') });
      if (shape) Object.assign(box.style, { aspectRatio: `${shape.w} / ${shape.h}`, width: 'auto', height: 'min(70vh, 640px)', maxWidth: '100%' });
      body.append(box);
      p = new SlidePlayer(box, { resolveUrl: (x) => mediaUrl(x.path), mutedOverride: true, size: shape || null });
      p.load({ slides: [{ ...s, schedule: null }], settings: pl.settings }); p.start();
    }
    modal({ title: slideTitle(s), wide: true, body, onClose: () => { p?.stop(); body.querySelector('video')?.pause(); } });
  }
  function makeRow(s, i, idx) {
    const nextIn = (j, dir) => idx[idx.indexOf(j) + dir];
    const n = idx.indexOf(i) + 1;
    const mini = h('div', { class: 'mini' });
    rowThumbs[i] = mini;
    paintThumb(i);
    let dragFrom = null;
    const row = h('div', {
      class: 'slide-row' + (i === sel ? ' active' : ''), draggable: true,
      onclick: () => { sel = i; area = areaCount() > 1 ? (s.zone || 0) : 0; selItem = null; paint(); },
      ondragstart: (e) => { dragFrom = i; row.classList.add('dragging'); e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', String(i)); },
      ondragend: () => row.classList.remove('dragging'),
      ondragover: (e) => { e.preventDefault(); row.classList.add('drop-before'); },
      ondragleave: () => row.classList.remove('drop-before'),
      ondrop: (e) => {
        e.preventDefault(); row.classList.remove('drop-before');
        const from = dragFrom ?? Number(e.dataTransfer.getData('text/plain'));
        if ((pl.slides[from]?.zone || 0) === (s.zone || 0)) move(from, from < i ? i - 1 : i);
      },
    },
      h('div', { class: 'num', title: 'Drag to reorder' }, n),
      mini,
      h('div', { style: { minWidth: 0 } }, h('div', { class: 't' }, slideTitle(s)),
        h('div', { class: 's' }, slideSub(s))),
      h('div', { class: 'acts' },
        h('button', { type: 'button', title: 'Move earlier', 'aria-label': 'Move earlier', disabled: nextIn(i, -1) === undefined, onclick: (e) => { e.stopPropagation(); move(i, nextIn(i, -1)); } }, icon('up')),
        h('button', { type: 'button', title: 'Move later', 'aria-label': 'Move later', disabled: nextIn(i, 1) === undefined, onclick: (e) => { e.stopPropagation(); move(i, nextIn(i, 1)); } }, icon('down')),
        h('button', { type: 'button', class: 'view', title: 'View', 'aria-label': 'View', onclick: (e) => { e.stopPropagation(); viewSlide(s); } }, icon('eye')),
        h('button', { type: 'button', class: 'del', title: 'Remove from playlist', 'aria-label': 'Remove slide', onclick: (e) => { e.stopPropagation(); deleteSlide(i); } }, icon('trash'))));
    return row;
  }
  // Select an area: highlights its box and the matching part of the screen view.
  function selectArea(a) {
    area = a; selItem = null;
    sel = pl.slides.findIndex((x) => (x.zone || 0) === a);
    paint(); refreshPreview();
  }
  // One box per area of the layout: its size, its slides, and big "add" buttons (step 2).
  function paintList() {
    rowThumbs.length = 0;
    areaEl.replaceChildren();
    const n = areaCount();
    const portrait = pl.settings.orientation === 'portrait';
    const { layout, ticker } = normLayout(pl.settings);
    const px = areaPixels(layout, portrait, ticker && pl.settings.ticker?.text ? pl.settings.ticker : null, pl.settings.layout_split);
    const zones = zonePlaylistIds(pl.settings);
    const names = AREA_NAMES[layout] || [];
    listEl.replaceChildren(...Array.from({ length: n }, (_, a) => {
      const idx = pl.slides.map((x, i) => ((n < 2 || (x.zone || 0) === a) ? i : -1)).filter((i) => i >= 0);
      const other = a > 0 && !idx.length && zones[a - 1] ? allPlaylists.find((p) => p.id === zones[a - 1]) : null;
      const pick = (fn) => () => { area = a; sel = idx.includes(sel) ? sel : (idx.at(-1) ?? -1); fn(); };
      return h('div', { class: 'area-box' + (n > 1 && a === area ? ' on' : ''), onclick: (e) => { if (n > 1 && a !== area && !e.target.closest('.slide-row, button, a, input')) selectArea(a); } },
        h('div', { class: 'row between area-box-head' },
          h('div', { class: 'row', style: { gap: '10px', flexWrap: 'nowrap' } },
            n > 1 ? layoutDiagram(layout, portrait, false, a, 34, null, pl.settings.layout_split) : null,
            h('b', {}, n > 1 ? `Area ${a + 1}${names[a] ? ' · ' + names[a] : ''}` : 'Your slides')),
          h('span', { class: 'area-px', title: 'Make pictures and videos this size (double it for 4K)' }, `${px[a][0]} × ${px[a][1]} px`)),
        other ? h('div', { class: 'tiny' }, `Plays the playlist “${other.name}”`) : '',
        h('div', { class: 'area-rows' }, ...idx.map((i) => makeRow(pl.slides[i], i, idx))),
        !idx.length && !other ? h('div', { class: 'tiny', style: { padding: '4px 2px' } }, n > 1 ? 'Empty: add pictures, videos or text to this area.' : 'No slides yet: add pictures, videos or text.') : '',
        step === 2 ? h('div', { class: 'big-adds' },
          h('button', { type: 'button', onclick: pick(addMedia) }, icon('media'), 'Pictures & videos'),
          h('button', { type: 'button', onclick: pick(addText) }, icon('text'), 'Text'),
          h('button', { type: 'button', onclick: pick(addWidget) }, icon('plus'), 'Widget')) : '');
    }));
  }
  async function paintThumb(i) {
    const s = pl.slides[i], el = rowThumbs[i];
    if (!s || !el) return;
    const url = s.path ? await mediaUrl(s.path).catch(() => null) : null;
    renderStill(el, s, url, pl.settings.orientation, areaShape(s));
  }

  // Start / End date side by side. Empty = the slide shows all the time until it's stopped or deleted.
  function dateRange(s) {
    const fmt = (d) => new Date(d + 'T00:00').toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
    const note = h('div', { class: 'tiny' });
    const paintNote = () => {
      const a = s.valid_from, b = s.valid_until;
      note.textContent = !a && !b ? 'No dates: this slide shows all the time, until you stop or delete it.'
        : a && b ? `Shows from ${fmt(a)} to the end of ${fmt(b)}.`
        : a ? `Starts on ${fmt(a)}, then shows until you stop or delete it.` : `Shows now until the end of ${fmt(b)}.`;
      if (a && b && b < a) note.textContent = '⚠ End date is before the start date, so this slide won’t show.';
    };
    const box = (key, label) => {
      const input = h('input', { type: 'date', value: s[key] || '', onclick: () => { try { input.showPicker?.(); } catch {} } });
      const clear = h('button', { class: 'date-clear', type: 'button', title: 'Clear date', 'aria-label': `Clear ${label}` }, '×');
      const ph = h('span', { class: 'date-ph' }, icon('calendar'), 'Not set');
      const sync = () => { clear.classList.toggle('hidden', !input.value); ph.classList.toggle('hidden', !!input.value); input.classList.toggle('empty', !input.value); };
      input.onchange = () => { change((x) => (x[key] = input.value || null)); s[key] = input.value || null; sync(); paintNote(); };
      clear.onclick = () => { input.value = ''; input.onchange(); };
      sync();
      return h('label', { class: 'field' }, label, h('div', { class: 'date-wrap' }, input, ph, clear));
    };
    paintNote();
    return h('div', { class: 'full stack', style: { gap: '6px' } }, h('div', { class: 'date-pair' }, box('valid_from', 'Start date'), box('valid_until', 'End date')), note);
  }

  // ------------------------------------------------ inspector
  const inspEl = h('div', { class: 'card-body' });
  function slideSub(s) {
    return `${s.type === 'video' && !(s.duration > 0) ? 'Full video' : fmtDuration(s.duration || 8)} · ${TRANSITIONS[s.transition] || 'Fade'}${s.effect && s.effect !== 'none' ? ' · ' + (EFFECTS[s.effect] || '') : ''}${s.schedule ? ' · ⏱' : ''}`;
  }
  function change(mut, { list = true, transition = false } = {}) {
    mut(pl.slides[sel]);
    schedule();
    if (list) {
      const row = listEl.children[sel];
      if (row) {
        row.querySelector('.t').textContent = slideTitle(pl.slides[sel]);
        const sub = row.querySelector('.s'); if (sub) sub.textContent = slideSub(pl.slides[sel]);
      }
      // keep the loop length in the header up to date while typing
      try { totalEl.textContent = `${pl.slides.length} slides · ${fmtDuration(playlistLength(pl))} loop`; } catch {}
      paintThumb(sel);
    }
    refreshPreview(transition);
  }

  // ------------------------------------------------ widgets placed on the slide
  // A widget ticked "On every slide" carries item.link and is kept on every slide of its area: the copy on the
  // slide being edited is the master, so moving/resizing/editing it updates all the others, and new
  // slides in the area get it too.
  const areaSlides = (z) => pl.slides.filter((x) => (x.zone || 0) === z);
  function syncLinked() {
    const cur = pl.slides[sel];
    if (!cur) return;
    const z = cur.zone || 0, slides = areaSlides(z);
    const groups = new Map();
    for (const x of slides) for (const it of x.items || []) if (it.link && !groups.has(it.link)) groups.set(it.link, it);
    for (const it of cur.items || []) if (it.link) groups.set(it.link, it);
    if (!groups.size) return;
    for (const x of slides) {
      for (const [link, tpl] of groups) {
        const items = x.items || (x.items = []);
        const i = items.findIndex((it) => it.link === link);
        if (i >= 0 && items[i] === tpl) continue;
        const copy = { ...structuredClone(tpl), id: i >= 0 ? items[i].id : newItem(tpl.type).id };
        if (i >= 0) items[i] = copy; else items.push(copy);
      }
    }
  }
  function unlinkItem(it, removeAll) {
    const cur = pl.slides[sel];
    const link = it.link;
    if (!link || !cur) return;
    for (const x of areaSlides(cur.zone || 0)) {
      if (x === cur) continue;
      x.items = (x.items || []).filter((i) => i.link !== link);
    }
    if (!removeAll) delete it.link;
    paintList?.();
  }
  function changeItem(id, mut, opts) {
    change((x) => { const it = (x.items || []).find((i) => i.id === id); if (it) mut(it); }, opts);
  }
  function itemsSection(s) {
    const items = s.items || [];
    if (selItem && !items.some((i) => i.id === selItem)) selItem = null;
    if (!items.length) return '';
    return h('div', { class: 'full stack items-section', style: { gap: '10px' } },
      h('div', { class: 'section-title' }, 'Widgets on this slide'),
      h('div', { class: 'tiny' }, 'Drag a box on the preview to move it, or drag its corner to resize.'),
      ...items.map((it) => {
        const open = it.id === selItem;
        const head = h('div', { class: 'row between item-head' + (open ? ' on' : ''), onclick: () => { selItem = open ? null : it.id; paintInspector(); paintEditLayer(); } },
          h('b', { class: 'small' }, ITEM_TYPES[it.type] || it.type, it.type === 'text' && it.text?.title ? ` · ${it.text.title.slice(0, 24)}` : '', it.link ? ' · on every slide' : ''),
          h('div', { class: 'row', style: { gap: '4px' } },
            h('button', { class: 'btn sm ghost', type: 'button', onclick: (e) => { e.stopPropagation(); selItem = it.id; paintInspector(); paintEditLayer(); } }, open ? 'Editing' : 'Edit'),
            h('button', { class: 'btn sm ghost danger', type: 'button', title: 'Remove this widget', onclick: (e) => { e.stopPropagation(); if (it.link) unlinkItem(it, true); change((x) => { x.items = (x.items || []).filter((i) => i.id !== it.id); }); if (selItem === it.id) selItem = null; paintInspector(); } }, icon('trash'))));
        if (!open) return h('div', { class: 'item-card' }, head);
        const ch = (mut, opts) => changeItem(it.id, mut, opts);
        const fields = it.type === 'text'
          ? [h('div', { class: 'full' }, field('Headline', h('input', { type: 'text', value: it.text?.title || '', oninput: (e) => ch((x) => { x.text = { ...(x.text || {}), title: e.target.value }; }) }))),
             h('div', { class: 'full' }, field('Line of text', h('input', { type: 'text', value: it.text?.subtitle || '', oninput: (e) => ch((x) => { x.text = { ...(x.text || {}), subtitle: e.target.value }; }) }))),
             field('Align', select([['left', 'Left'], ['center', 'Centre'], ['right', 'Right']], it.align || 'left', (v) => ch((x) => (x.align = v))))]
          : widgetFields(it, (mut, opts) => ch(mut, opts), paintInspector).slice(1);
        return h('div', { class: 'item-card on' }, head,
          h('div', { class: 'inspector', style: { padding: 0, marginTop: '8px' } }, ...fields,
            field('Text colour', h('input', { type: 'color', value: it.color || '#ffffff', oninput: (e) => ch((x) => (x.color = e.target.value)) })),
            h('label', { class: 'row small', style: { fontWeight: 600, alignSelf: 'end' } }, h('input', { type: 'checkbox', checked: !!it.panel, onchange: (e) => ch((x) => (x.panel = e.target.checked)) }), 'Dark panel behind it'),
            h('label', { class: 'row small full', style: { fontWeight: 600 }, title: 'Keep this widget in the same place on every slide' + (areaCount() > 1 ? ' in this area' : '') + ', including slides you add later. Changes here update them all.' },
              h('input', { type: 'checkbox', checked: !!it.link, onchange: (e) => {
                if (e.target.checked) { ch((x) => (x.link = x.id)); toast('This widget now shows on every slide' + (areaCount() > 1 ? ' in this area.' : '.')); }
                else { unlinkItem(it, false); ch(() => {}); toast('Now only on this slide.'); }
                paintInspector();
              } }), 'On every slide' + (areaCount() > 1 ? ' in this area' : ''))));
      }));
  }

  // Draggable boxes drawn over the preview, one per widget on the selected slide.
  const editLayer = h('div', { class: 'edit-layer' });
  function paintEditLayer() {
    const s = pl.slides[sel];
    const stage = previewBox.querySelector('.zone-sel .sg-stage') || previewBox.querySelector('.sg-stage');
    if (!previewBox.contains(editLayer)) previewBox.appendChild(editLayer);
    if (!s || !(s.items || []).length || !stage) { editLayer.replaceChildren(); return; }
    const pb = previewBox.getBoundingClientRect(), sr = stage.getBoundingClientRect();
    Object.assign(editLayer.style, { left: sr.left - pb.left + 'px', top: sr.top - pb.top + 'px', width: sr.width + 'px', height: sr.height + 'px' });
    editLayer.replaceChildren(...s.items.map((it) => {
      const box = h('div', { class: 'edit-box' + (it.id === selItem ? ' on' : ''), title: ITEM_TYPES[it.type] });
      const place = () => Object.assign(box.style, { left: it.x * 100 + '%', top: it.y * 100 + '%', width: it.w * 100 + '%', height: it.h * 100 + '%' });
      const live = () => previewBox.querySelectorAll(`.sg-item[data-id="${it.id}"]`).forEach((el) => { Object.assign(el.style, { left: it.x * 100 + '%', top: it.y * 100 + '%', width: it.w * 100 + '%', height: it.h * 100 + '%' }); el._fit?.(); });
      place();
      const grip = h('div', { class: 'edit-grip', title: 'Drag to resize' });
      box.append(h('span', { class: 'edit-label' }, ITEM_TYPES[it.type]), grip);
      const drag = (e, resize) => {
        e.preventDefault(); e.stopPropagation();
        if (selItem !== it.id) { selItem = it.id; paintInspector(); editLayer.querySelectorAll('.edit-box').forEach((b) => b.classList.toggle('on', b === box)); }
        const W = editLayer.clientWidth, H = editLayer.clientHeight, sx = e.clientX, sy = e.clientY, o = { x: it.x, y: it.y, w: it.w, h: it.h };
        const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
        const move = (ev) => {
          const dx = (ev.clientX - sx) / W, dy = (ev.clientY - sy) / H;
          if (resize) { it.w = clamp(o.w + dx, 0.05, 1 - it.x); it.h = clamp(o.h + dy, 0.05, 1 - it.y); }
          else { it.x = clamp(o.x + dx, 0, 1 - it.w); it.y = clamp(o.y + dy, 0, 1 - it.h); }
          place(); live();
        };
        const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); schedule(); paintThumb(sel); };
        window.addEventListener('pointermove', move); window.addEventListener('pointerup', up);
      };
      box.addEventListener('pointerdown', (e) => drag(e, false));
      grip.addEventListener('pointerdown', (e) => drag(e, true));
      return box;
    }));
  }
  const onResize = () => paintEditLayer();
  window.addEventListener('resize', onResize);

  function paintInspector() {
    const s = pl.slides[sel];
    if (!s) {
      inspEl.replaceChildren(h('div', { class: 'empty' }, h('h2', {}, 'Add your first slide'),
        h('p', {}, 'Use pictures and videos from your media library, or make a text slide.'),
        h('div', { class: 'row', style: { justifyContent: 'center' } },
          h('button', { class: 'btn primary', onclick: addMedia }, icon('media'), 'Add media'),
          h('button', { class: 'btn', onclick: addText }, icon('text'), 'Text slide'),
          h('button', { class: 'btn', onclick: addWidget }, icon('plus'), 'Widget'))));
      return;
    }
    const t = s.text || (s.text = { ...newSlide().text, title: '', subtitle: '' });
    const isVideo = s.type === 'video';

    // duration
    const fullVideo = h('input', { type: 'checkbox', checked: isVideo && !(s.duration > 0), onchange: (e) => { change((x) => (x.duration = e.target.checked ? 0 : 15)); paintInspector(); } });
    // "Show for": a number plus seconds / minutes / hours (stored in seconds, up to 24 hours)
    const secs = s.duration > 0 ? s.duration : 8;
    let unit = secs >= 3600 && secs % 3600 === 0 ? 3600 : secs >= 60 && secs % 60 === 0 ? 60 : 1;
    const durOff = isVideo && !(s.duration > 0);
    const durNum = h('input', { type: 'number', min: 1, step: 1, value: secs / unit, disabled: durOff, style: { flex: '1 1 70px', minWidth: 0 },
      oninput: () => setDur() });
    const setDur = () => change((x) => (x.duration = Math.min(86400, Math.max(1, Math.round((Number(durNum.value) || 1) * unit)))), { list: true });
    const durUnit = select([['1', 'seconds'], ['60', 'minutes'], ['3600', 'hours']], String(unit), (v) => { unit = Number(v); setDur(); });
    durUnit.disabled = durOff;
    durUnit.style.flex = '1 1 110px';
    const dur = h('div', { class: 'row', style: { gap: '8px', flexWrap: 'nowrap' } }, durNum, durUnit);

    // background swatches
    const sw = h('div', { class: 'swatches' }, Object.entries(BACKGROUNDS).map(([v, l]) =>
      h('button', { type: 'button', class: 'swatch' + (s.bg === v ? ' on' : ''), title: l, style: { background: v }, onclick: () => { change((x) => (x.bg = v)); paintInspector(); } })),
      h('input', { type: 'color', title: 'Custom colour', value: /^#/.test(s.bg) ? s.bg : '#000000', oninput: (e) => change((x) => (x.bg = e.target.value)) }));

    const posGrid = h('div', { class: 'pos-grid' }, Object.entries(TEXT_POSITIONS).map(([v, l]) =>
      h('button', { type: 'button', title: l, class: t.position === v ? 'on' : '', onclick: () => { change((x) => (x.text.position = v)); paintInspector(); } })));
    const sizeSeg = h('div', { class: 'seg' }, [['s', 'S'], ['m', 'M'], ['l', 'L'], ['xl', 'XL']].map(([v, l]) =>
      h('button', { type: 'button', class: t.size === v ? 'on' : '', onclick: () => { change((x) => (x.text.size = v)); paintInspector(); } }, l)));

    // per-slide schedule
    const sch = s.schedule;
    const schedOn = h('input', { type: 'checkbox', checked: !!sch, onchange: (e) => { change((x) => (x.schedule = e.target.checked ? { days: [1, 2, 3, 4, 5], from: '09:00', to: '17:00' } : null)); paintInspector(); } });
    const schedBody = sch ? h('div', { class: 'stack full' },
      h('div', { class: 'chips' }, [1, 2, 3, 4, 5, 6, 0].map((d) => h('button', { type: 'button', class: 'chip' + (sch.days?.includes(d) ? ' on' : ''), onclick: () => {
        change((x) => { const ds = x.schedule.days || []; x.schedule.days = ds.includes(d) ? ds.filter((y) => y !== d) : [...ds, d]; }); paintInspector(); } }, DAY_NAMES[d]))),
      h('label', { class: 'row small', style: { fontWeight: 600 } },
        h('input', { type: 'checkbox', checked: !!sch.per_day, onchange: (e) => {
          change((x) => {
            x.schedule.per_day = e.target.checked;
            if (e.target.checked) {   // start every day from the current times
              x.schedule.times = x.schedule.times || {};
              for (const d of x.schedule.days || []) x.schedule.times[d] ||= { from: x.schedule.from || '09:00', to: x.schedule.to || '17:00' };
            }
          });
          paintInspector();
        } }), 'Different times on each day'),
      sch.per_day
        ? h('div', { class: 'stack', style: { gap: '8px' } },
            [1, 2, 3, 4, 5, 6, 0].filter((d) => sch.days?.includes(d)).map((d) => {
              const t = sch.times?.[d] || { from: sch.from || '09:00', to: sch.to || '17:00' };
              const set = (k, v) => change((x) => { x.schedule.times ||= {}; x.schedule.times[d] = { ...(x.schedule.times[d] || t), [k]: v }; });
              return h('div', { class: 'day-times' },
                h('b', {}, DAY_NAMES[d]),
                h('input', { type: 'time', value: t.from || '', 'aria-label': `${DAY_NAMES[d]} from`, onchange: (e) => set('from', e.target.value) }),
                h('span', { class: 'tiny' }, 'to'),
                h('input', { type: 'time', value: t.to || '', 'aria-label': `${DAY_NAMES[d]} until`, onchange: (e) => set('to', e.target.value) }));
            }),
            sch.days?.length ? h('div', { class: 'tiny' }, 'Tip: an end time earlier than the start (e.g. 22:00 to 02:00) runs past midnight.') : h('div', { class: 'tiny' }, 'Pick at least one day above.'))
        : h('div', { class: 'grid2' },
            field('From', h('input', { type: 'time', value: sch.from || '', onchange: (e) => change((x) => (x.schedule.from = e.target.value)) })),
            field('Until', h('input', { type: 'time', value: sch.to || '', onchange: (e) => change((x) => (x.schedule.to = e.target.value)) })))) : null;

    const head = h('div', { class: 'full insp-head' }, h('span', { class: 'tiny' }, areaCount() > 1 ? `Area ${(s.zone || 0) + 1} › ` : ''),
      h('b', {}, (step === 3 ? 'Schedule: ' : 'Editing: ') + slideTitle(s)));
    if (step === 3) {
      inspEl.replaceChildren(h('div', { class: 'inspector' }, head,
      h('div', { class: 'section-title' }, 'Show this slide only at certain times'),
      dateRange(s),
      h('label', { class: 'row small full', style: { fontWeight: 600 } }, schedOn, 'Limit this slide to days / times (e.g. lunch specials)'),
      schedBody,

      h('div', { class: 'full tiny save-note' }, 'Changes save automatically as you edit. Press “Publish” to send them to your TVs.')));
      return;
    }
    inspEl.replaceChildren(h('div', { class: 'inspector' }, head,
      ...(isWidget(s.type) ? widgetFields(s, change, paintInspector) : [h('div', { class: 'section-title' }, s.type === 'text' ? 'Text slide' : isVideo ? 'Video' : 'Picture')]),
      (s.type === 'image' || s.type === 'video') ? h('div', { class: 'full row' },
        h('button', { class: 'btn sm', onclick: async () => {
          const [m] = (await pickMedia({ multiple: false })) || [];
          if (m) { change((x) => Object.assign(x, { type: m.kind, media_id: m.id, path: m.path, name: m.name, video_duration: m.duration_s ? Number(m.duration_s) : undefined, duration: m.kind === 'video' ? 0 : (x.duration || 8) })); paintInspector(); }
        } }, 'Replace…'),
        h('div', { class: 'seg' }, [['stretch', areaCount() > 1 ? 'Stretch to area' : 'Stretch to screen'], ['cover', 'Fill (crop)'], ['contain', 'Fit whole'], ...(s.type === 'image' ? [['blur', 'Fit + blur']] : [])].map(([v, l]) =>
          h('button', { type: 'button', class: (s.fit || 'cover') === v ? 'on' : '', onclick: () => { change((x) => { x.fit = v; x.fit_set = true; }); paintInspector(); } }, l))),
        isVideo ? h('label', { class: 'row small' }, h('input', { type: 'checkbox', checked: s.muted === false, onchange: (e) => change((x) => (x.muted = !e.target.checked), { list: false }) }), 'Play sound on TV') : null) : null,
      itemsSection(s),
      h('div', { class: 'full' }, field('Background', sw)),
      h('div', { class: 'section-title' }, 'Timing'),
      field('Show for', dur),
      isVideo ? h('label', { class: 'row small', style: { alignSelf: 'end', fontWeight: 600, paddingBottom: '10px' } }, fullVideo, 'Play the whole video') : h('div'),

      h('div', { class: 'section-title' }, 'Transition & effect'),
      field('Transition in', select(TRANSITIONS, s.transition || 'fade', (v) => change((x) => (x.transition = v), { transition: true }))),
      field('Speed', h('input', { type: 'range', min: 200, max: 2500, step: 100, value: s.transition_ms ?? 900, onchange: (e) => change((x) => (x.transition_ms = Number(e.target.value)), { transition: true, list: false }) })),
      field('Motion effect', select(EFFECTS, s.effect || 'none', (v) => change((x) => (x.effect = v)))),
      h('div', { class: 'row', style: { alignSelf: 'end' } },
        h('button', { class: 'btn sm', onclick: () => refreshPreview(true) }, icon('play'), 'Replay'),
        h('button', { class: 'btn sm ghost', onclick: () => { pl.slides.forEach((x) => { x.transition = s.transition; x.transition_ms = s.transition_ms; }); schedule(); paintList(); toast('Transition applied to all slides'); } }, 'Apply to all')),


      ...(!hasOverlay(s) ? [] : [
      h('div', { class: 'section-title row between overlay-section' }, s.type === 'text' ? 'Text' : 'Text overlay',
        s.type === 'text' ? null : h('button', { class: 'btn sm ghost danger', type: 'button', onclick: () => { change((x) => { x.text = { ...x.text, on: false, title: '', subtitle: '' }; }); paintInspector(); } }, icon('trash'), 'Remove')),
      h('div', { class: 'full' }, field('Headline', h('textarea', { rows: 2, value: t.title || '', placeholder: 'Optional', oninput: (e) => change((x) => (x.text.title = e.target.value)) }))),
      h('div', { class: 'full' }, field('Sub-text', h('textarea', { rows: 2, value: t.subtitle || '', placeholder: 'Optional', oninput: (e) => change((x) => (x.text.subtitle = e.target.value)) }))),
      field('Position', posGrid),
      field('Size', sizeSeg),
      field('Colour', h('div', { class: 'row' }, h('input', { type: 'color', value: t.color || '#ffffff', oninput: (e) => change((x) => (x.text.color = e.target.value)) }),
        h('label', { class: 'row small' }, h('input', { type: 'checkbox', checked: !!t.box, onchange: (e) => change((x) => (x.text.box = e.target.checked)) }), 'Dark box behind text'))),
      field('Text animation', select(TEXT_ANIMS, t.anim || 'none', (v) => change((x) => (x.text.anim = v)))),
      ]),

      h('div', { class: 'section-title' }, 'Slide'),
      h('div', { class: 'full row' },
        h('button', { class: 'btn sm', onclick: () => { const c = { ...structuredClone(s), id: newSlide().id }; pl.slides.splice(sel + 1, 0, c); sel++; schedule(); paint(); } }, icon('dup'), 'Duplicate'),
        h('button', { class: 'btn sm danger', onclick: () => deleteSlide(sel) }, icon('trash'), 'Delete')),
      h('div', { class: 'full tiny save-note' }, 'Changes save automatically as you edit. Press “Publish” to send them to your TVs.')));
  }

  // ------------------------------------------------ page
  const totalEl = h('span', { class: 'tiny' });
  // ------------------------------------------------ steps
  const STEPS = [[1, 'Screen & layout'], [2, 'Add / edit content'], [3, 'Schedule'], [4, 'Choose TVs & publish']];
  const stepsEl = h('div', { class: 'ed-steps' });
  const previewCard = h('div', { class: 'card pad ed-preview' });
  const contentEl = h('div', { class: 'stack' });
  const fullBox = h('div', { class: 'preview-box' });
  let fullPlayer = null;
  function goStep(n) {
    if (step === 1 && n !== 1 && needsName()) { toast('Please give the playlist a name first', true); contentEl.querySelector('input')?.focus(); return; }
    step = n; try { sessionStorage.setItem(STEP_KEY, String(n)); } catch {} save(); paint(); window.scrollTo({ top: 0, behavior: 'smooth' }); }
  function paintSteps() {
    stepsEl.replaceChildren(...STEPS.map(([n, l]) => h('button', { type: 'button', class: (n === step ? 'on' : n < step ? 'done' : ''), onclick: () => goStep(n) },
      h('span', { class: 'n' }, n < step ? '✓' : String(n)), h('span', { class: 'l' }, l))));
  }
  // Whole-screen preview (all areas + ticker) for steps 1 and 4.
  function showFull() {
    player?.stop();
    fullBox.className = 'preview-box' + (pl.settings.orientation === 'portrait' ? ' portrait' : '');
    previewCard.replaceChildren(fullBox, h('div', { class: 'tiny', style: { textAlign: 'center', marginTop: '8px' } }, 'The whole screen, as it will look on the TV'));
    if (!fullPlayer) fullPlayer = new LayoutPlayer(fullBox, { resolveUrl: (x) => mediaUrl(x.path), lookup, mutedOverride: true });
    fullPlayer.stop(); fullPlayer.load(pl); fullPlayer.start();
  }
  function showSlide() {
    fullPlayer?.stop();
    previewCard.replaceChildren(previewBox, h('div', { class: 'tiny', style: { textAlign: 'center', marginTop: '8px' } },
      areaCount() > 1 ? 'The whole screen: the area you’re editing is outlined' : 'The whole screen, as it will look on the TV'));
  }
  const nav = () => h('div', { class: 'row ed-nav' },
    step > 1 ? h('button', { class: 'btn', onclick: () => goStep(step - 1) }, '← Back') : h('span'),
    step < 4 ? h('button', { class: 'btn primary', onclick: () => goStep(step + 1) }, `Next: ${STEPS[step][1]} →`) : '');
  const needsName = () => !!pl.settings.needs_name;
  function setupCard() {
    const nameField = h('input', { type: 'text', value: needsName() ? '' : pl.name, placeholder: 'e.g. Breakfast menu, Window promos', autocomplete: 'off',
      oninput: (e) => {
        const v = e.target.value.trim();
        e.target.classList.toggle('invalid', !v);
        if (v) { pl.name = v; delete pl.settings.needs_name; nameInput.value = v; schedule(); }
      } });
    if (needsName()) setTimeout(() => nameField.focus(), 50);
    // Sites: saved straight away (separately from the slides) so a bad choice never blocks the autosave.
    const sitesPick = contentSitesPicker(pl, sites);
    if (sitesPick && !sitesPick.readOnly) {
      sitesPick.el.addEventListener('change', async () => {
        let v;
        try { v = sitesPick.value(); } catch (e) { toast(errMsg(e), true); return; }
        if (JSON.stringify(v) === JSON.stringify(pl.site_ids ?? null)) return;
        try {
          const rows = await q(sb.from('playlists').update({ site_ids: v }).eq('id', id).select('site_ids'));
          if (!rows?.length) throw new Error('You can’t change this playlist’s locations. Ask your owner or admin.');
          pl.site_ids = rows[0].site_ids;
          toast(v == null ? 'Shared with all locations' : 'Locations saved');
        } catch (e) { toast(errMsg(e), true); }
      });
    }
    return h('div', { class: 'card pad stack' },
      h('h2', { style: { margin: 0 } }, 'Screen & layout'),
      editable ? null : h('div', { class: 'notice warn' }, 'This playlist is shared with other locations, so you can view and publish it to your TVs but not change it. Use Duplicate on the Playlists page to make your own copy.'),
      field('Playlist name (required)', nameField),
      sitesPick?.el,
      h('div', { class: 'small', style: { fontWeight: 600 } }, 'How is the TV mounted?'),
      h('div', { class: 'orient-grid' }, ...[['landscape', 'Landscape', 'Wide (16:9)'], ['portrait', 'Portrait', 'Tall (9:16)']].map(([v, l, d]) =>
        h('button', { type: 'button', class: 'orient-card' + ((pl.settings.orientation || 'landscape') === v ? ' on' : ''), onclick: () => { pl.settings.orientation = v; schedule(); paint(); } },
          h('span', { class: 'orient-shape ' + v }), h('span', {}, h('b', {}, l), h('small', {}, d))))),
      h('div', { class: 'small', style: { fontWeight: 600, marginTop: '6px' } }, 'Layout'),
      layoutPanel(pl, allPlaylists, applyLayout),
      nav());
  }
  function publishCard() {
    const portrait = pl.settings.orientation === 'portrait';
    const n = normLayout(pl.settings);
    const per = Array.from({ length: areaCount() }, (_, a) => pl.slides.filter((x) => areaCount() < 2 || (x.zone || 0) === a).length);
    return h('div', { class: 'card pad stack' },
      h('h2', { style: { margin: 0 } }, 'Choose TVs & publish'),
      h('div', { class: 'pub-summary' },
        h('div', {}, h('span', { class: 'tiny' }, 'Playlist'), h('b', {}, pl.name)),
        h('div', {}, h('span', { class: 'tiny' }, 'Screen'), h('b', {}, `${portrait ? 'Portrait' : 'Landscape'} · ${layoutLabel(n.layout, portrait)}${n.ticker ? ' + ticker' : ''}`)),
        h('div', {}, h('span', { class: 'tiny' }, 'Slides'), h('b', {}, per.length > 1 ? per.map((c, i) => `Area ${i + 1}: ${c}`).join(' · ') : String(per[0]))),
        h('div', {}, h('span', { class: 'tiny' }, 'Loop length'), h('b', {}, fmtDuration(playlistLength(pl))))),
      !pl.slides.length ? h('div', { class: 'notice' }, 'This playlist has no slides yet. Go back to “Add / edit content” first.') : '',
      h('div', { class: 'row' },
        h('button', { class: 'btn', onclick: previewAll }, icon('play'), 'Preview full screen'),
        h('button', { class: 'btn primary', disabled: !pl.slides.length, onclick: async () => { await save(); showOnTvsDialog(pl, { onDone: () => { sessionStorage.removeItem(STEP_KEY); location.hash = '#/playlists'; } }); } }, icon('send'), 'Choose TVs & publish')),
      h('div', { class: 'tiny' }, 'You can come back and change anything later. Press Publish again to update the TVs.'),
      nav());
  }
  function paint() {
    totalEl.textContent = `${pl.slides.length} slides · ${fmtDuration(playlistLength(pl))} loop`;
    paintSteps();
    if (step === 1 || step === 4) {
      contentEl.replaceChildren(step === 1 ? setupCard() : publishCard());
      showFull();
      return;
    }
    contentEl.replaceChildren(
      h('div', { class: 'card' }, h('div', { class: 'card-head ed-card-head' }, h('h2', {}, step === 2 ? 'Add / edit content' : 'Schedule'),
        h('span', { class: 'tiny' }, step === 2 ? 'Add pictures, videos, text or widgets to each area. Click a slide to edit it, including how long it shows and its transition.' : 'Click a slide to choose the dates, days and times it plays.')),
        areaEl, listEl),
      h('div', { class: 'card' }, inspEl),
      nav());
    showSlide();
    paintList();
    paintInspector();
    refreshPreview(false);
  }

  const nameInput = h('input', { type: 'text', value: pl.name, style: { fontSize: '22px', fontWeight: 750, border: '1px solid transparent', background: 'transparent', padding: '4px 6px', marginLeft: '-6px' },
    oninput: (e) => { const v = e.target.value.trim(); e.target.classList.toggle('invalid', !v); if (v) { pl.name = v; delete pl.settings.needs_name; schedule(); } },
    onblur: (e) => { if (!e.target.value.trim()) { e.target.value = pl.name; e.target.classList.remove('invalid'); toast('A playlist needs a name', true); } } });
  const orient = h('div', { class: 'seg' }, [['landscape', 'Landscape'], ['portrait', 'Portrait']].map(([v, l]) =>
    h('button', { type: 'button', class: (pl.settings.orientation || 'landscape') === v ? 'on' : '', onclick: (e) => {
      pl.settings.orientation = v; schedule();
      [...orient.children].forEach((b) => b.classList.toggle('on', b === e.currentTarget));
      paint();
    } }, l)));

  // Layout settings change live from the panel on step 1.
  let fullTimer = null;
  function applyLayout(st) {
    const before = areaCount();
    Object.assign(pl.settings, st);
    const n = areaCount();
    pl.slides.forEach((s) => { if ((s.zone || 0) >= n) delete s.zone; });
    // Switching to a split layout: fit existing pictures/videos inside their area so nothing is cut off.
    // (Slides where someone picked the fit by hand keep their choice.)
    if (n > 1) pl.slides.forEach((s) => { if ((s.type === 'image' || s.type === 'video') && !s.fit_set) s.fit = 'stretch'; });
    if (n <= 1 && before > 1) pl.slides.forEach((s) => { if (!s.fit_set && s.fit !== 'cover') s.fit = 'cover'; });
    if (area >= n) area = 0;
    schedule();
    clearTimeout(fullTimer);
    fullTimer = setTimeout(() => { if (step === 1 || step === 4) { fullPlayer?.stop(); fullPlayer?.load(pl); fullPlayer?.start(); } }, 250);
  }

  main.replaceChildren(
    h('div', { class: 'page-head ed-head' },
      h('div', { class: 'grow' }, h('div', { class: 'crumb' }, h('a', { href: '#/playlists' }, 'Playlists'), ' / Edit'), nameInput,
        h('div', { class: 'row ed-meta' }, totalEl, '·', status)),
      h('div', { class: 'row ed-acts' },
        h('button', { class: 'btn', onclick: previewAll, title: 'Preview' }, icon('play'), h('span', { class: 'lbl' }, 'Preview')),
        h('button', { class: 'btn primary', onclick: async () => { await save(); showOnTvsDialog(pl, { onDone: () => { sessionStorage.removeItem(STEP_KEY); location.hash = '#/playlists'; } }); } }, icon('send'), 'Publish'))),
    stepsEl,
    h('div', { class: 'editor steps-mode' }, previewCard, contentEl));
  paint();

  return () => { save(); clearTimeout(previewTimer); player?.stop(); fullPlayer?.stop(); window.removeEventListener('beforeunload', beforeUnload); window.removeEventListener('resize', onResize); };
}
