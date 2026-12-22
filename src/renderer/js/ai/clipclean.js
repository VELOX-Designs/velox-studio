// Clip cleaner: the camera shots of a recording (shotmap.js) without their jerky edges, each with a verdict:
// clean, or why it is no good (camera stands still, whip pan, jerky, tilts, too dark, too short), plus the places
// the project already uses. The list behind the library tab "Shots" and the API command clipShots.
import { samePath } from '../core/media.js';
import { L } from '../core/i18n.js';
import { shotMap, srcRange } from './shotmap.js';

export const MIN_SHOT = 0.4, DARK = 10.5, DIM = 14; // seconds of clean picture; brightness of 255
const WHY = {
  static: ['Kamera steht still', 'Camera stands still'], whip: ['verrissener Schwenk', 'Whip pan'], jerky: ['Kamera ruckelt', 'Jerky camera'],
  up: ['Kamera schwenkt nach oben', 'Camera tilts up'], down: ['Kamera schwenkt nach unten', 'Camera tilts down'], dark: ['zu dunkel', 'Too dark'], short: ['zu kurz', 'Too short'],
};
export const whyText = (w) => L(...(WHY[w] || [w, w]));

// every place of this file in the project, other sequences included
export function usedIn(p, m) {
  const ids = new Set(p.media.filter((x) => x.id === m.id || samePath(x.path, m.path)).map((x) => x.id)), out = [];
  for (const [clips, seq] of [[p.clips, null], ...(p.sequences || []).map((s) => [s.clips || [], s])]) for (const c of clips) {
    if (c.type !== 'video' || c.off || !ids.has(c.mediaId)) continue; const [a, b] = srcRange(c); out.push({ a, b, clipId: c.id, start: c.start, seq: seq?.id || null, seqName: seq?.name || '' });
  }
  return out.sort((x, y) => x.a - y.a);
}
// segments of a shot map → shots { n, a, b (whole segment), from, to (clean part), dir, speed, luma, why, ok, dim, used, free }
export function shotsOf(map, used = [], min = MIN_SHOT) {
  return map.segs.map((s, i) => {
    const why = s.flags.filter((f) => f !== 'dark').map((f) => (f === 'tilt' ? (s.vy < 0 ? 'up' : 'down') : f)); if (s.luma < DARK) why.push('dark'); if (s.pb - s.pa < min) why.push('short');
    const here = used.filter((u) => Math.min(u.b, s.b) - Math.max(u.a, s.a) > 0.05).map((u) => ({ ...u, a: Math.max(u.a, s.a), b: Math.min(u.b, s.b) }));
    let free = [[s.pa, s.pb]].filter(([a, b]) => b - a >= min); for (const u of here) free = free.flatMap(([a, b]) => [[a, Math.min(b, u.a - 0.05)], [Math.max(a, u.b + 0.05), b]].filter(([x, y]) => y - x >= min));
    return { n: i + 1, a: s.a, b: s.b, from: s.pa, to: s.pb, dir: s.dir, speed: s.sp, luma: s.luma, why, ok: !why.length, dim: s.luma < DIM, used: here, free };
  });
}
// the part that goes into the edit: the longest unused piece, else the whole clean part
export const pieceOf = (s) => (s.free.length ? s.free.reduce((x, y) => (y[1] - y[0] > x[1] - x[0] + 1e-6 ? y : x)) : [s.from, s.to]);

export async function clipShots(p, m, o = {}) { return shotsOf(await shotMap(m, { whole: true, ...o }), usedIn(p, m)); }
