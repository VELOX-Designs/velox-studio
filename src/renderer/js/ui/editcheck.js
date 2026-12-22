// Edit-Check: one click before the export → list of everything that does not fit, with time stamp: cut beside the kick,
// forgotten Wipp, place used twice, jerky edge of a Rockstar export, shot too dark, end card too long, holes, missing
// files. A click jumps there, simple mistakes are repaired by a button. API: editCheck, editCheckFix.
import { store, clipEnd, pictureTrack, isEndCard, sourceTime, sourceLength, avgSpeed, maxDurFor, moveCut, closeGap, linkGroup, trimClipEnd, trimClipStart, removeClip, dropBrokenTransitions } from '../core/project.js';
import { el, $, bus, debounce, clamp } from '../core/util.js';
import { L, N } from '../core/i18n.js';
import { registerCommands } from '../core/commands.js';
import { settings } from '../core/settings.js';
import { TRANSITIONS } from '../render/transitions.js';
import { cutsOn, cutHasWipp, wippOnCut, isWipp, isLanding, pinned } from './wipp.js';
import { songOnTimeline, beatAt, tlTime } from '../ai/songmap.js';
import { shotMap, shotKey, shotOf, srcRange, isEditorExport } from '../ai/shotmap.js';
import { sidePanel } from './sidepanel.js';
import { toast } from './dialogs.js';
const fs = require('fs');

export const CHECK = { hit: 0.022, edge: 0.5, dark: 10.5, dim: 14, outro: 1.5, outroMax: 1.6, twice: 0.1 }; // limits, measured on finished edits
const KIND = { file: ['Datei fehlt', 'File missing'], gap: ['Lücke', 'Hole'], flash: ['Schnipsel', 'Sliver'], kick: ['Kick', 'Kick'], wipp: ['Wipp', 'Wipp'], double: ['Doppelt', 'Twice'], edge: ['Rand', 'Edge'], dark: ['Dunkel', 'Dark'], tilt: ['Kamera', 'Camera'], outro: ['Ende', 'End'], song: ['Song', 'Song'] };
export const kindName = (k) => L(...(KIND[k] || [k, k]));
const num = (v, d = 2) => L(v.toFixed(d).replace('.', ','), v.toFixed(d));
export const stamp = (t) => { const c = Math.round(Math.max(0, t) * 100); return `${Math.floor(c / 6000)}:${num((c % 6000) / 100).padStart(5, '0')}`; };

export { pictureTrack };
const isEnd = (c, p = store.p) => isEndCard(p, c);
// two clips that simply run on (a split without a jump) are no visible cut
function seamless(a, b, p) {
  if (a.type !== 'video' || b.type !== 'video' || a.mediaId !== b.mediaId || a.reverse || b.reverse || a.freeze || b.freeze) return false;
  return Math.abs(sourceTime(a, a.dur) - sourceTime(b, 0)) < 1.5 / p.settings.fps && Math.abs(avgSpeed(a) - avgSpeed(b)) < 0.02 && JSON.stringify(a.transform) === JSON.stringify(b.transform);
}
// nearest start inside [lo, hi − len] that keeps away from the parts used by other clips
function freeSpot(cur, len, lo, hi, used, keep) {
  if (hi - lo < len - 1e-4) return null; const ok = (x) => x >= lo - 1e-6 && x + len <= hi + 1e-6 && used.every(([a, b]) => x + len <= a - keep + 1e-6 || x >= b + keep - 1e-6);
  const cand = [clamp(cur, lo, hi - len), lo, hi - len, ...used.flatMap(([a, b]) => [b + keep, a - keep - len])].filter(ok);
  return cand.length ? cand.reduce((x, y) => (Math.abs(y - cur) < Math.abs(x - cur) ? y : x)) : null;
}
const usedBy = (p, c) => p.clips.filter((x) => x.trackId === c.trackId && x.id !== c.id && x.type === 'video' && x.mediaId === c.mediaId && !x.off).map(srcRange);
function slip(p, id, seg, { keep = 0.05, away = false } = {}) {
  const c = p.clips.find((x) => x.id === id); if (!c || !seg) return false; const [a, b] = srcRange(c), len = b - a, used = usedBy(p, c);
  const e = CHECK.edge, rooms = [[seg.pa, seg.pb], [seg.a + e, seg.b - e], [seg.a + Math.max(0.1, (seg.b - seg.a - len) / 2 - 0.01), seg.b - Math.max(0.1, (seg.b - seg.a - len) / 2 - 0.01)]];
  let x = null; for (const [lo, hi] of rooms) for (const k of away ? [0.3, 0.15, keep] : [keep]) { x ??= freeSpot(a, len, lo, hi, used, k); }
  if (x == null || Math.abs(x - a) < 0.5 / p.settings.fps) return false;
  for (const o of linkGroup(p, c)) if (o.mediaId === c.mediaId) o.in = +x.toFixed(5);
  return true;
}
const canSlip = (p, c, seg, o) => { const q = { settings: p.settings, clips: p.clips.map((x) => ({ ...x })), transitions: [] }; return slip(q, c.id, seg, o); };

