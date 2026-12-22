// Project files: new / open / save / save as, autosave + crash recovery, project packaging.
import { store, repairProject } from './project.js';
import { bus, el, deepClone, uid } from './util.js';
import { settings, paths, addRecent, writeFileSafe } from './settings.js';
import { L } from './i18n.js';
import { registerCommands } from './commands.js';
import { ensureMediaCaches, samePath } from './media.js';
import { modal, toast, confirmBox } from '../ui/dialogs.js';
const { ipcRenderer } = require('electron');
const fs = require('fs');
const path = require('path');

export const EXT = 'velox';

function serialize(p) { const c = deepClone(p); for (const m of c.media) { delete m._proxying; } return JSON.stringify(c, null, 1); }

export async function saveProject(as = false) {
  let file = store.filePath;
  if (!file || as) {
    const r = await ipcRenderer.invoke('dialog:save', { defaultPath: path.join(paths.projects, (store.p.name || 'Projekt') + '.' + EXT), filters: [{ name: 'VELOX Projekt', extensions: [EXT] }] });
    if (r.canceled) return false;
    file = r.filePath;
    if (store.p.name === 'Unbenanntes Projekt') store.p.name = path.basename(file, '.' + EXT);
  }
  const data = serialize(store.p);
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, data);
  if (fs.existsSync(file)) { try { fs.copyFileSync(file, file + '.bak'); } catch {} }
  fs.renameSync(tmp, file);
  store.filePath = file; store.dirty = false;
  addRecent(file);
  bus.emit('saved', file);
  toast(L('Gespeichert: ', 'Saved: ') + path.basename(file), 'ok', 1800);
  return true;
}

export async function openProject(file) {
  if (!(await confirmDiscard())) return false;
  if (!file) {
    const r = await ipcRenderer.invoke('dialog:open', { defaultPath: paths.projects, filters: [{ name: 'VELOX Projekt', extensions: [EXT, 'json'] }], properties: ['openFile'] });
    if (r.canceled) return false; file = r.filePaths[0];
  }
  let raw;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) {
    // corrupted → try backup
    const bak = file + '.bak';
    if (fs.existsSync(bak) && (await confirmBox(L('Projektdatei ist beschädigt. Sicherung (.bak) laden?', 'Project file is corrupted. Load backup (.bak)?')))) raw = JSON.parse(fs.readFileSync(bak, 'utf8'));
    else { toast(L('Projekt konnte nicht geladen werden: ', 'Could not load project: ') + e.message, 'err'); return false; }
  }
  const before = (raw.clips || []).length;
  store.load(raw, file);
  const dropped = before - store.p.clips.length;
  addRecent(file);
  ensureMediaCaches();
  checkMissingMedia();
  if (dropped > 0) toast(L(`${dropped} beschädigte Clips wurden repariert/entfernt`, `${dropped} damaged clips were repaired/removed`), 'err', 6000);
  return true;
}

export async function newProjectDialog(force = false) {
  if (!force && !(await confirmDiscard())) return;
  const { showHome } = await import('../ui/home.js'); showHome({ closable: !force });
}

async function confirmDiscard() {
  if (!store.dirty || !(store.p.clips.length || (store.p.sequences || []).some((q) => q.clips.length))) return true;
  return new Promise((res) => modal({ title: L('Ungespeicherte Änderungen', 'Unsaved changes'), body: L('Änderungen am aktuellen Projekt speichern?', 'Save changes to the current project?'),
    buttons: [{ label: L('Abbrechen', 'Cancel'), value: null }, { label: L('Verwerfen', 'Discard'), value: 'discard', cls: 'danger' }, { label: L('Speichern', 'Save'), cls: 'primary', onClick: async () => ((await saveProject()) ? 'saved' : false) }],
    onClose: (v) => res(v === 'discard' || v === 'saved') }));
}
export { confirmDiscard };

