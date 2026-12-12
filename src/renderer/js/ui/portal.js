// Fenster-Portal UI: mark the glass on a still of clip A, track it (affine Lucas-Kanade on the car body around the
// window, drift-free against frame 0), set glow / flight times (snapping to beat markers), apply as a transition
// before the cut and give clip B the landing framing. Corrections: drag the outline at any moment of the window.
import { store, clipEnd, sourceTime, newClip } from '../core/project.js';
import { el, uid, clamp, fileUrl } from '../core/util.js';
import { L } from '../core/i18n.js';
import { registerCommands } from '../core/commands.js';
import { run as ff, FFMPEG, cacheDir } from '../core/ffmpeg.js';
import { modal, toast, progressModal } from './dialogs.js';
import { portalGeometry, landingTransform, trackAt } from '../render/portal.js';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const TW = 480; // tracking resolution (width)
function grayFrames(file, start, len, fps, w, h) {
  return new Promise((res, rej) => {
    const p = spawn(FFMPEG, ['-hide_banner', '-v', 'error', '-ss', String(Math.max(0, start)), '-t', String(len), '-i', file, '-an', '-vf', `fps=${fps},scale=${w}:${h},format=gray`, '-f', 'rawvideo', 'pipe:1'], { windowsHide: true });
    const ch = []; p.stdout.on('data', (d) => ch.push(d)); p.on('error', rej);
    p.on('close', () => { const b = Buffer.concat(ch); const out = []; for (let i = 0; i + w * h <= b.length; i += w * h) out.push(Float32Array.from(b.subarray(i, i + w * h))); res(out); });
  });
}
const down2 = (f, w, h) => { const W2 = w >> 1, H2 = h >> 1, o = new Float32Array(W2 * H2); for (let y = 0; y < H2; y++) for (let x = 0; x < W2; x++) { const i = 2 * y * w + 2 * x; o[y * W2 + x] = (f[i] + f[i + 1] + f[i + w] + f[i + w + 1]) / 4; } return o; };
const samp = (f, w, h, x, y) => { if (x < 0 || y < 0 || x >= w - 1 || y >= h - 1) return NaN; const x0 = x | 0, y0 = y | 0, fx = x - x0, fy = y - y0, i = y0 * w + x0; return (f[i] * (1 - fx) + f[i + 1] * fx) * (1 - fy) + (f[i + w] * (1 - fx) + f[i + w + 1] * fx) * fy; };
function solve6(A, b) { const n = 6, M = A.map((r, i) => [...r, b[i]]); for (let c = 0; c < n; c++) { let p = c; for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r; [M[c], M[p]] = [M[p], M[c]]; const d = M[c][c] || 1e-12; for (let r = 0; r < n; r++) if (r !== c) { const k = M[r][c] / d; for (let k2 = c; k2 <= n; k2++) M[r][k2] -= k * M[c][k2]; } } return M.map((r, i) => r[n] / (r[i] || 1e-12)); }
// inverse-compositional affine LK: template T (frame 0) on masked pixels; p = [a-1, b, c, d, e-1, f] row-major (x' = a x + b y + c)
function lkLevel(T, I, w, h, pts, p0, iters = 30) {
  const g = []; for (const [x, y] of pts) { const gx = (samp(T, w, h, x + 1, y) - samp(T, w, h, x - 1, y)) / 2, gy = (samp(T, w, h, x, y + 1) - samp(T, w, h, x, y - 1)) / 2; g.push([gx * x, gx * y, gx, gy * x, gy * y, gy]); }
  const H = Array.from({ length: 6 }, () => new Array(6).fill(0)); for (const s of g) for (let i = 0; i < 6; i++) for (let j = 0; j < 6; j++) H[i][j] += s[i] * s[j];
  const tv = pts.map(([x, y]) => samp(T, w, h, x, y)); const tm = tv.reduce((a, b) => a + b, 0) / tv.length;
  let p = [...p0];
  for (let it = 0; it < iters; it++) {
    const ev = []; let im = 0, n = 0;
    for (const [x, y] of pts) { const v = samp(I, w, h, (1 + p[0]) * x + p[1] * y + p[2], p[3] * x + (1 + p[4]) * y + p[5]); ev.push(v); if (!isNaN(v)) { im += v; n++; } }
    im /= Math.max(1, n); const b = new Array(6).fill(0);
    ev.forEach((v, k) => { if (isNaN(v)) return; const e = (v - im) - (tv[k] - tm); for (let i = 0; i < 6; i++) b[i] += g[k][i] * e; });
    const dp = solve6(H, b);
    // compose W(p) ∘ W(dp)^-1
    const A = [[1 + p[0], p[1], p[2]], [p[3], 1 + p[4], p[5]], [0, 0, 1]], D = [[1 + dp[0], dp[1], dp[2]], [dp[3], 1 + dp[4], dp[5]], [0, 0, 1]];
    const det = D[0][0] * D[1][1] - D[0][1] * D[1][0]; const Di = [[D[1][1] / det, -D[0][1] / det, 0], [-D[1][0] / det, D[0][0] / det, 0], [0, 0, 1]]; Di[0][2] = -(Di[0][0] * D[0][2] + Di[0][1] * D[1][2]); Di[1][2] = -(Di[1][0] * D[0][2] + Di[1][1] * D[1][2]);
    const R = [0, 1].map((r) => [0, 1, 2].map((c) => A[r][0] * Di[0][c] + A[r][1] * Di[1][c] + A[r][2] * Di[2][c]));
    p = [R[0][0] - 1, R[0][1], R[0][2], R[1][0], R[1][1] - 1, R[1][2]];
    if (Math.abs(dp[2]) + Math.abs(dp[5]) < 0.002 && Math.abs(dp[0]) + Math.abs(dp[4]) < 1e-5) break;
  }
  return p;
}
export async function trackGlass(a, poly, w0lt, dur, onProgress) {
  const m = store.media(a.mediaId); const P = store.p.settings; const W = P.width, H = P.height;
  const th = Math.round((TW * H) / W / 2) * 2; const k = W / TW; const fps = Math.min(30, P.fps || 30);
  const file = m.proxyPath && fs.existsSync(m.proxyPath) ? m.proxyPath : m.path;
  const frames = await grayFrames(file, sourceTime(a, w0lt), dur + 1 / fps, fps, TW, th);
  if (frames.length < 2) throw new Error(L('Clip konnte nicht gelesen werden', 'Could not read the clip'));
  // mask: box around the glass (×1.6) minus the glass itself (+3 px) – the car body carries the motion
  const xs = poly.map((p) => p[0] / k), ys = poly.map((p) => p[1] / k); const bx0 = Math.min(...xs), bx1 = Math.max(...xs), by0 = Math.min(...ys), by1 = Math.max(...ys);
  const mx = (bx1 - bx0) * 0.6, my = (by1 - by0) * 0.6; const pl = poly.map(([x, y]) => [x / k, y / k]);
  const inPoly = (x, y) => { let c = false; for (let i = 0, j = pl.length - 1; i < pl.length; j = i++) { const [xi, yi] = pl[i], [xj, yj] = pl[j]; if (((yi > y) !== (yj > y)) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c; } return c; };
  const ptsFor = (s) => { const o = []; for (let y = Math.max(2, (by0 - my) / s); y < Math.min(th / s - 2, (by1 + my) / s); y += 1) for (let x = Math.max(2, (bx0 - mx) / s); x < Math.min(TW / s - 2, (bx1 + mx) / s); x += 1) { const X = x * s, Y = y * s; if (!inPoly(X, Y) && !inPoly(X + 3, Y) && !inPoly(X - 3, Y) && !inPoly(X, Y + 3) && !inPoly(X, Y - 3)) o.push([x, y]); } return o; };
  const P1 = ptsFor(2), P0 = ptsFor(1);
  const T0 = frames[0], T1 = down2(T0, TW, th);
  const mats = [[1, 0, 0, 0, 1, 0]]; let p = [0, 0, 0, 0, 0, 0];
  for (let i = 1; i < frames.length; i++) {
    const I1 = down2(frames[i], TW, th);
    let q = [p[0], p[1], p[2] / 2, p[3], p[4], p[5] / 2];
    q = lkLevel(T1, I1, TW >> 1, th >> 1, P1, q, 25);
    p = lkLevel(T0, frames[i], TW, th, P0, [q[0], q[1], q[2] * 2, q[3], q[4], q[5] * 2], 20);
    mats.push([1 + p[0], p[1], p[2] * k, p[3], 1 + p[4], p[5] * k]); // tracking px → project px (translation scaled)
    onProgress?.(i / (frames.length - 1));
  }
  // light smoothing (3-tap) against jitter
  const sm = mats.map((M, i) => M.map((v, j) => (i === 0 || i === mats.length - 1 ? v : (mats[i - 1][j] + v * 2 + mats[i + 1][j]) / 4)));
  return { fps, mats: sm };
}

function still(file, t, out) { return ff(['-ss', Math.max(0, t).toFixed(3), '-i', file, '-frames:v', '1', '-vf', 'scale=1280:-2', '-q:v', '3', out]); }
function findPair() {
  const P = store.p; const f = 1.5 / P.settings.fps;
  if (store.selTransition) { const tr = P.transitions.find((t) => t.id === store.selTransition); if (tr) return [store.clip(tr.a), store.clip(tr.b), tr]; }
  let best = null, bd = 2; for (const c of P.clips) { if (c.type !== 'video') continue; const nx = P.clips.find((o) => o.trackId === c.trackId && o.id !== c.id && o.type === 'video' && Math.abs(o.start - clipEnd(c)) < f); if (!nx) continue; const d = Math.abs(clipEnd(c) - store.time); if (d < bd) { bd = d; best = [c, nx, P.transitions.find((t) => t.a === c.id && t.b === nx.id) || null]; } }
  return best;
}
const beatTimes = () => store.p.markers.filter((m) => m.beat || m.section).map((m) => m.t).sort((a, b) => a - b);
const snapBeat = (t) => { const b = beatTimes(); let best = t, bd = 0.25; for (const x of b) if (Math.abs(x - t) < bd) { bd = Math.abs(x - t); best = x; } return best; };

export async function createPortal({ a, b, poly, dur = 2, glow = 0, push = 0.5, ease = 1.6, mode = 'in', sub = 16, hp = 0.5, lp = 0.08, shade = 0.38, night = 0.3, fadeIn = 0.25, onProgress } = {}) {
  const A = store.clip(a), B = store.clip(b); const S = store.p.settings;
  dur = Math.min(dur, A.dur - 1 / S.fps); const w0lt = A.dur - dur;
  const track = await trackGlass(A, poly, w0lt, dur, onProgress);
  const geo = portalGeometry(poly, S.width, S.height);
  const land = landingTransform(geo, S.width, S.height);
  let id;
  store.edit(L('Fenster-Portal', 'Window portal'), (p) => {
    let tr = p.transitions.find((t) => t.a === a && t.b === b);
    if (tr?.overlap) { const bb = p.clips.find((c) => c.id === b), aa = p.clips.find((c) => c.id === a); const d = clipEnd(aa) - bb.start; for (const c of p.clips) if (c.trackId === bb.trackId && c.id !== aa.id && c.start >= bb.start - 1e-4) c.start += d; }
    if (!tr) { tr = { id: uid('tr'), a, b, type: 'portal' }; p.transitions.push(tr); }
    Object.assign(tr, { type: 'portal', overlap: false, before: true, after: false, dur, params: { poly, geo, track, glow, push, ease, mode, sub, hp, lp, shade, night, fadeIn, corr: [] } });
    const bb = p.clips.find((c) => c.id === b); Object.assign(bb.transform, land); // landing framing: B continues exactly where the flight ends
    id = tr.id;
  });
  store.selTransition = id;
  return id;
}

async function portalDialog() {
  const pair = findPair(); if (!pair) { toast(L('Playhead an einen Schnitt zwischen zwei Videoclips stellen', 'Put the playhead on a cut between two video clips'), 'err'); return; }
  const [A, B] = pair; const S = store.p.settings; const fps = S.fps;
  const st = { dur: Math.min(2, A.dur - 0.2), glow: 0, push: 0.5, ease: 1.6, mode: 'in', sub: 16, hp: 0.5, shade: 0.38, night: 0.3, snap: beatTimes().length > 0 };
  const m = store.media(A.mediaId); const file = m.proxyPath && fs.existsSync(m.proxyPath) ? m.proxyPath : m.path;
  const img = el('img', { style: { width: '100%', display: 'block', borderRadius: '8px', userSelect: 'none' }, draggable: 'false' });
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); svg.setAttribute('viewBox', `0 0 ${S.width} ${S.height}`); Object.assign(svg.style, { position: 'absolute', inset: 0, width: '100%', height: '100%', pointerEvents: 'none' });
  const stage = el('div', { style: { position: 'relative', cursor: 'crosshair' } }, img, svg);
  const poly = [];
  const loadStill = async () => { const out = path.join(cacheDir('tmp'), `portal_${uid('s')}.jpg`); await still(file, sourceTime(A, A.dur - st.dur), out); img.src = fileUrl(out); };
  const drawPoly = () => { svg.innerHTML = ''; if (!poly.length) return; const pl = document.createElementNS(svg.namespaceURI, 'polygon'); pl.setAttribute('points', poly.map((p) => p.join(',')).join(' ')); pl.setAttribute('fill', 'rgba(30,200,212,.25)'); pl.setAttribute('stroke', '#1ec8d4'); pl.setAttribute('stroke-width', String(S.width / 640)); svg.appendChild(pl); for (const [x, y] of poly) { const c = document.createElementNS(svg.namespaceURI, 'circle'); c.setAttribute('cx', x); c.setAttribute('cy', y); c.setAttribute('r', S.width / 300); c.setAttribute('fill', '#fff'); svg.appendChild(c); } };
  stage.addEventListener('mousedown', (e) => { const r = img.getBoundingClientRect(); if (e.button === 2) { poly.pop(); } else poly.push([((e.clientX - r.left) / r.width) * S.width, ((e.clientY - r.top) / r.height) * S.height]); drawPoly(); });
  stage.addEventListener('contextmenu', (e) => e.preventDefault());
  const cutT = clipEnd(A);
  const info = el('div', { class: 'muted', style: { fontSize: '12px', margin: '6px 0' } });
  const upd = () => { const t0 = cutT - st.dur; info.textContent = L(`Fenster ab ${t0.toFixed(2)} s · Aufleuchten ${(t0 + st.glow * st.dur).toFixed(2)} s · Flug ${(t0 + st.push * st.dur).toFixed(2)}–${cutT.toFixed(2)} s`, `Window from ${t0.toFixed(2)} s`) + (st.snap ? L(' · rastet auf Beats', ' · snaps to beats') : ''); };
  const range = (key, min, max, step, fmt, onCh) => { const v = el('span', { class: 'muted', style: { minWidth: '56px', textAlign: 'right' } }, fmt(st[key])); const r = el('input', { type: 'range', min, max, step, value: st[key], style: { flex: 1 } }); r.oninput = () => { st[key] = +r.value; v.textContent = fmt(st[key]); upd(); }; r.onchange = () => onCh?.(); return el('div', { class: 'row', style: { margin: 0, gap: '8px', alignItems: 'center' } }, r, v); };
  await loadStill(); upd();
  const ok = await new Promise((res) => modal({ title: '🪟 ' + L('Fenster-Portal', 'Window portal'), width: 820, body: el('div', {},
    el('p', { class: 'muted', style: { marginTop: 0 } }, L('Klicke die Ecken der Scheibe im Standbild an (Rechtsklick = letzten Punkt löschen). VELOX verfolgt die Scheibe, lässt Clip B darin aufleuchten und fliegt hinein – die Landung ist genau der erste Frame von Clip B.', 'Click the corners of the glass (right-click = undo point). VELOX tracks it, lights up clip B inside and flies in.')),
    stage, info,
    el('div', { class: 'form' },
      el('label', {}, L('Länge vor dem Schnitt', 'Length before the cut')), range('dur', 0.5, Math.max(0.6, A.dur - 0.1), 0.05, (v) => v.toFixed(2) + ' s', loadStill),
      el('label', {}, L('Aufleuchten bei', 'Glow at')), range('glow', 0, 0.9, 0.01, (v) => Math.round(v * 100) + ' %'),
      el('label', {}, L('Flug ab', 'Flight from')), range('push', 0.05, 0.95, 0.01, (v) => Math.round(v * 100) + ' %'),
      el('label', {}, 'Ease'), (() => { const s = el('select', {}, el('option', { value: 'in' }, L('Beschleunigen (ease-in)', 'Speed up (ease-in)')), el('option', { value: 'inout' }, L('Beschleunigen + abbremsen (in-out)', 'Ease in-out'))); s.onchange = () => (st.mode = s.value); return s; })(),
      el('label', {}, L('Ease-Stärke', 'Ease power')), range('ease', 1, 3, 0.05, (v) => v.toFixed(2)),
      el('label', {}, L('Bewegungsunschärfe', 'Motion blur')), range('sub', 1, 24, 1, (v) => v + ' Sub-Frames'),
      el('label', {}, L('Glas-Details', 'Glass detail')), range('hp', 0, 1.5, 0.05, (v) => v.toFixed(2)),
      el('label', {}, L('Abdunkeln am Rand', 'Edge shade')), range('shade', 0, 0.8, 0.01, (v) => v.toFixed(2)),
      el('label', {}, L('Leuchten', 'Glow gain')), range('night', 0, 1, 0.01, (v) => v.toFixed(2)),
      el('label', {}, L('Auf Beats', 'Snap to beats')), el('label', { class: 'row', style: { gap: '6px', alignItems: 'center', margin: 0 } }, (() => { const cb = el('input', { type: 'checkbox', checked: st.snap, disabled: !beatTimes().length }); cb.onchange = () => { st.snap = cb.checked; upd(); }; return cb; })(), beatTimes().length ? L('Aufleuchten und Flugstart auf Beat-Marker', 'glow & flight start on beat markers') : L('keine Beat-Marker (Beat-Cutter)', 'no beat markers')))),
    buttons: [{ label: L('Abbrechen', 'Cancel'), value: false }, { label: L('Portal erstellen', 'Create portal'), cls: 'primary', value: true }], onClose: res }));
  if (!ok) return;
  if (poly.length < 3) { toast(L('Mindestens 3 Punkte auf die Scheibe setzen', 'Set at least 3 points'), 'err'); return; }
  let glow = st.glow, push = st.push; const t0 = cutT - st.dur;
  if (st.snap) { glow = clamp((snapBeat(t0 + glow * st.dur) - t0) / st.dur, 0, 0.95); push = clamp((snapBeat(t0 + push * st.dur) - t0) / st.dur, 0.02, 0.98); }
  const pm = progressModal(L('Verfolge die Scheibe…', 'Tracking the glass…'));
  try { await createPortal({ a: A.id, b: B.id, poly: poly.map(([x, y]) => [+x.toFixed(1), +y.toFixed(1)]), dur: st.dur, glow, push, ease: st.ease, mode: st.mode, sub: st.sub, hp: st.hp, shade: st.shade, night: st.night, onProgress: (p) => pm.set(p) }); }
  catch (e) { toast(e.message, 'err', 7000); return; } finally { pm.close(); }
  toast(L('Fenster-Portal erstellt – Clip B landet passend. Korrektur: Übergang auswählen → „Tracking korrigieren“', 'Window portal created'), 'ok', 7000);
  import('./trpreview.js').then((m2) => m2.playTransition(store.selTransition));
}

