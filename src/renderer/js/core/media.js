// Media import, metadata, background jobs (thumbnails, waveforms, proxies) and timeline insertion.
import { store, newClip, clipEnd, clearRange, newTrack, defaultText, rippleTrack, audioSpot } from './project.js';
import { uid, bus, fileUrl } from './util.js';
import { probe, makeFilmstrip, makePoster, makePeaks, makeProxy, cacheKey, cacheDir, run as ffrun } from './ffmpeg.js';
import { settings, paths } from './settings.js';
import { defaultShape } from '../render/shapes.js';
const path = require('path');
const fs = require('fs');

export const VIDEO_EXT = ['mp4', 'mov', 'mkv', 'webm', 'avi', 'm4v', 'mts', 'm2ts', 'ts', 'wmv', 'flv', 'mpg', 'mpeg', '3gp', 'mxf', 'gif'];
export const AUDIO_EXT = ['mp3', 'wav', 'aac', 'm4a', 'flac', 'ogg', 'opus', 'wma', 'aiff', 'aif'];
export const IMAGE_EXT = ['png', 'jpg', 'jpeg', 'webp', 'bmp', 'tif', 'tiff', 'svg', 'avif'];
export const ALL_EXT = [...VIDEO_EXT, ...AUDIO_EXT, ...IMAGE_EXT];

// runtime-only caches (not saved in project)
export const thumbs = new Map(); // mediaId -> {poster, strip, count}
export const peaks = new Map(); // mediaId -> Float32Array
export const stripImages = new Map(); // mediaId -> HTMLImageElement

// ------------------------------------------------------------------ jobs
const jobs = [];
let running = 0;
export function addJob(label, fn, prio = 0) {
  return new Promise((res, rej) => { jobs.push({ label, fn, res, rej, prio }); jobs.sort((a, b) => b.prio - a.prio); pump(); });
}
function pump() {
  bus.emit('jobs', jobs.length + running);
  while (running < 3 && jobs.length) {
    const j = jobs.shift(); running++;
    j.fn().then(j.res, j.rej).finally(() => { running--; pump(); });
  }
}
export const jobCount = () => jobs.length + running;

// same file, whatever the spelling (C:/x, C:\\x, upper/lower case)
export const samePath = (a, b) => path.normalize(String(a || '')).toLowerCase() === path.normalize(String(b || '')).toLowerCase();

// small still of a source at one moment (cached), for lists of shots
const stills = new Map();
export function shotStill(m, t, w = 192) {
  const key = `${cacheKey(m.path)}_${Math.max(0, t).toFixed(2)}_${w}`, out = path.join(cacheDir('thumbs'), key + '.jpg'); if (stills.has(key)) return stills.get(key); if (fs.existsSync(out)) return Promise.resolve(out);
  const file = m.proxyPath && fs.existsSync(m.proxyPath) ? m.proxyPath : m.path, tmp = out.replace(/\.jpg$/, `.part${++stillNo}.jpg`);
  const job = addJob('Thumbnail', () => ffrun(['-ss', String(Math.max(0, t)), '-i', file, '-an', '-frames:v', '1', '-vf', `scale=${w}:-2`, '-q:v', '4', tmp]).then(() => { fs.renameSync(tmp, out); return out; }), 1).catch((e) => { try { fs.unlinkSync(tmp); } catch {} console.warn('still', m.name, e.message); return null; }).finally(() => stills.delete(key));
  stills.set(key, job); return job;
}
let stillNo = 0;

// ------------------------------------------------------------------ import
export async function importFiles(files, folderId = 'root') {
  const added = [];
  const list = [];
  for (const f of files) {
    try {
      if (fs.statSync(f).isDirectory()) { for (const x of fs.readdirSync(f)) list.push(path.join(f, x)); continue; }
    } catch { continue; }
    list.push(f);
  }
  for (const file of list) {
    const ext = path.extname(file).slice(1).toLowerCase();
    if (!ALL_EXT.includes(ext)) continue;
    const existing = store.p.media.find((m) => samePath(m.path, file));
    if (existing) { added.push(existing); continue; }
    try {
      const info = await probe(file);
      if (info.type === 'unknown') continue;
      if (IMAGE_EXT.includes(ext)) { info.type = 'image'; info.duration = 0; }
      const m = { id: uid('med'), name: path.basename(file), path: file, folder: folderId, added: Date.now(), ...info };
      store.edit('Import', (p) => { p.media.push(m); });
      added.push(m);
      prepareMedia(m);
    } catch (e) {
      console.error(e);
      bus.emit('toast', `Import fehlgeschlagen: ${path.basename(file)}`, 'err');
    }
  }
  return added;
}

