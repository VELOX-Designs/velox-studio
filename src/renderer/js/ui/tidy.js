// "Edit fertig": moves the recordings of a finished edit to another drive and keeps the project alive.
// Order: copy → read the copy back and compare → link the project to it → save → only then delete the original.
import { store } from '../core/project.js';
import { settings, setSetting } from '../core/settings.js';
import { cacheKey } from '../core/ffmpeg.js';
import { jobCount } from '../core/media.js';
import { low, stat, linkMoved, healMedia, usedMedia } from '../core/findmedia.js';
import { isEditorExport } from '../ai/shotmap.js';
import { registerCommands } from '../core/commands.js';
import { bus, el, fmtBytes, sleep } from '../core/util.js';
import { L } from '../core/i18n.js';
import { modal, toast, progressModal } from './dialogs.js';
const { ipcRenderer } = require('electron');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

let exporting = false; bus.on('export:start', () => { exporting = true; }); bus.on('export:end', () => { exporting = false; });
const rootOf = (f) => path.parse(path.resolve(f)).root.toLowerCase();
const inside = (f, dir) => !!dir && low(f).startsWith(low(dir) + path.sep);
const BLOCK = 4 << 20, stop = () => new Error('abgebrochen');

// one folder per edit, all versions of it together: "KST Bus V4" → "KST Bus"
export const editName = () => { const n = store.p.name && store.p.name !== 'Unbenanntes Projekt' ? store.p.name : store.filePath ? path.basename(store.filePath, '.velox') : ''; return n.replace(/[\s_-]*v(ersion)?[\s._-]?\d+([._]\d+)*\s*$/i, '').replace(/[\\/:*?"<>|]/g, '_').replace(/[. ]+$/, '').trim() || 'Edit'; };
// recordings of this project that do not lie in the archive yet; `on` = suggested (exports of the Rockstar Editor, never songs, logos or end cards)
export function tidyList(archive = settings.archiveFolder) {
  const used = usedMedia(), seen = new Set(), out = [];
  for (const m of store.p.media) { const st = m.type === 'video' ? stat(m.path) : null; if (!st || seen.has(low(m.path)) || inside(m.path, archive)) continue; seen.add(low(m.path)); out.push({ file: m.path, name: path.basename(m.path), size: st.size, used: used.has(m.id), on: isEditorExport(m) }); }
  return out.sort((a, b) => b.on - a.on || a.name.localeCompare(b.name, undefined, { numeric: true }));
}
const freeSpace = (dir) => { let d = path.resolve(dir); while (!stat(d) && path.dirname(d) !== d) d = path.dirname(d); try { const s = fs.statfsSync(d); return Number(s.bavail) * Number(s.bsize); } catch { return Infinity; } };

async function hashOf(file, onBytes, signal) { const h = crypto.createHash('sha256'); for await (const b of fs.createReadStream(file, { highWaterMark: BLOCK })) { if (signal?.aborted) throw stop(); h.update(b); onBytes?.(b.length); } return h.digest('hex'); }
async function copyChecked(src, dest, st, onBytes, signal) {
  const part = path.join(path.dirname(dest), `~${path.basename(dest)}.velox-teil`), h = crypto.createHash('sha256'), out = await fs.promises.open(part, 'w');
  try {
    try { for await (const b of fs.createReadStream(src, { highWaterMark: BLOCK })) { if (signal?.aborted) throw stop(); h.update(b); await out.writeFile(b); onBytes(b.length); } await out.sync(); } finally { await out.close(); }
    if (stat(part).size !== st.size || (await hashOf(part, onBytes, signal)) !== h.digest('hex')) throw new Error(L('Kopie stimmt nicht mit dem Original überein', 'The copy differs from the original'));
    fs.utimesSync(part, st.atime, st.mtime); fs.renameSync(part, dest);
  } catch (e) { try { fs.unlinkSync(part); } catch {} throw e; }
}
async function patient(fn, tries = 12) { for (let i = 0; ; i++) { try { return fn(); } catch (e) { if (i >= tries || !['EBUSY', 'EPERM', 'EACCES'].includes(e.code)) throw e; await sleep(350); } } } // the preview needs a moment to let go of a file

// files → { folder, moved:[{ from, to, size }], failed:[{ from, error }], left:[originals that could not be deleted], cancelled }
export async function tidyClips({ files, dir, onProgress = () => {}, signal } = {}) {
  if (exporting) throw new Error(L('Erst den laufenden Export fertig machen', 'Finish the running export first'));
  const jobs = [...new Map(files.map((f) => [low(f), f])).values()].map((from) => ({ from, st: stat(from), same: rootOf(from) === rootOf(dir) })).filter((j) => j.st), total = jobs.reduce((s, j) => s + (j.same ? 1 : j.st.size * 2), 0) || 1;
  const need = jobs.reduce((s, j) => s + (j.same ? 0 : j.st.size), 0); if (need > freeSpace(dir) - 2e8) throw new Error(L(`Zu wenig Platz: ${fmtBytes(need)} nötig, ${fmtBytes(freeSpace(dir))} frei`, `Not enough space: ${fmtBytes(need)} needed`));
  for (let i = 0; jobCount() && i < 400 && !signal?.aborted; i++) { onProgress(0, L('Warte auf laufende Hintergrund-Aufgaben…', 'Waiting for background tasks…')); await sleep(300); } // thumbnails and proxies still read the files
  fs.mkdirSync(dir, { recursive: true });
  const moved = [], failed = [], left = []; let done = 0, cancelled = false;
  for (const j of jobs) {
    if (signal?.aborted) { cancelled = true; break; }
    const name = path.basename(j.from), ext = path.extname(name), base = name.slice(0, name.length - ext.length), start = done, key = cacheKey(j.from), step = (n) => { done += n; onProgress(Math.min(0.99, done / total), `${name} · ${moved.length + 1} / ${jobs.length}`); }; step(0);
    try {
      let to = path.join(dir, name), there = stat(to), kept = false;
      if (there) { // tidied with an earlier version of this edit already? otherwise a different clip with the same name: both stay
        kept = there.size === j.st.size && (await hashOf(to, null, signal)) === (await hashOf(j.from, null, signal));
        for (let n = 2; !kept && stat(to); n++) to = path.join(dir, `${base} (${n})${ext}`);
      }
      if (!kept && j.same) { release(j.from); await patient(() => fs.renameSync(j.from, to)); } else if (!kept) await copyChecked(j.from, to, j.st, step, signal);
      moved.push({ from: j.from, to, size: j.st.size, key, gone: !kept && j.same });
    } catch (e) { if (signal?.aborted) { cancelled = true; break; } console.warn('tidy', j.from, e); failed.push({ from: j.from, error: e.message }); if (e.code === 'ENOSPC') break; }
    done = start + (j.same ? 1 : j.st.size * 2);
  }
  if (moved.length) {
    const to = new Map(moved.map((x) => [low(x.from), x])); linkMoved(new Map(store.p.media.map((m) => [m.id, to.get(low(m.path))]).filter((x) => x[1]).map(([id, x]) => [id, { file: x.to, key: x.key }])));
    let saved = false; try { saved = await (await import('../core/fileops.js')).saveProject(false); } catch (e) { console.warn('tidy: save', e); }
    onProgress(0.99, L('Räume auf…', 'Cleaning up…'));
    // the original goes only when the project on disk points to the new place and the copy is really there
    for (const x of moved.filter((q) => !q.gone)) { const c = stat(x.to); if (!saved || !c || c.size !== x.size) { left.push(x.from); continue; } release(x.from); try { await patient(() => fs.unlinkSync(x.from)); } catch (e) { console.warn('tidy: delete', x.from, e.message); left.push(x.from); } }
    setSetting('archiveFolder', settings.archiveFolder && inside(dir, settings.archiveFolder) ? settings.archiveFolder : path.dirname(dir));
  }
  onProgress(1, ''); return { folder: dir, moved: moved.map(({ from, to, size }) => ({ from, to, size })), failed, left, cancelled };
}
const release = (file) => { for (const m of store.p.media) if (low(m.path) === low(file)) bus.emit('media:replaced', m.id); };

export async function openTidy() {
  await healMedia(); const list = tidyList();
  if (!list.length) { toast(store.p.media.some((m) => m.type === 'video') ? L('Alle Clips liegen schon im Archiv', 'All clips are in the archive already') : L('Keine Clips im Projekt', 'No clips in this project'), 'ok'); return; }
  const here = rootOf(list[0].file), known = [settings.archiveFolder, ...(settings.clipFolders || [])].filter((d) => d && stat(d)?.isDirectory()); let base = known.find((d) => rootOf(d) !== here) || known[0] || '';
  const sub = el('input', { type: 'text', value: editName(), style: { width: '100%' } }), where = el('div', { style: { userSelect: 'text', overflowWrap: 'anywhere' } }), sum = el('div', { class: 'muted', style: { marginTop: '10px' } }); let m = null;
  sub.addEventListener('keydown', (e) => e.stopPropagation());
  const target = () => (base ? path.join(base, sub.value.replace(/[\\/:*?"<>|]/g, '_').replace(/[. ]+$/, '').trim()) : '');
  const paint = () => {
    const on = list.filter((x) => x.on), size = on.reduce((s, x) => s + x.size, 0), free = base ? freeSpace(base) : 0, other = on.some((x) => base && rootOf(x.file) !== rootOf(base)), full = other && size > free - 2e8;
    where.textContent = base || L('Noch kein Ordner gewählt', 'No folder chosen yet'); sum.textContent = `${on.length} ${on.length === 1 ? 'Clip' : 'Clips'} · ${fmtBytes(size)}` + (base ? L(` · frei auf ${rootOf(base).toUpperCase().slice(0, 2)} ${fmtBytes(free)}`, ` · free on ${rootOf(base).toUpperCase().slice(0, 2)} ${fmtBytes(free)}`) : ''); sum.style.color = full ? 'var(--err)' : '';
    const b = m?.box.querySelector('.modal-f .primary'); if (b) b.disabled = !base || !on.length || full;
  };
  const row = (x) => { const c = el('input', { type: 'checkbox', checked: x.on, onchange: () => { x.on = c.checked; paint(); } }); return el('label', { class: 'tidy-row', title: x.file }, c, el('b', {}, x.name), el('span', { class: 'muted' }, path.dirname(x.file)), el('span', {}, fmtBytes(x.size))); };
  m = modal({ title: L('Edit fertig – Clips aufräumen', 'Edit done – tidy the clips away'), width: 660, body: el('div', {},
    el('p', { class: 'muted', style: { marginTop: 0 } }, L('Die angehakten Clips ziehen um, das Projekt läuft danach mit ihnen weiter. Auf ein anderes Laufwerk kopiert VELOX sie erst, vergleicht jede Kopie mit dem Original und löscht das Original nur, wenn beide gleich sind. Songs und Logos bleiben, wo sie sind.', 'The ticked clips move and the project keeps working with them. For another drive VELOX copies them first, compares every copy with the original and deletes the original only when both are the same. Songs and logos stay where they are.')),
    el('div', { class: 'tidy-list' }, ...list.map(row)),
    el('div', { class: 'form', style: { marginTop: '14px' } }, el('label', {}, L('Archiv', 'Archive')), el('div', { class: 'row' }, where, el('button', { class: 'btn small', onclick: async () => { const r = await ipcRenderer.invoke('dialog:open', { properties: ['openDirectory', 'createDirectory'], defaultPath: base || undefined }); if (!r.canceled) { base = r.filePaths[0]; paint(); } } }, L('Ändern…', 'Change…'))), el('label', {}, L('Ordner für diesen Edit', 'Folder for this edit')), sub), sum),
    buttons: [{ label: L('Abbrechen', 'Cancel'), value: null }, { label: L('Verschieben', 'Move'), cls: 'primary', onClick: () => { const files = list.filter((x) => x.on).map((x) => x.file), dir = target(); setTimeout(() => start(files, dir), 0); } }] });
  paint();
}
async function start(files, dir) {
  if (!store.filePath && !(await (await import('../core/fileops.js')).saveProject(false))) return; // without a project file nothing would point to the new place
  const ctl = new AbortController(), p = progressModal(L('Clips ziehen um…', 'Moving the clips…')); p.onCancel(() => ctl.abort());
  try { report(await tidyClips({ files, dir, signal: ctl.signal, onProgress: (v, t) => p.set(v, t) })); } catch (e) { toast(L('Aufräumen ging nicht: ', 'Could not tidy up: ') + e.message, 'err', 9000); } finally { p.close(); }
}
function report(r) {
  const size = r.moved.reduce((s, x) => s + x.size, 0); if (r.moved.length) toast(L(`${r.moved.length} ${r.moved.length === 1 ? 'Clip liegt' : 'Clips liegen'} jetzt in ${r.folder} (${fmtBytes(size)})`, `${r.moved.length} clip(s) are now in ${r.folder} (${fmtBytes(size)})`), 'ok', 7000);
  if (r.failed.length || r.left.length) modal({ title: L('Nicht alles ging', 'Not everything worked'), width: 560, body: el('div', { style: { userSelect: 'text' } },
    ...r.failed.map((x) => el('p', {}, el('b', {}, path.basename(x.from)), ` ${L('blieb, wo er war', 'stayed where it was')}: ${x.error}`)),
    r.left.length ? el('p', {}, L('Umgezogen, aber das Original ließ sich nicht löschen (noch geöffnet?). Es liegt noch doppelt hier:', 'Moved, but the original could not be deleted (still open?). It is still here as well:'), ...r.left.map((f) => el('div', { class: 'muted' }, f))) : null), buttons: [{ label: 'OK', cls: 'primary', value: true }] });
}

registerCommands([
  { id: 'editDone', name: { de: 'Edit fertig: Clips aufräumen…', en: 'Edit done: tidy the clips away…' }, cat: 'file', args: '{ folder?, files?:[Name|Pfad], dry? }', run: async ({ folder, files, dry } = {}) => {
    if (dry) { await healMedia(); return tidyList(); } if (!folder) return openTidy();
    await healMedia(); const list = tidyList(folder), pick = files ? list.filter((x) => files.some((f) => low(f) === low(x.file) || String(f).toLowerCase() === x.name.toLowerCase())) : list.filter((x) => x.on);
    if (!store.filePath) throw new Error(L('Projekt erst speichern', 'Save the project first')); const r = await tidyClips({ files: pick.map((x) => x.file), dir: path.join(folder, editName()) }); report(r); return r;
  } },
]);