// brightness of the finished picture (colour effects, grading layers): only where the source alone does not tell it
const lumaCache = new Map();
const graded = (p, c) => (c.effects || []).some((f) => f.enabled !== false && !['motionblur', 'shake', 'wave', 'dirblur'].includes(f.type)) || p.clips.some((x) => x.type === 'adjust' && !/wipp/i.test(x.name || '') && x.dur > 0.1 && !x.off && x.start < clipEnd(c) - 0.05 && clipEnd(x) > c.start + 0.05);
async function renderedLuma(p, list, signal) {
  const out = new Map(), W = 160, H = Math.max(2, Math.round((160 * p.settings.height) / p.settings.width / 2) * 2);
  const keyOf = (c) => JSON.stringify([c.mediaId, c.in, c.dur, c.speed, c.ramp, c.effects, c.transform, p.clips.filter((x) => x.type === 'adjust' && x.start < clipEnd(c) && clipEnd(x) > c.start).map((x) => [x.effects, x.start - c.start, x.dur])]);
  const todo = list.filter((c) => { const v = lumaCache.get(keyOf(c)); if (v != null) out.set(c.id, v); return v == null; }); if (!todo.length) return out;
  const { ExportProvider } = await import('./exporter.js'), { Compositor } = await import('../render/compositor.js');
  const P = JSON.parse(JSON.stringify(p)), comp = new Compositor(document.createElement('canvas'), { preserve: true }), prov = new ExportProvider(P, W, H, { proxy: true }), px = new Uint8Array(W * H * 4); comp.setSize(W, H);
  try { for (const c of todo) { if (signal?.aborted) break; const t = c.start + c.dur / 2; await prov.prepare(t); comp.readPixels(comp.renderFrame(P, t, prov, { toScreen: false }), px); let s = 0; for (let i = 0; i < px.length; i += 4) s += 0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2]; const v = s / (W * H); lumaCache.set(keyOf(c), v); out.set(c.id, v); } } catch (e) { console.warn('luma', e); } finally { prov.close(); comp.g.gl.getExtension('WEBGL_lose_context')?.loseContext(); }
  return out;
}

