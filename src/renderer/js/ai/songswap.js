// Song swap: another song comes in, every cut moves to its kicks, the drop stays on the drop. Every shot keeps its first
// picture, only its length follows the new beat. The new song is never cut, only its entry point is chosen.
import { store, clipEnd, newClip, sourceTime, sourceLength, avgSpeed, maxDurFor, mapKeys, linkGroup, dropBrokenTransitions, pictureTrack, isEndCard } from '../core/project.js';
import { scaleKeys, isKf } from '../core/keyframes.js';
import { uid, clamp, deepClone, bus } from '../core/util.js';
import { probe, run as ffrun, cacheKey } from '../core/ffmpeg.js';
import { prepareMedia, samePath } from '../core/media.js';
import { L } from '../core/i18n.js';
import { pinned } from '../ui/wipp.js';
import { songMap, songClips, songOnTimeline, STEADY } from './songmap.js';
import { fitCuts, beatFactor, pickDrop, layPieces } from './swapcore.js';
import { shotMap, shotOf, isEditorExport } from './shotmap.js';
const fs = require('fs');
const path = require('path');

// tempo, drops and loudness of a song file
export async function songInfo(file, dur) { const r = await songMap(file, { duration: dur || (await probe(file)).duration }); const firm = !!r.grid && r.grid.steady >= STEADY; return { duration: r.dur, bpm: firm ? Math.round(600 / r.grid.B) / 10 : null, steady: firm, drops: r.drops.map((d) => ({ t: d.t, strength: d.s })) }; }
const loud = new Map();
async function loudness(file, from, len) { // integrated loudness (LUFS) of the part that is heard
  const key = `${cacheKey(file)}_${from.toFixed(1)}_${len.toFixed(1)}`; if (loud.has(key)) return loud.get(key);
  let v = null; try { const o = await ffrun(['-ss', String(Math.max(0, from)), '-t', String(Math.max(1, len)), '-i', file, '-vn', '-af', 'ebur128=framelog=quiet', '-f', 'null', '-']); const m = [...o.matchAll(/I:\s+(-?[\d.]+) LUFS/g)].pop(); v = m ? +m[1] : null; } catch {} loud.set(key, v); return v;
}
const volOf = (c) => (isKf(c.volume) ? c.volume.kf.reduce((s, k) => s + k.v, 0) / Math.max(1, c.volume.kf.length) : c.volume ?? 1);

// what the project looks like without the new song: shots, cuts, old drop, old beat
async function readEdit(p, { signal } = {}) {
  const v = pictureTrack(p); const cs = v ? p.clips.filter((c) => c.trackId === v.id && !c.off).sort((a, b) => a.start - b.start) : []; if (cs.length < 2) throw new Error(L('Dafür braucht es einen Edit mit mindestens 2 Shots', 'This needs an edit with at least 2 shots'));
  const olds = songClips(p), S = await songOnTimeline(p, olds), end = Math.max(...cs.map(clipEnd)), cuts = cs.slice(1).map((c) => c.start), first = cs[0].start;
  // the drop of the edit: a marker says so, else the strongest one of the song in the used part, else where the cuts get dense
  const near = (t, l, r) => l.reduce((a, x) => (Math.abs(x - t) <= r && (a == null || Math.abs(x - t) < Math.abs(a - t)) ? x : a), null), mk = p.markers.filter((m) => !m.feedback && /^\W*drop\b/i.test(m.name || '')).sort((a, b) => a.t - b.t)[0], ds = S.drops.filter((d) => d.t > first + 0.4 && d.t < end - 1); let drop = null, how = '';
  if (mk) { drop = near(mk.t, cuts, 0.15) ?? mk.t; how = 'marker'; } else if (ds.length) { const top = ds.reduce((a, d) => (d.s > a.s ? d : a)); drop = near(top.t, cuts, 0.06) ?? top.t; how = 'song'; }
  if (drop == null) { let best = 0; for (let i = 2; i < cuts.length - 2; i++) { const a = (cuts[i] - first) / (i + 1), b = (cuts[cuts.length - 1] - cuts[i]) / (cuts.length - 1 - i), r = a / Math.max(0.05, b); if (r > best) { best = r; drop = cuts[i]; } } if (drop == null || best < 1.25) drop = cuts[Math.min(cuts.length - 1, Math.floor(cuts.length / 4))]; how = 'cuts'; }
  const g = S.grids.find((x) => drop >= x.a - 0.05 && drop <= x.b + 0.05) || null, quart = (t) => { const x = (t - g.P) / g.B, q = Math.round(x * 4) / 4; return Math.abs(x - q) < 0.09 ? q : x; }, k0 = g ? quart(drop) : 0;
  const maps = new Map(); for (const c of cs) { const m = c.type === 'video' && p.media.find((x) => x.id === c.mediaId); if (!m || maps.has(m.id) || !fs.existsSync(m.path)) continue; const use = cs.filter((x) => x.mediaId === m.id).map((x) => [sourceTime(x, 0), sourceTime(x, x.dur)]).flat(); try { maps.set(m.id, await shotMap(m, { from: Math.min(...use), to: Math.max(...use), signal })); } catch (e) { if (signal?.aborted) throw e; } }
  return { p, v, cs, cuts, first, end, olds, S, drop, how, B: g?.B || null, pos: (t) => (g ? quart(t) - k0 : null), maps };
}

