// Shot analysis: measures the camera move of every video clip (pan right/left, tilt up/down, push in/out, static)
// from global image motion, shows it as an arrow on the clip, flags shots that are used twice, and can re-order
// the shots so the camera direction alternates (right → left → up → down …) while the cut points stay on the beat.
import { store, clipEnd, sourceTime, sourceLength, newClip, dropBrokenTransitions } from '../core/project.js';
import { el, uid, deepClone, bus } from '../core/util.js';
import { L } from '../core/i18n.js';
import { registerCommands } from '../core/commands.js';
import { FFMPEG } from '../core/ffmpeg.js';
import { modal, toast, progressModal } from '../ui/dialogs.js';
const { spawn } = require('child_process');
const fs = require('fs');

export const DIRS = { right: '→', left: '←', up: '↑', down: '↓', in: '⊕', out: '⊖', static: '•' };
const OPP = { right: 'left', left: 'right', up: 'down', down: 'up', in: 'out', out: 'in' };
const W = 256, H = 144, FPS = 10;
const cache = new Map();

function frames(file, start, len) {
  return new Promise((resolve, reject) => {
    const p = spawn(FFMPEG, ['-hide_banner', '-v', 'error', '-ss', String(Math.max(0, start)), '-t', String(len), '-i', file, '-an', '-vf', `fps=${FPS},scale=${W}:${H},format=gray`, '-f', 'rawvideo', 'pipe:1'], { windowsHide: true });
    const ch = []; p.stdout.on('data', (d) => ch.push(d)); p.on('error', reject);
    p.on('close', () => { const b = Buffer.concat(ch); const out = []; for (let i = 0; i + W * H <= b.length; i += W * H) out.push(b.subarray(i, i + W * H)); resolve(out); });
  });
}
// best global shift (dx, dy) and zoom between two frames (content motion, pixels at 160×90)
function motion(a, b) {
  const sad = (dx, dy, s) => { let e = 0, n = 0; for (let y = 12; y < H - 12; y += 2) for (let x = 16; x < W - 16; x += 2) { const sx = Math.round((x - W / 2) * s + W / 2 - dx), sy = Math.round((y - H / 2) * s + H / 2 - dy); if (sx < 0 || sy < 0 || sx >= W || sy >= H) continue; e += Math.abs(a[sy * W + sx] - b[y * W + x]); n++; } return n ? e / n : 1e9; };
  let best = { dx: 0, dy: 0, s: 1, e: sad(0, 0, 1) };
  for (let dy = -14; dy <= 14; dy += 2) for (let dx = -24; dx <= 24; dx += 2) { const e = sad(dx, dy, 1); if (e < best.e) best = { dx, dy, s: 1, e }; }
  for (let dy = best.dy - 1; dy <= best.dy + 1; dy++) for (let dx = best.dx - 1; dx <= best.dx + 1; dx++) { const e = sad(dx, dy, 1); if (e < best.e) best = { dx, dy, s: 1, e }; }
  // sub-pixel: parabola through the neighbours
  const sub = (em, e0, ep) => { const d = em - 2 * e0 + ep; return d > 1e-6 ? Math.max(-0.5, Math.min(0.5, (em - ep) / (2 * d))) : 0; };
  best.dx += sub(sad(best.dx - 1, best.dy, 1), best.e, sad(best.dx + 1, best.dy, 1)); best.dy += sub(sad(best.dx, best.dy - 1, 1), best.e, sad(best.dx, best.dy + 1, 1));
  for (const s of [0.94, 0.97, 1.03, 1.06]) { const e = sad(Math.round(best.dx), Math.round(best.dy), s) * 1.01; if (e < best.e) best = { ...best, s, e }; }
  return best;
}
const median = (v) => { const s = [...v].sort((x, y) => x - y); return s.length ? s[s.length >> 1] : 0; };

export async function analyseClip(c) {
  const m = store.media(c.mediaId); if (!m || c.type !== 'video') return null;
  const s0 = Math.min(sourceTime(c, 0), sourceTime(c, c.dur)), len = Math.max(0.3, sourceLength(c));
  const key = `${m.id}|${s0.toFixed(2)}|${len.toFixed(2)}|${c.reverse ? 1 : 0}`;
  if (cache.has(key)) return cache.get(key);
  const file = m.proxyPath && fs.existsSync(m.proxyPath) ? m.proxyPath : m.path;
  const fr = await frames(file, s0, Math.min(len, 12));
  // compare frames ~0.3 s apart (slow camera moves are < 1 px per frame)
  const gap = Math.max(1, Math.min(3, fr.length - 1)); const ms = []; for (let i = gap; i < fr.length; i += 1) ms.push(motion(fr[i - gap], fr[i]));
  if (!ms.length) return null;
  // content motion → camera motion is the opposite; per second, in % of the frame width
  const k = (FPS / gap) * (100 / W);
  let vx = -median(ms.map((x) => x.dx)) * k, vy = -median(ms.map((x) => x.dy)) * k; const zoom = (median(ms.map((x) => x.s)) - 1) * FPS / gap;
  if (c.reverse) { vx = -vx; vy = -vy; }
  const z = c.reverse ? -zoom : zoom;
  let dir = 'static';
  const mag = Math.hypot(vx, vy);
  if (Math.abs(z) > 0.08 && Math.abs(z) * 100 > mag * 1.5) dir = z > 0 ? 'in' : 'out';
  else if (mag > 1.2) dir = Math.abs(vx) >= Math.abs(vy) ? (vx > 0 ? 'right' : 'left') : (vy > 0 ? 'down' : 'up');
  const r = { dir, vx: +vx.toFixed(1), vy: +vy.toFixed(1), zoom: +z.toFixed(3) };
  cache.set(key, r); return r;
}

