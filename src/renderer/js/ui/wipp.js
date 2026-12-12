// Wipp-Ruck helpers: put the measured 1-frame jolt on one cut, on all cuts (with options), remove them, and convert
// old projects that used adjust clips named "Wipp" (wave + dirblur) into real transitions that move with the cut.
import { store, clipEnd, dropBrokenTransitions, removeClip } from '../core/project.js';
import { el, uid } from '../core/util.js';
import { L } from '../core/i18n.js';
import { registerCommands } from '../core/commands.js';
import { modal, toast } from './dialogs.js';

export const WIPP_DEFAULT = { shift: 0.023, smear: 0.034, dir: 3, intensity: 1 }; // dir 3 = down
export const wippDur = (p = store.p) => { const fps = p.settings.fps || 30; return Math.max(1, Math.round(fps / 30)) / fps; }; // 1/30 s on the frame grid

// remove an existing overlap so B starts exactly at the cut again (Wipp is a hard cut)
export function unOverlap(p, tr) {
  const a = p.clips.find((c) => c.id === tr.a), b = p.clips.find((c) => c.id === tr.b); if (!a || !b || !tr.overlap) { tr.overlap = false; return; }
  const d = clipEnd(a) - b.start; if (d > 1e-6) {
    const bStart = b.start; const move = new Set(p.clips.filter((c) => c.trackId === b.trackId && c.id !== a.id && c.start >= bStart - 1e-4).map((c) => c.id));
    for (const id of [...move]) { const o = p.clips.find((x) => x.id === id); if (o?.linkId) p.clips.forEach((x) => { if (x.linkId === o.linkId && x.linkId !== a.linkId) move.add(x.id); }); }
    for (const c of p.clips) if (move.has(c.id)) c.start += d;
  }
  tr.overlap = false;
}
export function makeWipp(p, a, b, params = {}) {
  let tr = p.transitions.find((t) => t.a === a.id && t.b === b.id);
  if (!tr) { tr = { id: uid('tr'), a: a.id, b: b.id, type: 'wipp', dur: 0, overlap: false, params: {} }; p.transitions.push(tr); }
  unOverlap(p, tr); const was = tr.after && tr.type === 'wipp' ? tr.params : {}; // keep tuned values only of an existing wipp
  tr.type = 'wipp'; tr.after = true; tr.dur = wippDur(p); tr.params = { ...WIPP_DEFAULT, ...was, ...params };
  return tr;
}

// all hard cuts on a track (adjacent clips), optionally inside a time range
export function cutsOn(trackId, a = -Infinity, b = Infinity) {
  const P = store.p; const f = 1.5 / P.settings.fps;
  const cs = P.clips.filter((c) => c.trackId === trackId && c.type !== 'audio').sort((x, y) => x.start - y.start);
  const out = [];
  for (let i = 0; i < cs.length - 1; i++) {
    const x = cs[i], fused = P.transitions.find((t) => t.a === x.id);
    const y = fused ? P.clips.find((c) => c.id === fused.b) : cs.find((c) => c.id !== x.id && Math.abs(c.start - clipEnd(x)) < f);
    if (!y) continue; const t = clipEnd(x);
    if (t < a - 1e-3 || t > b + 1e-3) continue;
    const isOutro = y === cs[cs.length - 1] && (y.type === 'image' || /outro|logo/i.test(y.name || '') || /outro|logo/i.test(store.media(y.mediaId)?.name || ''));
    out.push({ a: x, b: y, t, isOutro, has: P.transitions.find((tr) => tr.a === x.id && tr.b === y.id) });
  }
  return out;
}
function mainTrack() { const sel = store.selectedClips().find((c) => c.type !== 'audio'); return sel ? sel.trackId : store.p.tracks.find((t) => t.kind === 'video')?.id; }