// ------------------------------------------------------------------ the check
export async function checkEdit({ onProgress, signal } = {}) {
  const P = store.p, fps = P.settings.fps, f = 1 / fps, main = pictureTrack(P), items = [], media = (c) => P.media.find((m) => m.id === c.mediaId);
  const add = (kind, level, t, text, o = {}) => { const key = o.key || `${kind}:${o.clipId || Math.round(t * 100)}`; items.push({ key, kind, level, t: Math.max(0, t), text, ...o }); };
  if (!main) return { items, cuts: 0, shots: 0, songs: [] };
  const shots = P.clips.filter((c) => c.trackId === main.id && c.type !== 'audio' && !c.off).sort((a, b) => a.start - b.start), last = shots[shots.length - 1], end = last && isEnd(last, P) && shots.length > 1 ? last : null;
  // missing files
  const gone = new Set(); for (const c of [...P.clips].sort((a, b) => a.start - b.start)) { const m = media(c); if (m && !gone.has(m.id) && !fs.existsSync(m.path)) { gone.add(m.id); add('file', 3, c.start, L(`Datei fehlt: ${m.name}`, `File missing: ${m.name}`), { clipId: c.id, key: 'file:' + m.id }); } }

  // ---- cuts: kick + Wipp
  const S = await songOnTimeline(P), hits = S.strikes.filter((e) => e.firm), all = cutsOn(main.id).map((c) => ({ ...c, soft: seamless(c.a, c.b, P) })), cuts = all.filter((c) => !c.soft);
  const strong = hits.filter((e) => e.s >= 0.2);
  for (const c of hits.length ? cuts : []) {
    if (c.has?.overlap) continue; const t = c.t; if (!S.songs.some((s) => t > s.clip.start - 0.05 && t < clipEnd(s.clip) + 0.05)) continue;
    if (hits.some((e) => Math.abs(e.t - t) <= CHECK.hit)) continue; // sits on a strike
    const beat = beatAt(S.grids, t); if (beat && Math.abs(beat.off) <= CHECK.hit) continue; // exactly on the beat, the kick is only masked there
    // target: a strong strike nearby, best one that sits on the beat; next best the beat itself (its kick is masked), then a strike off the beat
    const reach = beat ? 0.45 * beat.B : 0.2, on = (e) => { const b = beatAt(S.grids, e.t); return !!b && Math.abs(b.off) <= CHECK.hit; };
    const cand = strong.filter((e) => Math.abs(e.t - t) <= reach).map((e) => ({ t: e.t, w: Math.abs(e.t - t) - 0.08 * e.s - (on(e) ? 0.06 : 0) })); if (cand.length && beat) cand.push({ t: beat.t, w: Math.abs(beat.off) - 0.04, beat: true });
    const k = cand.reduce((a, e) => (!a || e.w < a.w ? e : a), null);
    if (!k) { if (beat && strong.some((e) => Math.abs(e.t - t) < 1.2 * beat.B)) add('kick', 1, t, L('Schnitt neben dem Beat, kein Kick in der Nähe', 'Cut beside the beat, no kick near'), { clipId: c.b.id }); continue; }
    const T = Math.round(k.t * fps) / fps, d = k.t - t, ms = Math.round(Math.abs(d) * 1000), keepIn = pinned(P, c.b), ids = [c.a.id, c.b.id];
    const fix = (p) => moveCut(p, ids[0], ids[1], T, { keepIn }) || moveCut(p, ids[0], ids[1], T, { keepIn: true });
    add('kick', ms > 35 ? 3 : 2, t, L(`Schnitt ${ms} ms ${d > 0 ? 'vor' : 'nach'} dem ${k.beat ? 'Beat' : 'Kick'}`, `Cut ${ms} ms ${d > 0 ? 'before' : 'after'} the ${k.beat ? 'beat' : 'kick'}`), { clipId: c.b.id, fix, auto: true, fixName: k.beat ? L('Auf den Beat', 'To the beat') : L('Auf den Kick', 'To the kick') });
  }
  const without = cuts.filter((c) => !cutHasWipp(c, P)), none = cuts.length > 1 && without.length === cuts.length;
  if (none) add('wipp', 2, cuts[0].t, L(`Noch kein Wipp im Edit (${cuts.length} Schnitte)`, `No Wipp in this edit yet (${cuts.length} cuts)`), { key: 'wipp:all', clipId: cuts[0].b.id, auto: true, fixName: L('Auf alle', 'On all'), fix: (p) => { let n = 0; for (const c of cuts) if (!c.has || isLanding(c.has.type)) n += wippOnCut(p, c.a.id, c.b.id) ? 1 : 0; return n > 0; } });
  else for (const c of without) {
    const other = c.has && !isLanding(c.has.type) && !isWipp(c.has.type), name = other ? N(TRANSITIONS[c.has.type]?.name) || c.has.type : '';
    add('wipp', other ? 1 : 3, c.t, other ? L(`Anderer Übergang statt Wipp: ${name}`, `Other transition instead of the Wipp: ${name}`) : L('Wipp fehlt', 'Wipp missing') + (c.has ? L(` (Landung ${N(TRANSITIONS[c.has.type]?.name) || ''})`, ' (landing)') : c.isOutro ? L(' (Schnitt ins Outro)', ' (cut into the end card)') : pinned(P, c.b) ? L(' (Landung vom Fly-in)', ' (fly-in landing)') : ''), { clipId: c.b.id, auto: !other, fix: (p) => wippOnCut(p, c.a.id, c.b.id) });
  }

  // ---- holes and slivers
  const far = (t) => hits.reduce((m, e) => Math.min(m, Math.abs(e.t - t)), 9), joltOn = (p, a, b) => { if (a && b && !none && p.clips.some((x) => x.id === a) && p.clips.some((x) => x.id === b) && !p.transitions.some((t) => t.a === a && t.b === b)) wippOnCut(p, a, b); return true; };
  const dropSliver = (p, track, prev, id, next, late) => { // the cut that sits on the kick stays: the neighbour on the other side takes the place
    const c = p.clips.find((x) => x.id === id), n = p.clips.find((x) => x.id === next); if (!c) return false; const s = c.start, e = clipEnd(c); removeClip(p, id);
    const back = n && !n.reverse && !n.ramp && (n.type !== 'video' || n.in >= (e - s) * avgSpeed(n)); if (back && !late) for (const x of linkGroup(p, n)) trimClipStart(p, x, s - x.start); else if (!fillGap(p, track, prev, next, e)) return false;
    return joltOn(p, prev, next);
  };
  for (let i = 0, at = 0; i < shots.length; i++) {
    const c = shots[i]; if (c.start - at > 0.6 * f && !P.clips.some((x) => x.trackId !== main.id && ['video', 'image', 'solid', 'compound'].includes(x.type) && !x.off && x.start <= at + f && clipEnd(x) >= c.start - f)) {
      const g = [at, c.start], prev = i ? shots[i - 1].id : null;
      add('gap', 3, at, L(`Schwarze Lücke (${num(g[1] - g[0])} s)`, `Black hole (${num(g[1] - g[0])} s)`), { clipId: c.id, auto: true, fixName: L('Füllen', 'Fill'), fix: (p) => fillGap(p, main.id, prev, c.id) && joltOn(p, prev, c.id) });
    }
    if (c.dur < 0.09 && c.type === 'video' && c.dur < 5.5 * f && i > 0) add('flash', 2, c.start, L(`Mini-Schnipsel (${Math.max(1, Math.round(c.dur * fps))} Bilder)`, `Sliver (${Math.max(1, Math.round(c.dur * fps))} frames)`), { clipId: c.id, auto: true, fixName: L('Weg damit', 'Remove'), fix: (p) => dropSliver(p, main.id, shots[i - 1].id, c.id, shots[i + 1]?.id, far(clipEnd(c)) < far(c.start)) });
    at = Math.max(at, clipEnd(c));
  }

  // ---- shots: used twice, Rockstar edges, camera, brightness
  const vids = shots.filter((c) => c.type === 'video' && c !== end && media(c) && !gone.has(c.mediaId) && !c.freeze), maps = new Map(), jobs = new Map(); let done = 0;
  for (const c of vids) { const [a, b] = srcRange(c), k = shotKey(media(c), a, b); if (!jobs.has(k)) jobs.set(k, { m: media(c), a, b, v: 0, clips: [] }); jobs.get(k).clips.push(c.id); }
  const show = () => onProgress?.([...jobs.values()].reduce((s, j) => s + j.v, 0) / jobs.size, done, jobs.size), queue = [...jobs.values()];
  const worker = async () => { for (let j; (j = queue.shift()) && !signal?.aborted;) { const map = await shotMap(j.m, { from: j.a, to: j.b, signal, onProgress: (v) => { j.v = v; show(); } }).catch(() => null); j.v = 1; done++; show(); if (map) for (const id of j.clips) maps.set(id, map); } };
  await Promise.all([worker(), worker()]); if (signal?.aborted) return null; // two at a time: the editor stays fluid
  const seen = [], lit = maps.size ? await renderedLuma(P, vids.filter((c) => maps.has(c.id) && graded(P, c)), signal) : new Map(); if (signal?.aborted) return null;
  for (const c of vids) {
    const map = maps.get(c.id), sh = map?.segs.length ? shotOf(c, map) : null, [a, b] = sh ? [sh.a, sh.b] : srcRange(c), m = media(c), seg = sh?.seg, pin = pinned(P, c);
    const twin = seen.filter((o) => o.path === m.path).map((o) => ({ ...o, ov: Math.min(o.b, b) - Math.max(o.a, a) })).sort((x, y) => y.ov - x.ov)[0];
    const twice = twin && twin.ov > CHECK.twice && !P.transitions.some((t) => t.overlap && t.a === twin.c.id && t.b === c.id);
    if (twice) { const room = !pin && seg && canSlip(P, c, seg, { away: true }); add('double', 3, c.start, L(`Stelle doppelt: wie bei ${stamp(twin.c.start)} (${num(twin.ov)} s gleich)`, `Used twice: same as ${stamp(twin.c.start)} (${num(twin.ov)} s)`), { clipId: c.id, other: twin.c.id, fixName: L('Andere Stelle', 'Other part'), fix: room ? (p) => slip(p, c.id, seg, { away: true }) : null }); }
    else if (sh && seen.length) { const before = seen.filter((o) => o.path === m.path && o.i === sh.i).pop(), prev = seen[seen.length - 1]; if (before && !(prev.path === m.path && prev.i === sh.i)) add('double', 1, c.start, L(`Gleiche Kamera kommt nochmal (zuletzt ${stamp(before.c.start)})`, `Same camera again (last ${stamp(before.c.start)})`), { clipId: c.id, other: before.c.id, key: 'again:' + c.id }); }
    seen.push({ c, a, b, path: m.path, i: sh ? sh.i : -1 }); if (!sh) continue;
    if (isEditorExport(m)) {
      const inside = map.segs.find((s) => s.a > a + 0.045 && s.a < b - 0.045 && s.a > map.a + 0.01), len = b - a, dA = a - seg.a, dB = seg.b - b, want = Math.min(CHECK.edge - 0.04, Math.max(0, (seg.b - seg.a - len) / 2 - 0.03));
      const near = Math.min(seg.edgeA ? dA : 9, seg.edgeB ? dB : 9), fix = !pin && (inside || near < want) && canSlip(P, c, seg) ? (p) => slip(p, c.id, seg) : null, o = { clipId: c.id, fix, auto: true, fixName: L('Rand weg', 'Move off the edge'), note: pin ? L('Hier hängt ein Fly-in/Portal dran, bitte von Hand', 'A fly-in/portal hangs on this shot, please do it by hand') : '' };
      if (inside) add('edge', 3, tlTime(c, inside.a), L('Kamera wechselt mitten im Shot', 'Camera changes inside the shot'), o);
      else if (near < want) add('edge', near < 0.3 ? 2 : 1, dA < dB ? c.start : Math.max(c.start, clipEnd(c) - 0.2), L(`Ruckel-Rand vom Rockstar Editor: nur ${num(Math.max(0, near))} s Abstand ${dA < dB ? 'am Anfang' : 'am Ende'}`, `Rockstar Editor edge: only ${num(Math.max(0, near))} s away at the ${dA < dB ? 'start' : 'end'}`), o);
    }
    const lu = lit.get(c.id) ?? sh.luma; if (lu < CHECK.dim) add('dark', lu < CHECK.dark ? 2 : 1, c.start, (lu < CHECK.dark ? L('Shot zu dunkel', 'Shot too dark') : L('Shot ziemlich dunkel', 'Shot rather dark')) + L(` (Helligkeit ${Math.round(lu)} von 255)`, ` (brightness ${Math.round(lu)} of 255)`), { clipId: c.id });
    if (!isEditorExport(m)) continue;
    if (seg.flags.includes('tilt')) add('tilt', 2, c.start, L(`Kamera schwenkt ${seg.vy * (c.reverse ? -1 : 1) < 0 ? 'nach oben' : 'nach unten'}`, `Camera tilts ${seg.vy < 0 ? 'up' : 'down'}`), { clipId: c.id });
    else if (seg.flags.includes('jerky') || seg.flags.includes('whip')) add('tilt', 2, c.start, seg.flags.includes('whip') ? L('Kamera verreißt (sehr schneller Schwenk)', 'Whip pan inside the shot') : L('Kamera ruckelt', 'Jerky camera'), { clipId: c.id });
  }

  // ---- the end
  if (end) {
    if (end.dur > CHECK.outroMax) add('outro', 2, end.start, L(`Outro zu lang: ${num(end.dur, 1)} s`, `End card too long: ${num(end.dur, 1)} s`), { clipId: end.id, auto: true, fixName: L(`Auf ${num(CHECK.outro, 1)} s`, `To ${CHECK.outro} s`), fix: (p) => cutEnd(p, end.id, Math.round(CHECK.outro * fps) / fps) });
    const lastShot = [...shots].reverse().find((c) => c !== end && c.start < end.start - f), body = shots.filter((c) => c !== end && c !== lastShot).slice(-8).map((c) => c.dur).sort((x, y) => x - y), typ = body[body.length >> 1] || 0;
    const seen1 = lastShot ? end.start - lastShot.start : 0; if (lastShot && body.length >= 4 && seen1 > 0.95 && seen1 > 1.8 * typ) {
      const beat = beatAt(S.grids, lastShot.start), T = strong.map((e) => Math.round(e.t * fps) / fps).find((t) => t >= lastShot.start + Math.max(typ, beat ? beat.B * 0.9 : typ) - 0.03 && t < end.start - 0.1);
      add('outro', 2, lastShot.start, L(`Letzter Shot vor dem Outro ist lang: ${num(seen1, 1)} s (sonst ${num(typ, 1)} s)`, `Last shot before the end card is long: ${num(seen1, 1)} s (others ${num(typ, 1)} s)`), { key: 'lastshot:' + lastShot.id, clipId: lastShot.id, fixName: L('Kürzen', 'Shorten'), fix: T ? (p) => pullEnd(p, lastShot.id, end.id, T) && joltOn(p, lastShot.id, end.id) : null });
    }
  }
  if (S.songs.length && last) { const se = Math.max(...S.songs.map((s) => clipEnd(s.clip))), pe = Math.max(...shots.map(clipEnd)); if (pe - se > 0.25) add('song', 2, se, L(`Musik hört ${num(pe - se, 1)} s vor dem Bild auf`, `Music ends ${num(pe - se, 1)} s before the picture`), { clipId: S.songs[S.songs.length - 1].clip.id, key: 'songend' }); }
  const hide = P.checkIgnore || {}, shown = items.filter((i) => !hide[i.key]).sort((a, b) => a.t - b.t || b.level - a.level);
  return { items: shown, hidden: items.length - shown.length, cuts: cuts.length, shots: vids.length, files: new Set(vids.map((c) => c.mediaId)).size, songs: S.songs.map((s) => ({ name: s.media.name, firm: s.firm, bpm: s.map.grid ? +(60 / s.map.grid.B).toFixed(1) : 0 })) };
}

