// "Song tauschen" beside the preview: click a song → it lies under the edit, every cut on its kicks, the drop on the drop.
// Click the next one → the last try is taken back first, so it stays one undo step. API: songSwap, songInfo.
import { store } from '../core/project.js';
import { el, bus } from '../core/util.js';
import { L } from '../core/i18n.js';
import { registerCommands } from '../core/commands.js';
import { settings, setSetting } from '../core/settings.js';
import { AUDIO_EXT, samePath } from '../core/media.js';
import { engine } from '../playback/engine.js';
import { songClips } from '../ai/songmap.js';
import { swapSong, songInfo } from '../ai/songswap.js';
import { sidePanel } from './sidepanel.js';
import { stamp } from './editcheck.js';
import { toast } from './dialogs.js';
const fs = require('fs');
const path = require('path');
const { ipcRenderer } = require('electron');

let side = null, busy = null, find = '', last = null, ctl = null; // last = the try that lies in the timeline: { file, r, depth, label }
const num = (v, d = 1) => L(v.toFixed(d).replace('.', ','), v.toFixed(d)), bare = (f) => path.basename(f).replace(/\.\w+$/, '');
const currentSong = () => { const c = songClips(store.p)[0]; return c ? store.media(c.mediaId) : null; };
const top = () => store.undoStack[store.undoStack.length - 1]?.label;
const ours = () => !!last && store.undoStack.length === last.depth && top() === last.label; // nothing else was changed since
function files() {
  const cur = currentSong(), out = [], add = (f) => { if (f && !out.some((x) => samePath(x, f)) && fs.existsSync(f)) out.push(f); };
  for (const m of store.p.media) if (m.type === 'audio' && (m.duration || 0) >= 20) add(m.path);
  if (last) add(last.first);
  for (const d of new Set([settings.songFolder, cur && path.dirname(cur.path), last && path.dirname(last.first || last.file)].filter(Boolean))) try { for (const f of fs.readdirSync(d)) if (AUDIO_EXT.includes(path.extname(f).slice(1).toLowerCase())) add(path.join(d, f)); } catch {}
  return out.sort((a, b) => bare(a).localeCompare(bare(b)));
}

// swap for the panel: takes the last try back first, then plays from just before the drop
async function pick(file, o = {}) {
  if (busy) ctl?.abort(); const me = (ctl = new AbortController()); busy = file; paint(); const first = ours() ? last.first : currentSong()?.path, was = engine.playing;
  try {
    engine.pause(); if (ours()) store.undo(); last = null; if (first && samePath(first, file) && !o.drop && !o.beat) { busy = null; toast(L('Alter Song wieder da', 'Old song is back'), 'ok'); paint(); return null; }
    const r = await swapSong({ file, ...o, signal: me.signal }); if (!r) return null; last = { file, r, o, first, depth: store.undoStack.length, label: top() };
    engine.seek(Math.max(0, r.dropAt - 2.4)); if (was || o.play !== false) engine.play(); return r;
  } catch (e) { if (!me.signal.aborted) { console.error(e); toast(e.message, 'err', 6000); } return null; } finally { if (ctl === me) { busy = null; paint(); const r = side?.root.querySelector('.ec-item.on'), b = r?.parentElement; if (r && (r.offsetTop < b.scrollTop || r.offsetTop + 130 > b.scrollTop + b.clientHeight)) toRow(); } }
}
function back() { if (ours()) { engine.pause(); store.undo(); toast(L('Alter Song wieder da', 'Old song is back'), 'ok'); } last = null; paint(); }

