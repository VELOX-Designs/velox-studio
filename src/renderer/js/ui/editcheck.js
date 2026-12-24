// Edit-Check: one click before the export → list of everything that does not fit, with time stamp: cut beside the kick,
// forgotten Wipp, place used twice, jerky edge of a Rockstar export, shot too dark, slow motion, camera that goes the same
// way twice, sound too quiet, end card or edit too long, holes, missing files. A click jumps there, a button repairs it.
// API: editCheck, editCheckFix.
import { store, clipEnd, pictureTrack, isEndCard, sourceTime, sourceLength, avgSpeed, maxDurFor, moveCut, closeGap, linkGroup, trimClipEnd, trimClipStart, removeClip, dropBrokenTransitions } from '../core/project.js';
import { el, $, bus, debounce, clamp, uid } from '../core/util.js';
import { L, N } from '../core/i18n.js';
import { registerCommands, run as command } from '../core/commands.js';
import { run as ffrun } from '../core/ffmpeg.js';
import { evalParam } from '../core/keyframes.js';
import { settings } from '../core/settings.js';
import { TRANSITIONS } from '../render/transitions.js';
import { defaultParams } from '../render/effects.js';
import { cutsOn, cutHasWipp, wippOnCut, isWipp, isLanding, pinned } from './wipp.js';
import { songOnTimeline, beatAt, tlTime } from '../ai/songmap.js';
import { shotMap, shotKey, shotOf, srcRange, isEditorExport } from '../ai/shotmap.js';
import { sidePanel } from './sidepanel.js';
import { toast } from './dialogs.js';
const fs = require('fs');

export const CHECK = { hit: 0.022, edge: 0.5, dark: 10.5, dim: 14, lift: 20, outro: 1.5, outroMax: 1.6, twice: 0.1, slow: 0.895, long: 25.5, way: 1.8, quiet: -12.2, noisy: -8.8, loud: -10.5 }; // limits, measured on finished edits
const KIND = { file: ['Datei fehlt', 'File missing'], gap: ['Lücke', 'Hole'], flash: ['Schnipsel', 'Sliver'], kick: ['Kick', 'Kick'], wipp: ['Wipp', 'Wipp'], double: ['Doppelt', 'Twice'], edge: ['Rand', 'Edge'], dark: ['Dunkel', 'Dark'], tilt: ['Kamera', 'Camera'], dir: ['Richtung', 'Direction'], slow: ['Tempo', 'Speed'], outro: ['Ende', 'End'], long: ['Länge', 'Length'], song: ['Song', 'Song'], loud: ['Ton', 'Sound'] };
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

// slow motion → normal speed: the shot keeps its place and length and shows more of the same camera move
function realTime(p, id, seg) {
  const c = p.clips.find((x) => x.id === id); if (!c || !seg) return false; const [a, b] = srcRange(c), used = usedBy(p, c), e = CHECK.edge;
  for (const [lo, hi] of [[seg.pa, seg.pb], [seg.a + e, seg.b - e], [seg.a + 0.1, seg.b - 0.1]]) { const x = freeSpot((a + b - c.dur) / 2, c.dur, lo, hi, used, 0.05); if (x == null) continue; for (const o of linkGroup(p, c)) if (o.mediaId === c.mediaId) { o.speed = 1; o.ramp = null; o.in = +x.toFixed(5); } return true; }
  return false;
}