// the clean source range a shot may use, and whether it is a finished effect made for exactly this place
function rangeOf(E, c) {
  const m = E.p.media.find((x) => x.id === c.mediaId); if (c.type !== 'video' || c.freeze || !m) return { A: 0, B: c.type === 'compound' ? c.in + sourceLength(c) + 1e6 : Infinity, seg: null };
  const a = Math.min(sourceTime(c, 0), sourceTime(c, c.dur)), b = a + sourceLength(c), end = (m.duration || b) - 0.02, exp = isEditorExport(m), map = E.maps.get(m.id);
  if (!exp && !isEndCard(E.p, c) && m.duration < 12 && b - a >= 0.9 * m.duration - 0.05 && c.dur >= 0.7) return { A: a, B: b, seg: null, made: true };
  if (!map?.segs?.length) return { A: 0, B: Math.max(b, end), seg: null };
  const s = shotOf(c, map), g = s.seg; return { A: Math.max(0, Math.min(a, exp ? g.pa : g.a + 0.04)), B: Math.min(Math.max(b, end), Math.max(b, exp ? g.pb : g.b - 0.04)), seg: `${m.id}#${s.i}` };
}

// everything that will change, without touching the project
export async function planSwap(p, media, { drop, beat = 'auto', signal } = {}) {
  const E = await readEdit(p, { signal }), N = await songMap(media.path, { duration: media.duration, from: 0, to: 60 }), firm = !!N.grid && N.grid.steady >= STEADY, dur = N.from + N.dur, Bn = N.grid?.B, last = E.cs[E.cs.length - 1], out = isEndCard(p, last);
  const R = E.cs.map((c) => rangeOf(E, c)), inSeg = new Map(); R.forEach((r) => r.seg && inSeg.set(r.seg, (inSeg.get(r.seg) || 0) + 1)); const room = E.cs.map((c, i) => (R[i].made || !isFinite(R[i].B) ? 1e9 : (R[i].B - R[i].A) / avgSpeed(c) / (R[i].seg ? inSeg.get(R[i].seg) : 1)));
  const fps = p.settings.fps, f1 = 1 / fps, dropCut = E.cuts.findIndex((t) => Math.abs(t - E.drop) < 0.06);
  const attempt = (mul) => {
    const sync = E.B && firm, f = sync ? (mul * Bn) / E.B : 1, lead = (E.drop - E.first) * f, tail = (E.end - (out ? last.dur : 0) - E.drop) * f + (out ? last.dur : 0);
    const opts = N.drops.map((d, i) => ({ i, t: d.t, strength: d.s, enough: d.t >= lead - 0.02, tail: dur - d.t >= tail - 0.3 })); let di = typeof drop === 'number' ? opts.findIndex((o) => Math.abs(o.t - drop) < 0.25) : pickDrop(N.drops, lead, tail, dur);
    let D = opts[di]?.t; if (D == null && typeof drop === 'number') { const hit = N.ev.filter((e) => e.s >= 0.25 && Math.abs(e.t - drop) < 0.3).sort((a, b) => Math.abs(a.t - drop) - Math.abs(b.t - drop))[0]; D = hit ? hit.t : clamp(drop, 0, dur); } // any second may be the drop
    if (D == null) { const hit = N.ev.filter((e) => e.t >= lead && e.s >= 0.3)[0] || N.ev.filter((e) => e.s >= 0.3)[0]; D = hit ? hit.t : Math.min(lead, dur / 2); di = -1; } // no drop found: start on the first hard strike
    const onB = E.cuts.map((t) => (sync ? Math.abs(E.pos(t) - Math.round(E.pos(t))) < 0.01 : true)), want = E.cuts.map((t) => (sync ? D + E.pos(t) * mul * Bn : D + (t - E.drop) * f)), begin = D - lead;
    const r = fitCuts({ want, fixed: E.cuts.map((_, i) => (i === dropCut ? D : null)), onBeat: onB, start: begin, strikes: N.ev, grid: firm ? N.grid : null, maxLen: room.slice(0, -1), minLen: Math.max(0.17, 5 / fps) });
    const share = r.filter((c) => c.hit && c.s >= 0.2).length / r.length; return { mul, f, sync, D, di, opts, begin, r, share, score: share - 0.25 * Math.abs(Math.log2(f)) - (begin < -0.02 ? 0.3 : 0) };
  };
  const muls = !(E.B && firm) ? [1] : beat === 'auto' ? [...new Set([beatFactor(E.B, Bn), 1])] : [+beat || 1], X = muls.map(attempt).reduce((a, b) => (b.score > a.score ? b : a));
  // source second of the new song that lies at the start of the edit; the drop hits a frame exactly
  const zero = X.begin >= 0 ? X.D - Math.round((X.D - X.begin + E.first) * fps) / fps : X.D - Math.floor(X.D * fps) / fps, at = (s) => Math.round((s - zero) * fps) / fps;
  const T = [X.begin >= 0 ? E.first : at(X.begin), ...X.r.map((c) => at(c.t))]; for (let i = 1; i < T.length; i++) if (T[i] < T[i - 1] + 2 * f1) T[i] = T[i - 1] + 2 * f1;
  const lenLast = out ? last.dur : Math.max(4 * f1, Math.round(last.dur * X.f * fps) / fps);
  return { E, N, R, X, T, zero, firm, lenLast, media, out, bpmOld: E.B ? 60 / E.B : null, bpmNew: firm ? 60 / Bn : null, end: T[T.length - 1] + lenLast };
}