export function wippAll({ trackId, skipOutro = true, exclude = [], useInOut = true } = {}) {
  const P = store.p; trackId ||= mainTrack();
  const a = useInOut && P.inPoint != null ? P.inPoint : -Infinity, b = useInOut && P.outPoint != null ? P.outPoint : Infinity;
  const ex = new Set(exclude); let n = 0;
  const cuts = cutsOn(trackId, a, b).filter((c) => !(skipOutro && c.isOutro) && !ex.has(c.b.id));
  store.edit(L('Wipp auf alle Schnitte', 'Wipp on all cuts'), (p) => { for (const c of cuts) { makeWipp(p, p.clips.find((x) => x.id === c.a.id), p.clips.find((x) => x.id === c.b.id)); n++; } dropBrokenTransitions(p); });
  toast(L(`Wipp-Ruck auf ${n} Schnitte gesetzt`, `Wipp on ${n} cuts`), 'ok');
  return n;
}
export function wippRemoveAll() {
  const n = store.p.transitions.filter((t) => t.type === 'wipp').length;
  store.edit(L('Alle Wipps entfernen', 'Remove all wipps'), (p) => { p.transitions = p.transitions.filter((t) => t.type !== 'wipp'); });
  toast(L(`${n} Wipps entfernt`, `${n} wipps removed`)); return n;
}
// old projects: adjust clips "Wipp" with wave + dirblur → transitions on the cut at their start
export function wippConvert() {
  const P = store.p; const old = P.clips.filter((c) => c.type === 'adjust' && /wipp/i.test(c.name || '') && c.effects?.some((f) => f.type === 'wave'));
  if (!old.length) { toast(L('Keine alten Wipp-Ebenen gefunden', 'No old wipp layers found')); return 0; }
  let n = 0;
  store.edit(L('Wipp-Ebenen umwandeln', 'Convert wipp layers'), (p) => {
    const main = p.tracks.find((t) => t.kind === 'video');
    for (const w of old) {
      const cut = cutsOn(main.id).find((c) => Math.abs(c.t - w.start) < 1.5 / p.settings.fps); if (!cut) continue;
      const wave = w.effects.find((f) => f.type === 'wave'), blur = w.effects.find((f) => f.type === 'dirblur');
      makeWipp(p, p.clips.find((x) => x.id === cut.a.id), p.clips.find((x) => x.id === cut.b.id), { shift: +(wave?.params?.amp ?? 0.023), smear: blur ? +(blur.params.length / p.settings.height).toFixed(4) : 0.034 });
      removeClip(p, w.id, false); n++;
    }
    for (const t of [...p.tracks]) if (t.kind === 'video' && /wipp/i.test(t.name || '') && !p.clips.some((c) => c.trackId === t.id)) p.tracks.splice(p.tracks.indexOf(t), 1);
  });
  toast(L(`${n} alte Wipp-Ebenen in Übergänge umgewandelt – sie wandern jetzt beim Trimmen mit`, `${n} wipp layers converted`), 'ok', 6000);
  return n;
}

