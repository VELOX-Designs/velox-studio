// Library tab "Shots" (clip cleaner): every export of the Rockstar Editor cut into its camera shots. The jerky edges are
// gone, useless shots are sorted out with the reason, used places are marked. Hovering plays a shot, dragging or "+"
// puts it into the edit. API: clipShots.
import { store, clipEnd, dropBrokenTransitions, pictureTrack, isEndCard, splitAt } from '../core/project.js';
import { el, bus, fileUrl } from '../core/util.js';
import { L } from '../core/i18n.js';
import { registerCommands } from '../core/commands.js';
import { placeMedia, shotStill, samePath } from '../core/media.js';
import { cacheKey, probe } from '../core/ffmpeg.js';
import { engine } from '../playback/engine.js';
import { DIRS } from '../ai/shots.js';
import { shotMap, isEditorExport } from '../ai/shotmap.js';
import { usedIn, shotsOf, pieceOf, clipShots, whyText } from '../ai/clipclean.js';
import { contextMenu, toast } from './dialogs.js';
import { newClipsBox } from './clipwatch.js';
const fs = require('fs');
const path = require('path');

const LONG = 240; // longer recordings are only taken apart on request
const found = new Map(), waiting = [], stills = new Map(); // measurement by file state: { map } | { p } | { err }
let running = 0, view = 'ok', others = false, jumpTo = null;
const sel = new Map(); // card key → { m, s }
const num = (v, d = 1) => L(v.toFixed(d).replace('.', ','), v.toFixed(d)), clock = (t) => `${Math.floor(t / 60)}:${num(t % 60).padStart(4, '0')}`;
const byName = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
const keyOf = (m) => { try { return cacheKey(m.path); } catch { return m.path; } };
const usable = (m) => m.type === 'video' && (m.duration || 0) >= 1.5 && !/outro|abspann|end ?card/i.test(m.name);

function measure(m) {
  const k = keyOf(m), st = { p: 0 }; found.set(k, st); waiting.push(async () => {
    try { found.set(k, { map: await shotMap(m, { whole: true, onProgress: (q) => { st.p = q; const b = document.querySelector(`.sh-prog[data-k="${CSS.escape(k)}"] i`); if (b) b.style.width = q * 100 + '%'; } }) }); } catch (e) { console.warn('shots', m.name, e.message); found.set(k, { err: e.message }); }
  }); pump();
}
function pump() { while (running < 2 && waiting.length) { running++; waiting.shift()().finally(() => { running--; pump(); bus.emit('shots'); }); } }

// cut to whole frames, so shots put one behind the other leave no hole
const grid = (p, m, [a, b]) => { const fps = p.clips.length || !p.settings.autoFormat ? p.settings.fps : m.fps || p.settings.fps; return [a, a + Math.max(1, Math.floor((b - a) * fps + 1e-6)) / fps]; };
function put(list, at) { // at = null: behind the last shot, in front of the end card
  if (!list.length) { toast(L('Erst Shots auswählen (Klick, mehrere mit Strg)', 'Select shots first (click, several with Ctrl)')); return []; }
  const ids = [];
  store.edit(L('Shots einfügen', 'Add shots'), (p) => {
    const v = pictureTrack(p) || p.tracks.find((t) => t.kind === 'video'), cs = p.clips.filter((c) => c.trackId === v.id).sort((a, b) => a.start - b.start), last = cs[cs.length - 1], card = at == null && cs.length > 1 && isEndCard(p, last) ? last : null;
    let t = at != null ? at : card ? card.start : last ? clipEnd(last) : 0; if (at != null) splitAt(p, t, new Set(p.clips.filter((c) => c.type !== 'audio' || c.linkId).map((c) => c.id)));
    for (const { m, s } of list) { const [a, b] = grid(p, m, pieceOf(s)), made = placeMedia(p, p.media.find((x) => x.id === m.id), t, { videoTrackId: v.id, insert: at != null || !!card, inPoint: a, outPoint: b }); ids.push(...made.map((c) => c.id)); t = clipEnd(made[0]); }
    dropBrokenTransitions(p); store.select(ids);
  });
  sel.clear(); toast(list.length > 1 ? L(`${list.length} Shots im Edit`, `${list.length} shots added`) : L('Shot im Edit', 'Shot added'), 'ok', 1400); return ids;
}
function show(u) { if (u.seq) { toast(L(`Liegt in der Sequenz „${u.seqName}“`, `Used in the sequence "${u.seqName}"`)); return; } store.select([u.clipId]); engine.pause(); engine.seek(u.start); import('./timeline.js').then((T) => T.showTime(u.start)); }