function duplicates(clips) {
  const dup = new Set();
  for (let i = 0; i < clips.length; i++) for (let j = i + 1; j < clips.length; j++) {
    const a = clips[i], b = clips[j]; if (a.mediaId !== b.mediaId) continue;
    const ra = [a.in, a.in + sourceLength(a)], rb = [b.in, b.in + sourceLength(b)];
    const ov = Math.min(ra[1], rb[1]) - Math.max(ra[0], rb[0]);
    if (ov > 0.3 * Math.min(ra[1] - ra[0], rb[1] - rb[0])) { dup.add(a.id); dup.add(b.id); }
  }
  return dup;
}

export async function analyseShots({ clipIds } = {}) {
  const clips = (clipIds?.length ? clipIds.map((i) => store.clip(i)) : store.p.clips).filter((c) => c && c.type === 'video');
  if (!clips.length) throw new Error(L('Keine Videoclips in der Timeline', 'No video clips on the timeline'));
  const pm = progressModal(L('Messe Kamerabewegungen…', 'Measuring camera moves…')); const res = new Map();
  try { for (let i = 0; i < clips.length; i++) { pm.set(i / clips.length, `${i + 1}/${clips.length} · ${clips[i].name || ''}`); res.set(clips[i].id, await analyseClip(clips[i])); } } finally { pm.close(); }
  const dup = duplicates(store.p.clips.filter((c) => c.type === 'video'));
  store.edit(L('Shot-Analyse', 'Shot analysis'), (p) => { for (const c of p.clips) if (c.type === 'video') { const r = res.get(c.id); if (r) c.motion = { ...r, dup: dup.has(c.id) }; else if (c.motion) c.motion.dup = dup.has(c.id); } });
  const seq = alternationReport(); bus.emit('changed', 'motion');
  toast(L(`${clips.length} Shots analysiert · ${seq.repeats} Wiederholungen der Richtung · ${dup.size ? dup.size + ' doppelt verwendet' : 'keine doppelten Shots'}`, `${clips.length} shots analysed`), seq.repeats || dup.size ? undefined : 'ok', 7000);
  return { shots: [...res.entries()].map(([id, r]) => ({ id, ...r, dup: dup.has(id) })), ...seq };
}
export function alternationReport() {
  const v = store.p.clips.filter((c) => c.type === 'video' && c.motion).sort((a, b) => a.start - b.start); let repeats = 0;
  for (let i = 1; i < v.length; i++) { const a = v[i - 1].motion.dir, b = v[i].motion.dir; if (a === b && a !== 'static') repeats++; }
  return { order: v.map((c) => DIRS[c.motion.dir]).join(' '), repeats };
}