// correction: show the tracked outline at a moment of the window; dragging it stores a correction keyframe
async function portalCorrect() {
  const tr = store.p.transitions.find((t) => t.id === store.selTransition && t.type === 'portal'); if (!tr) { toast(L('Portal-Übergang auswählen', 'Select a portal transition'), 'err'); return; }
  const A = store.clip(tr.a); const S = store.p.settings; const m = store.media(A.mediaId); const file = m.proxyPath && fs.existsSync(m.proxyPath) ? m.proxyPath : m.path;
  const P = tr.params; let t = P.push * tr.dur * 0.5;
  const img = el('img', { style: { width: '100%', display: 'block', borderRadius: '8px', userSelect: 'none' }, draggable: 'false' });
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); svg.setAttribute('viewBox', `0 0 ${S.width} ${S.height}`); Object.assign(svg.style, { position: 'absolute', inset: 0, width: '100%', height: '100%', cursor: 'move' });
  const stage = el('div', { style: { position: 'relative' } }, img, svg);
  const corr = (P.corr || []).map((c) => ({ ...c }));
  const draw = () => { const M = trackAt({ ...P, corr }, t); const pts = P.poly.map(([x, y]) => [M[0] * x + M[1] * y + M[2], M[3] * x + M[4] * y + M[5]]); svg.innerHTML = `<polygon points="${pts.map((p) => p.join(',')).join(' ')}" fill="rgba(255,212,0,.18)" stroke="#ffd400" stroke-width="${S.width / 640}"/>`; };
  const load = async () => { const out = path.join(cacheDir('tmp'), `pcor_${uid('s')}.jpg`); await still(file, sourceTime(A, A.dur - tr.dur + t), out); img.src = fileUrl(out); draw(); };
  svg.addEventListener('mousedown', (e) => { e.preventDefault(); const r = svg.getBoundingClientRect(); const sx = e.clientX, sy = e.clientY; let c = corr.find((x) => Math.abs(x.t - t) < 0.5 / S.fps); if (!c) { const M = trackAt({ ...P, corr }, t), M0 = trackAt({ ...P, corr: [] }, t); c = { t, dx: M[2] - M0[2], dy: M[5] - M0[5] }; corr.push(c); } const ox = c.dx, oy = c.dy;
    const mv = (ev) => { c.dx = ox + ((ev.clientX - sx) / r.width) * S.width; c.dy = oy + ((ev.clientY - sy) / r.height) * S.height; draw(); };
    const up = () => { window.removeEventListener('mousemove', mv); window.removeEventListener('mouseup', up); }; window.addEventListener('mousemove', mv); window.addEventListener('mouseup', up); });
  const slider = el('input', { type: 'range', min: 0, max: tr.dur, step: 1 / S.fps, value: t, style: { width: '100%' } }); slider.onchange = () => { t = +slider.value; load(); };
  await load();
  const ok = await new Promise((res) => modal({ title: '🪟 ' + L('Tracking korrigieren', 'Correct tracking'), width: 820, body: el('div', {}, el('p', { class: 'muted', style: { marginTop: 0 } }, L('Zeitpunkt wählen, dann die gelbe Scheibe an die richtige Stelle ziehen – das wird ein Korrektur-Keyframe (dazwischen weich interpoliert).', 'Pick a moment, drag the outline – that becomes a correction keyframe.')), stage, slider),
    buttons: [{ label: L('Abbrechen', 'Cancel'), value: false }, { label: L('Korrekturen löschen', 'Clear corrections'), value: 'clear' }, { label: L('Übernehmen', 'Apply'), cls: 'primary', value: true }], onClose: res }));
  if (!ok) return;
  store.edit(L('Portal-Korrektur', 'Portal correction'), () => { tr.params.corr = ok === 'clear' ? [] : corr; });
}

registerCommands([
  { id: 'portalDialog', name: { de: 'Fenster-Portal an diesen Schnitt…', en: 'Window portal at this cut…' }, cat: 'fx', key: 'Ctrl+Alt+P', run: () => portalDialog() },
  { id: 'portalCorrect', name: { de: 'Portal: Tracking korrigieren…', en: 'Portal: correct tracking…' }, cat: 'fx', run: () => portalCorrect() },
  { id: 'createPortal', name: { de: 'Fenster-Portal (API)', en: 'Window portal (API)' }, cat: 'fx', hidden: true, args: '{ a, b, poly: [[x,y]…] project px on the first window frame, dur?, glow?, push?, ease?, mode?, sub?, hp?, shade?, night? }', run: (o) => createPortal(o) },
]);