export function shotsTab(body) {
  const all = store.p.media.filter(usable).sort(byName), exp = all.filter(isEditorExport), rest = all.length - exp.length, list = (exp.length && !others ? exp : all).map((m) => {
    const there = fs.existsSync(m.path); if (there && !found.has(keyOf(m)) && m.duration <= LONG) measure(m); const f = there ? found.get(keyOf(m)) : { err: L('Datei fehlt', 'File missing') };
    return { m, f, shots: f?.map ? shotsOf(f.map, usedIn(store.p, m)) : [] };
  });
  const S = list.flatMap((x) => x.shots), want = { ok: (s) => s.ok, free: (s) => s.ok && !s.used.length, bad: (s) => !s.ok }, chip = (id, name) => el('span', { class: 'folder-chip' + (view === id ? ' active' : ''), onclick: () => { view = id; sel.clear(); bus.emit('shots'); } }, `${name} (${S.filter(want[id]).length})`);
  for (const k of [...sel.keys()]) if (!list.some((x) => x.m.id === sel.get(k).m.id)) sel.delete(k);
  body.append(el('div', { class: 'lib-toolbar sh-bar1' }, chip('ok', L('Sauber', 'Clean')), chip('free', L('Noch frei', 'Unused')), chip('bad', L('Aussortiert', 'Sorted out')), el('span', { class: 'spacer' }),
    el('button', { class: 'icon-btn', title: L('Ausgewählte Shots an den Schnitt anhängen (vor das Outro)', 'Add the selected shots behind the last one (in front of the end card)'), onclick: () => put([...sel.values()]) }, '⤓')));
  const fresh = newClipsBox(); if (fresh) body.append(fresh);
  if (!list.length) { if (!fresh) body.append(el('div', { class: 'drop-hint' }, el('b', {}, L('Noch keine Aufnahmen', 'No recordings yet')), L('Zieh deine WR Exports hierher. VELOX zerlegt sie in ihre Kamera-Shots, schneidet die ruckelnden Ränder weg und sortiert Stillstand und verrissene Schwenks aus.', 'Drop your exports here. VELOX cuts them into camera shots, trims the jerky edges and sorts out standstill and whip pans.'))); return; }
  for (const x of list) body.append(section(x));
  if (exp.length && rest) body.append(el('div', { class: 'sh-more' }, el('span', { class: 'folder-chip' + (others ? ' active' : ''), onclick: () => { others = !others; bus.emit('shots'); } }, L(`auch andere Videos (${rest})`, `other videos too (${rest})`))));
  body.append(el('div', { class: 'muted sh-help' }, L('Drüberfahren spielt den Shot. Ziehen oder + legt ihn ohne die ruckelnden Ränder in den Edit. Orange = schon benutzt.', 'Hover to play. Drag or + adds the shot without its jerky edges. Orange = already used.')));
  if (jumpTo) { const n = body.querySelector(`.sh-sec[data-m="${CSS.escape(jumpTo)}"]`); jumpTo = null; n?.scrollIntoView({ block: 'start' }); }

  function section({ m, f, shots }) {
    const cards = shots.filter(want[view]), ok = shots.filter((s) => s.ok), free = ok.filter((s) => !s.used.length), state = !f ? el('button', { class: 'btn small', onclick: () => { measure(m); bus.emit('shots'); } }, L(`Zerlegen (${Math.round(m.duration / 60)} min)`, `Take apart (${Math.round(m.duration / 60)} min)`))
      : f.err ? el('span', { class: 'muted' }, f.err) : f.map ? el('span', { class: 'muted' }, L(`${ok.length} sauber`, `${ok.length} clean`) + (ok.length > free.length ? L(` · ${ok.length - free.length} benutzt`, ` · ${ok.length - free.length} used`) : '')) : el('span', { class: 'sh-prog', dataset: { k: keyOf(m) } }, el('i', { style: { width: f.p * 100 + '%' } }));
    return el('div', { class: 'sh-sec', dataset: { m: m.id } }, el('div', { class: 'sh-head' }, el('b', { title: m.path }, m.name.replace(/\.\w+$/, '')), state, el('span', { class: 'spacer' }), free.length && view !== 'bad' ? el('button', { class: 'icon-btn', title: L(`Alle ${free.length} freien Shots dieses Clips anhängen`, `Add all ${free.length} unused shots of this clip`), onclick: () => put(free.map((s) => ({ m, s }))) }, '⤓') : null),
      cards.length ? el('div', { class: 'media-grid' }, ...cards.map((s) => card(m, s))) : f?.map ? el('div', { class: 'muted sh-none' }, view === 'bad' ? L('nichts aussortiert', 'nothing sorted out') : view === 'free' && ok.length ? L('alles schon benutzt', 'all used') : L('kein sauberer Shot', 'no clean shot')) : null);
  }
}
function card(m, s) {
  const key = `${m.id}:${s.n}`, me = { m, s }, [a, b] = pieceOf(s), mid = (a + b) / 2, sk = `${keyOf(m)}@${mid.toFixed(2)}`, k = 100 / (s.b - s.a), bar = (x, y, c) => el('i', { class: c, style: { left: (x - s.a) * k + '%', width: (y - x) * k + '%' } });
  const still = el('div', { class: 'sh-still', style: { backgroundImage: stills.has(sk) ? `url("${stills.get(sk)}")` : 'none' } }), th = el('div', { class: 'th' }, still, el('span', { class: 'badge' }, DIRS[s.dir] || '•'), el('span', { class: 'dur' }, num(b - a) + ' s'), el('div', { class: 'sh-line' }, bar(s.from, s.to, 'c'), ...s.used.map((u) => bar(u.a, u.b, 'u'))),
    el('button', { class: 'sh-add', title: L('An den Schnitt anhängen', 'Add behind the last shot'), onclick: (e) => { e.stopPropagation(); put([me]); } }, '+'));
  if (!stills.has(sk)) shotStill(m, mid, 240).then((f) => { if (f) { stills.set(sk, fileUrl(f)); still.style.backgroundImage = `url("${stills.get(sk)}")`; } });
  const note = !s.ok ? s.why.map(whyText).join(', ') : s.used.length ? L('benutzt bei ', 'used at ') + clock(s.used[0].start) : s.dim ? L('ziemlich dunkel', 'rather dark') : '';
  const n = el('div', { class: 'media-item sh-card' + (sel.has(key) ? ' sel' : '') + (s.used.length ? ' used' : '') + (s.ok ? '' : ' bad'), draggable: 'true', title: L(`${m.name} · Shot ${s.n}\n${clock(a)} bis ${clock(b)}\nRand weg: ${num(s.from - s.a)} s vorn, ${num(s.b - s.to)} s hinten`, `${m.name} · shot ${s.n}\n${clock(a)} to ${clock(b)}\nTrimmed: ${num(s.from - s.a)} s front, ${num(s.b - s.to)} s back`) + (note ? '\n' + note : '') }, th,
    el('div', { class: 'nm' }, `${s.n}`, note ? el('small', s.ok && s.used.length ? { class: 'sh-go', title: L('Im Edit zeigen', 'Show in the edit'), onclick: (e) => { e.stopPropagation(); show(s.used[0]); } } : {}, note) : null));
  n.addEventListener('click', (e) => { if (!e.ctrlKey && !e.shiftKey) { const only = sel.size === 1 && sel.has(key); sel.clear(); if (!only) sel.set(key, me); } else sel.has(key) ? sel.delete(key) : sel.set(key, me); for (const c of document.querySelectorAll('.sh-card')) c.classList.toggle('sel', sel.has(c.dataset.k)); });
  n.dataset.k = key; n.addEventListener('dblclick', () => monitor(me));
  n.addEventListener('dragstart', (e) => {
    stop(); const list = sel.has(key) ? [...sel.values()] : [me], r = list.map((x) => grid(store.p, x.m, pieceOf(x.s))); e.dataTransfer.setData('velox/media', JSON.stringify(list.map((x) => x.m.id))); e.dataTransfer.effectAllowed = 'copy';
    window.__dragMedia = { ...m, duration: r.reduce((q, [x, y]) => q + y - x, 0) }; window.__dragRange = r.map(([x, y]) => ({ in: x, out: y }));
  });
  n.addEventListener('contextmenu', (e) => { e.preventDefault(); contextMenu(e.clientX, e.clientY, [
    { label: L('An den Schnitt anhängen', 'Add behind the last shot'), action: () => put(sel.has(key) ? [...sel.values()] : [me]) }, { label: L('Am Playhead einfügen', 'Insert at playhead'), action: () => put([me], Math.round(store.time * store.fps) / store.fps) },
    { label: L('Im Quell-Monitor öffnen', 'Open in source monitor'), action: () => monitor(me) }, ...s.used.map((u) => ({ label: L('Im Edit zeigen: ', 'Show in the edit: ') + clock(u.start), action: () => show(u) }))]); });
  // hovering plays the clean part in a loop
  let v = null, wait = 0; const stop = () => { clearTimeout(wait); if (v) { v.pause(); v.removeAttribute('src'); v.load(); v.remove(); v = null; } };
  n.addEventListener('mouseenter', () => { stop(); wait = setTimeout(() => {
    const q = (v = el('video', { src: fileUrl(m.proxyPath && fs.existsSync(m.proxyPath) ? m.proxyPath : m.path), class: 'sh-play', preload: 'auto' })); q.muted = true; q.currentTime = a;
    q.addEventListener('seeked', () => { q.classList.add('on'); q.play().catch(() => {}); }); q.addEventListener('timeupdate', () => { if (q.currentTime >= b - 0.03) q.currentTime = a; }); q.addEventListener('ended', () => { q.currentTime = a; }); still.after(q);
  }, 140); });
  n.addEventListener('mouseleave', stop); return n;
}
const monitor = ({ m, s }) => import('./seqbar.js').then((x) => { const [a, b] = pieceOf(s); x.openSourceMonitor(m, { in: a, out: b }); });

