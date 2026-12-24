// Clip watcher: looks into the export folders of the Rockstar Editor every few seconds. A new recording is measured as soon
// as its file is complete (shotmap.js) and gets a verdict: clean, or what is wrong with which shot, while the editor is
// still open and the shot can be taken again. No folder is kept open and the measuring runs at the lowest priority, the
// game keeps the computer. Events: 'clips' (list changed), 'clip:new' (clip, { live, left }).
import { settings, paths, writeFileSafe } from './settings.js';
import { bus, debounce } from './util.js';
import { L } from './i18n.js';
import { probe } from './ffmpeg.js';
import { VIDEO_EXT } from './media.js';
import { low, stat } from './findmedia.js';
import { shotMap } from '../ai/shotmap.js';
import { shotsOf, whyText } from '../ai/clipclean.js';
const fs = require('fs');
const path = require('path');

const LOOK = 4000, SOON = 1000, CALM = 2, GIVE_UP = 15 * 60e3, KEEP = 72 * 3600e3, LONG = 600; // ms between looks, while a file grows, quiet looks before it counts as complete …
const born = Date.now(), waiting = new Map(), queue = []; // files still being written: key → { file, size, mtime, calm, since, tries, next }
let S = null, since = 0, timer = null, looking = false, working = null, exporting = false;

const file = () => path.join(paths.userData, 'clipwatch.json');
const load = () => { if (S) return S; let j = null; try { j = JSON.parse(fs.readFileSync(file(), 'utf8')); } catch {} S = { last: +j?.last || 0, seen: j?.seen && typeof j.seen === 'object' ? j.seen : {}, clips: Array.isArray(j?.clips) ? j.clips : [] }; since = S.last || born; return S; };
function saveNow() { try { S.last = Math.max(S.last, born); S.clips = S.clips.slice(-60); const k = Object.keys(S.seen); if (k.length > 1500) for (const x of k.slice(0, k.length - 1500)) delete S.seen[x]; writeFileSafe(file(), JSON.stringify(S)); } catch (e) { console.warn('clip watcher', e.message); } }
const save = debounce(saveNow, 300);

// ------------------------------------------------------------------ folders
export const autoFolders = () => [path.join(paths.videos || '', 'WR Exports'), path.join(process.env.LOCALAPPDATA || paths.home || '', 'Rockstar Games', 'GTA V', 'videos', 'rendered')];
export const watchFolders = () => (settings.watchFolders?.length ? settings.watchFolders : autoFolders()).filter((d) => d && stat(d)?.isDirectory());
async function videosIn(dir, deep = 1) {
  let e; try { e = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return []; } const out = [];
  for (const x of e) {
    const f = path.join(dir, x.name); if (x.isDirectory()) { if (deep && !x.name.startsWith('.')) out.push(...(await videosIn(f, deep - 1))); continue; }
    if (!VIDEO_EXT.includes(path.extname(x.name).slice(1).toLowerCase()) || /^~|\.velox-teil/i.test(x.name)) continue;
    try { const s = await fs.promises.stat(f); out.push({ file: f, size: s.size, mtime: s.mtimeMs }); } catch {}
  }
  return out;
}

// ------------------------------------------------------------------ looking
async function look() {
  if (looking || settings.clipWatch === false) return; looking = true; load(); const before = [...waiting.keys()].join('|');
  try {
    const here = new Set();
    for (const d of watchFolders()) for (const f of await videosIn(d)) {
      const k = low(f.file), s = S.seen[k]; here.add(k); if (s && s[0] === f.size && s[1] === f.mtime) { waiting.delete(k); continue; }
      let w = waiting.get(k);
      if (!w) { if (f.mtime <= (s ? s[1] : since)) { S.seen[k] = [f.size, f.mtime]; save(); continue; } waiting.set(k, (w = { ...f, calm: 0, since: Date.now(), tries: 0, next: 0 })); continue; } // older than the last run: known, moved or copied here
      if (w.size !== f.size || w.mtime !== f.mtime) { Object.assign(w, f, { calm: 0, since: Date.now(), tries: 0, next: 0 }); continue; }
      if (++w.calm < CALM || Date.now() < w.next) continue;
      let i = null; try { i = await probe(f.file); } catch {}
      const n = stat(f.file); if (!n || n.size !== f.size || n.mtimeMs !== f.mtime) continue;
      if (i?.type === 'video' && i.duration > 0.3) { waiting.delete(k); S.seen[k] = [f.size, f.mtime]; save(); queue.push({ ...f, info: i }); work(); continue; }
      w.next = Date.now() + Math.min(30e3, 2000 * 2 ** w.tries++); if (Date.now() - w.since < GIVE_UP) continue; // the index of an MP4 is written last: not readable yet
      waiting.delete(k); S.seen[k] = [f.size, f.mtime]; put({ file: f.file, name: path.basename(f.file), size: f.size, mtime: f.mtime, at: Date.now(), broken: true, shots: [] }, f);
    }
    for (const k of [...waiting.keys()]) if (!here.has(k)) waiting.delete(k);
  } catch (e) { console.warn('clip watcher', e); } finally { looking = false; if ([...waiting.keys()].join('|') !== before) bus.emit('clips'); plan(); }
}
const plan = () => { clearTimeout(timer); timer = setTimeout(look, waiting.size ? SOON : LOOK); };