function checkMissingMedia() {
  const missing = store.p.media.filter((m) => !fs.existsSync(m.path));
  if (!missing.length) return;
  modal({ title: L('Fehlende Medien', 'Missing media'), body: el('div', { style: { maxWidth: '560px' } }, el('p', {}, L(`${missing.length} Datei(en) nicht gefunden. Ordner wählen, in dem gesucht werden soll:`, `${missing.length} file(s) not found. Choose a folder to search:`)),
    el('div', { class: 'muted', style: { maxHeight: '160px', overflow: 'auto' } }, ...missing.map((m) => el('div', {}, m.path)))),
    buttons: [{ label: L('Später', 'Later'), value: null }, { label: L('Ordner durchsuchen…', 'Search folder…'), cls: 'primary', onClick: async () => {
      const r = await ipcRenderer.invoke('dialog:open', { properties: ['openDirectory'] }); if (r.canceled) return false;
      const index = new Map(); const walk = (d, depth = 0) => { if (depth > 5) return; for (const f of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, f.name); if (f.isDirectory()) walk(p, depth + 1); else index.set(f.name.toLowerCase(), p); } };
      try { walk(r.filePaths[0]); } catch {}
      let n = 0; store.edit('Neu verknüpfen', () => { for (const m of missing) { const p = index.get(path.basename(m.path).toLowerCase()); if (p) { m.path = p; m.proxyPath = null; n++; } } });
      toast(L(`${n} von ${missing.length} Dateien neu verknüpft`, `${n} of ${missing.length} relinked`), n ? 'ok' : 'err'); ensureMediaCaches();
    } }] });
}

// ------------------------------------------------------------------ autosave & recovery
const mtime = (f) => { try { return fs.statSync(f).mtimeMs; } catch { return 0; } };
let autosaveTimer = null;
export function startAutosave() {
  clearInterval(autosaveTimer);
  autosaveTimer = setInterval(() => {
    if (!store.dirty) return;
    try {
      const dir = path.join(paths.userData, 'autosave');
      const f = path.join(dir, `autosave_${store.p.id}.velox`);
      writeFileSafe(f, JSON.stringify({ ...store.p, __filePath: store.filePath }));
      // keep the 10 newest
      const all = fs.readdirSync(dir).map((n) => path.join(dir, n)).sort((a, b) => mtime(b) - mtime(a));
      all.slice(10).forEach((x) => { try { fs.unlinkSync(x); } catch {} });
      if (store.filePath) writeFileSafe(store.filePath + '.autosave', JSON.stringify(store.p));
      bus.emit('autosaved');
    } catch (e) { console.warn('autosave', e); }
  }, Math.max(15, settings.autosaveSec) * 1000);
}
export async function checkRecovery() {
  const marker = path.join(paths.userData, 'clean-exit');
  const dir = path.join(paths.userData, 'autosave');
  const num = (x) => { try { return +fs.readFileSync(x, 'utf8') || 0; } catch { return 0; } };
  // only states written during the session that crashed: older files were already saved, declined or belong to another time
  const startFile = path.join(paths.userData, 'session-start');
  const since = Math.max(num(marker) + 1000, num(startFile), Date.now() - 30 * 864e5);
  try { fs.unlinkSync(marker); } catch {}
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => /\.velox$/i.test(n)).map((n) => path.join(dir, n)).filter((x) => mtime(x) > since).sort((a, b) => mtime(b) - mtime(a)) : [];
  let f = null, raw = null;
  for (const x of files) {
    let r; try { r = JSON.parse(fs.readFileSync(x, 'utf8')); } catch { continue; } // half-written → the next one
    if (!(r.clips || []).length && !(r.sequences || []).some((q) => (q.clips || []).length)) continue;
    if (r.__filePath && mtime(r.__filePath) >= mtime(x)) continue; // saved by hand afterwards → nothing is lost
    f = x; raw = r; break;
  }
  const done = (v) => { try { fs.writeFileSync(startFile, String(Date.now())); } catch {} return v; }; // this session starts now (after the question was answered)
  if (!raw) return done(false);
  const ok = await confirmBox(L(`VELOX wurde nicht sauber beendet. Automatisch gesicherte Version von „${raw.name}“ (${new Date(mtime(f)).toLocaleString()}) wiederherstellen?`, `VELOX did not exit cleanly. Restore autosaved version of "${raw.name}"?`), { ok: L('Wiederherstellen', 'Restore') });
  if (!ok) return done(false);
  const fp = raw.__filePath || null; delete raw.__filePath;
  store.load(raw, fp); store.dirty = true;
  ensureMediaCaches();
  toast(L('Projekt wiederhergestellt', 'Project restored'), 'ok');
  return done(true);
}

