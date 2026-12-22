// Wipp-Ruck helpers: put the measured 1-frame jolt on one cut, on all cuts (with options), remove them, and convert
// old projects that used adjust clips named "Wipp" (wave + dirblur) into real transitions that move with the cut.
import { store, clipEnd, dropBrokenTransitions, removeClip, loadHooks } from '../core/project.js';
import { el, uid } from '../core/util.js';
import { L } from '../core/i18n.js';
import { registerCommands } from '../core/commands.js';
import { settings, setSetting } from '../core/settings.js';
import { TRANSITIONS } from '../render/transitions.js';
import { modal, toast } from './dialogs.js';
import { moveFav } from './favs.js';

export const WIPP_DEFAULT = { shift: 0.023, smear: 0.034, dir: 3, intensity: 1 }; // dir 3 = down
// Wipp V2 (measured 20.12.2026): last 1/30 s of A 5.30 % down + 4.69 % smear, first 1/30 s of B 2.26 % + 3.47 %, mirrored top
export const WIPP2_DEFAULT = { outShift: 0.053, outSmear: 0.0469, inShift: 0.0226, inSmear: 0.0347, dir: 3, mirror: true, intensity: 1 };
export const isWipp = (type) => !!TRANSITIONS[type]?.wipp; // 1 or 2
export const wippVersion = (v) => (+(v ?? settings.wippVersion ?? 2) === 1 ? 1 : 2);
export const wippType = (v) => (wippVersion(v) === 1 ? 'wipp' : 'wipp2');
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
  delete tr.before; delete tr.post; // coming from Wipp V2 / a before-transition
  tr.type = 'wipp'; tr.after = true; tr.dur = wippDur(p); tr.params = { ...WIPP_DEFAULT, ...was, ...params };
  return tr;
}
// Wipp V2 on the cut a|b: hard cut, window = last 1/30 s of A + first 1/30 s of B (exact values, never rounded)
export function makeWipp2(p, a, b, params = {}) {
  let tr = p.transitions.find((t) => t.a === a.id && t.b === b.id);
  if (!tr) { tr = { id: uid('tr'), a: a.id, b: b.id, type: 'wipp2', dur: 0, overlap: false, params: {} }; p.transitions.push(tr); }
  unOverlap(p, tr); const was = tr.type === 'wipp2' && tr.before ? tr.params : {}; // keep tuned values only of an existing wipp2
  const d = wippDur(p);
  tr.type = 'wipp2'; tr.before = true; tr.after = false; tr.dur = d; tr.post = d; tr.overlap = false;
  tr.params = { ...WIPP2_DEFAULT, ...was, ...params };
  return tr;
}
// the current default version (setting wippVersion, 2 unless changed)
export function makeWippV(p, a, b, version, params) { return wippVersion(version) === 1 ? makeWipp(p, a, b, params) : makeWipp2(p, a, b, params); }

// fly-in, nosedive and window portal end ON the cut: they stay, the jolt goes on their landing (start of B)
export const isLanding = (type) => !!TRANSITIONS[type]?.before && !isWipp(type);
export function landingWipp(p, b, version) { const v = wippVersion(version); b.tIn = { type: wippType(v), dur: wippDur(p), params: v === 1 ? { ...WIPP_DEFAULT } : { ...WIPP2_DEFAULT } }; return b.tIn; }
// old projects: adjust clips "Wipp" lying on the cut
const layerAt = (p, t) => p.clips.some((c) => c.type === 'adjust' && /wipp/i.test(c.name || '') && Math.abs(c.start - t) < 1.5 / p.settings.fps);
// does this cut (from cutsOn) already have its jolt?
export const cutHasWipp = (c, p = store.p) => (c.has && isWipp(c.has.type)) || isWipp(c.b.tIn?.type) || layerAt(p, c.t);
// put the jolt on one cut, whatever is there now
export function wippOnCut(p, aId, bId, version) {
  const a = p.clips.find((x) => x.id === aId), b = p.clips.find((x) => x.id === bId); if (!a || !b) return false;
  const tr = p.transitions.find((t) => t.a === aId && t.b === bId);
  if (tr && isLanding(tr.type)) landingWipp(p, b, version); else makeWippV(p, a, b, version);
  return true;
}