export function openSongSwap() { if (side) { side.close(); return; } side = sidePanel('ss-panel', () => { side = null; ctl?.abort(); }); paint(); toRow(); }
const toRow = () => side?.root.querySelector('.ec-item.on')?.scrollIntoView({ block: 'center' });
bus.on('changed', (w) => { if (side && w !== 'live' && !busy) paint(); });
function paint() {
  if (!side) return; const root = side.root, keep = root.querySelector('.ec-list')?.scrollTop || 0, typing = document.activeElement?.classList?.contains('ss-find'), cur = currentSong(), mine = ours(); root.innerHTML = '';
  root.append(el('div', { class: 'ec-head' }, el('b', {}, L('Song tauschen', 'Swap the song')), el('span', { class: 'ec-sum' }, cur ? bare(cur.path) : L('noch kein Song', 'no song yet')), el('button', { class: 'icon-btn', title: L('Schließen', 'Close'), onclick: () => side.close() }, '✕')));
  const search = el('input', { type: 'text', class: 'ss-find', placeholder: L('Song suchen…', 'Find a song…') }); search.value = find; search.addEventListener('input', () => { find = search.value; list(); });
  root.append(el('div', { class: 'ec-bar', style: { flexWrap: 'nowrap' } }, search, el('button', { class: 'btn small', onclick: async () => { const r = await ipcRenderer.invoke('dialog:open', { filters: [{ name: 'Audio', extensions: [...AUDIO_EXT, 'mp4', 'webm'] }], properties: ['openFile'] }); if (!r.canceled) pick(r.filePaths[0]); } }, L('Datei…', 'File…')), el('button', { class: 'btn small', title: L('Alle Songs aus diesem Ordner zeigen', 'Show all songs of this folder'), onclick: async () => { const r = await ipcRenderer.invoke('dialog:open', { properties: ['openDirectory'] }); if (!r.canceled) { setSetting('songFolder', r.filePaths[0]); paint(); } } }, L('Ordner…', 'Folder…'))));
  const box = el('div', { class: 'ec-list' }); root.append(box);
  function list() {
    box.innerHTML = ''; const q = find.trim().toLowerCase(), all = files().filter((f) => !q || bare(f).toLowerCase().includes(q)); if (!all.length) box.append(el('div', { class: 'ec-clean muted' }, L('Keine Songs hier. Über „Ordner…“ deinen Song-Ordner wählen.', 'No songs here. Pick your song folder.')));
    for (const f of all) {
      const on = cur && samePath(cur.path, f), r = on && mine ? last.r : null, row = el('div', { class: 'ec-item' + (on ? ' on' : ''), onclick: () => { if (!busy || busy !== f) pick(f); } }, el('i', { style: { background: on ? 'var(--ok)' : 'var(--bg4)' } }), el('div', { class: 'ec-x' }, el('div', {}, bare(f)), busy === f ? el('small', {}, L('Song wird gemessen, Schnitte wandern…', 'Measuring the song, moving the cuts…')) : r ? el('small', {}, `${r.bpm ? num(r.bpm) + ' BPM · ' : ''}${L(`${r.onKick} von ${r.cuts} Schnitten auf einem Kick`, `${r.onKick} of ${r.cuts} cuts on a kick`)}`) : on ? el('small', {}, L('liegt gerade im Edit', 'is in the edit now')) : null)); box.append(row);
      if (r) { // drops and cutting speed of this song
        const chip = (label, sel, fn, title) => el('button', { class: 'ec-chip' + (sel ? ' on' : ''), title: title || '', onclick: (e) => { e.stopPropagation(); fn(); } }, label);
        box.append(el('div', { class: 'ss-more' }, r.drops.length ? el('div', { class: 'ec-chips' }, el('span', { class: 'muted' }, 'Drop'), ...r.drops.map((d) => chip(stamp(d.t).replace(/[.,]\d+$/, '') + (d.enoughBefore ? '' : ' ✂'), Math.abs(d.t - r.drop) < 0.1, () => pick(f, { drop: d.t, beat: last.o.beat }), d.enoughBefore ? L('Diesen Drop auf den Drop im Edit legen', 'Put this drop on the drop of the edit') : L('Davor ist zu wenig Song: die ersten Shots fallen weg', 'Too little song before it: the first shots fall off')))) : null,
          el('div', { class: 'ec-chips' }, el('span', { class: 'muted' }, L('Schnitte', 'Cuts')), ...[[0.5, L('schneller', 'faster'), L('Jeder Shot halb so lang', 'Every shot half as long')], [1, L('normal', 'normal'), L('Jeder Shot so viele Beats wie vorher', 'Every shot as many beats as before')], [2, L('langsamer', 'slower'), L('Jeder Shot doppelt so lang', 'Every shot twice as long')]].map(([b, n, h]) => chip(n, r.beat === b, () => pick(f, { drop: r.drop, beat: b }), h))),
          el('div', { class: 'muted ss-info' }, L(`Länge ${num(r.oldLength, 1)} s → ${num(r.length, 1)} s`, `Length ${num(r.oldLength, 1)} s → ${num(r.length, 1)} s`) + (r.removedShots ? L(` · ${r.removedShots} Shots vorn weg`, ` · ${r.removedShots} shots cut at the front`) : '') + (r.tooShort.length ? L(` · Shot ${r.tooShort.join(', ')} hat zu wenig Bild`, ` · shot ${r.tooShort.join(', ')} has too little picture`) : '') + (r.songTooShort ? L(' · Song endet zu früh', ' · song ends too early') : ''))));
      }
    }
  }
  list(); root.append(el('div', { class: 'ec-foot muted' }, mine ? el('div', { class: 'row', style: { gap: '6px' } }, el('button', { class: 'btn small', onclick: back }, '↶ ' + L('Alter Song zurück', 'Old song back')), el('button', { class: 'btn small primary', onclick: () => side.close() }, L('So lassen', 'Keep it'))) : L('Klick auf einen Song: er liegt sofort unter dem Edit und spielt ab kurz vor dem Drop.', 'Click a song: it lies under the edit at once and plays from just before the drop.')));
  box.scrollTop = keep; if (typing) { search.focus(); search.setSelectionRange(find.length, find.length); }
}

registerCommands([
  { id: 'openSongSwap', name: { de: 'Song tauschen (Schnitte wandern auf die Kicks)', en: 'Swap the song (cuts move to its kicks)' }, cat: 'audio', key: 'Ctrl+Alt+N', run: () => openSongSwap() },
  { id: 'songSwap', name: { de: 'Song tauschen (API)', en: 'Swap the song (API)' }, cat: 'audio', hidden: true, args: '{ file | mediaId, drop?: second in the new song, beat?: 0.5|1|2, matchLoudness?: true }', run: (a = {}) => swapSong(a) },
  { id: 'songInfo', name: { de: 'Song messen (API)', en: 'Measure a song (API)' }, cat: 'audio', hidden: true, args: '{ file | mediaId }   → bpm, drops', run: ({ file, mediaId } = {}) => { const f = file || store.media(mediaId)?.path; if (!f || !fs.existsSync(f)) throw new Error(L('Song-Datei nicht gefunden', 'Song file not found')); return songInfo(f); } },
]);