// ---- camera directions take turns: the pictures of two places change sides, what belongs to the place (cut times, Wipp, fades) stays
const BACK = { right: 'left', left: 'right', up: 'down', down: 'up', in: 'out', out: 'in' }, WAY = { right: ['nach rechts', 'to the right'], left: ['nach links', 'to the left'], up: ['nach oben', 'up'], down: ['nach unten', 'down'], in: ['ran', 'in'], out: ['weg', 'out'] };
function wayOf(c, seg) { // direction on the screen and how strong it is (% of the picture per second)
  let d = seg.dir; const T = c.transform || {}; if (c.reverse) d = BACK[d] || d; if (evalParam(T.flipH || 0, 0) && /left|right/.test(d)) d = BACK[d]; if (evalParam(T.flipV || 0, 0) && /up|down/.test(d)) d = BACK[d];
  return { d, v: /in|out/.test(d) ? Math.abs(seg.z) * 100 : Math.hypot(seg.vx, seg.vy) };
}
const sameWay = (a, b) => (!a.way || !b.way || a.way.d !== b.way.d || a.way.d === 'static' || Math.min(a.way.v, b.way.v) < CHECK.way || Math.abs(b.start - a.end) > 0.1 ? 0 : /in|out/.test(a.way.d) ? 1 : 2);
const PLACE = ['id', 'trackId', 'start', 'dur', 'linkId', 'tIn', 'tOut', 'fadeIn', 'fadeOut'];
function layInto(p, cs, slots, seg, skip) { // source starts for the pictures of `cs` with the lengths of `slots`; null = does not fit into the camera move
  const others = p.clips.filter((x) => x.type === 'video' && !x.off && x.mediaId === cs[0].mediaId && !skip.has(x.id)).map(srcRange), e = CHECK.edge;
  for (const [lo, hi] of [[seg.pa, seg.pb], [seg.a + e, seg.b - e]]) {
    const used = [...others], out = []; for (let k = 0; k < cs.length; k++) { const [a, b] = srcRange(cs[k]), len = slots[k].dur * avgSpeed(cs[k]), x = freeSpot((a + b - len) / 2, len, lo, hi, used, 0.03); if (x == null) break; out.push(x); used.push([x, x + len]); }
    if (out.length === cs.length) return out;
  }
  return null;
}
function swapShots(p, A, B, sa, sb) {
  const get = (ids) => ids.map((id) => p.clips.find((c) => c.id === id)), a = get(A), b = get(B); if ([...a, ...b].some((c) => !c || c.linkId)) return false;
  const skip = new Set([...A, ...B]), ia = layInto(p, a, b, sa, skip), ib = layInto(p, b, a, sb, skip); if (!ia || !ib) return false;
  const what = (c) => Object.fromEntries(Object.entries(c).filter(([k]) => !PLACE.includes(k))), wa = a.map(what), wb = b.map(what), put = (c, w, x) => { for (const k of Object.keys(c)) if (!PLACE.includes(k)) delete c[k]; Object.assign(c, w, { in: +x.toFixed(5) }); };
  a.forEach((c, k) => put(c, wb[k], ib[k])); b.forEach((c, k) => put(c, wa[k], ia[k]));
  const other = new Map([...A.map((id, k) => [id, B[k]]), ...B.map((id, k) => [id, A[k]])]); for (const m of p.markers || []) if (m.feedback && other.has(m.clipId)) m.clipId = other.get(m.clipId); // a remark is about the picture
  return true;
}
const canSwap = (p, A, B, sa, sb) => swapShots({ settings: p.settings, clips: p.clips.map((x) => ({ ...x })), markers: [] }, A, B, sa, sb);
// best partner for one of the two shots that go the same way: fewest repeats in the whole edit, rather from the same recording, rather near
function swapFor(P, G, k) {
  const cost = (g) => { let n = 0; for (let i = 1; i < g.length; i++) n += sameWay(g[i - 1], g[i]); return n; }, now = cost(G), cand = [];
  for (const j of [k, k - 1]) for (let h = 1; h < G.length; h++) {
    const a = G[j], b = G[h]; if (j < 1 || Math.abs(h - j) < 1 || a.list.length !== b.list.length || a.fixed || b.fixed || !a.seg || !b.seg || (a.path === b.path && a.i === b.i)) continue;
    const g = G.map((x) => x); g[j] = { ...a, way: b.way }; g[h] = { ...b, way: a.way }; const win = now - cost(g); if (win > 0) cand.push({ a, b, s: win * 10 + (a.path === b.path ? 6 : 0) - Math.abs(h - j) * 0.4 - (j === k ? 0 : 0.2) });
  }
  const ids = (g) => g.list.map((c) => c.id); return cand.sort((x, y) => y.s - x.s).find((x) => canSwap(P, ids(x.a), ids(x.b), x.a.seg, x.b.seg)) || null;
}