// ------------------------------------------------------------------ repairs (inside store.edit)
function fillGap(p, trackId, prevId, nextId, until) {
  const a = p.clips.find((c) => c.id === prevId), b = p.clips.find((c) => c.id === nextId), med = (c) => p.media.find((m) => m.id === c.mediaId), T = b ? b.start : until; if (T == null) return false;
  if (a && T > clipEnd(a) + 1e-5 && T - a.start <= maxDurFor(a, med(a)) + 1e-4) { for (const x of linkGroup(p, a)) trimClipEnd(p, x, T - x.start); return true; } // the shot before runs on: every cut stays on its beat
  const from = a ? clipEnd(a) : 0; if (b && !b.reverse && (b.type !== 'video' || b.in >= (b.start - from) * avgSpeed(b))) { const d = from - b.start; for (const x of linkGroup(p, b)) trimClipStart(p, x, d); return true; }
  return closeGap(p, trackId, from) > 0;
}
function trimSongs(p, T) { for (const s of p.clips) if (s.type === 'audio' && s.start < T - 0.5 && clipEnd(s) > T + 1e-3) { trimClipEnd(p, s, T - s.start); s.fadeOut = Math.max(s.fadeOut || 0, 0.4); } }
function cutEnd(p, id, dur) { const c = p.clips.find((x) => x.id === id); if (!c || c.dur <= dur + 1e-4) return false; for (const x of linkGroup(p, c)) trimClipEnd(p, x, dur); const T = clipEnd(c); for (const x of p.clips) if (x.type !== 'audio' && x.id !== c.id && x.start < T && clipEnd(x) > T + 1e-3) trimClipEnd(p, x, T - x.start); trimSongs(p, T); return true; }
function pullEnd(p, lastId, endId, T) { // last shot shorter, the end card (and what lies on it) moves up to the kick
  const a = p.clips.find((x) => x.id === lastId), e = p.clips.find((x) => x.id === endId); if (!a || !e || T >= e.start) return false; const old = e.start, d = old - T, trs = p.transitions;
  for (const x of p.clips) if (x.trackId === a.trackId && x.id !== e.id && x.start >= T - 1e-3 && x.start < old - 1e-3 && x.id !== a.id) removeClip(p, x.id);
  for (const x of linkGroup(p, a)) trimClipEnd(p, x, T - x.start);
  for (const x of p.clips) if (x.type !== 'audio' || x.linkId) if (x.start >= old - 1.5 / p.settings.fps && x.id !== a.id) x.start -= d;
  p.transitions = trs; trimSongs(p, clipEnd(e)); dropBrokenTransitions(p); return true;
}
const ORDER = ['gap', 'flash', 'kick', 'edge', 'double', 'wipp', 'outro'];
export function repair(list) {
  let n = 0; const todo = list.filter((i) => i.fix).sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind)); if (!todo.length) return 0;
  store.edit(todo.length === 1 ? 'Edit-Check: ' + todo[0].text : L(`Edit-Check: ${todo.length} Stellen behoben`, `Edit-Check: ${todo.length} fixes`), (p) => { for (const i of todo) if (i.fix(p)) n++; dropBrokenTransitions(p); });
  return n;
}