registerCommands([
  { id: 'openShots', name: { de: 'Clip-Putzer: saubere Shots zeigen', en: 'Clip cleaner: show the clean shots' }, cat: 'insert', key: 'Ctrl+Alt+O', args: '{ mediaId? }', run: ({ mediaId } = {}) => { jumpTo = mediaId || null; view = 'ok'; bus.emit('library:tab', 'shots'); } },
  { id: 'clipShots', name: { de: 'Shots eines Clips (API)', en: 'Shots of a clip (API)' }, cat: 'insert', hidden: true, args: '{ mediaId? | file?, all?: also the sorted out ones }   → [{ mediaId, name, shots: [{ n, from, to, dir, clean, why, used, free }] }]', run: async ({ mediaId, file, all } = {}) => {
    let ms = store.p.media.filter((m) => (mediaId ? m.id === mediaId : file ? samePath(m.path, file) : usable(m))).sort(byName); if (file && !ms.length) { if (!fs.existsSync(file)) throw new Error(L('Datei nicht gefunden', 'File not found')); ms = [{ id: null, name: path.basename(file), path: file, type: 'video', ...(await probe(file)) }]; }
    if (!ms.length) throw new Error(L('Kein Video gefunden', 'No video found')); const r2 = (v) => +v.toFixed(3), out = [];
    for (const m of ms) out.push({ mediaId: m.id, name: m.name, file: m.path, duration: m.duration, shots: (await clipShots(store.p, m)).filter((s) => all || s.ok).map((s) => ({ n: s.n, from: r2(s.from), to: r2(s.to), length: r2(s.to - s.from), segment: [r2(s.a), r2(s.b)], dir: s.dir, speed: s.speed, luma: Math.round(s.luma), clean: s.ok, why: s.why, used: s.used.map((u) => ({ from: r2(u.a), to: r2(u.b), clipId: u.clipId, at: r2(u.start) })), free: s.free.map((f) => f.map(r2)) })) });
    return out;
  } },
]);
