// Clip watcher, the visible part: tells right after an export of the Rockstar Editor whether the clip is good (message in
// VELOX; spoken and as a Windows notification while another program is in front), brings the clip into the project, and
// lists new clips on the start screen and in the tab "Shots". The looking and measuring is core/clipwatch.js.
import { store, newProject, sourceTime } from '../core/project.js';
import { el, $, bus, uid, fmtBytes } from '../core/util.js';
import { L } from '../core/i18n.js';
import { settings, setSetting } from '../core/settings.js';
import { registerCommands, run } from '../core/commands.js';
import { samePath, prepareMedia, addMediaQuietly } from '../core/media.js';
import { probe } from '../core/ffmpeg.js';
import { refreshMedia, stat } from '../core/findmedia.js';
import { stateParts } from '../core/api.js';
import { allClips, newClips, growing, verdict, mark, watchFolders, autoFolders, startWatch } from '../core/clipwatch.js';
import { toast } from './dialogs.js';
import { closeHome } from './home.js';
const { ipcRenderer } = require('electron');
const path = require('path');

const DOT = { ok: 'var(--ok)', part: 'var(--warn)', bad: 'var(--err)' }, SESSION = 12 * 3600e3; // clips of one evening belong together
const bare = (c) => c.name.replace(/\.\w+$/, ''), inPool = (c) => store.p.media.find((m) => samePath(m.path, c.file));

// ------------------------------------------------------------------ into the project
async function bring(list) {
  const out = []; for (const c of list) { let m = inPool(c); if (!m) { m = addMediaQuietly({ id: uid('med'), name: c.name, path: c.file, folder: 'root', added: Date.now(), ...(await probe(c.file)), size: c.size }); prepareMedia(m); } out.push(m); }
  if (out.length) { mark(list, { taken: true }); bus.emit('changed', 'media'); } return out;
}
// by itself only where the clip surely belongs: into an empty project, or beside clips recorded in the same session
const belongs = (c) => !$('#home') && (!store.p.clips.length || store.p.media.some((m) => m.type === 'video' && samePath(path.dirname(m.path), path.dirname(c.file)) && Math.abs((stat(m.path)?.mtimeMs || 0) - c.mtime) < SESSION));
async function newEdit(list, name) {
  const { confirmDiscard } = await import('../core/fileops.js'); if (!list.length || !(await confirmDiscard())) return [];
  const p = newProject({ name: name || L('Neues Projekt', 'New project'), width: 1920, height: 1080, fps: 30 }); p.settings.autoFormat = true; store.load(p); closeHome();
  const r = await bring([...list].reverse()); bus.emit('library:tab', 'shots'); return r;
}
// a recording that is already in the edit was made again: new pictures, and say so when a used place no longer exists
async function takeAgain(m, c) { await refreshMedia(m); const x = store.media(m.id), n = store.p.clips.filter((k) => k.mediaId === m.id && k.type === 'video' && Math.max(sourceTime(k, 0), sourceTime(k, k.dur)) > (x?.duration || c.duration) + 0.05).length; return L(', im Edit ausgetauscht', ', replaced in the edit') + (n ? L(`. Achtung: ${n} ${n > 1 ? 'Shots zeigen' : 'Shot zeigt'} eine Stelle, die es nicht mehr gibt`, `. Careful: ${n} shot${n > 1 ? 's' : ''} used a part that is gone`) : ''); }