// ------------------------------------------------------------------ measuring, one clip after the other, never beside an export
async function work() {
  if (working) return;
  while ((working = queue.shift())) {
    const f = working; bus.emit('clips'); while (exporting) await new Promise((r) => setTimeout(r, 1000));
    const c = { file: f.file, name: path.basename(f.file), size: f.size, mtime: f.mtime, at: Date.now(), duration: f.info.duration, width: f.info.width, height: f.info.height, fps: f.info.fps, shots: [] };
    if (c.duration > LONG) c.long = true;
    else try { c.shots = shotsOf(await shotMap({ ...f.info, name: c.name, path: f.file }, { whole: true, low: true })).map((s) => ({ n: s.n, from: +s.from.toFixed(2), to: +s.to.toFixed(2), dir: s.dir, ok: s.ok, why: s.why, ...(s.ok && s.dim ? { dim: true } : {}) })); } catch (e) { c.error = e.message; }
    put(c, f);
  }
  working = null; bus.emit('clips');
}
function put(c, f) { load(); const k = low(c.file), old = S.clips.find((x) => low(x.file) === k); if (old) c.again = true; S.clips = S.clips.filter((x) => x !== old); S.clips.push(c); save(); bus.emit('clip:new', c, { live: f.mtime > born, left: queue.length }); bus.emit('clips'); }

// ------------------------------------------------------------------ for the user interface and the API
// what the result says: level ok | part | bad, text for the list, the same in a few words to be spoken
export function verdict(c) {
  const n = c.shots.length, good = c.shots.filter((s) => s.ok), bad = c.shots.filter((s) => !s.ok), many = n > 1;
  if (c.broken) return { level: 'bad', text: L('lässt sich nicht lesen, Export abgebrochen?', 'cannot be read, export cancelled?'), say: L('kaputt', 'broken') };
  if (c.long) return { level: 'ok', text: L(`lange Aufnahme (${Math.round(c.duration / 60)} min), nicht geprüft`, `long recording (${Math.round(c.duration / 60)} min), not checked`), say: L('ist da', 'is here') };
  if (c.error || !n) return { level: 'part', text: L('Kamera nicht erkannt', 'Camera not recognised'), say: L('ist da, Kamera nicht erkannt', 'is here, camera not recognised') };
  const why = new Map(); for (const s of bad) for (const w of s.why) why.set(w, [...(why.get(w) || []), s.n]);
  const list = [...why].map(([w, k]) => (many ? `Shot ${k.join(', ')}: ` : '') + whyText(w)).join(' · '), dim = good.filter((s) => s.dim).map((s) => s.n), dark = dim.length ? ' · ' + (many ? `Shot ${dim.join(', ')} ` : '') + L('etwas dunkel', 'a bit dark') : '';
  if (!bad.length) return { level: 'ok', text: L('sauber', 'clean') + (many ? ` · ${n} Shots` : '') + dark, say: L('sauber', 'clean') + (dim.length ? L(', etwas dunkel', ', a bit dark') : '') };
  const short = [...why].slice(0, 2).map(([w, k]) => (many && good.length ? `Shot ${k.join(L(' und ', ' and '))} ` : '') + whyText(w)).join(', ');
  return good.length ? { level: 'part', text: L(`${good.length} von ${n} Shots sauber`, `${good.length} of ${n} shots clean`) + ' · ' + list + dark, say: short } : { level: 'bad', text: (many ? L('kein sauberer Shot', 'no clean shot') + ' · ' : '') + list, say: L('neu aufnehmen, ', 'record again, ') + short };
}
export const allClips = () => load().clips.filter((c) => Date.now() - c.at < KEEP && stat(c.file)).sort((a, b) => b.mtime - a.mtime);
export const newClips = () => allClips().filter((c) => !c.taken && !c.hidden); // not in a project yet
export const growing = () => [...[...waiting.values()].map((w) => ({ name: path.basename(w.file), size: w.size })), ...(working ? [{ name: path.basename(working.file), check: true }] : []), ...queue.map((q) => ({ name: path.basename(q.file), check: true }))];
export function mark(list, data) { let n = 0; for (const c of list) for (const [k, v] of Object.entries(data)) if (c[k] !== v) { c[k] = v; n++; } if (n) { save(); bus.emit('clips'); } return n; }
export function forgetRecording(f) { const s = stat(f); if (s) { load().seen[low(f)] = [s.size, s.mtimeMs]; save(); } } // a file VELOX wrote itself is no new clip

bus.on('export:start', () => { exporting = true; }); bus.on('export:end', () => { exporting = false; }); bus.on('export:done', forgetRecording);
bus.on('settings', (k) => { if (k === 'clipWatch' || k === 'watchFolders') { if (k === 'watchFolders') { load(); since = Date.now(); } waiting.clear(); clearTimeout(timer); if (settings.clipWatch !== false) look(); bus.emit('clips'); } });
window.addEventListener('beforeunload', () => { if (S) saveNow(); });
export function startWatch() { load(); timer = setTimeout(look, 1500); }