// a clip that comes in by itself (clip watcher): no undo step of its own, and undoing something else does not take it out again
export function addMediaQuietly(m) {
  const j = JSON.stringify(m); for (const s of [...store.undoStack, ...store.redoStack, store._pending]) if (s) s.data = s.data.replace(/"media":\[(\]?)/, (_, end) => `"media":[${j}${end || ','}`);
  store.p.media.push(m); store.dirty = true; return m;
}
export function prepareMedia(m) {
  if (m.type === 'video' || m.type === 'image') {
    addJob('Thumbnail', async () => {
      const poster = await makePoster(m).catch(() => null);
      const strip = await makeFilmstrip(m).catch(() => null);
      thumbs.set(m.id, { poster, strip: strip?.file, count: strip?.count || 1 });
      if (strip?.file) { const im = new Image(); im.onload = () => bus.emit('thumbs'); im.src = fileUrl(strip.file); stripImages.set(m.id, im); }
      bus.emit('thumbs');
    }, 2).catch((e) => console.warn('thumbnail', m.name, e.message));
  }
  if (m.hasAudio || m.type === 'audio') {
    addJob('Waveform', async () => { const pk = await makePeaks(m); peaks.set(m.id, pk); bus.emit('thumbs'); }, 1).catch((e) => console.warn('waveform', m.name, e.message));
  }
  if (m.type === 'video') {
    const unsupported = ['prores', 'dnxhd', 'cfhd', 'mpeg2video', 'mpeg4', 'msmpeg4v3', 'wmv3', 'vc1', 'hap', 'mjpeg', 'qtrle', 'rawvideo', 'ffv1', 'h263', 'flv1', 'gif'].includes(m.vcodec) || (m.pixfmt || '').includes('422') || (m.pixfmt || '').includes('444') || (m.pixfmt || '').includes('10');
    if (m.proxyPath && fs.existsSync(m.proxyPath)) return;
    if (unsupported) createProxy(m); else if (settings.autoProxy) maybeProxy(m);
  }
}
// edit-friendly proxy when the original is heavy: above 1080p, high-fps 1080p+, or long GOP (few keyframes → slow seeking)
const proxyBusy = new Set(), proxyNotNeeded = new Set(), proxyChecking = new Set(), proxyFailed = new Set(); // failed: not again by itself in this session
window.__proxyBusy = () => proxyBusy.size + proxyChecking.size;
window.__proxyBusyPaths = () => new Set([...proxyBusy, ...proxyChecking]);
export async function maybeProxy(m) {
  if (m.type !== 'video' || m._proxying || proxyBusy.has(m.path) || proxyFailed.has(m.path) || proxyNotNeeded.has(m.path) || (m.proxyPath && fs.existsSync(m.proxyPath))) return;
  if (m.proxyPath) m.proxyPath = null;
  if (proxyChecking.has(m.path)) return; proxyChecking.add(m.path);
  try {
  let need = (m.height || 0) > 1080 || (m.width || 0) > 1920 || ((m.fps || 0) > 40 && (m.height || 0) >= 1080);
  if (!need && (m.duration || 0) > 4) { const { keyframeGap } = await import('./ffmpeg.js'); need = (await keyframeGap(m.path).catch(() => 0)) > 3; }
  if (need) createProxy(m); else proxyNotNeeded.add(m.path);
  } finally { proxyChecking.delete(m.path); }
}
// projects built or replaced through the API / scripts never pass the import → check on every change (debounced)
let scanT = null;
bus.on('changed', (l) => { if (l !== 'live') for (const m of store.p.media) if (m.proxyPath && !fs.existsSync(m.proxyPath)) m.proxyPath = null; if (settings.autoProxy === false) return; clearTimeout(scanT); scanT = setTimeout(() => { for (const m of store.p.media) if (m.type === 'video' && !(m.proxyPath && fs.existsSync(m.proxyPath)) && !proxyBusy.has(m.path) && !proxyFailed.has(m.path) && !proxyNotNeeded.has(m.path) && fs.existsSync(m.path)) maybeProxy(m); }, 1200); });
bus.on('project:loaded', () => { if (settings.autoProxy === false) return; setTimeout(() => { for (const m of store.p.media) if (m.type === 'video' && fs.existsSync(m.path)) maybeProxy(m); }, 800); });

