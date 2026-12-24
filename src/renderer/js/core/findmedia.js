// Clips that were moved (tidied away to another drive, folder renamed …): VELOX finds them again by itself.
// The same name is not enough: exports are called WR_Clip_1 for every edit. A file counts only when its preview file proves it
// (made from path + size + date, a move changes only the path) or when length, picture size and – if known – file size fit.
import { store } from './project.js';
import { settings, setSetting, paths } from './settings.js';
import { probe, cacheDir, cacheKey, keyAt, keepKey, keptKey, keptFrom } from './ffmpeg.js';
import { ensureMediaCaches, thumbs, peaks, stripImages, IMAGE_EXT } from './media.js';
import { bus } from './util.js';
import { L } from './i18n.js';
import { registerCommands } from './commands.js';
import { isEditorExport } from '../ai/shotmap.js';
import { toast } from '../ui/dialogs.js';
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

export const low = (f) => path.normalize(String(f || '')).replace(/[\\/]+$/, '').toLowerCase();
export const stat = (f) => { try { return fs.statSync(f); } catch { return null; } };
const isRoot = (d) => path.dirname(d) === d;
// all clips of the project, those in other sequences too
export const usedMedia = (p = store.p) => new Set([...p.clips, ...(p.sequences || []).flatMap((s) => s.clips || [])].map((c) => c.mediaId).filter(Boolean));