// all hard cuts on a track (adjacent clips), optionally inside a time range
export function cutsOn(trackId, a = -Infinity, b = Infinity) {
  const P = store.p; const f = 1.5 / P.settings.fps;
  const cs = P.clips.filter((c) => c.trackId === trackId && c.type !== 'audio' && !c.off).sort((x, y) => x.start - y.start);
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

export function wippAll({ trackId, skipOutro = false, exclude = [], useInOut = true, version } = {}) {
  const P = store.p; trackId ||= mainTrack(); const v = wippVersion(version);
  const a = useInOut && P.inPoint != null ? P.inPoint : -Infinity, b = useInOut && P.outPoint != null ? P.outPoint : Infinity;
  const ex = new Set(exclude); let n = 0;
  const cuts = cutsOn(trackId, a, b).filter((c) => !(skipOutro && c.isOutro) && !ex.has(c.b.id));
  store.edit(L('Wipp auf alle Schnitte', 'Wipp on all cuts'), (p) => { for (const c of cuts) if (wippOnCut(p, c.a.id, c.b.id, v)) n++; dropBrokenTransitions(p); });
  toast(L(`Wipp-Ruck ${v === 2 ? 'V2 ' : ''}auf ${n} Schnitte gesetzt`, `Wipp${v === 2 ? ' V2' : ''} on ${n} cuts`), 'ok');
  return n;
}
export function wippRemoveAll() {
  const n = store.p.transitions.filter((t) => isWipp(t.type)).length + store.p.clips.filter((c) => isWipp(c.tIn?.type)).length;
  store.edit(L('Alle Wipps entfernen', 'Remove all wipps'), (p) => { p.transitions = p.transitions.filter((t) => !isWipp(t.type)); for (const c of p.clips) if (isWipp(c.tIn?.type)) c.tIn = null; });
  toast(L(`${n} Wipps entfernt`, `${n} wipps removed`)); return n;
}
// every timeline of the project: the active one (top level) + the stashed sequences
const allSeqs = (p) => [p, ...(p.sequences || [])];
// switch the whole project to one Wipp version (one undo step). Tuned values go to the target version's default.
// To V2 first turns the old adjust layers "Wipp" (wave + dirblur, written by the Python builders) into wipp2.
export function wippSwitch(version) {
  const v = wippVersion(version), target = v === 1 ? 'wipp' : 'wipp2';
  let n = 0, layers = 0, edges = 0; // n = transitions whose version changed
  store.edit(v === 2 ? L('Alle Wipps auf V2', 'All wipps to V2') : L('Alle Wipps auf V1', 'All wipps to V1'), (p) => {
    if (v === 2) layers = convertLayers(p, 2);
    const d = wippDur(p);
    for (const q of allSeqs(p)) {
      for (const tr of q.transitions || []) {
        if (!isWipp(tr.type) || tr.type === target) continue;
        if (v === 2) { tr.type = 'wipp2'; tr.before = true; tr.after = false; tr.dur = d; tr.post = d; tr.overlap = false; tr.params = { ...WIPP2_DEFAULT }; }
        else { tr.type = 'wipp'; delete tr.before; delete tr.post; tr.after = true; tr.dur = d; tr.overlap = false; tr.params = { ...WIPP_DEFAULT }; }
        n++;
      }
      for (const c of q.clips || []) for (const k of ['tIn', 'tOut']) {
        const t = c[k]; if (!t || !isWipp(t.type) || t.type === target) continue;
        c[k] = { type: target, dur: d, params: v === 2 ? { ...WIPP2_DEFAULT } : { ...WIPP_DEFAULT } }; edges++;
      }
    }
  });
  const total = n + layers;
  toast(total || edges ? L(`${total} Wipps auf V${v} umgestellt${layers ? ` (davon ${layers} alte Wipp-Ebenen)` : ''}${edges ? ` + ${edges} Start-/End-Übergänge` : ''}`, `${total} wipps switched to V${v}${layers ? ` (${layers} old layers)` : ''}`)
    : L(`Keine Wipps zum Umstellen (alle schon V${v})`, `No wipps to switch (all V${v} already)`), 'ok', 6000);
  return { version: v, switched: total, transitions: n, layers, edges };
}
// old projects: adjust clips "Wipp" with wave + dirblur → transitions on the cut at their start
const oldLayers = (p) => p.clips.filter((c) => c.type === 'adjust' && /wipp/i.test(c.name || '') && c.effects?.some((f) => f.type === 'wave'));
// inside an edit: turn the old layers into Wipp transitions (V1 keeps the layer's own values, V2 = measured default)
function convertLayers(p, version) {
  const old = oldLayers(p); if (!old.length) return 0;
  const main = p.tracks.find((t) => t.kind === 'video'); let n = 0;
  for (const w of old) {
    const cut = cutsOn(main.id).find((c) => Math.abs(c.t - w.start) < 1.5 / p.settings.fps); if (!cut) continue;
    const a = p.clips.find((x) => x.id === cut.a.id), b = p.clips.find((x) => x.id === cut.b.id);
    if (version === 2) makeWipp2(p, a, b, { ...WIPP2_DEFAULT });
    else { const wave = w.effects.find((f) => f.type === 'wave'), blur = w.effects.find((f) => f.type === 'dirblur');
      makeWipp(p, a, b, { shift: +(wave?.params?.amp ?? 0.023), smear: blur ? +(blur.params.length / p.settings.height).toFixed(4) : 0.034 }); }
    removeClip(p, w.id, false); n++;
  }
  for (const t of [...p.tracks]) if (t.kind === 'video' && /wipp/i.test(t.name || '') && !p.clips.some((c) => c.trackId === t.id)) p.tracks.splice(p.tracks.indexOf(t), 1);
  return n;
}
export function wippConvert() {
  if (!oldLayers(store.p).length) { toast(L('Keine alten Wipp-Ebenen gefunden', 'No old wipp layers found')); return 0; }
  let n = 0;
  store.edit(L('Wipp-Ebenen umwandeln', 'Convert wipp layers'), (p) => { n = convertLayers(p, 1); });
  toast(L(`${n} alte Wipp-Ebenen in Übergänge umgewandelt – sie wandern jetzt beim Trimmen mit`, `${n} wipp layers converted`), 'ok', 6000);
  return n;
}

async function wippDialog() {
  const trackId = mainTrack(); const P = store.p;
  const useIO = P.inPoint != null || P.outPoint != null;
  const cuts = cutsOn(trackId, useIO && P.inPoint != null ? P.inPoint : -Infinity, useIO && P.outPoint != null ? P.outPoint : Infinity);
  if (!cuts.length) { toast(L('Keine Schnitte auf dieser Spur gefunden', 'No cuts on this track'), 'err'); return; }
  const on = new Set(cuts.map((c) => c.b.id)); let skipOutro = false; let version = wippVersion();
  const fmt = (t) => `${Math.floor(t / 60)}:${(t % 60).toFixed(2).padStart(5, '0')}`;
  const list = el('div', { style: { maxHeight: '300px', overflow: 'auto', background: 'var(--bg0)', borderRadius: '6px', padding: '4px' } });
  const draw = () => { list.innerHTML = ''; for (const c of cuts) { const cb = el('input', { type: 'checkbox', checked: on.has(c.b.id) }); cb.onchange = () => (cb.checked ? on.add(c.b.id) : on.delete(c.b.id));
    list.appendChild(el('label', { class: 'row', style: { gap: '8px', alignItems: 'center', margin: 0, padding: '2px 4px', cursor: 'pointer' }, onmouseenter: () => store.setTime(c.t) }, cb, el('span', { style: { fontFamily: 'Consolas, monospace', minWidth: '70px' } }, fmt(c.t)), el('span', { class: 'muted', style: { fontSize: '11px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, `${c.a.name || ''} → ${c.b.name || ''}${c.isOutro ? '  (Logo/Outro)' : ''}${c.has ? '  · ' + (c.has.type === 'wipp' ? 'Wipp' : c.has.type === 'wipp2' ? 'Wipp V2' : isLanding(c.has.type) ? L('Fly-in o. ä. bleibt, Wipp auf die Landung', 'fly-in stays, wipp on the landing') : L('hat Übergang', 'has transition')) : ''}`))); } };
  draw();
  const ok = await new Promise((res) => modal({ title: '⤓ ' + L('Wipp-Ruck auf alle Schnitte', 'Wipp on all cuts'), width: 560, body: el('div', {},
    el('p', { class: 'muted', style: { marginTop: 0 } }, L(`${cuts.length} Schnitte ${useIO ? 'zwischen In und Out' : 'auf der Spur'}. Haken weg = dieser Schnitt bleibt hart. Maus drüber = Playhead hin.`, `${cuts.length} cuts. Untick to keep a cut hard.`)),
    el('div', { class: 'row', style: { gap: '6px', alignItems: 'center', margin: '0 0 6px' } }, el('span', {}, L('Version:', 'Version:')),
      ...[[2, L('V2 – A taucht ab + B wippt, Rand gespiegelt (Standard)', 'V2 – A dips + B jolts, mirrored edge (default)')], [1, L('V1 – nur erste Frames von B', 'V1 – first frames of B only')]].map(([v, t]) => el('label', { class: 'row', style: { gap: '4px', alignItems: 'center', margin: 0 } },
        (() => { const rb = el('input', { type: 'radio', name: 'wippver', checked: version === v }); rb.onchange = () => { if (rb.checked) version = v; }; return rb; })(), el('span', { style: { fontSize: '12px' } }, t)))),
    el('label', { class: 'row', style: { gap: '6px', alignItems: 'center', margin: '0 0 6px' } }, (() => { const cb = el('input', { type: 'checkbox', checked: false }); cb.onchange = () => { skipOutro = cb.checked; cuts.filter((c) => c.isOutro).forEach((c) => (skipOutro ? on.delete(c.b.id) : on.add(c.b.id))); draw(); }; return cb; })(), L('Schnitt ins Logo/Outro auslassen', 'Skip the cut into the logo/outro')),
    list,
    el('div', { class: 'row', style: { marginTop: '8px' } }, el('button', { class: 'btn small', onclick: () => { cuts.forEach((c) => on.add(c.b.id)); draw(); } }, L('Alle', 'All')), el('button', { class: 'btn small', onclick: () => { on.clear(); draw(); } }, L('Keine', 'None')))),
    buttons: [{ label: L('Abbrechen', 'Cancel'), value: false }, { label: L('Alle Wipps entfernen', 'Remove all wipps'), value: 'rm' }, { label: L('Wipp setzen', 'Apply'), cls: 'primary', value: true }], onClose: res }));
  if (ok === 'rm') return wippRemoveAll();
  if (!ok) return;
  if (version !== wippVersion()) setSetting('wippVersion', version); // the dialog's choice becomes the default
  return wippAll({ trackId, skipOutro: false, version, exclude: cuts.filter((c) => !on.has(c.b.id)).map((c) => c.b.id) });
}

// favourite once: Wipp V2 right behind Wipp V1 (existing favourites untouched)
function wipp2FavOnce() {
  if (settings.wipp2Fav1) return;
  const l = settings.trFavorites || [];
  if (!l.includes('wipp2')) { const i = l.indexOf('wipp'); moveFav('tr', 'wipp2', i >= 0 ? l[i + 1] : null); }
  setSetting('wipp2Fav1', true);
}
setTimeout(wipp2FavOnce, 600);

// projects written by scripts: a transition bound to the cut without its window fields gets them on loading
loadHooks.push((p) => {
  for (const q of allSeqs(p)) for (const t of q.transitions || []) {
    const d = TRANSITIONS[t.type]; if (!d || t.before || t.after) continue;
    if (d.wipp === 2) Object.assign(t, { before: true, after: false, overlap: false, dur: wippDur(p), post: t.post || wippDur(p), params: { ...WIPP2_DEFAULT, ...t.params } });
    else if (d.wipp === 1) Object.assign(t, { after: true, overlap: false, dur: wippDur(p), params: { ...WIPP_DEFAULT, ...t.params } });
    else if (d.before) Object.assign(t, { before: true, after: false, overlap: false });
  }
});

window.__wipp = { wippOnCut, isLanding, makeWipp, makeWipp2, makeWippV, unOverlap, wippDur, wippType, wippVersion, isWipp, WIPP_DEFAULT, WIPP2_DEFAULT };
registerCommands([
  { id: 'wippHere', name: { de: 'Wipp-Ruck an den Schnitt am Playhead', en: 'Wipp at the cut at the playhead' }, cat: 'fx', key: 'Ctrl+Shift+W', args: '{ version?: 1|2 }', run: (a = {}) => import('../core/commands.js').then((c) => c.run('addTransition', { type: wippType(a.version), preview: true })) },
  { id: 'wippAllDialog', name: { de: 'Wipp-Ruck auf alle Schnitte…', en: 'Wipp on all cuts…' }, cat: 'fx', key: 'Ctrl+Alt+W', run: () => wippDialog() },
  { id: 'wippAll', name: { de: 'Wipp auf alle Schnitte (API)', en: 'Wipp on all cuts (API)' }, cat: 'fx', hidden: true, args: '{ trackId?, skipOutro?, exclude?: [clipId of the incoming clip], useInOut?, version?: 1|2 }', run: (a = {}) => wippAll(a) },
  { id: 'wippRemoveAll', name: { de: 'Alle Wipps entfernen', en: 'Remove all wipps' }, cat: 'fx', run: () => wippRemoveAll() },
  { id: 'wippConvert', name: { de: 'Alte Wipp-Ebenen in Übergänge umwandeln', en: 'Convert old wipp layers' }, cat: 'fx', run: () => wippConvert() },
  { id: 'wippToV2', name: { de: 'Alle Wipps auf V2 umstellen', en: 'Switch all wipps to V2' }, cat: 'fx', run: () => wippSwitch(2) },
  { id: 'wippToV1', name: { de: 'Alle Wipps auf V1 zurückstellen', en: 'Switch all wipps back to V1' }, cat: 'fx', run: () => wippSwitch(1) },
]);

// a fly-in or portal is made for exactly the first picture of this shot: its entry point must stay
export function pinned(p, c) {
  const f = 1.5 / p.settings.fps; if (p.transitions.some((t) => (t.a === c.id || t.b === c.id) && isLanding(t.type))) return true;
  return p.clips.some((x) => x.trackId !== c.trackId && x.type === 'image' && x.dur <= 2 && Math.abs(clipEnd(x) - c.start) < f && /fly|cut|dive/i.test(x.name || ''));
}
