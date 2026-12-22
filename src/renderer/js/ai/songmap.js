// Song map: every strike (kick, snare, clap) of a song to the millisecond, its beat grid and its drops. Measured once per
// file (kickcore.js), kept in memory and on disk. Plus: where these strikes lie on the timeline.
import { store, clipEnd, sourceTime, sourceLength } from '../core/project.js';
import { decodePcm, cacheDir, cacheKey } from '../core/ffmpeg.js';
import { writeFileSafe } from '../core/settings.js';
import { analyseSongPcm, KSR } from './kickcore.js';
const fs = require('fs');
const path = require('path');

export const STEADY = 1.85;
const VER = 2, LONG = 900; // files over 15 min (mixes, streams): only the used part is measured
const mem = new Map(); // key -> promise

export function songMap(file, { duration = 0, from = 0, to = 0 } = {}) {
  let a = 0, len = 0;
  if (duration > LONG) { a = Math.max(0, Math.floor((from - 20) / 30) * 30); len = Math.min(LONG, Math.ceil(((to || from + 60) + 20 - a) / 30) * 30); }
  const key = `${cacheKey(file)}_v${VER}${len ? `_${a}_${len}` : ''}`;
  if (mem.has(key)) return mem.get(key);
  const job = (async () => {
    const f = path.join(cacheDir('songs'), key + '.json');
    try { const j = JSON.parse(fs.readFileSync(f, 'utf8')); if (Array.isArray(j.ev)) return { ...j, ev: j.ev.map(([t, s, b, c]) => ({ t, s, b, c })) }; } catch {}
    const pcm = await decodePcm(file, KSR, 1, a, len);
    if (pcm.length < KSR * 0.5) throw new Error('Kein Ton lesbar: ' + path.basename(file));
    await new Promise((r) => setTimeout(r)); // let the window repaint before the 0.3 s of maths
    const r = analyseSongPcm(pcm);
    const m = { dur: r.dur, from: a, ev: r.ev.map((e) => ({ ...e, t: +(e.t + a).toFixed(4) })), grid: r.grid && { ...r.grid, P0: r.grid.P0 + a }, drops: r.drops.map((d) => ({ ...d, t: d.t + a })) };
    try { writeFileSafe(f, JSON.stringify({ ...m, ev: m.ev.map((e) => [e.t, e.s, e.b, e.c]) })); } catch {}
    return m;
  })();
  mem.set(key, job); job.catch(() => mem.delete(key));
  return job;
}

// the music on the timeline: audible clips of sound files (without a sound file: the longest sound of a video)
export function songClips(p = store.p) {
  const media = (c) => p.media.find((m) => m.id === c.mediaId), solo = p.tracks.some((t) => t.kind === 'audio' && t.solo);
  const on = p.clips.filter((c) => { const t = p.tracks.find((x) => x.id === c.trackId); return c.type === 'audio' && c.dur >= 2 && !c.muted && !c.off && t && !t.muted && (!solo || t.solo) && media(c); });
  const files = on.filter((c) => media(c).type === 'audio' && (media(c).duration || 0) >= 8);
  if (!files.length) return on.sort((a, b) => b.dur - a.dur).slice(0, 1);
  const sum = new Map(); for (const c of files) sum.set(c.mediaId, (sum.get(c.mediaId) || 0) + c.dur);
  const top = Math.max(...sum.values()); // short voice recordings beside the song do not count as music
  return files.filter((c) => sum.get(c.mediaId) >= 0.4 * top).sort((a, b) => a.start - b.start);
}

// source second → timeline second of a clip
export function tlTime(c, s) {
  if (!c.ramp && !c.reverse) return c.start + (s - c.in) / (c.speed || 1);
  let a = 0, b = c.dur; const up = !c.reverse;
  for (let i = 0; i < 40; i++) { const m = (a + b) / 2; if ((sourceTime(c, m) < s) === up) a = m; else b = m; }
  return c.start + (a + b) / 2;
}

// strikes, beat grids and drops of the music in timeline time
export async function songOnTimeline(p = store.p, clips = songClips(p)) {
  const strikes = [], grids = [], drops = [], songs = [];
  for (const c of clips) {
    const m = p.media.find((x) => x.id === c.mediaId); if (!m || !fs.existsSync(m.path)) continue;
    const s0 = Math.min(sourceTime(c, 0), sourceTime(c, c.dur)), s1 = s0 + sourceLength(c); let r;
    try { r = await songMap(m.path, { duration: m.duration, from: s0, to: s1 }); } catch { continue; }
    const firm = !!r.grid && r.grid.steady >= STEADY; songs.push({ clip: c, media: m, map: r, firm }); // firm = a real, steady beat
    for (const e of r.ev) if (e.t >= s0 - 0.03 && e.t <= s1 + 0.03) strikes.push({ ...e, src: e.t, t: tlTime(c, e.t), firm });
    if (firm && !c.ramp && !c.reverse) { const sp = c.speed || 1; grids.push({ B: r.grid.B / sp, P: tlTime(c, r.grid.P0), a: c.start, b: clipEnd(c), conf: r.grid.conf, clipId: c.id }); }
    for (const d of r.drops) if (d.t >= s0 - 0.03 && d.t <= s1) drops.push({ ...d, src: d.t, t: tlTime(c, d.t) });
  }
  strikes.sort((x, y) => x.t - y.t); drops.sort((x, y) => x.t - y.t);
  return { strikes, grids, drops, songs };
}
// beat position at a timeline second: { k: beat number, off: distance to that beat (s) }
export function beatAt(grids, t) { const g = grids.find((x) => t >= x.a - 0.05 && t <= x.b + 0.05); if (!g) return null; const x = (t - g.P) / g.B, k = Math.round(x); return { k, off: (x - k) * g.B, B: g.B, t: g.P + k * g.B }; }