async function wippDialog() {
  const trackId = mainTrack(); const P = store.p;
  const useIO = P.inPoint != null || P.outPoint != null;
  const cuts = cutsOn(trackId, useIO && P.inPoint != null ? P.inPoint : -Infinity, useIO && P.outPoint != null ? P.outPoint : Infinity);
  if (!cuts.length) { toast(L('Keine Schnitte auf dieser Spur gefunden', 'No cuts on this track'), 'err'); return; }
  const on = new Set(cuts.filter((c) => !c.isOutro).map((c) => c.b.id)); let skipOutro = true;
  const fmt = (t) => `${Math.floor(t / 60)}:${(t % 60).toFixed(2).padStart(5, '0')}`;
  const list = el('div', { style: { maxHeight: '300px', overflow: 'auto', background: 'var(--bg0)', borderRadius: '6px', padding: '4px' } });
  const draw = () => { list.innerHTML = ''; for (const c of cuts) { const cb = el('input', { type: 'checkbox', checked: on.has(c.b.id) }); cb.onchange = () => (cb.checked ? on.add(c.b.id) : on.delete(c.b.id));
    list.appendChild(el('label', { class: 'row', style: { gap: '8px', alignItems: 'center', margin: 0, padding: '2px 4px', cursor: 'pointer' }, onmouseenter: () => store.setTime(c.t) }, cb, el('span', { style: { fontFamily: 'Consolas, monospace', minWidth: '70px' } }, fmt(c.t)), el('span', { class: 'muted', style: { fontSize: '11px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, `${c.a.name || ''} → ${c.b.name || ''}${c.isOutro ? '  (Logo/Outro)' : ''}${c.has ? '  · ' + (c.has.type === 'wipp' ? 'Wipp' : L('hat Übergang', 'has transition')) : ''}`))); } };
  draw();
  const ok = await new Promise((res) => modal({ title: '⤓ ' + L('Wipp-Ruck auf alle Schnitte', 'Wipp on all cuts'), width: 560, body: el('div', {},
    el('p', { class: 'muted', style: { marginTop: 0 } }, L(`${cuts.length} Schnitte ${useIO ? 'zwischen In und Out' : 'auf der Spur'}. Haken weg = dieser Schnitt bleibt hart. Maus drüber = Playhead hin.`, `${cuts.length} cuts. Untick to keep a cut hard.`)),
    el('label', { class: 'row', style: { gap: '6px', alignItems: 'center', margin: '0 0 6px' } }, (() => { const cb = el('input', { type: 'checkbox', checked: true }); cb.onchange = () => { skipOutro = cb.checked; cuts.filter((c) => c.isOutro).forEach((c) => (skipOutro ? on.delete(c.b.id) : on.add(c.b.id))); draw(); }; return cb; })(), L('Schnitt ins Logo/Outro auslassen', 'Skip the cut into the logo/outro')),
    list,
    el('div', { class: 'row', style: { marginTop: '8px' } }, el('button', { class: 'btn small', onclick: () => { cuts.forEach((c) => on.add(c.b.id)); draw(); } }, L('Alle', 'All')), el('button', { class: 'btn small', onclick: () => { on.clear(); draw(); } }, L('Keine', 'None')))),
    buttons: [{ label: L('Abbrechen', 'Cancel'), value: false }, { label: L('Alle Wipps entfernen', 'Remove all wipps'), value: 'rm' }, { label: L('Wipp setzen', 'Apply'), cls: 'primary', value: true }], onClose: res }));
  if (ok === 'rm') return wippRemoveAll();
  if (!ok) return;
  return wippAll({ trackId, skipOutro: false, exclude: cuts.filter((c) => !on.has(c.b.id)).map((c) => c.b.id) });
}

window.__wipp = { makeWipp, unOverlap, wippDur };
registerCommands([
  { id: 'wippHere', name: { de: 'Wipp-Ruck an den Schnitt am Playhead', en: 'Wipp at the cut at the playhead' }, cat: 'fx', key: 'Ctrl+Shift+W', run: () => import('../core/commands.js').then((c) => c.run('addTransition', { type: 'wipp', preview: true })) },
  { id: 'wippAllDialog', name: { de: 'Wipp-Ruck auf alle Schnitte…', en: 'Wipp on all cuts…' }, cat: 'fx', key: 'Ctrl+Alt+W', run: () => wippDialog() },
  { id: 'wippAll', name: { de: 'Wipp auf alle Schnitte (API)', en: 'Wipp on all cuts (API)' }, cat: 'fx', hidden: true, args: '{ trackId?, skipOutro?, exclude?: [clipId of the incoming clip], useInOut? }', run: (a = {}) => wippAll(a) },
  { id: 'wippRemoveAll', name: { de: 'Alle Wipps entfernen', en: 'Remove all wipps' }, cat: 'fx', run: () => wippRemoveAll() },
  { id: 'wippConvert', name: { de: 'Alte Wipp-Ebenen in Übergänge umwandeln', en: 'Convert old wipp layers' }, cat: 'fx', run: () => wippConvert() },
]);