// ------------------------------------------------------------------ the list beside the preview
let side = null, panel = null, ctl = null, result = null, off = null, only = null;
const DOT = { 3: 'var(--err)', 2: 'var(--warn)', 1: 'var(--tx2)' };
export const count = (r, l) => r.items.filter((i) => (l === 1 ? i.level === 1 : i.level === l)).length;
export function summary(r) { const e = count(r, 3), w = count(r, 2), h = count(r, 1), s = []; if (e) s.push(L(`${e} Fehler`, `${e} error${e > 1 ? 's' : ''}`)); if (w) s.push(L(`${w} ${w > 1 ? 'Warnungen' : 'Warnung'}`, `${w} warning${w > 1 ? 's' : ''}`)); if (h) s.push(L(`${h} ${h > 1 ? 'Hinweise' : 'Hinweis'}`, `${h} hint${h > 1 ? 's' : ''}`)); return s.join(' · ') || L('Alles sauber', 'All clean'); }
export function closeEditCheck() { side?.close(); }
export async function openEditCheck() {
  if (!panel) {
    side = sidePanel('', () => { ctl?.abort(); off?.forEach((x) => x()); side = panel = off = null; }); panel = side.root;
    const again = debounce(() => { if (panel) refresh(true); }, 700); off = [bus.on('changed', (w) => { if (w !== 'live' && !busy) again(); }), bus.on('project:loaded', () => { result = null; again(); }), bus.on('lang', () => paint())].map((x) => (typeof x === 'function' ? x : () => {}));
  }
  only = null; return refresh();
}
let busy = false, run = 0;
async function refresh(silent = false) {
  ctl?.abort(); const c = (ctl = new AbortController()), me = ++run; if (!silent) { result = null; paint(L('Prüfe Schnitte und Song…', 'Checking cuts and song…'), 0); }
  try {
    const r = await checkEdit({ signal: c.signal, onProgress: (v, i, n) => { if (me === run && (!silent || !result)) paint(L(`Messe Shots ${Math.min(n, i + 1)}/${n}…`, `Measuring shots ${Math.min(n, i + 1)}/${n}…`), v); } });
    if (me !== run || !r) return null; result = r; paint(); return r;
  } catch (e) { if (me === run) { console.error(e); paint(L('Fehler: ', 'Error: ') + e.message, 0); } return null; }
}
export function jump(i) { store.select(i.clipId && store.clip(i.clipId) ? [i.clipId] : []); import('../playback/engine.js').then((x) => x.engine.seek(i.t)); import('./timeline.js').then((x) => x.showTime?.(i.t)); }
async function fixThem(list) { busy = true; let n = 0; try { n = repair(list); if (list.length > 1) for (let k = 0; k < 2; k++) { const r = await checkEdit({}); const more = r?.items.filter((i) => i.auto && i.fix && i.level > 1) || []; const m = more.length ? repair(more) : 0; if (!m) break; n += m; } } finally { busy = false; } toast(n ? L(`${n} ${n > 1 ? 'Stellen' : 'Stelle'} behoben`, `${n} fixed`) : L('Geht hier nicht automatisch, bitte von Hand', 'Not possible automatically here'), n ? 'ok' : 'err'); return refresh(true); }
function hideItem(i) { store.edit(L('Hinweis ausblenden', 'Hide note'), (p) => { p.checkIgnore = { ...(p.checkIgnore || {}), [i.key]: true }; }); }
function paint(status, v) {
  if (!panel) return; const keep = panel.querySelector('.ec-list')?.scrollTop || 0; panel.innerHTML = '';
  panel.append(el('div', { class: 'ec-head' }, el('b', {}, 'Edit-Check'), el('span', { class: 'ec-sum' }, result && status === undefined ? summary(result) : ''), el('button', { class: 'icon-btn', title: L('Schließen', 'Close'), onclick: closeEditCheck }, '✕')));
  if (status !== undefined || !result) { panel.append(el('div', { class: 'ec-wait' }, el('div', { class: 'progress' }, el('i', { style: { width: Math.round((v || 0) * 100) + '%' } })), el('div', { class: 'muted' }, status || ''))); return; }
  const auto = result.items.filter((i) => i.fix && i.auto && i.level > 1), kinds = [...new Set(result.items.map((i) => i.kind))]; if (only && !kinds.includes(only)) only = null;
  panel.append(el('div', { class: 'ec-bar' }, auto.length ? el('button', { class: 'btn small primary', onclick: () => fixThem(auto) }, L(`Alles Einfache beheben (${auto.length})`, `Fix everything simple (${auto.length})`)) : null, el('button', { class: 'btn small', onclick: () => refresh() }, L('Neu prüfen', 'Check again'))));
  if (kinds.length > 1) panel.append(el('div', { class: 'ec-chips' }, ...[null, ...kinds].map((k) => el('button', { class: 'ec-chip' + (only === k ? ' on' : ''), onclick: () => { only = k; paint(); } }, k ? `${kindName(k)} ${result.items.filter((i) => i.kind === k).length}` : L('Alle', 'All')))));
  const list = el('div', { class: 'ec-list' }), show = result.items.filter((i) => !only || i.kind === only);
  if (!result.items.length) list.append(el('div', { class: 'ec-clean' }, el('div', { class: 'ec-ok' }, '✓'), el('b', {}, L('Alles sauber, kann raus', 'All clean, ready to go'))));
  for (const i of show) {
    const c = store.clip(i.clipId), row = el('div', { class: 'ec-item', title: i.note || '', onclick: () => { panel.querySelectorAll('.ec-item.on').forEach((x) => x.classList.remove('on')); row.classList.add('on'); jump(i); } },
      el('i', { style: { background: DOT[i.level] } }), el('span', { class: 'ec-t' }, stamp(i.t)), el('div', { class: 'ec-x' }, el('div', {}, i.text), el('small', {}, i.note || c?.name || '')),
      i.fix ? el('button', { class: 'btn small', onclick: (e) => { e.stopPropagation(); fixThem([i]); } }, i.fixName || L('Beheben', 'Fix')) : null,
      el('button', { class: 'ec-hide', title: L('Passt so, nicht mehr zeigen', 'Fine as it is, hide'), onclick: (e) => { e.stopPropagation(); hideItem(i); } }, '✕'));
    list.append(row);
  }
  panel.append(list, el('div', { class: 'ec-foot muted' }, L(`${result.cuts} Schnitte, ${result.shots} Shots aus ${result.files || 0} Dateien`, `${result.cuts} cuts, ${result.shots} shots from ${result.files || 0} files`) + (result.songs.length ? ` · ${result.songs.map((s) => `${s.name.replace(/\.\w+$/, '')}${s.firm ? ` (${num(s.bpm, 1)} BPM)` : L(' (kein fester Beat, Kicks nicht geprüft)', ' (no steady beat, kicks not checked)')}`).join(', ')}` : L(' · keine Musik', ' · no music')),
    result.hidden ? el('button', { class: 'btn small', onclick: () => store.edit(L('Ausgeblendete zeigen', 'Show hidden'), (p) => { delete p.checkIgnore; }) }, L(`${result.hidden} ausgeblendet, wieder zeigen`, `${result.hidden} hidden, show again`)) : null));
  list.scrollTop = keep;
}