// ------------------------------------------------------------------ telling
function speak(text) {
  try { const u = new SpeechSynthesisUtterance(text), me = settings.lang === 'en' ? 'en' : 'de', v = speechSynthesis.getVoices().filter((x) => x.lang.toLowerCase().startsWith(me)); u.voice = v.find((x) => x.localService) || v[0] || null; u.lang = u.voice?.lang || me; u.rate = 1.1; speechSynthesis.speak(u); } catch (e) { console.warn('speech', e); }
}
function notify(title, body, go) { try { const n = new Notification(title, { body, silent: true }); n.onclick = () => { ipcRenderer.send('win:focus'); go?.(); }; } catch (e) { console.warn('notification', e); } }
const spoken = (c) => bare(c).replace(/^(wr|re)[ _-]+/i, '').replace(/[_-]+/g, ' ');
let late = [];
bus.on('clip:new', async (c, { live, left }) => {
  const v = verdict(c), own = inPool(c), show = (id) => () => run('openShots', { mediaId: id || undefined }); let extra = '', m = null;
  try { if (own) { extra = await takeAgain(own, c); mark([c], { taken: true }); m = own; } else if (!c.broken && live && belongs(c)) [m] = await bring([c]); } catch (e) { console.warn('clip watcher', e); }
  if (!live) { // recorded while VELOX was closed: one message for all
    late.push(c); if (left) return; const n = late.length, bad = late.filter((x) => verdict(x).level !== 'ok').length; late = []; if ($('#home')) return;
    toast(L(`${n} ${n > 1 ? 'neue Clips' : 'neuer Clip'} seit dem letzten Mal`, `${n} new clip${n > 1 ? 's' : ''} since last time`) + (bad ? L(`, ${bad} mit Problem`, `, ${bad} with a problem`) : L(', alle sauber', ', all clean')), bad ? '' : 'ok', 9000, { label: L('Zeigen', 'Show'), run: show() }); return;
  }
  toast(`${bare(c)}: ${v.text}${extra}`, v.level === 'ok' ? 'ok' : v.level === 'bad' ? 'err' : '', v.level === 'ok' ? 7000 : 14000, m || c.broken ? (m ? { label: L('Zeigen', 'Show'), run: show(m.id) } : null) : { label: L('Ins Projekt', 'Add to project'), run: () => bring([c]).then(([x]) => x && show(x.id)()) });
  if (document.hasFocus()) return; notify(`${bare(c)}: ${v.text}`, v.level === 'ok' ? '' : L('Noch schnell neu aufnehmen, solange der Editor offen ist.', 'Record it again while the editor is open.'), show(m?.id));
  if (settings.clipWatchVoice !== false) speak(`${spoken(c)}: ${v.say}.`);
});
// clips that some project uses are no longer new
let pool = -1; const seen = (force) => { if (!force && store.p.media.length === pool) return; pool = store.p.media.length; mark(newClips().filter(inPool), { taken: true }); };
bus.on('project:loaded', () => seen(true)); bus.on('changed', (w) => { if (w !== 'live') seen(); });

// ------------------------------------------------------------------ lists: start screen and tab "Shots"
function rows(list, max = 40) {
  return list.slice(0, max).map((c) => { const v = verdict(c); return el('div', { class: 'cw-row', title: c.file }, el('i', { style: { background: DOT[v.level] } }), el('b', {}, bare(c)), el('span', {}, v.text), c.duration ? el('em', {}, L(`${c.duration.toFixed(1).replace('.', ',')} s`, `${c.duration.toFixed(1)} s`)) : null,
    $('#home') ? null : el('button', { class: 'icon-btn', title: L('Ins Projekt holen', 'Add to the project'), onclick: () => bring([c]) }, '+'), el('button', { class: 'icon-btn', title: L('Aus der Liste nehmen (die Datei bleibt)', 'Remove from the list (the file stays)'), onclick: () => mark([c], { hidden: true }) }, '✕')); });
}
const writing = () => growing().map((g) => el('div', { class: 'cw-row wait' }, el('i', {}), el('b', {}, g.name.replace(/\.\w+$/, '')), el('span', {}, g.check ? L('wird geprüft…', 'checking…') : L(`Export läuft… ${fmtBytes(g.size)}`, `exporting… ${fmtBytes(g.size)}`))));
export function newClipsBox() { // null = nothing new
  if (settings.clipWatch === false) return null; const list = newClips(), wait = writing(); if (!list.length && !wait.length) return null; const good = list.filter((c) => !c.broken);
  return el('div', { class: 'cw-box' }, el('div', { class: 'cw-head' }, el('b', {}, L('Neu aufgenommen', 'Just recorded')), el('span', { class: 'spacer' }), good.length > 1 ? el('button', { class: 'btn small', onclick: () => bring([...good].reverse()) }, L(`Alle ${good.length} holen`, `Add all ${good.length}`)) : null), ...wait, ...rows(list));
}
function paintHome() {
  const main = $('#home .home-main'); if (!main) return; $('#home-clips')?.remove(); if (settings.clipWatch === false) return; const list = newClips(), wait = writing(); if (!list.length && !wait.length) return; const good = list.filter((c) => !c.broken);
  main.prepend(el('div', { id: 'home-clips' }, el('h2', {}, L('Neu aus dem Rockstar Editor', 'New from the Rockstar Editor')), el('div', { class: 'cw-box' }, ...wait, ...rows(list, 12)), good.length ? el('button', { class: 'btn primary', onclick: () => newEdit(good, $('.home-input')?.value) }, good.length > 1 ? L(`Neuer Edit mit den ${good.length} Clips`, `New edit with these ${good.length} clips`) : L('Neuer Edit mit dem Clip', 'New edit with this clip')) : null));
}
bus.on('home', paintHome); bus.on('clips', () => { paintHome(); bus.emit('shots'); }); bus.on('lang', paintHome);