// carries the plan out on project p (inside one undo step); volume = loudness match
export function applySwap(p, plan, { volume = null } = {}) {
  const { E, N, R, T, X, zero, lenLast } = plan, fps = p.settings.fps, f1 = 1 / fps, live = (id) => p.clips.find((c) => c.id === id), notes = [], cs = E.cs.map((c) => live(c.id)); if (cs.some((c) => !c)) throw new Error(L('Der Edit hat sich inzwischen geändert, bitte nochmal', 'The edit has changed meanwhile, please try again'));
  const old = cs.map((c) => ({ start: c.start, end: clipEnd(c), dur: c.dur, in: c.in, len: sourceLength(c), sp: avgSpeed(c) })), n = cs.length, cutsOld = old.slice(1).map((o) => o.start), endOld = E.end;
  // new place of every shot
  const start = T.slice(), stop = start.map((s, i) => { if (i === n - 1) return s + lenLast; const g = old[i + 1].start - old[i].end; return g > 2e-3 ? start[i + 1] - g * X.f : start[i + 1] - g; }), endNew = Math.max(...stop); // holes and overlaps stay
  const near = (t, r = 0.03) => { let b = -1; for (let i = 0; i < n; i++) if (Math.abs(old[i].start - t) <= r && (b < 0 || Math.abs(old[i].start - t) < Math.abs(old[b].start - t))) b = i; return b; };
  const M = (t) => { if (t <= old[0].start) return start[0] + (t - old[0].start); for (let i = 0; i < n; i++) { const b = i < n - 1 ? old[i + 1].start : old[i].end, b2 = i < n - 1 ? start[i + 1] : stop[i]; if (t <= b + 1e-9) return start[i] + ((t - old[i].start) / Math.max(1e-6, b - old[i].start)) * (b2 - start[i]); } return endNew + (t - endOld); };
  // pictures: first frame stays, the length follows; pieces of one camera segment never overlap
  const len = cs.map((c, i) => (R[i].made ? old[i].len : (stop[i] - start[i]) * old[i].sp)), ins = old.map((o) => o.in), slow = new Map();
  for (let i = 0; i < n;) {
    const c = cs[i]; if (c.type !== 'video' || c.freeze || R[i].made) { i++; continue; }
    const same = (q) => R[i].seg && q < n && R[q].seg === R[i].seg && !cs[q].reverse && old[q].in >= old[q - 1].in + old[q - 1].len - 0.02;
    let j = i; while (!c.reverse && same(j + 1) && !pinned(p, cs[j + 1])) j++;
    const A = pinned(p, c) ? old[i].in : Math.min(...R.slice(i, j + 1).map((r) => r.A)), B = Math.max(A, Math.min(!c.reverse && same(j + 1) ? old[j + 1].in : Infinity, Math.max(...R.slice(i, j + 1).map((r) => r.B))));
    if (c.reverse) { ins[i] = clamp(old[i].in + old[i].len - len[i], A, Math.max(A, B - len[i])); if (len[i] > B - A + 0.02) notes.push({ i, short: len[i] - (B - A) }); }
    else {
      let r = layPieces(cs.slice(i, j + 1).map((x, k) => ({ in: old[i + k].in, len: len[i + k], old: old[i + k].len })), A, B);
      if (r.short > 0.01) { // not enough picture: up to 10 % slower, that is not visible yet
        const k = Math.max(0.9, (B - A) / (B - A + r.short)); for (let q = i; q <= j; q++) if (!cs[q].ramp) { slow.set(q, k); len[q] *= k; } r = layPieces(cs.slice(i, j + 1).map((x, q) => ({ in: old[i + q].in, len: len[i + q], old: old[i + q].len })), A, B); if (r.short > 0.03) notes.push({ i, short: r.short });
      }
      r.ins.forEach((v, k) => { ins[i + k] = v; });
    }
    i = j + 1;
  }
  const keyScale = (c, f) => { if (Math.abs(f - 1) > 1e-6) mapKeys(c, (k) => scaleKeys(k, f)); };
  const strike = (t) => { const s = t + zero; let b = null; for (const e of N.ev) if (e.s >= 0.2 && Math.abs(e.t - s) < 0.2 && (!b || Math.abs(e.t - s) < Math.abs(b.t - s))) b = e; return b ? b.t - zero : t; };
  const moved = new Set(), wasOn = (t) => E.S.strikes.some((e) => e.s >= 0.2 && Math.abs(e.t - t) < 0.025), place = (t) => (wasOn(t) ? strike(M(t)) : M(t));
  // "lights switch on": a moment that sat on a kick takes the next real kick inside its shot, and its marker goes with it
  const glued = new Map(), inShot = (t, a, b) => { const x = M(t); if (!wasOn(t)) return x; let r = null; for (const e of N.ev) { const q = e.t - zero; if (e.s >= 0.2 && q > a + 0.04 && q < b - 0.04 && Math.abs(q - x) < 0.35 && (r == null || Math.abs(q - x) < Math.abs(r - x))) r = q; } return r ?? x; };
  const lights = (c, s0, s1, d) => { for (const fx of c.effects || []) if (fx.type === 'lightson' && typeof fx.params?.on === 'number') { const on = fx.params.on, t = on < 0.03 ? s1 + on : Math.round(clamp(inShot(s0 + on, s1, s1 + d), s1, s1 + d) * fps) / fps; fx.params.on = Math.max(0, +(t - s1).toFixed(4)); if (fx.data?.markerId) glued.set(fx.data.markerId, t); } };
  cs.forEach((c, i) => {
    const o = old[i], d = Math.max(f1, stop[i] - start[i]), di = ins[i] - o.in, others = linkGroup(p, c).filter((x) => x !== c); lights(c, o.start, start[i], d);
    for (const x of others) { moved.add(x.id); const ds = x.start - o.start, de = clipEnd(x) - o.end; x.start = Math.max(0, start[i] + ds); x.dur = Math.max(f1, start[i] + d + de - x.start); x.in = Math.max(0, x.in + di); const m = p.media.find((q) => q.id === x.mediaId); x.dur = Math.min(x.dur, Math.max(f1, maxDurFor(x, m))); }
    moved.add(c.id); keyScale(c, d / o.dur); c.start = start[i]; c.dur = d; c.in = Math.max(0, ins[i]);
    if (R[i].made) { const k = clamp(o.dur / d, 0.55, 1.8); if (c.ramp) c.ramp.forEach((q) => { q.v *= k; }); else c.speed = (c.speed || 1) * k; for (const x of others) if (!x.ramp) x.speed = (x.speed || 1) * k; } else if (slow.has(i)) for (const x of [c, ...others]) if (!x.ramp) x.speed = (x.speed || 1) * slow.get(i);
    const m = p.media.find((q) => q.id === c.mediaId); if (c.type === 'video' && maxDurFor(c, m) < c.dur - 1e-3 && !c.freeze) { const top = maxDurFor(c, m); if (top > 2 * f1) c.dur = Math.floor(top * fps + 1e-3) / fps; notes.push({ i, short: d - c.dur }); }
    c.fadeIn = Math.min(c.fadeIn || 0, c.dur * 0.9); c.fadeOut = Math.min(c.fadeOut || 0, c.dur * 0.9);
  });
  // everything on the other tracks: short layers stay glued to their cut, long ones stretch along
  const gone = new Set(E.olds.map((c) => c.id));
  for (const c of p.clips) {
    if (moved.has(c.id) || gone.has(c.id)) continue; const s = c.start, e = clipEnd(c), a = near(s), b = near(e), snd = c.type === 'audio' && !(c.linkId && p.clips.some((x) => x !== c && x.linkId === c.linkId && x.type !== 'audio'));
    let ns, ne; if (a >= 0 && b >= 0 && !snd) { ns = start[a]; ne = start[b]; } else if (c.dur <= 1.05 || snd) { const i = a >= 0 ? a : b >= 0 ? b : old.findIndex((o, q) => q && o.start > s - 0.02 && o.start < e + 0.02); ns = i >= 0 ? start[i] + (s - old[i].start) : M(s); ne = ns + c.dur; if (snd && e >= endOld - 0.05) ne = endNew + (e - endOld); } else { ns = M(s); ne = M(e); }
    ns = Math.round(ns * fps * 100) / fps / 100; let d = Math.max(f1, ne - ns); lights(c, s, ns, d); const m = p.media.find((q) => q.id === c.mediaId); if (!snd) keyScale(c, d / c.dur); d = Math.min(d, Math.max(f1, maxDurFor(c, m))); c.start = ns; c.dur = d; c.fadeIn = Math.min(c.fadeIn || 0, d * 0.9); c.fadeOut = Math.min(c.fadeOut || 0, d * 0.9);
  }
  // the song
  const o = E.olds[0], z = E.olds[E.olds.length - 1], s0 = o ? Math.max(0, M(o.start)) : 0, s1 = !z || clipEnd(z) >= endOld - 0.05 ? endNew : M(clipEnd(z)), from = Math.max(0, zero + s0), track = o?.trackId || p.tracks.find((t) => t.kind === 'audio')?.id; if (!track) throw new Error(L('Keine Audiospur da', 'No audio track'));
  if (!p.media.some((m) => m.id === plan.media.id)) p.media.push(plan.media);
  p.clips = p.clips.filter((c) => !gone.has(c.id)); const nc = newClip({ trackId: track, type: 'audio', mediaId: plan.media.id, name: plan.media.name, start: s0, in: from, dur: Math.min(s1 - s0, plan.media.duration - from), volume: volume ?? (o ? volOf(o) : 1), fadeIn: o?.fadeIn || 0, fadeOut: z?.fadeOut || 0 }); if (o) { nc.audio = deepClone(o.audio); nc.effects = deepClone(o.effects || []); } p.clips.push(nc);
  if (nc.dur < s1 - s0 - 0.1) notes.push({ song: true, short: s1 - s0 - nc.dur });
  // markers, in/out, transitions
  const hadBeats = p.markers.some((m) => m.beat); p.markers = p.markers.filter((m) => !m.beat && !m.section); for (const m of p.markers) { const i = near(m.t); m.t = glued.has(m.id) ? glued.get(m.id) : Math.max(0, i >= 0 ? start[i] : Math.round(place(m.t) * fps) / fps); }
  if (hadBeats && N.grid) { const B = N.grid.B, k0 = Math.round((X.D - N.grid.P0) / B); for (let k = Math.ceil((zero - N.grid.P0) / B); N.grid.P0 + k * B - zero <= endNew; k++) { const t = Math.round((N.grid.P0 + k * B - zero) * fps) / fps; if (t >= 0) p.markers.push({ id: uid('mk'), t, name: '', color: (((k - k0) % 4) + 4) % 4 === 0 ? '#ff4d6d' : '#1ec8d4', beat: true }); } }
  if (p.inPoint != null) p.inPoint = Math.max(0, M(p.inPoint)); if (p.outPoint != null) p.outPoint = Math.max(0, M(p.outPoint));
  for (const t of p.transitions) { const a = live(t.a), b = live(t.b); if (!a || !b || t.overlap) continue; t.dur = Math.min(t.dur, Math.max(f1, a.dur * (t.before ? 0.95 : 1)), Math.max(f1, b.dur * (t.before ? 9 : 1))); if (t.post) t.post = Math.min(t.post, b.dur * 0.9); }
  // the drop comes too early in the new song: what lies before the start falls off
  let cut = 0; for (const c of [...p.clips]) { const e = clipEnd(c); if (e <= 0.17 && cs.includes(c) && c !== cs[n - 1]) { p.clips = p.clips.filter((x) => x !== c && (!c.linkId || x.linkId !== c.linkId)); cut++; } else if (e <= f1) p.clips = p.clips.filter((x) => x !== c); }
  for (const c of p.clips) if (c.start < -1e-6 || (cs.includes(c) && cut && c.start > 1e-6 && c.start <= 0.17 && !cs.some((x) => x !== c && p.clips.includes(x) && x.start < c.start))) { const d = -c.start; if (!c.reverse && !c.freeze && ['video', 'audio', 'compound'].includes(c.type)) c.in = Math.max(0, c.in + d * avgSpeed(c)); c.dur = Math.max(f1, c.dur - d); c.start = 0; }
  dropBrokenTransitions(p); return { songClipId: nc.id, notes, removed: cut };
}