// line in the export dialog: starts by itself, tells what is wrong, opens the list
export function exportCheckRow(closeDialog) {
  const box = el('div', { class: 'ec-row' }), c = new AbortController(), say = (dot, text, btn) => { box.innerHTML = ''; box.append(el('i', { style: { background: dot } }), el('span', { style: { flex: 1 } }, 'Edit-Check: ' + text), btn || ''); };
  const main = pictureTrack(); if (!main || store.clipsOn(main.id).length < 2) return { box: null, stop() {} };
  say('var(--tx3)', L('prüft…', 'checking…'));
  setTimeout(async () => { if (c.signal.aborted) return; try { const r = await checkEdit({ signal: c.signal, onProgress: (v) => say('var(--tx3)', L(`prüft… ${Math.round(v * 100)} %`, `checking… ${Math.round(v * 100)} %`)) }); if (!r) return; const bad = count(r, 3) + count(r, 2); say(count(r, 3) ? DOT[3] : bad ? DOT[2] : 'var(--ok)', summary(r), r.items.length ? el('button', { class: 'btn small', onclick: () => { closeDialog(); openEditCheck(); } }, L('Ansehen', 'Show')) : null); } catch (e) { if (!c.signal.aborted) say('var(--tx3)', e.message); } }, 500);
  return { box, stop: () => c.abort() };
}

