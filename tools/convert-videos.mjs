#!/usr/bin/env node
// Server video converter, run by .github/workflows/convert-videos.yml (every 5 minutes).
// Takes queued videos (migration 057), checks each with ffprobe and, when TVs would struggle with it
// (not H.264, 10-bit, bigger than chosen quality, too high a bitrate or frame rate), converts it to
// H.264 with ffmpeg, uploads the new file and swaps it in everywhere, so TVs update by themselves.
//
//   node tools/convert-videos.mjs --check   prints has_jobs=true|false (for the workflow)
//   node tools/convert-videos.mjs           works through the queue (max ~40 minutes)
//
// Env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY. Logs only IDs (the repo and its logs are public).
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm, stat, readFile } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const run = promisify(execFile);
const URL_ = (process.env.SUPABASE_URL || '').replace(/\/$/, '');
const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const BUCKET = 'media';
const H = { apikey: KEY, Authorization: `Bearer ${KEY}` };
const STARTED = Date.now();
const BUDGET_MS = 40 * 60 * 1000;

if (!URL_ || !KEY) {
  // --check output goes into $GITHUB_OUTPUT, so it may only print key=value lines
  console.log(process.argv.includes('--check') ? 'has_jobs=false' : 'SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY not set: nothing to do.');
  process.exit(0);
}