// re-order: the cut points (slots) stay, the shots move between them so directions alternate
export async function alternateShots({ clipIds } = {}) {
  let clips = (clipIds?.length ? clipIds.map((i) => store.clip(i)) : null);
  if (!clips) { const vt = store.p.tracks.find((t) => t.kind === 'video'); clips = store.p.clips.filter((c) => c.type === 'video' && c.trackId === vt.id); }
  clips = clips.filter((c) => c && c.type === 'video').sort((a, b) => a.start - b.start);
  if (clips.length < 3) throw new Error(L('Mindestens 3 Videoclips nötig', 'Need at least 3 video clips'));
  if (clips.some((c) => !c.motion)) await analyseShots({ clipIds: clips.map((c) => c.id) });
  clips = clips.map((c) => store.clip(c.id));
  const slots = clips.map((c) => ({ start: c.start, dur: c.dur, trackId: c.trackId }));
  const pool = [...clips]; const order = []; let prev = null;
  for (let k = 0; k < slots.length; k++) {
    let best = null, bs = -1e9;
    pool.forEach((x, idx) => {
      const d = x.motion?.dir || 'static'; let s = 0;
      if (prev) { if (d === OPP[prev]) s += 3; else if (d === prev && d !== 'static') s -= 6; else if (d !== prev) s += 1.2; }
      const avail = (store.media(x.mediaId)?.duration || 0) / (x.speed || 1); if (avail < slots[k].dur) s -= 4; // cannot fill the slot
      s -= idx * 0.08; // keep the original order where it does not matter
      if (s > bs) { bs = s; best = x; }
    });
    order.push(best); pool.splice(pool.indexOf(best), 1); prev = best.motion?.dir || 'static';
  }
  store.edit(L('Shots abwechselnd sortieren', 'Alternate shots'), (p) => {
    const oldIds = new Set(clips.flatMap((c) => [c.id, ...store.linked(c).map((l) => l.id)]));
    const linkedOf = new Map(clips.map((c) => [c.id, store.linked(c)]));
    // what sits on the cuts stays there; only effects made for one certain shot (fly-in, nosedive, portal) go, their landing Wipp becomes a normal one
    const cutTr = p.transitions.filter((t) => clips.some((c) => c.id === t.a || c.id === t.b)), edges = clips.map((c) => [c.tIn, c.tOut]), newId = new Map(), W = window.__wipp;
    p.transitions = p.transitions.filter((t) => !cutTr.includes(t));
    p.clips = p.clips.filter((c) => !oldIds.has(c.id));
    order.forEach((x, k) => {
      const s = slots[k]; const linkId = x.linkId ? uid('lnk') : null; const m = store.media(x.mediaId);
      let inn = x.in; const need = sourceLength({ ...x, dur: s.dur }); if (m?.duration && inn + need > m.duration) inn = Math.max(0, m.duration - need);
      const n = newClip({ ...deepClone(x), id: uid('clp'), start: s.start, dur: s.dur, trackId: s.trackId, in: inn, linkId, tIn: deepClone(edges[k][0]) || null, tOut: deepClone(edges[k][1]) || null });
      newId.set(clips[k].id, n.id); p.clips.push(n);
      for (const l of linkedOf.get(x.id) || []) p.clips.push(newClip({ ...deepClone(l), id: uid('clp'), start: s.start, dur: s.dur, in: inn, linkId }));
    });
    for (const t of cutTr) {
      const a = newId.get(t.a) || t.a, b = newId.get(t.b) || t.b;
      if (W?.isLanding(t.type)) { const B = p.clips.find((c) => c.id === b), v = W.isWipp(B?.tIn?.type) ? (B.tIn.type === 'wipp' ? 1 : 2) : 0; if (B) B.tIn = null; if (v) W.wippOnCut(p, a, b, v); } else p.transitions.push({ ...t, a, b });
    }
    dropBrokenTransitions?.(p);
  });
  const rep = alternationReport();
  toast(L(`Neu sortiert: ${rep.order}`, `Re-ordered: ${rep.order}`), 'ok', 7000);
  return rep;
}

async function shotsDialog() {
  let r; try { r = await analyseShots(); } catch (e) { toast(e.message, 'err'); return; }
  const v = store.p.clips.filter((c) => c.type === 'video' && c.motion).sort((a, b) => a.start - b.start);
  const row = el('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '6px', margin: '8px 0' } }, ...v.map((c, i) => {
    const rep = i > 0 && v[i - 1].motion.dir === c.motion.dir && c.motion.dir !== 'static';
    return el('div', { title: c.name, onclick: () => { store.setTime(c.start + 0.01); store.select([c.id]); }, style: { cursor: 'pointer', minWidth: '34px', textAlign: 'center', padding: '4px 6px', borderRadius: '6px', fontSize: '18px', background: c.motion.dup ? 'rgba(255,77,109,.35)' : rep ? 'rgba(255,181,71,.35)' : 'var(--bg0)' } }, DIRS[c.motion.dir], el('div', { class: 'muted', style: { fontSize: '9px' } }, String(i + 1)));
  }));
  const ok = await new Promise((res) => modal({ title: '🎥 ' + L('Shot-Analyse', 'Shot analysis'), width: 640, body: el('div', {},
    el('p', { class: 'muted', style: { marginTop: 0 } }, L('Kamerabewegung jedes Shots in Timeline-Reihenfolge. Orange = gleiche Richtung wie der Shot davor, Rot = Shot doppelt verwendet. Klick = Playhead hin.', 'Camera move of every shot in timeline order. Orange = same direction as before, red = used twice. Click = jump.')),
    row,
    el('div', { class: 'muted', style: { fontSize: '12px' } }, L(`${r.repeats} Wiederholungen der Richtung. „Abwechselnd sortieren“ tauscht die Shots, die Schnittpunkte (Beats) bleiben gleich.`, `${r.repeats} direction repeats. "Alternate" swaps shots, cut points stay.`))),
    buttons: [{ label: L('Schließen', 'Close'), value: false }, { label: L('Abwechselnd sortieren', 'Alternate directions'), cls: 'primary', value: true }], onClose: res }));
  if (ok) { try { await alternateShots(); } catch (e) { toast(e.message, 'err'); } }
}

registerCommands([
  { id: 'shotsDialog', name: { de: 'Shot-Analyse (Kamerabewegung)…', en: 'Shot analysis (camera move)…' }, cat: 'ai', key: 'Ctrl+Alt+M', run: () => shotsDialog() },
  { id: 'analyseShots', name: { de: 'Shots analysieren (API)', en: 'Analyse shots (API)' }, cat: 'ai', hidden: true, args: '{ clipIds? }', run: (a = {}) => analyseShots(a) },
  { id: 'alternateShots', name: { de: 'Shots abwechselnd sortieren (API)', en: 'Alternate shots (API)' }, cat: 'ai', hidden: true, args: '{ clipIds? }', run: (a = {}) => alternateShots(a) },
]);