export function createProxy(m, { again = false } = {}) {
  if (again) proxyFailed.delete(m.path); // asked for by hand
  if (m._proxying || proxyBusy.has(m.path) || proxyFailed.has(m.path) || !fs.existsSync(m.path)) return;
  m._proxying = true; proxyBusy.add(m.path);
  bus.emit('media:progress', m.id, 0);
  return addJob('Proxy', async () => {
    try {
      const p = await makeProxy(m, { height: Math.min(settings.proxyHeight || 720, m.height || 720), onProgress: (x) => bus.emit('media:progress', m.id, x) });
      const same = store.p.media.filter((x) => x.path === m.path); if (!same.length) same.push(m);
      for (const mm of same) mm.proxyPath = p; store.dirty = true;
      bus.emit('media:progress', m.id, null);
      bus.emit('toast', `Proxy fertig: ${m.name}`, 'ok');
      bus.emit('changed', 'proxy');
    } finally { m._proxying = false; proxyBusy.delete(m.path); bus.emit('media:progress', m.id, null); }
  }, 0).catch((e) => {
    proxyFailed.add(m.path); console.warn('proxy', m.name, e.message);
    bus.emit('toast', `Proxy für ${m.name} ging nicht – es läuft mit dem Original weiter`, 'err');
  });
}

// ------------------------------------------------------------------ cache cleaning
// Only what VELOX builds again by itself. Results that projects use as media (AI slow motion, cutouts, stems, stabilised clips …) stay.
const TEMP_CACHE = ['proxies', 'reversed', 'tmp', 'preview'];
function tempFiles() {
  const root = path.join(paths.userData, 'cache'), out = [];
  const walk = (d) => { let l = []; try { l = fs.readdirSync(d, { withFileTypes: true }); } catch {} for (const e of l) { const f = path.join(d, e.name); if (e.isDirectory()) walk(f); else { try { out.push({ f, size: fs.statSync(f).size }); } catch {} } } };
  TEMP_CACHE.forEach((s) => walk(path.join(root, s)));
  try { for (const n of fs.readdirSync(path.join(root, 'rife'))) if (/_(in|out)$/.test(n)) walk(path.join(root, 'rife', n)); } catch {} // single frames of aborted slow motions
  return out;
}
export const cacheSize = () => tempFiles().reduce((s, x) => s + x.size, 0);
export async function clearCache() {
  for (const m of store.p.media) m.proxyPath = null; // the preview lets go of the files first
  bus.emit('cache:clear'); bus.emit('changed', 'proxy');
  await new Promise((r) => setTimeout(r, 700));
  let freed = 0, left = 0;
  for (const x of tempFiles()) { try { fs.unlinkSync(x.f); freed += x.size; } catch { left += x.size; } }
  return { freed, left };
}

export function ensureMediaCaches() {
  for (const m of store.p.media) if (!thumbs.has(m.id) && fs.existsSync(m.path)) prepareMedia(m);
}

// ------------------------------------------------------------------ timeline insertion
export function trackForKind(kind, preferId) {
  const t = preferId && store.track(preferId);
  if (t && t.kind === kind) return t;
  return store.p.tracks.find((x) => x.kind === kind);
}

