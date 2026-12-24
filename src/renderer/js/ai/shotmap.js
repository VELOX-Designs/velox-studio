// Shot map: the camera segments of a video file (shotcore.js), measured once from the proxy or the file and kept on disk.
import { sourceTime, sourceLength } from '../core/project.js';
import { FFMPEG, cacheDir, cacheKey } from '../core/ffmpeg.js';
import { writeFileSafe } from '../core/settings.js';
import { ShotMeter, SW, SH, SFPS, judge } from './shotcore.js';
const { spawn } = require('child_process');
const os = require('os');
const fs = require('fs');
const path = require('path');

const VER = 1, LONG = 240; // longer recordings: only the part around the used range
const mem = new Map();
export const mapWindow = (m, from = 0, to = 0) => { const d = m.duration || 0; if (d <= LONG) return [0, d]; const a = Math.max(0, Math.floor((from - 5) / 30) * 30); return [a, Math.min(d, Math.ceil((to + 5) / 30) * 30)]; };
const keyOf = (m, w) => `${cacheKey(m.path)}_v${VER}${(m.duration || 0) > LONG ? `_${w[0]}_${Math.round(w[1])}` : ''}`;
const fileOf = (key) => path.join(cacheDir('shots'), key + '.json');
export const shotKey = (m, from, to) => keyOf(m, mapWindow(m, from, to)); // clips with the same key share one measurement

// { a, b, segs:[{a,b,pa,pb,vx,vy,z,sp,spMax,jerk,still,luma,flags,dir}], luma:[every 0.1 s] }; whole = measure everything, low = only with computing time nobody else wants
export function shotMap(m, o = {}) {
  // somebody else started this measurement and cancelled it: start it again for us
  return measure(m, o).catch((e) => { if (e.message !== 'abgebrochen' || o.signal?.aborted) throw e; return measure(m, o); });
}
function measure(m, { from = 0, to = 0, whole = false, low = false, onProgress, signal } = {}) {
  const w = whole ? [0, m.duration || 0] : mapWindow(m, from, to), key = whole && (m.duration || 0) > LONG ? `${cacheKey(m.path)}_v${VER}_all` : keyOf(m, w);
  if (mem.has(key)) return mem.get(key);
  const job = (async () => {
    const f = fileOf(key); try { const j = JSON.parse(fs.readFileSync(f, 'utf8')); if (Array.isArray(j.segs)) return j; } catch {}
    const proxy = m.proxyPath && fs.existsSync(m.proxyPath); const src = proxy ? m.proxyPath : m.path; const F = SW * SH, len = w[1] - w[0];
    const meter = new ShotMeter(w[0], m.width && m.height ? (m.height / m.width) / (SH / SW) : 1);
    await new Promise((resolve, reject) => {
      const p = spawn(FFMPEG, ['-hide_banner', '-v', 'error', ...(proxy ? [] : ['-skip_loop_filter', 'all']), ...(w[0] ? ['-ss', String(w[0])] : []), '-i', src, ...(len > 0 ? ['-t', String(len)] : []), '-an', '-sn', '-vf', `fps=${SFPS},scale=${SW}:${SH}:flags=area,format=gray`, '-f', 'rawvideo', 'pipe:1'], { windowsHide: true }); if (low) try { os.setPriority(p.pid, os.constants.priority.PRIORITY_LOW); } catch {}
      let rest = null, err = ''; const stop = () => { try { p.kill('SIGKILL'); } catch {} }; signal?.addEventListener('abort', stop);
      p.stderr.on('data', (d) => { err = (err + d).slice(-600); });
      p.stdout.on('data', (d) => {
        let b = rest ? Buffer.concat([rest, d]) : d, i = 0;
        for (; i + F <= b.length; i += F) meter.push(new Uint8Array(b.buffer, b.byteOffset + i, F).slice());
        rest = i < b.length ? Buffer.from(b.subarray(i)) : null; if (len > 0) onProgress?.(Math.min(1, meter.n / (len * SFPS)));
      });
      p.on('error', reject); p.on('close', () => { signal?.removeEventListener('abort', stop); if (signal?.aborted) return reject(new Error('abgebrochen')); meter.n > 3 ? resolve() : reject(new Error(err.trim() || 'Keine Bilder lesbar: ' + path.basename(m.path))); });
    });
    const end = (m.duration || 0) - 0.2, segs = meter.segments({ fileStart: w[0] <= 0, fileEnd: w[1] >= end }).map((s) => ({ ...s, ...judge(s) }));
    const luma = []; for (let i = 0; i < meter.luma.length; i += 3) luma.push(Math.round(meter.luma[i]));
    const r = { a: w[0], b: +meter.time(meter.n).toFixed(3), segs, luma };
    try { writeFileSafe(f, JSON.stringify(r)); } catch {}
    return r;
  })();
  mem.set(key, job); job.catch(() => mem.delete(key));
  return job;
}
export const clearShotMaps = () => mem.clear();

export const srcRange = (c) => { const a = Math.min(sourceTime(c, 0), sourceTime(c, c.dur)); return [a, a + Math.max(0, sourceLength(c))]; };
// the camera segment a clip shows (by its middle) and the mean brightness of the used part
export function shotOf(c, map) {
  const [a, b] = srcRange(c), mid = (a + b) / 2; let i = map.segs.findIndex((s) => mid >= s.a && mid < s.b); if (i < 0) i = map.segs.length - 1;
  const L = map.luma.slice(Math.max(0, Math.floor((a - map.a) * 10)), Math.max(1, Math.ceil((b - map.a) * 10)));
  return { i, seg: map.segs[i], a, b, luma: L.length ? L.reduce((x, y) => x + y, 0) / L.length : map.segs[i]?.luma ?? 128 };
}
// exports of the Rockstar Editor (WR Automate / own renders): their camera segments start and end with a jerk
// (`editor` = it lay in such a folder before it was moved)
export const isEditorExport = (m) => !!m?.editor || /wr[ _-]?exports?|rockstar/i.test(m?.path || '') || /^(wr|re)[ _-]/i.test(m?.name || '');