// ---- too dark: only brightness goes up, the look stays. One strength for all pieces of a camera, otherwise they would flicker.
const liftParams = (s) => ({ exposure: +(0.9 * s).toFixed(3), gamma: +(1 + 0.3 * s).toFixed(3) });
function liftedLuma(pics, s) { const q = liftParams(s), k = 2 ** q.exposure, lut = Float32Array.from({ length: 256 }, (_, i) => Math.min(1, ((i / 255) * k) ** (1 / q.gamma))); let sum = 0, n = 0; for (const px of pics) for (let i = 0; i < px.length; i += 8) { sum += 0.2126 * lut[px[i]] + 0.7152 * lut[px[i + 1]] + 0.0722 * lut[px[i + 2]]; n++; } return n ? (255 * sum) / n : 255; }
function liftFor(pics, to) { // pics: small RGBA pictures as they look now → strength 0…1
  let lo = 0, hi = 1; if (liftedLuma(pics, 1) <= to) return 1; for (let i = 0; i < 12; i++) { const m = (lo + hi) / 2; if (liftedLuma(pics, m) < to) lo = m; else hi = m; } return hi;
}
function brighten(p, ids, s, pics) {
  let n = 0; for (const c of p.clips) { if (!ids.includes(c.id)) continue; c.effects ||= []; const old = c.effects.find((f) => f.lift != null), sum = Math.min(1.6, (old?.lift || 0) + s); if (old) { old.lift = +sum.toFixed(3); old.enabled = true; Object.assign(old.params, liftParams(sum)); } else c.effects.push({ id: uid('fx'), type: 'color', enabled: true, lift: +sum.toFixed(3), params: Object.assign(defaultParams('color'), liftParams(sum)) }); const px = pics?.get(c.id); if (px) lumaCache.set(lumaKey(p, c), liftedLuma([px], s)); n++; } // the result is known, the next check need not render it again
  return n > 0;
}

// ---- loudness of the whole mix, exactly as the export builds it (LUFS); the gain that brings it to the target is tried out, because the limiter answers
const mixes = new Map();
async function mixLoudness(P, T, add = 0) {
  const q = add ? { ...P, clips: P.clips.map((c) => (c.type === 'audio' ? { ...c, audio: { ...(c.audio || {}), gainDb: (c.audio?.gainDb || 0) + add } } : c)) } : P, { buildAudioGraph } = await import('./exporter.js');
  const g = buildAudioGraph(q, 0, T, 0); if (g.inputs.includes('lavfi')) return null; const key = JSON.stringify([g, T]); if (mixes.has(key)) return mixes.get(key);
  const o = await ffrun([...g.inputs, '-filter_complex', `${g.graph};[aout]ebur128=peak=true:framelog=quiet[z]`, '-map', '[z]', '-f', 'null', '-']), I = [...o.matchAll(/I:\s+(-?[\d.]+|-inf|nan) LUFS/g)].pop(), k = [...o.matchAll(/Peak:\s+(-?[\d.]+) dBFS/g)].pop();
  const r = { lufs: I ? (parseFloat(I[1]) || -70) : null, peak: k ? +k[1] : null }; if (mixes.size > 60) mixes.clear(); mixes.set(key, r); return r;
}
export async function checkSound(P = store.p) {
  const T = P.clips.reduce((m, c) => Math.max(m, clipEnd(c)), 0), now = T > 0.5 ? await mixLoudness(P, T) : null; if (!now || now.lufs == null) return null; const r = { ...now, gain: 0 };
  if (now.lufs < -50 || (now.lufs >= CHECK.quiet && now.lufs <= CHECK.noisy)) return r;
  let add = clamp(CHECK.loud - now.lufs, -20, 14), best = null; for (let i = 0; i < 3; i++) { const m = await mixLoudness(P, T, add); if (!m || m.lufs == null) break; if (!best || Math.abs(m.lufs - CHECK.loud) < Math.abs(best.lufs - CHECK.loud)) best = { add, lufs: m.lufs }; if (Math.abs(m.lufs - CHECK.loud) < 0.4) break; add = clamp(add + CHECK.loud - m.lufs, -20, 16); }
  if (best && Math.abs(best.lufs - CHECK.loud) < Math.abs(now.lufs - CHECK.loud) - 0.5) { r.gain = Math.round(best.add * 10) / 10; r.after = best.lufs; } return r;
}