// ------------------------------------------------------------------ package / import
export async function packageProject() {
  const r = await ipcRenderer.invoke('dialog:open', { properties: ['openDirectory', 'createDirectory'], title: L('Zielordner für Projektpaket', 'Target folder for package') });
  if (r.canceled) return;
  const name = (store.p.name || 'Projekt').replace(/[\\/:*?"<>|]/g, '_').trim() || 'Projekt';
  const dir = path.join(r.filePaths[0], name + '_Paket');
  const mdir = path.join(dir, 'Media'); fs.mkdirSync(mdir, { recursive: true });
  const p = deepClone(store.p);
  let n = 0; const taken = new Set(); // two different files with the same name stay two files
  for (const m of p.media) {
    if (!fs.existsSync(m.path)) continue;
    let dest = path.join(mdir, path.basename(m.path));
    if (taken.has(dest.toLowerCase()) || (fs.existsSync(dest) && fs.statSync(dest).size !== fs.statSync(m.path).size)) dest = path.join(mdir, m.id + '_' + path.basename(m.path));
    if (!fs.existsSync(dest)) await fs.promises.copyFile(m.path, dest); // large clips: the window stays responsive
    taken.add(dest.toLowerCase()); m.path = 'Media/' + path.basename(dest); m.relative = true; m.proxyPath = null; n++;
  }
  fs.writeFileSync(path.join(dir, name + '.' + EXT), JSON.stringify(p, null, 1));
  toast(L(`Projekt gepackt (${n} Medien): `, `Packaged (${n} media): `) + dir, 'ok', 6000);
  ipcRenderer.invoke('shell:open', dir);
}
// put another project behind the current one. Every id becomes new: a copy of a project shares all its ids with the original.
export function mergeProject(p, other, off) {
  const mm = new Map(), fm = new Map([['root', 'root']]), sm = new Map();
  for (const f of other.folders || []) if (f.id !== 'root') { const same = p.folders.find((x) => x.name === f.name); if (same) fm.set(f.id, same.id); else { const n = { ...f, id: uid('fld') }; fm.set(f.id, n.id); p.folders.push(n); } }
  for (const m of other.media) {
    const same = p.media.find((x) => samePath(x.path, m.path)); if (same) { mm.set(m.id, same.id); continue; }
    const n = { ...m, id: uid('med'), folder: fm.get(m.folder) || 'root' }; delete n._proxying; mm.set(m.id, n.id); p.media.push(n);
  }
  for (const s of other.sequences || []) sm.set(s.id, uid('seq'));
  // one timeline: new ids for clips, links and transitions, `tracks` = old track id → new one
  const convert = (q, tracks, dt) => {
    const cm = new Map(), lm = new Map();
    const clips = q.clips.filter((c) => tracks.has(c.trackId)).map((c) => {
      const n = deepClone(c); n.id = uid('clp'); cm.set(c.id, n.id); n.trackId = tracks.get(c.trackId); n.start += dt;
      if (n.mediaId) n.mediaId = mm.get(n.mediaId) || n.mediaId; if (n.seqId) n.seqId = sm.get(n.seqId) || n.seqId;
      if (n.linkId) { if (!lm.has(n.linkId)) lm.set(n.linkId, uid('lnk')); n.linkId = lm.get(n.linkId); }
      return n;
    });
    return { clips, transitions: (q.transitions || []).map((t) => ({ ...deepClone(t), id: uid('tr'), a: cm.get(t.a), b: cm.get(t.b) })).filter((t) => t.a && t.b), markers: (q.markers || []).map((m) => ({ ...m, id: uid('mk'), t: m.t + dt })) };
  };
  const tracks = new Map();
  for (const kind of ['video', 'audio']) other.tracks.filter((t) => t.kind === kind).forEach((t, i) => {
    let same = p.tracks.filter((x) => x.kind === kind)[i];
    if (!same) { same = { ...deepClone(t), id: uid('trk') }; if (kind === 'video') p.tracks.splice(p.tracks.findLastIndex((x) => x.kind === 'video') + 1, 0, same); else p.tracks.push(same); }
    tracks.set(t.id, same.id);
  });
  const main = convert(other, tracks, off);
  p.clips.push(...main.clips); p.transitions.push(...main.transitions); p.markers.push(...main.markers);
  if (other.sequences?.length) {
    p.sequences ||= []; if (!p.activeSeq) { p.activeSeq = uid('seq'); p.seqName ||= 'Sequenz 1'; }
    for (const s of other.sequences) { const tm = new Map(s.tracks.map((t) => [t.id, uid('trk')])); p.sequences.push({ ...deepClone(s), id: sm.get(s.id), tracks: s.tracks.map((t) => ({ ...deepClone(t), id: tm.get(t.id) })), ...convert(s, tm, 0) }); }
  }
}
// resolve relative media paths after loading packaged projects
bus.on('project:loaded', () => {
  if (!store.filePath) return;
  const base = path.dirname(store.filePath);
  for (const m of store.p.media) if (m.relative || !path.isAbsolute(m.path)) { m.path = path.join(base, m.path); m.relative = false; }
});

registerCommands([
  { id: 'newProject', name: { de: 'Neues Projekt…', en: 'New project…' }, cat: 'file', key: 'Ctrl+N', run: () => newProjectDialog() },
  { id: 'openProject', name: { de: 'Projekt öffnen…', en: 'Open project…' }, cat: 'file', key: 'Ctrl+O', args: '{ file? }', run: ({ file } = {}) => openProject(file) },
  { id: 'saveProject', name: { de: 'Speichern', en: 'Save' }, cat: 'file', key: 'Ctrl+S', run: () => saveProject(false) },
  { id: 'saveProjectAs', name: { de: 'Speichern unter…', en: 'Save as…' }, cat: 'file', key: 'Ctrl+Shift+S', run: () => saveProject(true) },
  { id: 'saveProjectTo', name: { de: 'Speichern nach Pfad (API)', en: 'Save to path (API)' }, cat: 'file', hidden: true, args: '{ file }', run: ({ file }) => { store.filePath = file; return saveProject(false); } },
  { id: 'packageProject', name: { de: 'Projekt packen (mit Medien)…', en: 'Package project (with media)…' }, cat: 'file', run: () => packageProject() },
  { id: 'exportProjectJson', name: { de: 'Projektdatei exportieren…', en: 'Export project file…' }, cat: 'file', run: async () => { const r = await ipcRenderer.invoke('dialog:save', { defaultPath: (store.p.name || 'Projekt') + '.json', filters: [{ name: 'JSON', extensions: ['json'] }] }); if (!r.canceled) { fs.writeFileSync(r.filePath, serialize(store.p)); toast('OK', 'ok'); } } },
  { id: 'importProjectFile', name: { de: 'Projektdatei importieren (zusammenführen)…', en: 'Import project file (merge)…' }, cat: 'file', args: '{ file? }', run: async ({ file } = {}) => {
    if (!file) { const r = await ipcRenderer.invoke('dialog:open', { filters: [{ name: 'VELOX', extensions: [EXT, 'json'] }], properties: ['openFile'] }); if (r.canceled) return; file = r.filePaths[0]; }
    const other = repairProject(JSON.parse(fs.readFileSync(file, 'utf8')));
    for (const m of other.media) if (m.relative || !path.isAbsolute(m.path)) { m.path = path.join(path.dirname(file), m.path); m.relative = false; }
    store.edit('Projekt importieren', (p) => mergeProject(p, other, store.duration()));
    ensureMediaCaches(); bus.emit('sequences');
  } },
]);