async function api(path, { method = 'GET', body, headers = {} } = {}) {
  const r = await fetch(URL_ + path, { method, headers: { ...H, ...(body && !(body instanceof Uint8Array) && !(body instanceof Readable) ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body && !(body instanceof Uint8Array) ? JSON.stringify(body) : body, duplex: 'half' });
  const text = await r.text();
  if (!r.ok) throw new Error(`${method} ${path.split('?')[0]} → ${r.status} ${text.slice(0, 200)}`);
  try { return text ? JSON.parse(text) : null; } catch { return text; }
}
const rpc = (fn, args) => api(`/rest/v1/rpc/${fn}`, { method: 'POST', body: args });
const enc = (p) => p.split('/').map(encodeURIComponent).join('/');

async function signedUrl(path) {
  const r = await api(`/storage/v1/object/sign/${BUCKET}/${enc(path)}`, { method: 'POST', body: { expiresIn: 3600 } });
  return URL_ + '/storage/v1' + (r.signedURL || r.signedUrl);
}

async function probe(src) {
  const { stdout } = await run('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', src], { maxBuffer: 1 << 24 });
  const j = JSON.parse(stdout);
  const v = (j.streams || []).find((s) => s.codec_type === 'video') || {};
  const [n, d] = String(v.avg_frame_rate || v.r_frame_rate || '0/1').split('/').map(Number);
  const rot = Number(v.tags?.rotate || (v.side_data_list || []).find((x) => x.rotation != null)?.rotation || 0);
  let w = Number(v.width) || 0, h = Number(v.height) || 0;
  if (Math.abs(rot) === 90 || Math.abs(rot) === 270) [w, h] = [h, w];   // phone videos shot upright
  return {
    codec: v.codec_name || null, pix: v.pix_fmt || '', width: w, height: h,
    fps: d ? n / d : 0,
    duration: Number(j.format?.duration) || Number(v.duration) || 0,
    bitrate: Number(j.format?.bit_rate) || 0,
  };
}

const CODEC = { h264: 'h264', hevc: 'hevc', vp9: 'vp9', av1: 'av1' };

// What the TVs need. A video uploaded as 4K (".4k." in its path) stays 4K; everything else is 1080p.
function plan(m, p) {
  const k4 = /\.4k\./.test(m.path);
  // A very wide (or tall) video is made for a video wall: it is never played whole, the TVs each play
  // their own 1920x1080 piece (migration 059), so keep its full size for cutting.
  const wall = p.width && p.height && Math.max(p.width / p.height, p.height / p.width) >= 2.5;
  const maxEdge = wall ? 7680 : k4 ? 3840 : 1920;
  const maxRate = wall ? 60e6 : k4 ? 25e6 : 15e6;
  const reasons = [];
  if (p.codec !== 'h264') reasons.push(`codec ${p.codec}`);
  if (p.codec === 'h264' && !/^yuv420p$|^yuvj420p$/.test(p.pix)) reasons.push(`pixel format ${p.pix}`);
  if (Math.max(p.width, p.height) > maxEdge * 1.05) reasons.push(`size ${p.width}x${p.height}`);
  if (p.bitrate > maxRate) reasons.push(`bitrate ${Math.round(p.bitrate / 1e6)} Mbps`);
  if (p.fps > 31) reasons.push(`${Math.round(p.fps)} fps`);
  return { k4, wall, maxEdge, reasons };
}

async function convertOne(m) {
  // Download first: the static ffmpeg build can't open web addresses itself (no DNS lookups).
  const dir = await mkdtemp(join(tmpdir(), 'conv-'));
  try {
    const inFile = join(dir, 'in'), outFile = join(dir, 'out.mp4');
    const res = await fetch(await signedUrl(m.path));
    if (!res.ok) throw new Error(`download ${res.status}`);
    await pipeline(Readable.fromWeb(res.body), createWriteStream(inFile));
    const p = await probe(inFile);
    const { k4, wall, maxEdge, reasons } = plan(m, p);
    if (!reasons.length) {
      await rpc('finish_convert_ok', { p_media: m.id, p_codec: CODEC[p.codec] || p.codec, p_width: p.width || null, p_height: p.height || null, p_duration: p.duration ? Math.round(p.duration * 10) / 10 : null });
      console.log(`${m.id}: fine as it is`);
      return;
    }
    console.log(`${m.id}: converting (${reasons.join(', ')})`);
    const scale = `scale='if(gt(iw,ih),min(iw,${maxEdge}),-2)':'if(gt(iw,ih),-2,min(ih,${maxEdge}))'`;
    await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', inFile,
      '-map', '0:v:0', '-map', '0:a:0?', '-vf', scale + ',format=yuv420p',
      '-c:v', 'libx264', '-preset', 'medium', '-crf', '20',
      '-maxrate', wall ? '40M' : k4 ? '20M' : '8M', '-bufsize', wall ? '80M' : k4 ? '40M' : '16M', '-fpsmax', '30',
      '-profile:v', 'high', '-level:v', wall ? '5.2' : k4 ? '5.1' : '4.2',
      '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', outFile], { maxBuffer: 1 << 24 });
    const out = await probe(outFile);
    const size = (await stat(outFile)).size;
    const path = `${m.client_id}/${randomUUID()}${k4 ? '.4k' : ''}.mp4`;
    await api(`/storage/v1/object/${BUCKET}/${enc(path)}`, { method: 'POST', body: new Uint8Array(await readFile(outFile)),
      headers: { 'Content-Type': 'video/mp4', 'x-upsert': 'false', 'Cache-Control': 'max-age=31536000' } });
    const oldPath = await rpc('apply_converted_media', { p_media: m.id, p_path: path, p_size: size,
      p_width: out.width || null, p_height: out.height || null, p_duration: out.duration ? Math.round(out.duration * 10) / 10 : null });
    if (oldPath && oldPath !== path) {
      await api(`/storage/v1/object/${BUCKET}`, { method: 'DELETE', body: { prefixes: [oldPath] } }).catch(() => {});
    }
    console.log(`${m.id}: done (${Math.round(size / 1e6)} MB, ${out.width}x${out.height})`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// ---- video walls (migration 059): cut a big wall video into one piece per TV --------------------------
// Must match WallPlayer._build in web/js/renderer.js: each TV is TW x TH, a hidden strip of `gap` pixels
// sits behind each bezel, and the whole wall is laid out with its short side = 1080.
const WALL_BEZEL = { none: 0, thin: 14, normal: 34 };
function tilePlan(job, vw, vh) {
  const TW = job.portrait ? 1080 : 1920, TH = job.portrait ? 1920 : 1080;
  const gap = WALL_BEZEL[job.bezel] ?? 0;
  const IW = job.cols * TW + (job.cols - 1) * gap, IH = job.rows * TH + (job.rows - 1) * gap;
  const f = 1080 / Math.min(IW, IH);
  const HW = Math.round(IW * f), HH = Math.round(IH * f);
  let sx = HW / vw, sy = HH / vh;
  if (job.fit !== 'stretch') sx = sy = Math.max(sx, sy);        // cover
  const ox = (HW - vw * sx) / 2, oy = (HH - vh * sy) / 2;
  const even = (n) => Math.max(2, Math.round(n / 2) * 2);
  const tiles = [];
  for (let y = 0; y < job.rows; y++) for (let x = 0; x < job.cols; x++) {
    const rx = x * (TW + gap) * f, ry = y * (TH + gap) * f, rw = TW * f, rh = TH * f;
    let cw = Math.min(vw, even(rw / sx)), ch = Math.min(vh, even(rh / sy));
    let cx = Math.round((rx - ox) / sx), cy = Math.round((ry - oy) / sy);
    cx = Math.max(0, Math.min(vw - cw, cx)); cy = Math.max(0, Math.min(vh - ch, cy));
    tiles.push({ x, y, cx, cy, cw, ch });
  }
  return { TW, TH, tiles };
}

async function tileOne(job) {
  const dir = await mkdtemp(join(tmpdir(), 'wall-'));
  try {
    const inFile = join(dir, 'in');
    const res = await fetch(await signedUrl(job.path));
    if (!res.ok) throw new Error(`download ${res.status}`);
    await pipeline(Readable.fromWeb(res.body), createWriteStream(inFile));
    const p = await probe(inFile);
    const { TW, TH, tiles } = tilePlan(job, p.width, p.height);
    console.log(`${job.media_id}: cutting into ${tiles.length} pieces`);
    const parts = [`[0:v]split=${tiles.length}${tiles.map((_, i) => `[s${i}]`).join('')}`];
    tiles.forEach((t, i) => parts.push(`[s${i}]crop=${t.cw}:${t.ch}:${t.cx}:${t.cy},scale=${TW}:${TH},setsar=1,format=yuv420p[o${i}]`));
    const args = ['-hide_banner', '-loglevel', 'error', '-y', '-i', inFile, '-filter_complex', parts.join(';')];
    tiles.forEach((t, i) => {
      t.file = join(dir, `t${i}.mp4`);
      args.push('-map', `[o${i}]`, '-map', '0:a:0?', '-c:v', 'libx264', '-preset', 'medium', '-crf', '20',
        '-maxrate', '8M', '-bufsize', '16M', '-fpsmax', '30', '-profile:v', 'high', '-level:v', '4.2',
        '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', t.file);
    });
    await run('ffmpeg', args, { maxBuffer: 1 << 24 });
    const paths = {};
    for (const t of tiles) {
      const path = `${job.client_id}/${randomUUID()}.wall.mp4`;
      await api(`/storage/v1/object/${BUCKET}/${enc(path)}`, { method: 'POST', body: new Uint8Array(await readFile(t.file)),
        headers: { 'Content-Type': 'video/mp4', 'x-upsert': 'false', 'Cache-Control': 'max-age=31536000' } });
      paths[`${t.x},${t.y}`] = path;
    }
    await rpc('finish_wall_tiles', { p_media: job.media_id, p_key: job.key, p_paths: paths });
    console.log(`${job.media_id}: wall pieces done`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function main() {
  if (process.argv.includes('--check')) {
    const rows = await api('/rest/v1/media?select=id&kind=eq.video&or=(convert_state.eq.queued,and(convert_state.eq.converting,convert_at.lt.' +
      encodeURIComponent(new Date(Date.now() - 30 * 60000).toISOString()) + '))&limit=1');
    const walls = await api('/rest/v1/wall_tile_jobs?select=media_id&or=(state.eq.queued,and(state.eq.working,claimed_at.lt.' +
      encodeURIComponent(new Date(Date.now() - 30 * 60000).toISOString()) + '))&limit=1').catch(() => []);
    console.log(`has_jobs=${rows.length > 0 || walls.length > 0}`);
    return;
  }
  let done = 0, idleSince = 0;
  while (Date.now() - STARTED < BUDGET_MS) {
    const jobs = await rpc('claim_convert_jobs', { p_limit: 2 });
    const walls = await rpc('claim_wall_tile_jobs', { p_limit: 2 }).catch(() => []);
    for (const w of walls || []) {
      try { await tileOne(w); done++; }
      catch (e) {
        const msg = String(e.message || e).replace(/https?:\/\/\S+/g, '[url]');
        console.log(`${w.media_id}: wall pieces failed: ${msg.slice(0, 300)}`);
        await rpc('fail_wall_tiles', { p_media: w.media_id, p_key: w.key, p_error: msg }).catch(() => {});
      }
    }
    if (!jobs?.length && !walls?.length) {
      // stay ready for a minute: several videos are often uploaded one after another
      if (!idleSince) idleSince = Date.now();
      if (Date.now() - idleSince > 60000) break;
      await new Promise((r) => setTimeout(r, 10000));
      continue;
    }
    idleSince = 0;
    for (const m of jobs) {
      try { await convertOne(m); done++; }
      catch (e) {
        console.log(`${m.id}: failed: ${String(e.message || e).replace(/https?:\/\/\S+/g, '[url]').slice(0, 300)}`);
        await rpc('finish_convert_failed', { p_media: m.id, p_error: String(e.message || e).replace(/https?:\/\/\S+/g, '[url]') }).catch(() => {});
      }
    }
  }
  console.log(`finished: ${done} video(s)`);
}

main().catch((e) => { console.error(String(e.message || e).replace(/https?:\/\/\S+/g, '[url]')); process.exit(1); });
