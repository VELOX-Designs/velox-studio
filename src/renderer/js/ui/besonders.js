// "Selbst gemacht" tools – UI + commands: cutouts (exact frame → RMBG → largest component → check on full colour),
// Fly-in, Sturzflug, Lichter an, Namens-Karte, Sprungschnitt-Block (+ Blaulicht-Schnitt). Render side: render/besonders.js.
import { store, clipEnd, sourceTime, splitAt, postEditHooks } from '../core/project.js';
import { el, uid, clamp, bus } from '../core/util.js';
import { L } from '../core/i18n.js';
import { registerCommands, run } from '../core/commands.js';
import { FFMPEG, cacheDir } from '../core/ffmpeg.js';
import { settings, setSetting, paths } from '../core/settings.js';
import { modal, toast, progressModal } from './dialogs.js';
import { Compositor } from '../render/compositor.js';
import { ExportProvider } from './exporter.js';
import { aiOnCanvas } from '../photo/photoai.js';
import { modelPath } from '../ai/neural.js';
import { invalidateCutImage } from '../render/cutimg.js';
import { flyFrom } from '../render/besonders.js';
import { defaultParams } from '../render/effects.js';
import { detectScenes } from '../ai/tools.js';
import { favList, toggleFav } from './favs.js';
import { viewer } from './viewer.js';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const fr = (t) => Math.round(t * store.fps) / store.fps;
const cutDir = () => { const d = path.join(paths.velox || paths.userData, 'KI-Ergebnisse', 'Freisteller'); fs.mkdirSync(d, { recursive: true }); return d; };

// ------------------------------------------------------------------ exact frame of ONE clip as the compositor draws it
// (transform, effects, proxies off) at k × project size, so the cutout lands pixel-exact where the clip shows it
export async function renderClipFrame(clip, lt, { k = null, dropFx = [] } = {}) {
  const P = JSON.parse(JSON.stringify(store.p)); const W = P.settings.width, H = P.settings.height;
  const c = P.clips.find((x) => x.id === clip.id); c.tIn = null; c.tOut = null; c.effects = (c.effects || []).filter((f) => !dropFx.includes(f.type));
  P.clips = [c]; P.transitions = [];
  const m = store.media(clip.mediaId);
  if (k == null) k = clamp((m?.width || W) / W, 1, 2);
  const w = Math.round(W * k / 2) * 2, h = Math.round(H * k / 2) * 2;
  const cv = document.createElement('canvas'); const comp = new Compositor(cv, { preserve: true }); comp.setSize(w, h);
  const prov = new ExportProvider(P, w, h); const t = c.start + lt;
  try { await prov.prepare(t); const tg = comp.renderFrame(P, t, prov, { toScreen: false }); const px = new Uint8Array(w * h * 4); comp.readPixels(tg, px);
    const out = document.createElement('canvas'); out.width = w; out.height = h; const g = out.getContext('2d'); const id = g.createImageData(w, h);
    for (let y = 0; y < h; y++) id.data.set(px.subarray((h - 1 - y) * w * 4, (h - y) * w * 4), y * w * 4);
    for (let i = 3; i < id.data.length; i += 4) id.data[i] = 255;
    g.putImageData(id, 0, 0); return { cv: out, k: w / W };
  } finally { prov.close?.(); comp.g.gl.getExtension('WEBGL_lose_context')?.loseContext(); }
}