const plain = (i, n) => ({ nr: n, t: +i.t.toFixed(3), at: stamp(i.t), kind: i.kind, level: ['', 'hint', 'warning', 'error'][i.level], text: i.text, clipId: i.clipId, clip: store.clip(i.clipId)?.name, key: i.key, fixable: !!i.fix, auto: !!(i.fix && i.auto) });
registerCommands([
  { id: 'openEditCheck', name: { de: 'Edit-Check vor dem Export', en: 'Edit check before the export' }, cat: 'tools', key: 'Ctrl+Shift+O', run: () => openEditCheck().then((r) => r && summary(r)) },
  { id: 'editCheck', name: { de: 'Edit-Check (API)', en: 'Edit check (API)' }, cat: 'tools', hidden: true, run: async () => { const r = await checkEdit({}); return { ...r, summary: summary(r), items: r.items.map(plain) }; } },
  { id: 'editCheckFix', name: { de: 'Edit-Check beheben (API)', en: 'Fix edit check items (API)' }, cat: 'tools', hidden: true, args: '{ keys?: [key], kinds?: [kind] }   (nothing = everything simple)', run: async ({ keys, kinds } = {}) => { const r = await checkEdit({}); const n = repair(r.items.filter((i) => i.fix && (keys ? keys.includes(i.key) : kinds ? kinds.includes(i.kind) : i.auto && i.level > 1))); const z = await checkEdit({}); return { fixed: n, summary: summary(z), items: z.items.map(plain) }; } },
]);