// brightness of the finished picture (colour effects, grading layers): only where the source alone does not tell it
const lumaCache = new Map();
const graded = (p, c) => (c.effects || []).some((f) => f.enabled !== false && !['motionblur', 'shake', 'wave', 'dirblur'].includes(f.type)) || p.clips.some((x) => x.type === 'adjust' && !/wipp/i.test(x.name || '') && x.dur > 0.1 && !x.off && x.start < clipEnd(c) - 0.05 && clipEnd(x) > c.start + 0.05);
const lumaKey = (p, c) => JSON.stringify([c.mediaId, c.in, c.dur, c.speed, c.ramp, c.effects, c.transform, p.clips.filter((x) => x.type === 'adjust' && x.start < clipEnd(c) && clipEnd(x) > c.start).map((x) => [x.effects, x.start - c.start, x.dur])]);
async function renderedLuma(p, list, signal, pics) { // pics: Map that also gets the small pictures
  const out = new Map(), W = 160, H = Math.max(2, Math.round((160 * p.settings.height) / p.settings.width / 2) * 2);
  const keyOf = (c) => lumaKey(p, c);
  const todo = list.filter((c) => { const v = lumaCache.get(keyOf(c)); if (v != null) out.set(c.id, v); return v == null || pics; }); if (!todo.length) return out;
  const { ExportProvider } = await import('./exporter.js'), { Compositor } = await import('../render/compositor.js');
  const P = JSON.parse(JSON.stringify(p)), comp = new Compositor(document.createElement('canvas'), { preserve: true }), prov = new ExportProvider(P, W, H, { proxy: true }), px = new Uint8Array(W * H * 4); comp.setSize(W, H);
  try { for (const c of todo) { if (signal?.aborted) break; const t = c.start + c.dur / 2; await prov.prepare(t); comp.readPixels(comp.renderFrame(P, t, prov, { toScreen: false }), px); let s = 0; for (let i = 0; i < px.length; i += 4) s += 0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2]; const v = s / (W * H); lumaCache.set(keyOf(c), v); out.set(c.id, v); pics?.set(c.id, px.slice()); } } catch (e) { console.warn('luma', e); } finally { prov.close(); comp.g.gl.getExtension('WEBGL_lose_context')?.loseContext(); }
  return out;
}