// insert media at time on given video track; creates linked audio
// first clip of a fresh project decides frame rate (and orientation, if the user kept the default)
function adoptFormat(p, m) {
  if (!p.settings.autoFormat || p.clips.length || m.type !== 'video' || !m.width) return;
  const std = [23.976, 24, 25, 29.97, 30, 50, 59.94, 60, 120];
  if (m.fps) p.settings.fps = std.reduce((a, b) => (Math.abs(b - m.fps) < Math.abs(a - m.fps) ? b : a));
  const landscape = p.settings.width >= p.settings.height;
  if (landscape && m.height > m.width * 1.2) { p.settings.width = 1080; p.settings.height = 1920; }
  p.settings.autoFormat = false;
  bus.emit('changed', 'settings');
}
export function placeMedia(p, m, t, { videoTrackId, audioTrackId, insert = false, inPoint = 0, outPoint = null } = {}) {
  adoptFormat(p, m);
  const fps = p.settings.fps;
  t = Math.round(t * fps) / fps;
  const dur = m.type === 'image' ? settings.defaultStillDur : Math.max(1 / fps, (outPoint ?? m.duration) - inPoint);
  const linkId = m.type === 'video' && m.hasAudio ? uid('lnk') : null;
  const created = [];
  const vTrack = (videoTrackId && p.tracks.find((x) => x.id === videoTrackId && x.kind === 'video')) || p.tracks.find((x) => x.kind === 'video');
  const aTrack = (audioTrackId && p.tracks.find((x) => x.id === audioTrackId && x.kind === 'audio')) || (m.type === 'audio' ? freeAudioTrack(p, t, t + dur) : p.tracks.find((x) => x.kind === 'audio'));
  if (insert) {
    for (const tr of p.tracks) {
      if (tr.locked) continue;
      // everything from t on moves right (the caller has split the pictures at t; a song running through stays whole)
      for (const c of p.clips) if (c.trackId === tr.id && c.start >= t - 1e-4) c.start += dur;
    }
  }
  if (m.type === 'video' || m.type === 'image') {
    clearRange(p, vTrack.id, t, t + dur);
    const c = newClip({ trackId: vTrack.id, type: m.type, mediaId: m.id, name: m.name, start: t, dur, in: inPoint, linkId });
    p.clips.push(c); created.push(c);
  }
  if (m.type === 'audio' || (m.type === 'video' && m.hasAudio)) {
    const c = newClip({ trackId: audioSpot(p, aTrack?.id, t, t + dur), type: 'audio', mediaId: m.id, name: m.name, start: t, dur, in: inPoint, linkId });
    p.clips.push(c); created.push(c);
  }
  return created;
}

export function appendToMain(p, medias) {
  const main = p.tracks.find((x) => x.kind === 'video');
  let t = p.clips.filter((c) => c.trackId === main.id).reduce((m, c) => Math.max(m, clipEnd(c)), 0);
  const out = [];
  for (const m of medias) {
    if (m.type === 'audio') { const aTrack = p.tracks.find((x) => x.kind === 'audio'); const end = p.clips.filter((c) => c.trackId === aTrack.id).reduce((mm, c) => Math.max(mm, clipEnd(c)), 0); out.push(...placeMedia(p, m, end)); continue; }
    const cs = placeMedia(p, m, t, { videoTrackId: main.id });
    out.push(...cs);
    t += cs[0]?.dur || 0;
  }
  return out;
}

export function addTextClip(p, t, textProps = {}, dur = 3, trackId = null) {
  let tr = trackId ? p.tracks.find((x) => x.id === trackId) : null;
  if (!tr || tr.kind !== 'video') tr = freeVideoTrack(p, t, t + dur, 1);
  const c = newClip({ trackId: tr.id, type: 'text', name: (textProps.content || 'Text').slice(0, 30), start: t, dur, text: Object.assign(defaultText(), textProps) });
  p.clips.push(c);
  return c;
}
export function addSolidClip(p, t, color = '#000000', dur = 3, type = 'solid', gradient = '') {
  const tr = freeVideoTrack(p, t, t + dur, 1);
  const c = newClip({ trackId: tr.id, type, name: type === 'adjust' ? 'Einstellungsebene' : 'Farbfläche', start: t, dur, solid: { color, gradient } });
  p.clips.push(c);
  return c;
}
// first video track above minIndex that is free in [a,b); creates one if needed
export function freeVideoTrack(p, a, b, minIndex = 0) {
  const vt = p.tracks.filter((x) => x.kind === 'video');
  for (let i = minIndex; i < vt.length; i++) {
    if (vt[i].locked) continue;
    if (!p.clips.some((c) => c.trackId === vt[i].id && c.start < b - 1e-4 && clipEnd(c) > a + 1e-4)) return vt[i];
  }
  const nt = newTrack(p, 'video');
  const lastV = p.tracks.lastIndexOf(vt[vt.length - 1]);
  p.tracks.splice(lastV + 1, 0, nt);
  return nt;
}
export function freeAudioTrack(p, a, b) { const id = audioSpot(p, null, a, b); return p.tracks.find((t) => t.id === id); }
export { rippleTrack };

export function addShapeClip(p, t, shape = {}, dur = 3) {
  const tr = freeVideoTrack(p, t, t + dur, 1);
  const c = newClip({ trackId: tr.id, type: 'shape', name: shape.label || shape.kind || 'Form', start: t, dur, shape: Object.assign(defaultShape(shape.kind || 'rect'), shape) });
  p.clips.push(c); return c;
}