// ------------------------------------------------------------------ is it the same clip?
const infos = new Map();
async function info(file, st = stat(file)) {
  if (!st) return null; const k = `${low(file)}|${st.size}|${st.mtimeMs}`;
  if (!infos.has(k)) infos.set(k, probe(file).then((i) => (IMAGE_EXT.includes(path.extname(file).slice(1).toLowerCase()) ? { ...i, type: 'image', duration: 0 } : i)).catch(() => null));
  return infos.get(k);
}
const sameLength = (m, i) => m.type === 'image' || !(m.duration > 0) || Math.abs(m.duration - i.duration) < (m.type === 'audio' ? 0.3 : 0.045);
const fits = (m, i) => !!i && i.type === m.type && sameLength(m, i) && (m.type === 'audio' || !m.width || (m.width === i.width && m.height === i.height)) && (!m.size || !i.size || m.size === i.size);
const proxyKey = (m) => path.basename(m.proxyPath || '').split('_')[0];
// key of the previews of a file that once lay at the place the project remembers
function oldKey(m, file, st, keys) {
  const k = keptKey(file); if (k && k[1] === st.size && k[2] === st.mtimeMs && low(k[3]) === low(m.path)) return k[0];
  return [...new Set([m.path, m.path.replace(/\//g, '\\'), m.path.replace(/\\/g, '/')])].map((p) => keyAt(p, st)).find((x) => keys.has(x) || x === proxyKey(m)) || null;
}
async function pick(m, files, keys) {
  const ok = [];
  for (const file of files) { const st = stat(file); if (!st?.isFile()) continue; const key = oldKey(m, file, st, keys); if (key && key === proxyKey(m)) return { file, key }; if (fits(m, await info(file, st))) ok.push({ file, key, size: st.size }); }
  for (const l of [ok.filter((x) => x.key), ok]) if (l.length && l.every((x) => x.size === l[0].size)) return l[0]; // two different files fit: the user decides
  return null;
}
const cacheKeys = () => { const s = new Set(); for (const d of ['thumbs', 'peaks', 'shots', 'proxies']) try { for (const n of fs.readdirSync(cacheDir(d))) s.add(n.slice(0, 16)); } catch {} return s; };
// The name is there but it holds another recording. Cheap signs first, the length only when they say nothing.
async function replaced(m) {
  const st = stat(m.path); if (!st || m.type === 'image' || !(m.duration > 0)) return false;
  if (m.size ? m.size === st.size : m.proxyPath && proxyKey(m) === cacheKey(m.path)) return false;
  const i = await info(m.path, st); return !!i && (i.type !== m.type || !sameLength(m, i));
}

// ------------------------------------------------------------------ where to look
const SKIP = /^(windows|program files( \(x86\))?|programdata|\$.*|system volume information|recovery|perflogs|node_modules|appdata|\..+|steamapps|steamlibrary|xboxgames|windowsapps|msocache|__pycache__)$/i;
// breadth first; `done` is asked after every level and may end the search
async function scan(roots, depth, want, hits, { max = 20000, until = Infinity, done } = {}) {
  let level = roots, n = 0; const seen = new Set();
  for (let d = 0; d <= depth && level.length; d++) {
    const next = []; let i = 0;
    await Promise.all(Array.from({ length: 6 }, async () => {
      while (i < level.length && n < max && performance.now() < until) {
        const dir = level[i++], k = low(dir); if (seen.has(k)) continue; seen.add(k); n++;
        let l = []; try { l = await fs.promises.readdir(dir, { withFileTypes: true }); } catch {}
        for (const e of l) { if (e.isDirectory()) { if (!SKIP.test(e.name)) next.push(path.join(dir, e.name)); } else { const f = e.name.toLowerCase(); if (want.has(f)) { if (!hits.has(f)) hits.set(f, []); hits.get(f).push(path.join(dir, e.name)); } } }
      }
    }));
    if (await done()) return; level = next;
  }
}
const userDirs = () => [paths.videos, paths.desktop, paths.documents, paths.home && path.join(paths.home, 'Downloads'), paths.music, paths.velox].filter(Boolean);
let fixed = null; // built-in drives without the one Windows is on (network drives can hang for half a minute)
const drives = () => (fixed ||= new Promise((res) => execFile('powershell', ['-NoProfile', '-NonInteractive', '-Command', "[IO.DriveInfo]::GetDrives() | ? { $_.DriveType -eq 'Fixed' -and $_.IsReady } | % { $_.Name }"], { windowsHide: true, timeout: 8000 }, (e, out) => res(String(out || '').split(/\r?\n/).map((s) => s.trim()).filter((s) => /^[A-Z]:\\$/i.test(s) && low(s) !== low(path.parse(paths.home || 'C:\\').root))))));
// Folders where clips were found or tidied to come first next time. Archives have one folder per edit, so the one above counts –
// unless that is a drive or a big personal folder.
export function rememberFolder(dir) {
  const up = path.dirname(dir), d = isRoot(up) || userDirs().some((x) => low(x) === low(up)) || low(up) === low(paths.home) ? dir : up;
  if (isRoot(d)) return; const inside = (a, b) => low(a) === low(b) || low(a).startsWith(low(b) + path.sep);
  const list = settings.clipFolders || []; if (list[0] && inside(d, list[0])) return;
  setSetting('clipFolders', [list.find((x) => inside(d, x)) || d, ...list.filter((x) => !inside(d, x) && !inside(x, d))].slice(0, 12));
}

// media entries → Map(id → { file, key })
export async function searchMoved(list, { folders = null, quick = false } = {}) {
  const found = new Map(), keys = cacheKeys(), tried = new Set(), name = (m) => path.basename(m.path).toLowerCase(); let open = [...list];
  const stage = async (roots, depth, o = {}) => {
    const seen = new Set(); roots = roots.filter((d) => d && !seen.has(low(d)) && seen.add(low(d)) && stat(d)?.isDirectory()); if (!open.length || !roots.length) return;
    const hits = new Map(), done = async () => {
      for (const m of [...open]) {
        const h = (hits.get(name(m)) || []).filter((f) => low(f) !== low(m.path)), k = m.id + '|' + h.join('|'); if (!h.length || tried.has(k)) continue; tried.add(k);
        const r = await pick(m, h, keys); if (r) { found.set(m.id, r); open = open.filter((x) => x !== m); }
      }
      return !open.length;
    };
    await scan(roots, depth, new Set(open.map(name)), hits, { ...o, done });
  };
  if (folders) { await stage(folders, 6); return found; }
  for (const m of [...open]) { const r = await pick(m, keptFrom(m.path).filter((f) => stat(f) && low(f) !== low(m.path)), keys); if (r) { found.set(m.id, r); open = open.filter((x) => x !== m); } } // moved by VELOX itself or found before
  await stage(settings.clipFolders || [], 3);
  const above = (f) => { let d = path.dirname(f); while (!isRoot(d) && !stat(d)) d = path.dirname(d); return isRoot(d) ? null : d; }; // the nearest folder that still exists
  const near = [...new Set(list.map((m) => above(m.path)).filter(Boolean))], beside = near.map((d) => path.dirname(d)).filter((d) => !isRoot(d) && low(d) !== low(paths.home)); // the old folder and the ones beside it
  await stage([store.filePath && path.dirname(store.filePath), ...store.p.media.filter((m) => stat(m.path)).map((m) => path.dirname(m.path)), ...near, ...beside, settings.archiveFolder, settings.exportDir, settings.songFolder, ...(settings.watchFolders || [])], 2, { max: 3000 });
  await stage(userDirs(), 4, { max: 6000 });
  if (open.length && !quick) await stage(await drives(), 4, { until: performance.now() + 25000 });
  return found;
}

// ------------------------------------------------------------------ link again
// Not an undo step: nothing was edited. The steps in the history get the new place as well, otherwise undo would lose the clips again.
export function linkMoved(found) {
  let n = 0; const steps = [...store.undoStack, ...store.redoStack, store._pending].filter(Boolean);
  for (const m of store.p.media) {
    const f = found.get(m.id); if (!f || !stat(f.file)) continue;
    const editor = !!m.editor || isEditorExport(m), old = m.path, a = `"path":${JSON.stringify(old)}`, b = `"path":${JSON.stringify(f.file)}${editor && !m.editor ? ',"editor":true' : ''}`;
    if (f.key) keepKey(f.file, f.key, old); // previews, waveforms and clip maps stay valid
    if (m.proxyPath && proxyKey(m) !== cacheKey(f.file)) m.proxyPath = null;
    m.path = f.file; m.size = stat(f.file).size; if (editor) m.editor = true; n++;
    for (const s of steps) if (s.data.includes(a)) s.data = s.data.split(a).join(b);
    forgetPreviews(m); rememberFolder(path.dirname(f.file));
  }
  if (n) { ensureMediaCaches(); bus.emit('changed', 'relink'); }
  return n;
}
function forgetPreviews(m) { thumbs.delete(m.id); peaks.delete(m.id); stripImages.delete(m.id); bus.emit('media:replaced', m.id); }
// the file under the same name is a new recording: take over its data and build its previews
export async function refreshMedia(m, { quiet = false } = {}) {
  const st = stat(m.path), i = await info(m.path, st), x = store.media(m.id); if (!i || !x || i.type !== x.type) return false;
  const fresh = Object.fromEntries(Object.entries(i).filter(([, v]) => v !== null)); Object.assign(x, fresh, { proxyPath: x.proxyPath && proxyKey(x) === cacheKey(x.path) ? x.proxyPath : null });
  forgetPreviews(x); ensureMediaCaches(); bus.emit('changed', 'relink'); if (!quiet) store.dirty = true; return true;
}

// ------------------------------------------------------------------ after opening a project
let turn = 0; bus.on('project:loaded', () => turn++);
const where = (list) => { const d = [...new Set(list.map((f) => path.dirname(f)))]; return d.length === 1 ? d[0] : path.dirname(d[0]) === path.dirname(d[1]) ? path.dirname(d[0]) : `${d[0]} …`; };
// → { found, missing:[media], other:[media] }; `other` = the name holds a different recording and the right one was not found
export async function healMedia({ quick = false, folders = null } = {}) {
  const my = turn, all = store.p.media.filter((m) => m.path && path.isAbsolute(m.path)), gone = all.filter((m) => !stat(m.path)), there = all.filter((m) => !gone.includes(m)), other = [];
  await Promise.all(there.map(async (m) => {
    if (await replaced(m)) { other.push(m); return; } const x = store.media(m.id), st = stat(m.path); if (my !== turn || !x || !st) return;
    if (!x.size) x.size = st.size; else if (x.size !== st.size) { await refreshMedia(x, { quiet: true }); return; } // rendered again with the same length
    if (x.proxyPath && proxyKey(x) !== cacheKey(x.path) && /^[0-9a-f]{16}$/.test(proxyKey(x))) { x.proxyPath = null; forgetPreviews(x); ensureMediaCaches(); }
  }));
  if (my !== turn || (!gone.length && !other.length)) return { found: 0, missing: [], other: [] };
  const wait = setTimeout(() => my === turn && toast(L(`Suche ${gone.length + other.length} verschobene ${gone.length + other.length === 1 ? 'Datei' : 'Dateien'}…`, `Looking for ${gone.length + other.length} moved file(s)…`)), 1500);
  let found; try { found = await searchMoved([...gone, ...other], { quick, folders }); } finally { clearTimeout(wait); }
  if (my !== turn) return { found: 0, missing: [], other: [] };
  const n = linkMoved(found), left = (l) => l.filter((m) => !found.has(m.id)).map((m) => store.media(m.id)).filter(Boolean);
  if (n) toast(L(`${n === 1 ? 'Ein verschobener Clip' : n + ' verschobene Clips'} wiedergefunden: `, `${n} moved clip(s) found again: `) + where([...found.values()].map((f) => f.file)), 'ok', 5000);
  return { found: n, missing: left(gone), other: left(other) };
}

registerCommands([
  { id: 'findClips', name: { de: 'Verschobene Clips suchen', en: 'Find moved clips' }, cat: 'file', args: '{ folder? }', run: async ({ folder } = {}) => {
    const r = await healMedia({ folders: folder ? [folder] : null }); if (!r.found && !r.missing.length && !r.other.length) toast(L('Alle Clips sind da', 'All clips are there'), 'ok');
    if (!folder && (r.missing.length || r.other.length)) (await import('./fileops.js')).askMissing(r);
    return { found: r.found, missing: r.missing.map((m) => m.path), other: r.other.map((m) => m.path) };
  } },
]);
