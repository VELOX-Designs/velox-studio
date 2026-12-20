// Transition previews in the real player:
//  • playTransition(trId): after adding a transition, jump ~1 s before it and play it once (stops after it).
//  • hoverPreview(type): while the pointer rests on a transition in the library, try it on the cut at the playhead
//    (or the selected transition) and loop it in the player – nothing is changed when the pointer leaves.
import { store, clipEnd, trWindow, setTransitionOverlap } from '../core/project.js';
import { uid, bus } from '../core/util.js';
import { settings } from '../core/settings.js';
import { engine } from '../playback/engine.js';

let watch = null;
function stopWatch() { if (watch) { clearInterval(watch); watch = null; } }

export function playTransition(trId, { loop = false } = {}) {
  if (settings.previewTransitions === false) return;
  const tr = store.p.transitions.find((t) => t.id === trId); if (!tr) return;
  const a = store.clip(tr.a), b = store.clip(tr.b); if (!a || !b) return;
  const [w0, w1] = trWindow(tr, a, b);
  const from = Math.max(a.start, w0 - 1.0), to = Math.min(clipEnd(b), w1 + 0.8);
  stopWatch(); engine.pause(); engine.seek(from); engine.play();
  watch = setInterval(() => {
    if (!engine.playing) { stopWatch(); return; }
    if (store.time >= to) { if (loop) engine.seek(from); else { engine.pause(); stopWatch(); } }
  }, 30);
}

// cut to try a hovered transition on: selected transition, else the cut nearest to the playhead (main track first)
function targetPair() {
  const P = store.p;
  if (store.selTransition) { const tr = P.transitions.find((t) => t.id === store.selTransition); const a = tr && store.clip(tr.a), b = tr && store.clip(tr.b); if (a && b) return { a, b, tr }; }
  const f = 1.5 / store.fps; let best = null, bd = 3;
  const vt = P.tracks.filter((t) => t.kind === 'video');
  for (const c of P.clips) {
    if (c.type === 'audio') continue;
    const fused = P.transitions.find((t) => t.a === c.id);
    const next = fused ? store.clip(fused.b) : P.clips.find((o) => o.trackId === c.trackId && o.id !== c.id && Math.abs(o.start - clipEnd(c)) < f);
    if (!next) continue;
    const d = Math.abs(clipEnd(c) - store.time) + vt.findIndex((t) => t.id === c.trackId) * 0.01;
    if (d < bd) { bd = d; best = { a: c, b: next, tr: fused || null }; }
  }
  return best;
}

let hov = null;
import { TRANSITIONS } from '../render/transitions.js';
export function hoverPreview(type) {
  if (settings.previewTransitions === false || TRANSITIONS[type]?.custom) return false;
  stopHover();
  const pair = targetPair(); if (!pair) return false;
  const t0 = store.time;
  store.begin('Übergang-Vorschau');
  let tr = pair.tr;
  if (TRANSITIONS[type]?.wipp && window.__wipp) tr = (TRANSITIONS[type].wipp === 2 ? window.__wipp.makeWipp2 : window.__wipp.makeWipp)(store.p, store.clip(pair.a.id), store.clip(pair.b.id));
  else if (tr) tr.type = type;
  else {
    tr = { id: uid('tr'), a: pair.a.id, b: pair.b.id, type, dur: 0, overlap: false, params: { intensity: 1, dir: 0 } };
    store.p.transitions.push(tr);
    setTransitionOverlap(store.p, tr, settings.defaultTransitionDur || 1);
  }
  store.touch();
  hov = { t0 };
  playTransition(tr.id, { loop: true });
  return true;
}
export function stopHover() {
  if (!hov) return;
  stopWatch(); engine.pause();
  store.cancel(); // throw away the temporary transition / type change
  engine.seek(hov.t0); hov = null; bus.emit('changed', 'preview');
}
export const hovering = () => !!hov;
