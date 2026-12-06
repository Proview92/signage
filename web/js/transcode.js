// Videos in H.265 / HEVC (iPhone "High Efficiency") don't play on many TV boxes. These helpers spot
// them and convert them to H.264 in the browser with ffmpeg.wasm (web/vendor/ffmpeg, loaded only
// when needed: about 31 MB the first time, then cached by the browser).

const HEVC_TAGS = ['hvc1', 'hev1', 'dvh1', 'dvhe'];

// Look for an HEVC sample entry in the file's index (at the start or, without "fast start", the end).
export async function isHevc(blob) {
  const scan = async (from, to) => {
    const s = new TextDecoder('latin1').decode(await blob.slice(from, to).arrayBuffer());
    return HEVC_TAGS.some((t) => s.includes(t));
  };
  const n = blob.size, W = 4 * 1024 * 1024;
  try {
    if (await scan(0, Math.min(n, W))) return true;
    return n > W ? await scan(Math.max(0, n - W), n) : false;
  } catch { return false; }
}

// 'hevc' | 'h264' | 'vp9' | 'av1' | null, from the codec tag in the file's index.
export async function videoCodec(blob) {
  const n = blob.size, W = 4 * 1024 * 1024;
  const tags = [['hevc', HEVC_TAGS], ['h264', ['avc1', 'avc3']], ['av1', ['av01']], ['vp9', ['vp09']]];
  const find = (str) => (tags.find(([, t]) => t.some((x) => str.includes(x))) || [null])[0];
  try {
    const head = new TextDecoder('latin1').decode(await blob.slice(0, Math.min(n, W)).arrayBuffer());
    return find(head) || (n > W ? find(new TextDecoder('latin1').decode(await blob.slice(Math.max(0, n - W), n).arrayBuffer())) : null)
      || (/webm|matroska/.test(blob.type || '') ? 'vp9' : null);
  } catch { return null; }
}

let ff = null;
async function loadFfmpeg() {
  if (ff) return ff;
  const { FFmpeg } = await import('../vendor/ffmpeg/index.js');
  const f = new FFmpeg();
  const base = new URL('../vendor/ffmpeg/', import.meta.url).href;
  await f.load({ coreURL: base + 'ffmpeg-core.js', wasmURL: base + 'ffmpeg-core.wasm' });
  ff = f;
  return f;
}

// Convert to H.264 MP4 that every TV can play. Keeps the size, except anything bigger than
// maxEdge on its long side (1920 for 1080p uploads, 3840 for 4K) is scaled down.
// onProgress(0..1, 'Loading converter' | 'Converting').
export async function toH264(blob, { maxEdge = 1920, name = 'video' } = {}, onProgress = () => {}) {
  onProgress(0, 'Loading converter');
  const f = await loadFfmpeg();
  const prog = ({ progress }) => onProgress(Math.max(0, Math.min(1, progress || 0)), 'Converting');
  f.on('progress', prog);
  try {
    await f.writeFile('in', new Uint8Array(await blob.arrayBuffer()));
    const scale = `scale='if(gt(iw,ih),min(iw,${maxEdge}),-2)':'if(gt(iw,ih),-2,min(ih,${maxEdge}))'`;
    const code = await f.exec(['-i', 'in', '-map', '0:v:0', '-map', '0:a:0?', '-vf', scale + ',format=yuv420p',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-maxrate', maxEdge > 1920 ? '20M' : '8M', '-bufsize', maxEdge > 1920 ? '40M' : '16M',
      '-fpsmax', '30', '-profile:v', 'high', '-level:v', maxEdge > 1920 ? '5.1' : '4.2',
      '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', 'out.mp4']);
    if (code !== 0) throw new Error('The video could not be converted');
    const out = await f.readFile('out.mp4');
    onProgress(1, 'Converting');
    return new File([out], name.replace(/\.[^.]+$/, '') + '.mp4', { type: 'video/mp4' });
  } finally {
    f.off('progress', prog);
    try { await f.deleteFile('in'); } catch {}
    try { await f.deleteFile('out.mp4'); } catch {}
  }
}