// ------------------------------------------------------------------ mask helpers (binary, row-major)
function dilate(m, w, h, r) {
  if (r < 1) return m; const t = new Uint8Array(w * h), o = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) { let c = 0; const row = y * w; for (let x = 0; x < Math.min(w, r); x++) c += m[row + x];
    for (let x = 0; x < w; x++) { if (x + r < w) c += m[row + x + r]; if (x - r - 1 >= 0) c -= m[row + x - r - 1]; t[row + x] = c > 0 ? 1 : 0; } }
  for (let x = 0; x < w; x++) { let c = 0; for (let y = 0; y < Math.min(h, r); y++) c += t[y * w + x];
    for (let y = 0; y < h; y++) { if (y + r < h) c += t[(y + r) * w + x]; if (y - r - 1 >= 0) c -= t[(y - r - 1) * w + x]; o[y * w + x] = c > 0 ? 1 : 0; } }
  return o;
}
function largest(m, w, h) { // 8-connected largest component
  const lab = new Int32Array(w * h); const st = new Int32Array(w * h); let best = 0, bestN = 0, cur = 0;
  for (let i = 0; i < w * h; i++) { if (!m[i] || lab[i]) continue; cur++; let sp = 0, n = 0; st[sp++] = i; lab[i] = cur;
    while (sp) { const j = st[--sp]; n++; const x = j % w, y = (j / w) | 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const X = x + dx, Y = y + dy; if (X < 0 || Y < 0 || X >= w || Y >= h) continue; const q = Y * w + X; if (m[q] && !lab[q]) { lab[q] = cur; st[sp++] = q; } } }
    if (n > bestN) { bestN = n; best = cur; } }
  const o = new Uint8Array(w * h); if (best) for (let i = 0; i < w * h; i++) o[i] = lab[i] === best ? 1 : 0; return o;
}
function fillHoles(keep, w, h) { // background = 4-connected component of the inverse touching the border
  const bgm = new Uint8Array(w * h); const st = new Int32Array(w * h); let sp = 0;
  const push = (i) => { if (!keep[i] && !bgm[i]) { bgm[i] = 1; st[sp++] = i; } };
  for (let x = 0; x < w; x++) { push(x); push((h - 1) * w + x); } for (let y = 0; y < h; y++) { push(y * w); push(y * w + w - 1); }
  while (sp) { const j = st[--sp]; const x = j % w, y = (j / w) | 0; if (x > 0) push(j - 1); if (x < w - 1) push(j + 1); if (y > 0) push(j - w); if (y < h - 1) push(j + w); }
  const holes = new Uint8Array(w * h); for (let i = 0; i < w * h; i++) holes[i] = !keep[i] && !bgm[i] ? 1 : 0; return holes;
}
// RMBG raw matte → final alpha (cutout5.py / hobo cutout.py): (m−0.35)/0.3, remove boxes, add boxes (thin parts RMBG misses,
// like dive.py's wing polygons), keep the largest component (dilated 9 px at 4K), optionally fill holes
function finishAlpha(raw, w, h, { boxes = [], fill = false } = {}) {
  const m = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) m[i] = clamp((raw[i] / 255 - 0.35) / 0.3, 0, 1);
  for (const b of boxes) { const x0 = Math.round(b.x0 * w), x1 = Math.round(b.x1 * w), y0 = Math.round(b.y0 * h), y1 = Math.round(b.y1 * h);
    for (let y = Math.max(0, y0); y < Math.min(h, y1); y++) for (let x = Math.max(0, x0); x < Math.min(w, x1); x++) { const i = y * w + x; m[i] = b.add ? Math.max(m[i], clamp((raw[i] / 255 - 0.05) / 0.15, 0, 1)) : 0; } }
  const hard = new Uint8Array(w * h); for (let i = 0; i < w * h; i++) hard[i] = m[i] > 0.5 ? 1 : 0;
  let keep = largest(hard, w, h); let holes = null;
  if (fill) { holes = fillHoles(keep, w, h); for (let i = 0; i < w * h; i++) if (holes[i]) keep[i] = 1; }
  keep = dilate(keep, w, h, Math.max(1, Math.round(4 * w / 3840)));
  const a = new Uint8ClampedArray(w * h); let n = 0, sx = 0, sy = 0, x0 = w, y0 = h, x1 = 0, y1 = 0;
  for (let i = 0; i < w * h; i++) { const v = holes && holes[i] ? 1 : m[i] * keep[i]; a[i] = Math.round(v * 255);
    if (v > 0.5) { const x = i % w, y = (i / w) | 0; n++; sx += x; sy += y; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; } }
  return { a, n, center: n ? [sx / n, sy / n] : [w / 2, h / 2], bbox: n ? [x0, y0, x1, y1] : [0, 0, w, h], coverage: n / (w * h) };
}
async function rmbgRaw(cv) {
  const res = await aiOnCanvas(cv, 'bgremove', { matteKind: 'rmbg', models: { matte: modelPath('rmbg') } }, ['rmbg'], L('Freistellen (RMBG)…', 'Cutting out (RMBG)…'));
  if (!res) return null;
  const w = cv.width, h = cv.height; const t = document.createElement('canvas'); t.width = w; t.height = h; const g = t.getContext('2d');
  g.drawImage(res, 0, 0, w, h); const d = g.getImageData(0, 0, w, h).data; const raw = new Uint8Array(w * h); for (let i = 0; i < w * h; i++) raw[i] = d[i * 4 + 3];
  return raw;
}
function cutCanvas(frame, a) {
  const w = frame.width, h = frame.height; const out = document.createElement('canvas'); out.width = w; out.height = h; const g = out.getContext('2d');
  const id = frame.getContext('2d').getImageData(0, 0, w, h); for (let i = 0; i < w * h; i++) id.data[i * 4 + 3] = a[i]; g.putImageData(id, 0, 0); return out;
}
async function savePng(cv, tag) {
  const f = path.join(cutDir(), `${tag}_${Date.now().toString(36)}.png`);
  const buf = await new Promise((r) => cv.toBlob((b) => b.arrayBuffer().then((x) => r(Buffer.from(x))), 'image/png'));
  fs.writeFileSync(f, buf); invalidateCutImage(f); return f;
}
// check dialog: brightened frame next to the cutout on solid magenta (cutout5 sheet). Drag = remove area, Shift+drag = add area.
async function checkCutout(frame, raw, { title, fill = false, hint = '', extra = null } = {}) {
  const w = frame.width, h = frame.height; const boxes = [];
  const PW = 400, PH = Math.round((PW * h) / w);
  const mk = () => { const c = document.createElement('canvas'); c.width = PW; c.height = PH; c.style.cssText = 'width:100%;border-radius:6px;display:block'; return c; };
  const left = mk(), right = mk(); right.style.cursor = 'crosshair';
  const g0 = left.getContext('2d'); g0.filter = 'brightness(3)'; g0.drawImage(frame, 0, 0, PW, PH);
  let res = null; const info = el('div', { class: 'muted', style: { fontSize: '12px', margin: '6px 0' } });
  const draw = () => { res = finishAlpha(raw, w, h, { boxes, fill }); const g = right.getContext('2d'); g.fillStyle = '#ff00ff'; g.fillRect(0, 0, PW, PH); g.drawImage(cutCanvas(frame, res.a), 0, 0, PW, PH);
    for (const b of boxes) { g.strokeStyle = b.add ? '#00ff66' : '#ff3030'; g.lineWidth = 2; g.strokeRect(b.x0 * PW, b.y0 * PH, (b.x1 - b.x0) * PW, (b.y1 - b.y0) * PH); }
    info.textContent = L(`Abdeckung ${(res.coverage * 100).toFixed(1)} % · ${boxes.length} Korrektur-Bereiche`, `coverage ${(res.coverage * 100).toFixed(1)} %`); };
  right.addEventListener('mousedown', (e) => { e.preventDefault(); const r = right.getBoundingClientRect(); const sx = (e.clientX - r.left) / r.width, sy = (e.clientY - r.top) / r.height; const add = e.shiftKey;
    const up = (ev) => { window.removeEventListener('mouseup', up); const ex = (ev.clientX - r.left) / r.width, ey = (ev.clientY - r.top) / r.height;
      if (Math.abs(ex - sx) > 0.005 && Math.abs(ey - sy) > 0.005) { boxes.push({ x0: clamp(Math.min(sx, ex), 0, 1), x1: clamp(Math.max(sx, ex), 0, 1), y0: clamp(Math.min(sy, ey), 0, 1), y1: clamp(Math.max(sy, ey), 0, 1), add }); draw(); } };
    window.addEventListener('mouseup', up); });
  draw();
  const ok = await new Promise((r) => modal({ title, width: 880, onClose: r, body: el('div', {},
    el('p', { class: 'muted', style: { marginTop: 0 } }, L('Freisteller auf Vollfarbe prüfen (RMBG schneidet oft Schilder, Pfeiler, Zapfsäulen mit aus und versagt in sehr dunklen Bildern). Rechts ziehen = Bereich wegnehmen, Umschalt+ziehen = dünne Teile (Flügel, Antennen) dazunehmen.', 'Check the cutout on full colour. Drag = remove, Shift+drag = add thin parts.') + (hint ? ' ' + hint : '')),
    el('div', { style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' } }, left, right), info, extra || ''),
    buttons: [{ label: L('Abbrechen', 'Cancel'), value: false }, { label: L('Bereiche löschen', 'Clear areas'), value: 'clear' }, { label: L('Passt – übernehmen', 'Looks right – apply'), cls: 'primary', value: true }] }));
  if (ok === 'clear') { boxes.length = 0; return checkCutout(frame, raw, { title, fill, hint, extra }); }
  return ok ? { ...res, boxes } : null;
}
// full pipeline; opts.check=false skips the dialog (API)
export async function makeCutout(clip, lt, { tag = 'cut', fill = false, check = true, boxes = [], title, hint, extra, dropFx = [] } = {}) {
  const { cv: frame, k } = await renderClipFrame(clip, fr(lt), { dropFx });
  const raw = await rmbgRaw(frame); if (!raw) return null;
  const res = check ? await checkCutout(frame, raw, { title: title || L('Freisteller prüfen', 'Check cutout'), fill, hint, extra }) : finishAlpha(raw, frame.width, frame.height, { boxes, fill });
  if (!res) return null;
  if (res.n < 50) throw new Error(L('Nichts freigestellt – anderes Bild wählen oder Bereich dazunehmen', 'Nothing cut out'));
  const file = await savePng(cutCanvas(frame, res.a), tag);
  return { file, frame, alpha: res.a, k, bbox: res.bbox.map((v) => v / k), center: res.center.map((v) => v / k), coverage: res.coverage, boxes: res.boxes || boxes };
}

// ------------------------------------------------------------------ cut pairs
function pairAtPlayhead() {
  const P = store.p; const f = 1.5 / P.settings.fps;
  if (store.selTransition) { const tr = P.transitions.find((t) => t.id === store.selTransition); if (tr) return [store.clip(tr.a), store.clip(tr.b)]; }
  let best = null, bd = 2;
  for (const c of P.clips) { if (c.type !== 'video' && c.type !== 'image') continue; const nx = P.clips.find((o) => o.trackId === c.trackId && o.id !== c.id && (o.type === 'video' || o.type === 'image') && Math.abs(o.start - clipEnd(c)) < f); if (!nx) continue;
    const d = Math.abs(clipEnd(c) - store.time); if (d < bd) { bd = d; best = [c, nx]; } }
  if (!best) throw new Error(L('Playhead an einen Schnitt zwischen zwei Clips stellen', 'Put the playhead on a cut between two clips'));
  return best;
}
function putBeforeTransition(a, b, type, dur, params, post = 0) {
  let id;
  store.edit(L('Selbst gemacht: ', 'Custom: ') + type, (p) => {
    let tr = p.transitions.find((t) => t.a === a && t.b === b);
    if (tr?.overlap) { const aa = p.clips.find((c) => c.id === a), bb = p.clips.find((c) => c.id === b); const d = clipEnd(aa) - bb.start; for (const c of p.clips) if (c.trackId === bb.trackId && c.id !== aa.id && c.start >= bb.start - 1e-4) c.start += d; }
    if (!tr) { tr = { id: uid('tr'), a, b, type }; p.transitions.push(tr); }
    Object.assign(tr, { type, overlap: false, before: true, after: false, dur, post, params });
    id = tr.id;
  });
  store.selTransition = id; return id;
}
const beatMarks = () => store.p.markers.filter((m) => m.beat).map((m) => m.t).sort((x, y) => x - y);

// ------------------------------------------------------------------ FLY-IN
export async function createFlyin({ a, b, dir = 1, dur = 0.6, shutter = 540, samples = 24, check = true, boxes = [] } = {}) {
  const A = store.clip(a), B = store.clip(b); dur = Math.max(0.6, dur);
  if (A.dur < dur) throw new Error(L(`Clip A ist kürzer als der Flug (${dur.toFixed(2)} s)`, 'Clip A is shorter than the flight'));
  if (A.mediaId && B.mediaId && A.mediaId !== B.mediaId) toast(L('Hinweis: Der Hintergrund muss derselbe Ort sein wie die Landung (anderes Export-Video erkannt).', 'Note: the background must be the same place as the landing.'), 'warn', 6000);
  const cut = await makeCutout(B, 0, { tag: 'flyin', check, boxes, title: L('Fly-in: Fahrzeug aus dem Landebild', 'Fly-in: vehicle from the landing frame') });
  if (!cut) return null;
  return putBeforeTransition(a, b, 'flyin', dur, { cut: cut.file, bbox: cut.bbox, dir, shutter, samples, boxes: cut.boxes, src: { clip: b, lt: 0 } });
}
async function flyinDialog() {
  const [A, B] = pairAtPlayhead();
  const st = { dir: 1, dur: 0.6, shutter: 540 };
  const sel = el('select', {}, ...[[1, L('von rechts', 'from the right')], [0, L('von links', 'from the left')], [2, L('von oben', 'from the top')], [3, L('von unten', 'from below')]].map(([v, t]) => el('option', { value: v }, t)));
  sel.onchange = () => (st.dir = +sel.value);
  const durI = el('input', { type: 'number', min: 0.6, max: 3, step: 0.05, value: st.dur, style: { width: '80px' } }); durI.onchange = () => (st.dur = Math.max(0.6, +durI.value || 0.6));
  const blurI = el('input', { type: 'number', min: 0, max: 1080, step: 30, value: st.shutter, style: { width: '80px' } }); blurI.onchange = () => (st.shutter = +blurI.value);
  const extra = el('div', { class: 'form' }, el('label', {}, L('Richtung', 'Direction')), sel, el('label', {}, L('Flugdauer (min. 0,6 s)', 'Flight time (min 0.6 s)')), durI, el('label', {}, L('Bewegungsunschärfe (Verschluss °)', 'Motion blur (shutter °)')), blurI);
  let id; {
    const cut = await makeCutout(B, 0, { tag: 'flyin', title: '🚀 ' + L('Fly-in: Fahrzeug aus dem Landebild (erster Frame von Clip B)', 'Fly-in: vehicle from clip B'), hint: L('Hintergrund-Clip A muss derselbe Ort sein wie die Landung.', 'Clip A must show the same place as the landing.'), extra });
    if (!cut) return;
    if (A.dur < st.dur) throw new Error(L('Clip A ist kürzer als der Flug', 'Clip A is shorter than the flight'));
    id = putBeforeTransition(A.id, B.id, 'flyin', st.dur, { cut: cut.file, bbox: cut.bbox, dir: st.dir, shutter: st.shutter, samples: 24, boxes: cut.boxes, src: { clip: B.id, lt: 0 } });
  }
  toast(L('Fly-in gesetzt – landet genau auf dem ersten Frame von Clip B', 'Fly-in set'), 'ok');
  import('./trpreview.js').then((m) => m.playTransition(id));
}

// ------------------------------------------------------------------ STURZFLUG
// float Gaussian (3 box passes ≈ Gaussian σ) – keeps the precision of dive.py's normalized-convolution fill
function boxBlur(src, w, h, r) {
  const tmp = new Float32Array(w * h), out = new Float32Array(w * h); const n = 2 * r + 1;
  for (let y = 0; y < h; y++) { let acc = 0; const row = y * w; for (let x = -r; x <= r; x++) acc += src[row + clamp(x, 0, w - 1)];
    for (let x = 0; x < w; x++) { tmp[row + x] = acc / n; acc += src[row + Math.min(w - 1, x + r + 1)] - src[row + Math.max(0, x - r)]; } }
  for (let x = 0; x < w; x++) { let acc = 0; for (let y = -r; y <= r; y++) acc += tmp[clamp(y, 0, h - 1) * w + x];
    for (let y = 0; y < h; y++) { out[y * w + x] = acc / n; acc += tmp[Math.min(h - 1, y + r + 1) * w + x] - tmp[Math.max(0, y - r) * w + x]; } }
  return out;
}
function gblur(a, w, h, sigma) { const r = Math.max(1, Math.round(Math.sqrt((12 * sigma * sigma) / 3 + 1) / 2)); return boxBlur(boxBlur(boxBlur(a, w, h, r), w, h, r), w, h, r); }
function makePlate(frame, alpha) { // dive.py: remove the real object (smooth normalized-convolution fill), alpha = removal weight
  const W = frame.width, H = frame.height; const q = 4; const w = Math.round(W / q), h = Math.round(H / q), s = W / 1920; const N = w * h;
  // work at quarter resolution (all operations are large smooth blurs), upsample the fill; the live pixels stay full-res
  const sm = document.createElement('canvas'); sm.width = w; sm.height = h; const sg = sm.getContext('2d'); sg.drawImage(frame, 0, 0, w, h); const live = sg.getImageData(0, 0, w, h).data;
  const am = document.createElement('canvas'); am.width = W; am.height = H; const ag = am.getContext('2d'); const aid = ag.createImageData(W, H); for (let i = 0; i < W * H; i++) { aid.data[i * 4 + 3] = alpha[i] > 13 ? 255 : 0; } ag.putImageData(aid, 0, 0);
  const a2 = document.createElement('canvas'); a2.width = w; a2.height = h; const a2g = a2.getContext('2d'); a2g.drawImage(am, 0, 0, w, h); const ad = a2g.getImageData(0, 0, w, h).data;
  const hard = new Uint8Array(N); for (let i = 0; i < N; i++) hard[i] = ad[i * 4 + 3] > 0 ? 1 : 0;
  const R = (px) => Math.max(1, Math.round((px * s) / q));
  const inp = dilate(hard, w, h, R(15)); const ringD = dilate(inp, w, h, R(60));
  const cap = [0, 1, 2].map((ch) => { const v = []; for (let i = 0; i < N; i++) if (ringD[i] && !inp[i]) v.push(live[i * 4 + ch]); v.sort((x, y) => x - y); return v.length ? v[Math.floor(v.length * 0.75)] : 255; });
  const known = new Float32Array(N), inpF = new Float32Array(N); for (let i = 0; i < N; i++) { known[i] = inp[i] ? 0 : 1; inpF[i] = inp[i]; }
  const bk = gblur(known, w, h, (40 * s) / q), bm = gblur(inpF, w, h, (6 * s) / q);
  const remD = dilate(hard, w, h, R(30)); const remF = new Float32Array(N); for (let i = 0; i < N; i++) remF[i] = remD[i]; const br = gblur(remF, w, h, (12 * s) / q);
  const fill = [0, 1, 2].map((ch) => { const a = new Float32Array(N); for (let i = 0; i < N; i++) a[i] = Math.min(live[i * 4 + ch], cap[ch]) * known[i]; const b = gblur(a, w, h, (40 * s) / q); for (let i = 0; i < N; i++) b[i] = bk[i] > 1e-4 ? b[i] / bk[i] : cap[ch]; return b; });
  // full-res plate: rgb = live·(1−m) + fill·m, alpha = removal weight; fill and masks are smooth → upsampled from quarter res
  const up = (fn) => { const c = document.createElement('canvas'); c.width = w; c.height = h; const g = c.getContext('2d'); const id = g.createImageData(w, h); for (let i = 0; i < N; i++) fn(id.data, i); g.putImageData(id, 0, 0);
    const o = document.createElement('canvas'); o.width = W; o.height = H; const og = o.getContext('2d'); og.imageSmoothingQuality = 'high'; og.drawImage(c, 0, 0, W, H); return og.getImageData(0, 0, W, H).data; };
  const F = up((d, i) => { for (let ch = 0; ch < 3; ch++) d[i * 4 + ch] = fill[ch][i]; d[i * 4 + 3] = 255; });
  const MR = up((d, i) => { d[i * 4] = Math.round(clamp(bm[i], 0, 1) * 255); d[i * 4 + 1] = Math.round(clamp(br[i], 0, 1) * 255); d[i * 4 + 3] = 255; });
  const LV = frame.getContext('2d').getImageData(0, 0, W, H).data;
  const out = document.createElement('canvas'); out.width = W; out.height = H; const og = out.getContext('2d'); const od = og.createImageData(W, H);
  for (let i = 0; i < W * H; i++) { const m = MR[i * 4] / 255; for (let ch = 0; ch < 3; ch++) od.data[i * 4 + ch] = LV[i * 4 + ch] * (1 - m) + F[i * 4 + ch] * m; od.data[i * 4 + 3] = MR[i * 4 + 1]; }
  og.putImageData(od, 0, 0); return out;
}
export async function createDive({ a, b, dur = 1.5, angle = 72, dir = 0, flash = true, check = true, boxes = [] } = {}) {
  const A = store.clip(a); dur = Math.min(dur, A.dur - 1 / store.fps); const lt = fr(A.dur - dur); dur = A.dur - lt;
  const cut = await makeCutout(A, lt, { tag: 'dive', check, boxes, title: L('Sturzflug: Objekt aus dem Kipp-Frame', 'Nosedive: object from the tip frame') });
  if (!cut) return null;
  const pm = progressModal(L('Fülle den Hintergrund hinter dem Objekt…', 'Filling the background…'));
  let plate; try { await new Promise((r) => setTimeout(r, 30)); plate = await savePng(makePlate(cut.frame, cut.alpha), 'diveplate'); } finally { pm.close(); }
  return putBeforeTransition(a, b, 'dive', dur, { cut: cut.file, plate, center: cut.center, angle, dir, flash, bank: 1, boxes: cut.boxes, src: { clip: a, lt } }, flash ? 0.25 : 0);
}
async function diveDialog() {
  const [A, B] = pairAtPlayhead(); const cutT = clipEnd(A);
  const beats = beatMarks().filter((t) => t < cutT - 0.3 && t > A.start); // default: start 3 beats before the drop (Event V1/V2)
  const st = { dur: beats.length >= 3 ? +(cutT - beats[beats.length - 3]).toFixed(3) : 1.5, angle: 72, dir: 0, flash: true };
  st.dur = Math.min(st.dur, A.dur - 0.05);
  const dI = el('input', { type: 'number', min: 0.4, max: 6, step: 0.05, value: st.dur, style: { width: '80px' } }); dI.onchange = () => (st.dur = +dI.value || 1.5);
  const aI = el('input', { type: 'number', min: 10, max: 90, step: 1, value: 72, style: { width: '80px' } }); aI.onchange = () => (st.angle = +aI.value);
  const dS = el('select', {}, el('option', { value: 0 }, L('nach links unten', 'down-left')), el('option', { value: 1 }, L('nach rechts unten', 'down-right'))); dS.onchange = () => (st.dir = +dS.value);
  const fC = el('input', { type: 'checkbox', checked: true }); fC.onchange = () => (st.flash = fC.checked);
  const ok = await new Promise((r) => modal({ title: '✈ ' + L('Sturzflug in den Drop', 'Nosedive into the drop'), width: 460, onClose: r, body: el('div', {},
    el('p', { class: 'muted', style: { marginTop: 0 } }, L('Das Objekt wird aus dem Kipp-Frame (Start des Fensters) freigestellt, der echte Hintergrund dahinter wird aufgefüllt. Es kippt mit der Nase nach unten und stürzt immer schneller aus dem Bild, die Kamera neigt sich hinterher, Einschlag-Licht und Weiß auf dem Drop.', 'The object tips nose-down and dives out of frame.')),
    el('div', { class: 'form' }, el('label', {}, L('Länge vor dem Drop (s)', 'Length before the drop (s)')), dI, el('label', {}, L('Kipp-Winkel (°)', 'Tilt angle (°)')), aI, el('label', {}, L('Richtung', 'Direction')), dS, el('label', {}, L('Weißer Blitz', 'White flash')), fC)),
    buttons: [{ label: L('Abbrechen', 'Cancel'), value: false }, { label: L('Weiter: Freisteller', 'Next: cutout'), cls: 'primary', value: true }] }));
  if (!ok) return;
  const id = await createDive({ a: A.id, b: B.id, ...st });
  if (id) { toast(L('Sturzflug gesetzt', 'Nosedive set'), 'ok'); import('./trpreview.js').then((m) => m.playTransition(id)); }
}

// ------------------------------------------------------------------ LICHTER AN
function clipAtPlayhead(types = ['video', 'image']) {
  const s = store.selectedClips().find((c) => types.includes(c.type)); if (s) return s;
  const vt = store.p.tracks.filter((t) => t.kind === 'video').map((t) => t.id);
  const c = store.p.clips.filter((c) => types.includes(c.type) && store.time >= c.start && store.time < clipEnd(c)).sort((x, y) => vt.indexOf(x.trackId) - vt.indexOf(y.trackId))[0];
  if (!c) throw new Error(L('Clip auswählen oder Playhead auf einen Clip stellen', 'Select a clip or put the playhead on one'));
  return c;
}
export function addLightsOn({ clipId, at } = {}) {
  const c = clipId ? store.clip(clipId) : clipAtPlayhead();
  const t0 = at ?? store.time; const mk = store.p.markers.filter((m) => !m.feedback && m.t >= t0 - 1e-3 && m.t > c.start && m.t < clipEnd(c)).sort((x, y) => x.t - y.t)[0];
  const on = mk ? mk.t - c.start : clamp(t0 - c.start, 0, c.dur);
  let fxId;
  store.edit(L('Lichter gehen an', 'Lights switch on'), () => { const fx = { id: uid('fx'), type: 'lightson', enabled: true, params: { ...defaultParams('lightson'), on: +on.toFixed(4) }, data: { markerId: mk?.id || null } }; c.effects.push(fx); fxId = fx.id; });
  toast(mk ? L(`Lichter gehen auf Marker ${mk.name || ''} an (${mk.t.toFixed(2)} s) – Marker ziehen verschiebt den Zeitpunkt`, 'Lights switch on at the marker') : L('Lichter gehen am Playhead an', 'Lights switch on at the playhead'), 'ok', 5000);
  return { clipId: c.id, fxId, on };
}
// keep "on" glued to its marker when the marker or the clip moves
postEditHooks.push((p) => {
  for (const c of p.clips) for (const fx of c.effects || []) { if (fx.type !== 'lightson' || !fx.data?.markerId) continue;
    const mk = p.markers.find((m) => m.id === fx.data.markerId); if (!mk) { fx.data.markerId = null; continue; }
    const on = +(mk.t - c.start).toFixed(4); if (Math.abs((fx.params.on ?? 0) - on) > 1e-4) fx.params.on = on; }
});

// ------------------------------------------------------------------ NAMENS-KARTE
// name placement: behind the person, the inner edge of the name only touches the face (overlap 4 % of the width)
function placeName(bbox, W, H, size, name) {
  const [x0, , x1] = bbox; const cx = (x0 + x1) / 2; const nameW = size * 0.55 * Math.max(2, name.length);
  const right = cx < W / 2; const overlap = 0.04 * W;
  const x = right ? Math.min(W - nameW / 2 - 0.02 * W, x1 - overlap + nameW / 2) : Math.max(nameW / 2 + 0.02 * W, x0 + overlap - nameW / 2);
  return { x: Math.round(x), y: Math.round(0.278 * H) };
}
export async function createNameCard({ clipId, at, name = 'NAME', dur = null, check = true, boxes = [] } = {}) {
  const c0 = clipId ? store.clip(clipId) : clipAtPlayhead(['video']);
  const T = fr(at ?? store.time); if (T < c0.start - 1e-3 || T >= clipEnd(c0) - 1e-3) throw new Error(L('Playhead muss im Clip stehen', 'Playhead must be inside the clip'));
  const lt = T - c0.start; const src = sourceTime(c0, lt);
  const beats = beatMarks().filter((t) => t > T + 0.05);
  if (dur == null) dur = beats.length >= 4 ? beats[3] - T : 2.0; // a card lasted 4 beats in Hobo und Bobo
  dur = Math.min(dur, clipEnd(c0) - T);
  const cut = await makeCutout(c0, lt, { tag: 'namecard', fill: true, check, boxes, dropFx: ['namecard'], title: L('Namens-Karte: Person aus dem Standbild-Frame', 'Name card: person from the freeze frame') });
  if (!cut) return null;
  const S = store.p.settings; const size = Math.round(340 * S.height / 1080); const pos = placeName(cut.bbox, S.width, S.height, size, name);
  let cardId;
  store.edit(L('Namens-Karte', 'Name card'), (p) => {
    const ids = new Set([c0.id]);
    splitAt(p, T + dur, ids); const r = splitAt(p, T, ids)[0]; const card = r || p.clips.find((x) => x.id === c0.id);
    card.freeze = true; card.in = src; card.muted = true; card.speed = 1; card.ramp = null;
    card.effects = (card.effects || []).filter((f) => f.type !== 'namecard');
    card.effects.push({ id: uid('fx'), type: 'namecard', enabled: true, params: { ...defaultParams('namecard'), name: String(name).toUpperCase(), size, x: pos.x, y: pos.y }, data: { cut: cut.file, bbox: cut.bbox } });
    cardId = card.id;
  });
  return { clipId: cardId, file: cut.file };
}
async function nameCardDialog() {
  const c = clipAtPlayhead(['video']);
  const nm = el('input', { type: 'text', value: '', placeholder: 'NAME', style: { width: '100%' } });
  const beats = beatMarks().filter((t) => t > store.time + 0.05);
  const dI = el('input', { type: 'number', min: 0.2, max: 10, step: 0.05, value: (beats.length >= 4 ? beats[3] - store.time : 2).toFixed(2), style: { width: '80px' } });
  const ok = await new Promise((r) => modal({ title: '🪪 ' + L('Namens-Karte', 'Name card'), width: 440, onClose: r, body: el('div', {},
    el('p', { class: 'muted', style: { marginTop: 0 } }, L('Am Playhead friert das Bild ein (Schwarzweiß, dunkel, kurzes Aufblitzen). Die Person bleibt in Farbe mit weißem Rand vor ihrem riesigen Namen. Nur der Name – kein Zoom, nichts fliegt.', 'Freeze at the playhead, the person in colour in front of the name.')),
    el('div', { class: 'form' }, el('label', {}, 'Name'), nm, el('label', {}, L('Länge der Karte (s)', 'Card length (s)')), dI)),
    buttons: [{ label: L('Abbrechen', 'Cancel'), value: false }, { label: L('Weiter: Freisteller', 'Next: cutout'), cls: 'primary', value: true }] }));
  if (!ok) return;
  const res = await createNameCard({ clipId: c.id, name: nm.value.trim() || 'NAME', dur: +dI.value });
  if (res) { store.select([res.clipId]); toast(L('Namens-Karte erstellt – Name im Inspector verschieben, er darf das Gesicht nur am Rand berühren', 'Name card created'), 'ok', 6000); }
}

// ------------------------------------------------------------------ SPRUNGSCHNITT-BLOCK (+ Blaulicht)
const sceneCache = new Map();
async function cameraSegment(m, t) {
  let cuts = sceneCache.get(m.id);
  if (!cuts) { cuts = await detectScenes(m.path, 0, m.duration, 0.32).catch(() => []); sceneCache.set(m.id, cuts); }
  const b = [0, ...cuts.filter((x) => x > 0.05 && x < m.duration - 0.05), m.duration];
  for (let i = 0; i < b.length - 1; i++) if (t >= b[i] - 1e-3 && t < b[i + 1]) return [b[i], b[i + 1]];
  return [0, m.duration];
}
// blue light per frame (B > 200, R < 90, G < 150), on/off by the midpoint between the quiet and the bright frames
export function blueTrack(file, t0, len, fps) {
  const w = 160, h = 90;
  return new Promise((res) => {
    const p = spawn(FFMPEG, ['-hide_banner', '-v', 'error', '-ss', String(Math.max(0, t0)), '-t', String(len), '-i', file, '-an', '-vf', `fps=${fps},scale=${w}:${h}`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], { windowsHide: true });
    const ch = []; p.stdout.on('data', (d) => ch.push(d)); p.on('close', () => { const b = Buffer.concat(ch); const n = [];
      for (let i = 0; i + w * h * 3 <= b.length; i += w * h * 3) { let k = 0; for (let j = i; j < i + w * h * 3; j += 3) if (b[j + 2] > 200 && b[j] < 90 && b[j + 1] < 150) k++; n.push(k); }
      const s = [...n].sort((x, y) => x - y); const lo = s[Math.floor(s.length * 0.1)] || 0, hi = s[Math.floor(s.length * 0.9)] || 0;
      const thr = Math.max(6, lo + 0.25 * (hi - lo)); const valid = hi >= Math.max(8, lo * 2 + 4); // off frames sit near 0, dimmer "on" phases still clearly above
      res({ t0, fps, on: n.map((v) => valid && v >= thr), valid }); });
    p.on('error', () => res({ t0, fps, on: [], valid: false }));
  });
}
export async function jumpCutBlock({ clipId, pieces = 3, blueOnly = false, wipp = true, minGap = 0.3, maxGap = 1.2, edge = 0.5 } = {}) {
  const c = clipId ? store.clip(clipId) : clipAtPlayhead(['video']);
  if (c.type !== 'video') throw new Error(L('Sprungschnitt-Block braucht einen Videoclip', 'Needs a video clip'));
  if (c.ramp || c.reverse || c.freeze) throw new Error(L('Nicht bei Rampen, Rückwärts oder Standbild', 'Not with ramps, reverse or freeze'));
  pieces = clamp(Math.round(pieces), 2, 4); const sp = c.speed || 1; const m = store.media(c.mediaId);
  // cut points: the next beat markers inside the clip, else any markers, else even pieces
  const inside = (arr) => arr.filter((t) => t > c.start + 0.15 && t < clipEnd(c) - 0.15).sort((x, y) => x - y).slice(0, pieces - 1);
  let cuts = inside(beatMarks()); if (cuts.length < pieces - 1) cuts = inside(store.p.markers.map((x) => x.t));
  if (cuts.length < pieces - 1) cuts = Array.from({ length: pieces - 1 }, (_, i) => fr(c.start + (c.dur * (i + 1)) / pieces));
  const bounds = [c.start, ...cuts, clipEnd(c)]; const durs = bounds.slice(1).map((t, i) => (t - bounds[i]) * sp);
  // usable source: the camera segment around the clip, minus 0.5 s at both edges (the Rockstar Editor stutters there)
  const [sa, sb] = await cameraSegment(m, c.in);
  const lo = Math.max(sa, 0) + edge, hi = Math.min(sb, m.duration) - edge - 0.005;
  const D = durs.reduce((x, y) => x + y, 0);
  const gap = Math.min(maxGap, (hi - lo - D) / (pieces - 1));
  if (!(gap >= minGap)) throw new Error(L(`Zu wenig Material für sichtbare Sprünge: ${(hi - lo).toFixed(2)} s nutzbar, gebraucht ${(D + minGap * (pieces - 1)).toFixed(2)} s – weniger Teile oder kürzeren Clip`, 'Not enough source for visible jumps'));
  let x = lo + (hi - lo - D - gap * (pieces - 1)) / 2; const starts = [];
  for (const d of durs) { starts.push(x); x += d + gap; }
  let blue = null;
  if (blueOnly) { // each piece starts on a frame with the blue lights ON (Crime V6 drop block)
    const fps = m.fps || 60; blue = await blueTrack(m.path, lo, hi - lo + 0.1, fps);
    if (!blue.valid) toast(L('Kein klares Blaulicht-Blinken gefunden – normale Sprünge', 'No clear blue-light flashing found'), 'warn', 5000);
    else { // earliest / latest feasible light-on start per piece, then the one nearest the evenly spread target
      const on = []; blue.on.forEach((v, i) => { const t = blue.t0 + i / blue.fps; if (v && t >= lo - 1e-6 && t <= hi + 1e-6) on.push(t); });
      const n = starts.length, E = [], Lt = [];
      for (let j = 0; j < n; j++) { const b = j ? E[j - 1] + durs[j - 1] + minGap : lo; E[j] = on.find((t) => t >= b - 1e-6); }
      for (let j = n - 1; j >= 0; j--) { const b = (j === n - 1 ? hi : Lt[j + 1] - minGap) - durs[j]; Lt[j] = [...on].reverse().find((t) => t <= b + 1e-6); }
      if (E.every((x, j) => x != null && Lt[j] != null && x <= Lt[j] + 1e-6)) {
        let prev = -Infinity;
        for (let j = 0; j < n; j++) { const a = Math.max(E[j], prev), b = Lt[j]; const cand = on.filter((t) => t >= a - 1e-6 && t <= b + 1e-6);
          starts[j] = cand.reduce((x, y) => (Math.abs(y - starts[j]) < Math.abs(x - starts[j]) ? y : x), cand[0]); prev = starts[j] + durs[j] + minGap; }
      } else toast(L('Nicht jeder Teil passt auf Blaulicht an – weniger Teile versuchen', 'Not every piece fits a light-on frame'), 'warn', 5000);
    }
  }
  const linked = store.linked(c).filter((l) => l.type === 'audio').map((l) => l.id);
  let ids = [];
  store.edit(L('Sprungschnitt-Block', 'Jump-cut block'), (p) => {
    const set = new Set([c.id, ...linked]); const all = [[c.id, ...linked]];
    for (const t of cuts.slice().reverse()) { const r = splitAt(p, t, set); r.forEach((x) => set.add(x.id)); }
    const vids = p.clips.filter((x) => set.has(x.id) && x.type === 'video').sort((u, v) => u.start - v.start);
    const auds = p.clips.filter((x) => set.has(x.id) && x.type === 'audio').sort((u, v) => u.start - v.start);
    vids.forEach((v, j) => { v.in = +starts[j].toFixed(5); }); auds.forEach((a) => { const j = vids.findIndex((v) => Math.abs(v.start - a.start) < 1e-4); if (j >= 0) a.in = +starts[j].toFixed(5); });
    ids = vids.map((v) => v.id);
    p.transitions = p.transitions.filter((t) => !(ids.includes(t.a) && ids.includes(t.b))); // hard cuts inside the block
    if (wipp && window.__wipp) { const prev = p.clips.find((o) => o.trackId === vids[0].trackId && o.id !== vids[0].id && Math.abs(clipEnd(o) - vids[0].start) < 1.5 / p.settings.fps && (o.type === 'video' || o.type === 'image'));
      if (prev && prev.mediaId !== vids[0].mediaId || prev && Math.abs((prev.in + prev.dur * (prev.speed || 1)) - vids[0].in) > 0.25) window.__wipp.makeWippV(p, prev, vids[0]); } // Wipp only on the scene change
  });
  store.select(ids);
  return { clips: ids, cuts, starts: starts.map((s) => +s.toFixed(3)), gap: +gap.toFixed(3), segment: [sa, sb], blue: blue ? blue.valid : null };
}

// ------------------------------------------------------------------ inspector extras
viewer.fxExtras ||= {};
viewer.fxExtras.lightson = (c, fx) => el('div', { class: 'row', style: { flexWrap: 'wrap' } },
  el('button', { class: 'btn small', onclick: () => store.edit('Lichter', () => { fx.params.on = +clamp(store.time - c.start, 0, c.dur).toFixed(4); fx.data = { ...(fx.data || {}), markerId: null }; }) }, '⏱ ' + L('Zeitpunkt = Playhead', 'Moment = playhead')),
  el('button', { class: 'btn small', onclick: () => { const mk = store.p.markers.filter((m) => !m.feedback && m.t > c.start && m.t < clipEnd(c)).sort((a, b) => Math.abs(a.t - store.time) - Math.abs(b.t - store.time))[0]; if (!mk) return toast(L('Kein Marker im Clip (M setzt einen)', 'No marker in the clip'), 'err'); store.edit('Lichter', () => { fx.data = { ...(fx.data || {}), markerId: mk.id }; fx.params.on = +(mk.t - c.start).toFixed(4); }); } }, '📍 ' + L('An nächsten Marker koppeln', 'Glue to nearest marker')),
  el('div', { class: 'muted', style: { fontSize: '11px', width: '100%' } }, fx.data?.markerId ? L('Gekoppelt: Marker in der Timeline ziehen verschiebt den Zeitpunkt.', 'Glued: drag the marker to move the moment.') : L('Tipp: Shot mit vielen eigenen Lichtern und ruhiger Kamera; vorher im Edit nicht beleuchtet zeigen.', 'Tip: shot with many own lights and a calm camera.')));
viewer.fxExtras.namecard = (c, fx) => el('div', { class: 'row', style: { flexWrap: 'wrap' } },
  el('button', { class: 'btn small', onclick: async () => { try { const cut = await makeCutout(c, 0, { tag: 'namecard', fill: true, dropFx: ['namecard'], title: L('Freisteller neu', 'Redo cutout') }); if (cut) store.edit('Namens-Karte', () => { fx.data = { ...(fx.data || {}), cut: cut.file, bbox: cut.bbox }; }); } catch (e) { toast(e.message, 'err'); } } }, '✂ ' + L('Freisteller neu / prüfen', 'Redo / check cutout')),
  el('div', { class: 'muted', style: { fontSize: '11px', width: '100%' } }, L('Der Name darf das Gesicht nur am Rand berühren – X/Y verschieben.', 'The name may only touch the face at its edge.')));
// transition panels (inspector calls TRANSITIONS[type].inspector when present)
export function besondersTrPanel(tr) {
  const P = tr.params || {};
  const redo = async (fn) => { try { await fn(); } catch (e) { toast(e.message, 'err'); } };
  if (tr.type === 'flyin') return el('div', {},
    el('div', { class: 'muted', style: { fontSize: '12px', margin: '4px 0' } }, '⚠ ' + L('Hintergrund muss derselbe Ort sein wie die Landung', 'The background must be the same place as the landing')),
    el('div', { class: 'row', style: { flexWrap: 'wrap' } },
      ...[[1, '→'], [0, '←'], [2, '↓'], [3, '↑']].map(([d, t]) => el('button', { class: 'btn small' + ((P.dir ?? 1) === d ? ' primary' : ''), title: L(['von links', 'von rechts', 'von oben', 'von unten'][d], ''), onclick: () => store.edit('Fly-in', () => { tr.params.dir = d; }) }, t)),
      el('button', { class: 'btn small', onclick: () => redo(async () => { const [A, B] = [store.clip(tr.a), store.clip(tr.b)]; const cut = await makeCutout(B, 0, { tag: 'flyin', title: L('Fly-in: Freisteller prüfen', 'Fly-in: check cutout') }); if (cut) store.edit('Fly-in', () => { tr.params.cut = cut.file; tr.params.bbox = cut.bbox; tr.params.boxes = cut.boxes; }); void A; }) }, '✂ ' + L('Freisteller prüfen / neu', 'Check / redo cutout'))),
    numRow(L('Flugdauer (s, min. 0,6)', 'Flight (s, min 0.6)'), tr.dur, 0.6, 3, 0.05, (v) => store.edit('Fly-in', () => { tr.dur = Math.max(0.6, v); })),
    numRow(L('Bewegungsunschärfe (°)', 'Motion blur (°)'), P.shutter ?? 540, 0, 1080, 30, (v) => store.edit('Fly-in', () => { tr.params.shutter = v; })));
  if (tr.type === 'dive') return el('div', {},
    numRow(L('Länge vor dem Drop (s)', 'Length (s)'), tr.dur, 0.4, 6, 0.05, (v) => redo(() => { const A = store.clip(tr.a); return createDive({ a: tr.a, b: tr.b, dur: Math.min(v, A.dur - 0.05), angle: P.angle, dir: P.dir, flash: P.flash, check: false, boxes: P.boxes || [] }); })),
    numRow(L('Kipp-Winkel (°)', 'Tilt (°)'), P.angle ?? 72, 10, 90, 1, (v) => store.edit('Sturzflug', () => { tr.params.angle = v; })),
    el('div', { class: 'row' }, el('button', { class: 'btn small' + (P.dir ? '' : ' primary'), onclick: () => store.edit('Sturzflug', () => { tr.params.dir = 0; }) }, '↙ ' + L('links', 'left')), el('button', { class: 'btn small' + (P.dir ? ' primary' : ''), onclick: () => store.edit('Sturzflug', () => { tr.params.dir = 1; }) }, '↘ ' + L('rechts', 'right')),
      el('label', { class: 'row', style: { gap: '4px', margin: 0, alignItems: 'center' } }, el('input', { type: 'checkbox', checked: P.flash !== false, onchange: (e) => store.edit('Sturzflug', () => { tr.params.flash = e.target.checked; tr.post = e.target.checked ? 0.25 : 0; }) }), L('Weißer Blitz', 'White flash'))),
    el('button', { class: 'btn small', onclick: () => redo(() => createDive({ a: tr.a, b: tr.b, dur: tr.dur, angle: P.angle, dir: P.dir, flash: P.flash, boxes: P.boxes || [] })) }, '✂ ' + L('Freisteller prüfen / neu', 'Check / redo cutout')));
  return null;
}
function numRow(label, v, min, max, step, on) {
  const i = el('input', { type: 'number', min, max, step, value: +(+v).toFixed(3), style: { width: '80px' } }); i.onchange = () => on(+i.value);
  return el('div', { class: 'prop' }, el('label', {}, label), i);
}

// ------------------------------------------------------------------ favourites (append once; the user may remove them later)
function addFavsOnce() {
  if (settings.besondersFavs1) return;
  for (const [kind, id] of [['tr', 'flyin'], ['tr', 'dive'], ['fx', 'lightson'], ['fx', 'namecard']]) if (!favList(kind).includes(id)) toggleFav(kind, id, true);
  setSetting('besondersFavs1', true);
}
setTimeout(addFavsOnce, 500);

registerCommands([
  { id: 'flyinDialog', name: { de: 'Fly-in an diesen Schnitt…', en: 'Fly-in at this cut…' }, cat: 'fx', run: () => flyinDialog().catch((e) => toast(e.message, 'err')) },
  { id: 'diveDialog', name: { de: 'Sturzflug in den Drop…', en: 'Nosedive into the drop…' }, cat: 'fx', run: () => diveDialog().catch((e) => toast(e.message, 'err')) },
  { id: 'lightsOn', name: { de: 'Lichter gehen an (auf Marker/Beat)', en: 'Lights switch on (on marker/beat)' }, cat: 'fx', args: '{ clipId?, at? }', run: (o = {}) => addLightsOn(o) },
  { id: 'nameCardDialog', name: { de: 'Namens-Karte am Playhead…', en: 'Name card at playhead…' }, cat: 'fx', run: () => nameCardDialog().catch((e) => toast(e.message, 'err')) },
  { id: 'jumpCutBlock', name: { de: 'Sprungschnitt-Block', en: 'Jump-cut block' }, cat: 'edit', key: 'Ctrl+J', args: '{ clipId?, pieces: 2|3|4, blueOnly? }', run: async (o = {}) => { try { const r = await jumpCutBlock({ pieces: 3, ...o }); toast(L(`Sprungschnitt-Block: ${r.clips.length} Teile, Sprung ${r.gap.toFixed(2)} s`, `Jump-cut block: ${r.clips.length} pieces`), 'ok'); return r; } catch (e) { toast(e.message, 'err', 6000); if (o.api) throw e; return { error: e.message }; } } },
  { id: 'createFlyin', name: { de: 'Fly-in (API)', en: 'Fly-in (API)' }, cat: 'fx', hidden: true, args: '{ a, b, dir?, dur?, check?, boxes? }', run: (o) => createFlyin({ check: false, ...o }) },
  { id: 'createDive', name: { de: 'Sturzflug (API)', en: 'Nosedive (API)' }, cat: 'fx', hidden: true, args: '{ a, b, dur?, angle?, dir?, flash?, check?, boxes? }', run: (o) => createDive({ check: false, ...o }) },
  { id: 'createNameCard', name: { de: 'Namens-Karte (API)', en: 'Name card (API)' }, cat: 'fx', hidden: true, args: '{ clipId?, at?, name, dur?, check? }', run: (o) => createNameCard({ check: false, ...o }) },
]);
window.__besTr = besondersTrPanel;