// ------------------------------------------------------------------ settings and commands
export function watchSettings() { // rows for the settings dialog
  const box = el('div', { class: 'cw-dirs' }), paint = () => { const d = watchFolders(), own = settings.watchFolders?.length; box.innerHTML = ''; box.append(...(d.length ? d : [L('noch kein Export-Ordner da', 'no export folder yet')]).map((x) => el('div', { title: x }, x)), el('div', { class: 'row' }, el('button', { class: 'btn small', onclick: async () => { if (await pickFolders()) paint(); } }, L('Ändern…', 'Change…')), own ? el('button', { class: 'btn small', onclick: () => { setSetting('watchFolders', []); paint(); } }, L('Automatisch', 'Automatic')) : null)); };
  const chk = (k, label) => { const c = el('input', { type: 'checkbox', checked: settings[k] !== false }); c.onchange = () => setSetting(k, c.checked); return [el('label', {}, label), c]; };
  paint(); return [...chk('clipWatch', L('Clip-Wächter (neue Rockstar-Exports holen und prüfen)', 'Clip watcher (fetch and check new Rockstar exports)')), ...chk('clipWatchVoice', L('Ergebnis ansagen, wenn ein anderes Programm vorne ist', 'Speak the result while another program is in front')), el('label', {}, L('Export-Ordner', 'Export folders')), box];
}
async function pickFolders() { const r = await ipcRenderer.invoke('dialog:open', { properties: ['openDirectory', 'multiSelections'], defaultPath: watchFolders()[0] || autoFolders()[0] }); if (r.canceled || !r.filePaths?.length) return null; setSetting('watchFolders', r.filePaths); return r.filePaths; }
const plain = (c) => { const v = verdict(c); return { name: c.name, file: c.file, verdict: v.level === 'ok' ? 'clean' : v.level === 'part' ? 'partly' : 'bad', text: v.text, duration: c.duration && +c.duration.toFixed(2), recorded: new Date(c.mtime).toISOString(), inProject: !!inPool(c), shots: c.shots }; };
stateParts.newClips = () => newClips().map((c) => { const { shots, ...r } = plain(c); return { ...r, shots: shots.length, clean: shots.filter((s) => s.ok).length }; });

registerCommands([
  { id: 'newClips', name: { de: 'Neue Clips (API)', en: 'New clips (API)' }, cat: 'file', hidden: true, args: '{ add?: true | [file], all?: also the ones already used }   → [{ name, file, verdict, text, shots }]', run: async ({ add, all } = {}) => { const list = all ? allClips() : newClips(); if (add) await bring((Array.isArray(add) ? allClips().filter((c) => add.some((f) => samePath(f, c.file))) : list).filter((c) => !c.broken).reverse()); return list.map(plain); } },
  { id: 'newEditFromClips', name: { de: 'Neuer Edit mit den neuen Rockstar-Clips', en: 'New edit with the new Rockstar clips' }, cat: 'file', args: '{ name?, files? }', run: async ({ name, files } = {}) => { const list = files ? allClips().filter((c) => files.some((f) => samePath(f, c.file))) : newClips().filter((c) => !c.broken); if (!list.length) throw new Error(L('Keine neuen Clips da', 'No new clips')); return (await newEdit(list, name)).map((m) => m.name); } },
  { id: 'clipWatchFolders', name: { de: 'Clip-Wächter: Export-Ordner wählen…', en: 'Clip watcher: choose export folders…' }, cat: 'file', args: '{ folders?: [path], on?: boolean, voice?: boolean }', run: async ({ folders, on, voice } = {}) => { if (on !== undefined) setSetting('clipWatch', !!on); if (voice !== undefined) setSetting('clipWatchVoice', !!voice); if (folders) setSetting('watchFolders', folders); else if (on === undefined && voice === undefined) { const r = await pickFolders(); if (r) toast(L('Clip-Wächter schaut in: ', 'Clip watcher looks into: ') + r.map((f) => path.basename(f)).join(', '), 'ok'); } return { on: settings.clipWatch !== false, voice: settings.clipWatchVoice !== false, folders: watchFolders() }; } },
]);
startWatch();