// ------------------------------------------------------------------ the check
export async function checkEdit({ onProgress, signal } = {}) {
  const P = store.p, fps = P.settings.fps, f = 1 / fps, main = pictureTrack(P), items = [], media = (c) => P.media.find((m) => m.id === c.mediaId);
  const add = (kind, level, t, text, o = {}) => { const key = o.key || `${kind}:${o.clipId || Math.round(t * 100)}`; items.push({ key, kind, level, t: Math.max(0, t), text, ...o }); };
  if (!main) return { items, cuts: 0, shots: 0, songs: [] };
  const shots = P.clips.filter((c) => c.trackId === main.id && c.type !== 'audio' && !c.off).sort((a, b) => a.start - b.start), last = shots[shots.length - 1], end = last && isEnd(last, P) && shots.length > 1 ? last : null;
  // missing files
  const gone = new Set(); for (const c of [...P.clips].sort((a, b) => a.start - b.start)) { const m = media(c); if (m && !gone.has(m.id) && !fs.existsSync(m.path)) { gone.add(m.id); add('file', 3, c.start, L(`Datei fehlt: ${m.name}`, `File missing: ${m.name}`), { clipId: c.id, key: 'file:' + m.id, fixName: L('Suchen', 'Search'), act: () => command('findClips') }); } }

  const sound = checkSound(P).catch((e) => { console.warn('loudness', e); return null; }); // runs beside the rest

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
    seen.push({ c, a, b, path: m.path, i: sh ? sh.i : -1, seg, luma: sh ? lit.get(c.id) ?? sh.luma : null, pin }); if (!sh) continue;
    if (isEditorExport(m)) {
      const inside = map.segs.find((s) => s.a > a + 0.045 && s.a < b - 0.045 && s.a > map.a + 0.01), len = b - a, dA = a - seg.a, dB = seg.b - b, want = Math.min(CHECK.edge - 0.04, Math.max(0, (seg.b - seg.a - len) / 2 - 0.03));
      const near = Math.min(seg.edgeA ? dA : 9, seg.edgeB ? dB : 9), fix = !pin && (inside || near < want) && canSlip(P, c, seg) ? (p) => slip(p, c.id, seg) : null, o = { clipId: c.id, fix, auto: true, fixName: L('Rand weg', 'Move off the edge'), note: pin ? L('Hier hängt ein Fly-in/Portal dran, bitte von Hand', 'A fly-in/portal hangs on this shot, please do it by hand') : '' };
      if (inside) add('edge', 3, tlTime(c, inside.a), L('Kamera wechselt mitten im Shot', 'Camera changes inside the shot'), o);
      else if (near < want) add('edge', near < 0.3 ? 2 : 1, dA < dB ? c.start : Math.max(c.start, clipEnd(c) - 0.2), L(`Ruckel-Rand vom Rockstar Editor: nur ${num(Math.max(0, near))} s Abstand ${dA < dB ? 'am Anfang' : 'am Ende'}`, `Rockstar Editor edge: only ${num(Math.max(0, near))} s away at the ${dA < dB ? 'start' : 'end'}`), o);
    }
    if (!isEditorExport(m)) continue;
    if (seg.flags.includes('tilt')) add('tilt', 2, c.start, L(`Kamera schwenkt ${seg.vy * (c.reverse ? -1 : 1) < 0 ? 'nach oben' : 'nach unten'}`, `Camera tilts ${seg.vy < 0 ? 'up' : 'down'}`), { clipId: c.id });
    else if (seg.flags.includes('jerky') || seg.flags.includes('whip')) add('tilt', 2, c.start, seg.flags.includes('whip') ? L('Kamera verreißt (sehr schneller Schwenk)', 'Whip pan inside the shot') : L('Kamera ruckelt', 'Jerky camera'), { clipId: c.id });
    const v = c.ramp?.length > 1 ? Math.min(...c.ramp.map((r) => r.v)) : c.speed || 1;
    if (v < CHECK.slow && !pin) { const room = realTime({ settings: P.settings, clips: P.clips.map((x) => ({ ...x })) }, c.id, seg); add('slow', c.ramp ? 1 : 2, c.start, L(`Zeitlupe: nur ${Math.round(v * 100)} % Tempo`, `Slow motion: only ${Math.round(v * 100)} % speed`), { clipId: c.id, fixName: L('Normales Tempo', 'Normal speed'), fix: room ? (p) => realTime(p, c.id, seg) : null, note: room ? '' : L('Für normales Tempo ist die Kamerafahrt zu kurz', 'The camera move is too short for normal speed') }); }
  }
  for (const c of shots) if (c.freeze && c.type === 'video' && c !== end && !pinned(P, c)) add('slow', 2, c.start, L(`Standbild (${num(c.dur, 1)} s)`, `Freeze frame (${num(c.dur, 1)} s)`), { clipId: c.id });
  const G = []; for (const o of seen) { const g = G[G.length - 1]; if (g && o.i >= 0 && g.path === o.path && g.i === o.i && Math.abs(o.c.start - g.end) < 1.5 * f) { g.list.push(o.c); g.luma.push([o.luma, o.c.dur]); g.end = clipEnd(o.c); g.fixed ||= !!o.pin; } else G.push({ path: o.path, i: o.i, seg: o.seg, list: [o.c], luma: [[o.luma, o.c.dur]], start: o.c.start, end: clipEnd(o.c), fixed: !!o.pin, way: o.seg && isEditorExport(media(o.c)) ? wayOf(o.c, o.seg) : null }); }
  const HOLD = (c) => (c.effects || []).some((x) => x.enabled !== false && ['lightson', 'namecard'].includes(x.type)); for (const g of G) g.fixed ||= g.list.some(HOLD);

  // ---- too dark: one entry for all pieces of a camera, the button lifts only the brightness
  const dim = G.map((g) => ({ g, lu: g.luma.some((x) => x[0] == null) ? 255 : g.luma.reduce((s, [v, d]) => s + v * d, 0) / g.luma.reduce((s, x) => s + x[1], 0) })).filter((x) => x.lu < CHECK.dim), pics = new Map(); if (dim.length) await renderedLuma(P, dim.flatMap((x) => x.g.list), signal, pics); if (signal?.aborted) return null;
  for (const { g, lu } of dim) {
    const ids = g.list.map((c) => c.id), px = ids.map((id) => pics.get(id)).filter(Boolean), s = px.length ? liftFor(px, CHECK.lift) : 0;
    add('dark', lu < CHECK.dark ? 2 : 1, g.start, (lu < CHECK.dark ? L('Shot zu dunkel', 'Shot too dark') : L('Shot ziemlich dunkel', 'Shot rather dark')) + L(` (Helligkeit ${Math.round(lu)} von 255${ids.length > 1 ? `, ${ids.length} Stücke` : ''})`, ` (brightness ${Math.round(lu)} of 255${ids.length > 1 ? `, ${ids.length} pieces` : ''})`), { clipId: ids[0], fixName: L('Aufhellen', 'Brighten'), many: true, fix: s > 0.01 ? (p) => brighten(p, ids, s, pics) : null });
  }

  // ---- the camera goes the same way as in the shot before
  for (let k = 1; k < G.length; k++) {
    const w = sameWay(G[k - 1], G[k]); if (!w) continue; const g = G[k], x = swapFor(P, G, k), ids = (q) => q.list.map((c) => c.id);
    add('dir', w > 1 && Math.min(g.way.v, G[k - 1].way.v) >= 2.5 ? 2 : 1, g.start, L(`Kamera geht wieder ${WAY[g.way.d][0]}, wie im Shot davor`, `Camera goes ${WAY[g.way.d][1]} again, like the shot before`), { clipId: g.list[0].id, fixName: L('Tauschen', 'Swap'), fix: x ? (p) => swapShots(p, ids(x.a), ids(x.b), x.a.seg, x.b.seg) : null, note: x ? L(`Tauscht den Shot bei ${stamp(x.a.start)} mit dem bei ${stamp(x.b.start)}, die Schnitte bleiben auf dem Beat`, `Swaps the shot at ${stamp(x.a.start)} with the one at ${stamp(x.b.start)}, the cuts stay on the beat`) : '' });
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
  const pic = end ? end.start : last ? clipEnd(last) : 0; if (pic > CHECK.long) add('long', 1, Math.max(0, pic - 0.5), L(`Edit ist lang: ${num(pic, 1)} s Bild${end ? ' vor dem Outro' : ''} (gut sind 15–20 s)`, `Long edit: ${num(pic, 1)} s of picture${end ? ' before the end card' : ''} (15–20 s is good)`), { key: 'long', clipId: last?.id });
  const snd = await sound; if (signal?.aborted) return null;
  if (snd) {
    const own = P.clips.filter((c) => c.type === 'audio' && !c.muted && !c.off), low = snd.lufs < CHECK.quiet, set = snd.gain ? (p) => { for (const c of p.clips) if (own.some((o) => o.id === c.id)) c.audio = { ...(c.audio || {}), gainDb: Math.round(clamp((c.audio?.gainDb || 0) + snd.gain, -24, 24) * 10) / 10 }; return own.length > 0; } : null, o = { key: 'loud', clipId: own[0]?.id, fix: set, auto: low, fixName: low ? L('Lauter machen', 'Make louder') : L('Leiser machen', 'Make quieter') };
    if (snd.lufs < -50) add('loud', 2, 0, L('Der Ton ist stumm', 'The sound is silent'), { ...o, fix: null });
    else if (low) add('loud', 2, 0, L(`Ton zu leise: ${num(snd.lufs, 1)} LUFS (gut sind −10 bis −11)`, `Sound too quiet: ${num(snd.lufs, 1)} LUFS (−10 to −11 is good)`), o);
    else if (snd.lufs > CHECK.noisy) add('loud', 1, 0, L(`Ton sehr laut: ${num(snd.lufs, 1)} LUFS (gut sind −10 bis −11)`, `Sound very loud: ${num(snd.lufs, 1)} LUFS (−10 to −11 is good)`), o);
  }
  const hide = P.checkIgnore || {}, shown = items.filter((i) => !hide[i.key]).sort((a, b) => a.t - b.t || b.level - a.level);
  return { lufs: snd?.lufs ?? null, items: shown, hidden: items.length - shown.length, cuts: cuts.length, shots: vids.length, files: new Set(vids.map((c) => c.mediaId)).size, songs: S.songs.map((s) => ({ name: s.media.name, firm: s.firm, bpm: s.map.grid ? +(60 / s.map.grid.B).toFixed(1) : 0 })) };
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
const ORDER = ['gap', 'flash', 'kick', 'slow', 'edge', 'double', 'dir', 'wipp', 'outro', 'dark', 'loud'];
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
async function fixThem(list, more = true) { busy = true; let n = 0; try { n = repair(list); if (more && list.length > 1) for (let k = 0; k < 2; k++) { const r = await checkEdit({}); const rest = r?.items.filter((i) => i.auto && i.fix && i.level > 1) || []; const m = rest.length ? repair(rest) : 0; if (!m) break; n += m; } } finally { busy = false; } toast(n ? L(`${n} ${n > 1 ? 'Stellen' : 'Stelle'} behoben`, `${n} fixed`) : L('Geht hier nicht automatisch, bitte von Hand', 'Not possible automatically here'), n ? 'ok' : 'err'); return refresh(true); }
function hideItem(i) { store.edit(L('Hinweis ausblenden', 'Hide note'), (p) => { p.checkIgnore = { ...(p.checkIgnore || {}), [i.key]: true }; }); }
function paint(status, v) {
  if (!panel) return; const keep = panel.querySelector('.ec-list')?.scrollTop || 0; panel.innerHTML = '';
  panel.append(el('div', { class: 'ec-head' }, el('b', {}, 'Edit-Check'), el('span', { class: 'ec-sum' }, result && status === undefined ? summary(result) : ''), el('button', { class: 'icon-btn', title: L('Schließen', 'Close'), onclick: closeEditCheck }, '✕')));
  if (status !== undefined || !result) { panel.append(el('div', { class: 'ec-wait' }, el('div', { class: 'progress' }, el('i', { style: { width: Math.round((v || 0) * 100) + '%' } })), el('div', { class: 'muted' }, status || ''))); return; }
  const auto = result.items.filter((i) => i.fix && i.auto && i.level > 1), kinds = [...new Set(result.items.map((i) => i.kind))]; if (only && !kinds.includes(only)) only = null; const same = only ? result.items.filter((i) => i.kind === only && i.fix && i.many) : [];
  panel.append(el('div', { class: 'ec-bar' }, auto.length ? el('button', { class: 'btn small primary', onclick: () => fixThem(auto) }, L(`Alles Einfache beheben (${auto.length})`, `Fix everything simple (${auto.length})`)) : null, same.length > 1 ? el('button', { class: 'btn small', onclick: () => fixThem(same, false) }, L(`Alle ${same.length}: ${same[0].fixName}`, `All ${same.length}: ${same[0].fixName}`)) : null, el('button', { class: 'btn small', onclick: () => refresh() }, L('Neu prüfen', 'Check again'))));
  if (kinds.length > 1) panel.append(el('div', { class: 'ec-chips' }, ...[null, ...kinds].map((k) => el('button', { class: 'ec-chip' + (only === k ? ' on' : ''), onclick: () => { only = k; paint(); } }, k ? `${kindName(k)} ${result.items.filter((i) => i.kind === k).length}` : L('Alle', 'All')))));
  const list = el('div', { class: 'ec-list' }), show = result.items.filter((i) => !only || i.kind === only);
  if (!result.items.length) list.append(el('div', { class: 'ec-clean' }, el('div', { class: 'ec-ok' }, '✓'), el('b', {}, L('Alles sauber, kann raus', 'All clean, ready to go'))));
  for (const i of show) {
    const c = store.clip(i.clipId), row = el('div', { class: 'ec-item', title: i.note || '', onclick: () => { panel.querySelectorAll('.ec-item.on').forEach((x) => x.classList.remove('on')); row.classList.add('on'); jump(i); } },
      el('i', { style: { background: DOT[i.level] } }), el('span', { class: 'ec-t' }, stamp(i.t)), el('div', { class: 'ec-x' }, el('div', {}, i.text), el('small', {}, i.note || c?.name || '')),
      i.fix || i.act ? el('button', { class: 'btn small', title: i.note || '', onclick: (e) => { e.stopPropagation(); if (i.act) i.act(); else fixThem([i]); } }, i.fixName || L('Beheben', 'Fix')) : null,
      el('button', { class: 'ec-hide', title: L('Passt so, nicht mehr zeigen', 'Fine as it is, hide'), onclick: (e) => { e.stopPropagation(); hideItem(i); } }, '✕'));
    list.append(row);
  }
  panel.append(list, el('div', { class: 'ec-foot muted' }, L(`${result.cuts} Schnitte, ${result.shots} Shots aus ${result.files || 0} Dateien`, `${result.cuts} cuts, ${result.shots} shots from ${result.files || 0} files`) + (result.songs.length ? ` · ${result.songs.map((s) => `${s.name.replace(/\.\w+$/, '')}${s.firm ? ` (${num(s.bpm, 1)} BPM)` : L(' (kein fester Beat, Kicks nicht geprüft)', ' (no steady beat, kicks not checked)')}`).join(', ')}` : L(' · keine Musik', ' · no music')) + (result.lufs > -50 ? ` · ${num(result.lufs, 1)} LUFS` : ''),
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