// file or mediaId of the new song → one undo step. drop: second in the new song (nothing = the best one), beat: 0.5 | 1 | 2 | 'auto'
export async function swapSong({ file, mediaId, drop, beat = 'auto', matchLoudness = true, signal } = {}) {
  let m = mediaId ? store.media(mediaId) : file && store.p.media.find((x) => samePath(x.path, file)); if (!m) { if (!file || !fs.existsSync(file)) throw new Error(L('Song-Datei nicht gefunden', 'Song file not found')); const info = await probe(file); if (!info.hasAudio && info.type !== 'audio') throw new Error(L('Diese Datei hat keinen Ton', 'This file has no sound')); m = { id: uid('med'), name: path.basename(file), path: file, folder: 'root', added: Date.now(), ...info }; }
  const plan = await planSwap(store.p, m, { drop, beat, signal }), o = plan.E.olds[0]; let volume = null;
  if (matchLoudness && o) { const om = store.media(o.mediaId), len = Math.min(plan.end, plan.media.duration - plan.zero), [a, b] = await Promise.all([loudness(om.path, Math.min(sourceTime(o, 0), sourceTime(o, o.dur)), sourceLength(o)), loudness(m.path, Math.max(0, plan.zero), len)]); if (a != null && b != null && a > -50 && b > -50) { const goal = clamp(a + 20 * Math.log10(Math.max(1e-3, volOf(o))), -14, -9.5); volume = Math.round(clamp(10 ** ((goal - b) / 20), 0.05, 2) * 1000) / 1000; } } // as loud as before, but never so loud that the limiter squashes it
  if (signal?.aborted) return null; let r = null; store.edit(L(`Song getauscht: ${m.name.replace(/\.\w+$/, '')}`, `Song swapped: ${m.name.replace(/\.\w+$/, '')}`), (p) => { r = applySwap(p, plan, { volume }); });
  store.pruneSelection(); prepareMedia(m); bus.emit('song:swapped', m.id); const hit = plan.X.r.filter((c) => c.hit && c.s >= 0.2).length;
  return { song: m.name, mediaId: m.id, songClipId: r.songClipId, bpm: plan.bpmNew && Math.round(plan.bpmNew * 10) / 10, oldBpm: plan.bpmOld && Math.round(plan.bpmOld * 10) / 10, beat: plan.X.mul, drop: plan.X.D, dropAt: Math.round((plan.X.D - plan.zero) * 1000) / 1000, drops: plan.X.opts.map((d) => ({ t: d.t, strength: d.strength, enoughBefore: d.enough, enoughAfter: d.tail })), cuts: plan.X.r.length, onKick: hit, length: Math.round(store.duration() * 100) / 100, oldLength: Math.round(plan.E.end * 100) / 100, volume, removedShots: r.removed, tooShort: r.notes.filter((x) => !x.song).map((x) => x.i + 1), songTooShort: r.notes.some((x) => x.song) };
}
