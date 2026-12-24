// VELOX neural worker – runs as a separate Node process (Electron with ELECTRON_RUN_AS_NODE=1).
// Tasks: upscale / detail (Real-ESRGAN), face (YOLOface + GFPGAN), bgremove (RMBG/MODNet).
// Usage: worker.js <json-config>. Prints "PROGRESS <0..1> <text>" lines, "DONE <file>" or "ERROR <msg>".
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const cfg = JSON.parse(process.argv[2]);
const FF = cfg.ffmpeg || 'ffmpeg';
const log = (...a) => process.stdout.write(a.join(' ') + '\n');

let ort;
// Node 24 ships Float16Array, but the native ORT binding only accepts Uint16Array for float16 tensors
try { delete globalThis.Float16Array; } catch {}
try { ort = require(cfg.ortPath || 'onnxruntime-node'); } catch (e) { log('ERROR', 'onnxruntime-node fehlt: ' + e.message); process.exit(1); }

async function session(file) {
  for (const eps of [['dml'], ['cpu']]) {
    try { const s = await ort.InferenceSession.create(file, { executionProviders: eps, graphOptimizationLevel: 'all' }); s.__ep = eps[0]; return s; } catch (e) { if (eps[0] === 'cpu') throw e; }
  }
}

// ------------------------------------------------------------------ ffmpeg IO
function reader(file, start, dur, w, h, fps, extraVf = '') {
  const args = ['-hide_banner', '-v', 'error'];
  if (start) args.push('-ss', String(start));
  if (/\.webm$/i.test(file)) args.push('-c:v', 'libvpx-vp9');
  if (dur && extraVf.includes('reverse')) args.push('-t', String(dur)); // reverse needs a bounded INPUT (else it buffers to EOF)
  args.push('-i', file);
  if (dur && !extraVf.includes('reverse')) args.push('-t', String(dur));
  args.push('-an', '-vf', `fps=${fps},scale=${w || 'iw'}:${h || 'ih'}${cfg.toRgb || ':flags=bicubic'}${extraVf}`, '-pix_fmt', 'rgba', '-f', 'rawvideo', 'pipe:1');
  const p = spawn(FF, args, { windowsHide: true });
  const fsz = w * h * 4; let bufs = [], len = 0, waiters = [], ended = false;
  p.stdout.on('data', (d) => { bufs.push(d); len += d.length; if (len > fsz * 4) p.stdout.pause(); waiters.splice(0).forEach((f) => f()); });
  p.stdout.on('end', () => { ended = true; waiters.splice(0).forEach((f) => f()); });
  return {
    async next() {
      while (len < fsz) { if (ended) return null; p.stdout.resume(); await new Promise((r) => waiters.push(r)); }
      const all = Buffer.concat(bufs, len); const f = Buffer.from(all.subarray(0, fsz)); bufs = [all.subarray(fsz)]; len -= fsz; if (len < fsz * 2) p.stdout.resume(); return f;
    },
    kill() { try { p.kill(); } catch {} },
  };
}
function writer(out, w, h, fps, { alpha = false, audioFrom = null, start = 0, dur = 0, crf = 16 } = {}) {
  const args = ['-hide_banner', '-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${w}x${h}`, '-r', String(fps), '-i', 'pipe:0'];
  if (audioFrom && !alpha) { if (start) args.push('-ss', String(start)); args.push('-i', audioFrom); if (dur) args.push('-t', String(dur)); args.push('-map', '0:v', '-map', '1:a?', '-c:a', 'aac', '-b:a', '256k', '-shortest'); }
  if (cfg.fromRgb) args.push('-vf', cfg.fromRgb[alpha ? 1 : 0]); // exact BT.709 numbers, labelled as such
  if (alpha) args.push('-c:v', 'libvpx-vp9', '-pix_fmt', 'yuva420p', '-auto-alt-ref', '0', '-b:v', '0', '-crf', '24', '-row-mt', '1', '-deadline', 'good', '-cpu-used', '4');
  else args.push('-c:v', 'libx264', '-preset', 'fast', '-crf', String(crf), '-pix_fmt', 'yuv420p');
  args.push(out);
  const p = spawn(FF, args, { windowsHide: true });
  let err = ''; p.stderr.on('data', (d) => (err += d));
  const done = new Promise((res, rej) => p.on('close', (c) => (c === 0 ? res() : rej(new Error(err.slice(-800))))));
  return { async write(buf) { if (!p.stdin.write(buf)) await new Promise((r) => p.stdin.once('drain', r)); }, async end() { p.stdin.end(); await done; } };
}

// ------------------------------------------------------------------ helpers
function toCHW(rgba, w, h, norm = (v) => v / 255) {
  const out = new Float32Array(3 * w * h); const n = w * h;
  for (let i = 0; i < n; i++) { out[i] = norm(rgba[i * 4]); out[n + i] = norm(rgba[i * 4 + 1]); out[2 * n + i] = norm(rgba[i * 4 + 2]); }
  return out;
}
function resizeRGBA(src, sw, sh, dw, dh) { // bilinear
  const out = Buffer.alloc(dw * dh * 4);
  for (let y = 0; y < dh; y++) { const fy = ((y + 0.5) * sh) / dh - 0.5; const y0 = Math.max(0, Math.floor(fy)), y1 = Math.min(sh - 1, y0 + 1), wy = Math.min(1, Math.max(0, fy - y0));
    for (let x = 0; x < dw; x++) { const fx = ((x + 0.5) * sw) / dw - 0.5; const x0 = Math.max(0, Math.floor(fx)), x1 = Math.min(sw - 1, x0 + 1), wx = Math.min(1, Math.max(0, fx - x0));
      for (let c = 0; c < 4; c++) { const a = src[(y0 * sw + x0) * 4 + c] * (1 - wx) + src[(y0 * sw + x1) * 4 + c] * wx, b = src[(y1 * sw + x0) * 4 + c] * (1 - wx) + src[(y1 * sw + x1) * 4 + c] * wx; out[(y * dw + x) * 4 + c] = a * (1 - wy) + b * wy; } } }
  return out;
}
function probeSize(file) {
  return new Promise((res) => { const p = spawn(path.join(path.dirname(FF), 'ffprobe' + (FF.endsWith('.exe') ? '.exe' : '')).replace(/^ffprobe$/, 'ffprobe'), ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height,r_frame_rate,nb_frames:format=duration', '-of', 'json', file], { windowsHide: true }); let s = ''; p.stdout.on('data', (d) => (s += d)); p.on('close', () => { try { const j = JSON.parse(s); const st = j.streams[0]; const [a, b] = st.r_frame_rate.split('/').map(Number); res({ w: st.width, h: st.height, fps: b ? a / b : a, dur: +j.format.duration }); } catch { res(null); } }); });
}

// ------------------------------------------------------------------ Real-ESRGAN (tiled)
async function esrgan(sess, rgba, w, h, scale, tile = 256, pad = 12) {
  const ow = w * scale, oh = h * scale; const out = Buffer.alloc(ow * oh * 4);
  const inName = sess.inputNames[0], outName = sess.outputNames[0];
  for (let ty = 0; ty < h; ty += tile) for (let tx = 0; tx < w; tx += tile) {
    const x0 = Math.max(0, tx - pad), y0 = Math.max(0, ty - pad), x1 = Math.min(w, tx + tile + pad), y1 = Math.min(h, ty + tile + pad);
    const tw = x1 - x0, th = y1 - y0; const n = tw * th; const inp = new Float32Array(3 * n);
    for (let y = 0; y < th; y++) for (let x = 0; x < tw; x++) { const s = ((y0 + y) * w + x0 + x) * 4, d = y * tw + x; inp[d] = rgba[s] / 255; inp[n + d] = rgba[s + 1] / 255; inp[2 * n + d] = rgba[s + 2] / 255; }
    const r = await sess.run({ [inName]: new ort.Tensor('float32', inp, [1, 3, th, tw]) });
    const o = r[outName].data; const OW = tw * scale, ON = OW * th * scale;
    const cx0 = (tx - x0) * scale, cy0 = (ty - y0) * scale, cw = Math.min(tile, w - tx) * scale, ch = Math.min(tile, h - ty) * scale;
    for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) { const si = (cy0 + y) * OW + cx0 + x; const di = ((ty * scale + y) * ow + tx * scale + x) * 4; out[di] = clamp255(o[si] * 255); out[di + 1] = clamp255(o[ON + si] * 255); out[di + 2] = clamp255(o[2 * ON + si] * 255); out[di + 3] = 255; }
  }
  return out;
}
const clamp255 = (v) => (v < 0 ? 0 : v > 255 ? 255 : v);
// pull mean/contrast of each channel of `img` towards `ref` (keeps the original colour look after generative passes)
function colorMatch(img, ref, k = 0.75) {
  const st = (b) => { const m = [0, 0, 0], q = [0, 0, 0]; const n = b.length / 4; for (let i = 0; i < b.length; i += 4) for (let c = 0; c < 3; c++) { m[c] += b[i + c]; q[c] += b[i + c] * b[i + c]; } return m.map((v, c) => [v / n, Math.sqrt(Math.max(1, q[c] / n - (v / n) ** 2))]); };
  const a = st(img), r = st(ref);
  for (let i = 0; i < img.length; i += 4) for (let c = 0; c < 3; c++) { const v = (img[i + c] - a[c][0]) * (r[c][1] / a[c][1]) + r[c][0]; img[i + c] = clamp255(img[i + c] + (v - img[i + c]) * k); }
}

// ------------------------------------------------------------------ face restore (YOLOface + GFPGAN, 5-point alignment)
const FFHQ = [[0.37691676, 0.46864664], [0.62285697, 0.46912813], [0.50123859, 0.61331904], [0.39308822, 0.725411], [0.61150205, 0.72490465]];
async function detectFaces(det, rgba, w, h, conf = 0.5) {
  const S = 640; const k = Math.min(S / w, S / h); const rw = Math.round(w * k), rh = Math.round(h * k);
  const small = resizeRGBA(rgba, w, h, rw, rh); const padded = Buffer.alloc(S * S * 4); for (let y = 0; y < rh; y++) small.copy(padded, y * S * 4, y * rw * 4, (y + 1) * rw * 4);
  const r = await det.run({ [det.inputNames[0]]: new ort.Tensor('float32', toCHW(padded, S, S, (v) => (v - 127.5) / 128), [1, 3, S, S]) });
  const o = r[det.outputNames[0]].data; const N = 8400; const faces = [];
  for (let i = 0; i < N; i++) { const sc = o[4 * N + i]; if (sc < conf) continue; const cx = o[i], cy = o[N + i], bw = o[2 * N + i], bh = o[3 * N + i]; const kps = []; for (let j = 0; j < 5; j++) kps.push([o[(5 + j * 3) * N + i] / k, o[(6 + j * 3) * N + i] / k]); faces.push({ score: sc, box: [(cx - bw / 2) / k, (cy - bh / 2) / k, (cx + bw / 2) / k, (cy + bh / 2) / k], kps }); }
  faces.sort((a, b) => b.score - a.score); const keep = [];
  for (const f of faces) if (!keep.some((g) => iou(f.box, g.box) > 0.4)) keep.push(f);
  return keep;
}
const iou = (a, b) => { const x0 = Math.max(a[0], b[0]), y0 = Math.max(a[1], b[1]), x1 = Math.min(a[2], b[2]), y1 = Math.min(a[3], b[3]); const i = Math.max(0, x1 - x0) * Math.max(0, y1 - y0); return i / ((a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - i); };
function similarity(src, dst) { // least squares similarity transform src->dst: [a,-b,tx; b,a,ty]
  let sx = 0, sy = 0, dx = 0, dy = 0; const n = src.length;
  for (let i = 0; i < n; i++) { sx += src[i][0]; sy += src[i][1]; dx += dst[i][0]; dy += dst[i][1]; }
  sx /= n; sy /= n; dx /= n; dy /= n; let num1 = 0, num2 = 0, den = 0;
  for (let i = 0; i < n; i++) { const x = src[i][0] - sx, y = src[i][1] - sy, u = dst[i][0] - dx, v = dst[i][1] - dy; num1 += x * u + y * v; num2 += x * v - y * u; den += x * x + y * y; }
  const a = num1 / den, b = num2 / den; return [a, -b, dx - (a * sx - b * sy), b, a, dy - (b * sx + a * sy)];
}
function sample(rgba, w, h, x, y, out, oi) { x = Math.max(0, Math.min(w - 1.001, x)); y = Math.max(0, Math.min(h - 1.001, y)); const x0 = x | 0, y0 = y | 0, fx = x - x0, fy = y - y0; for (let c = 0; c < 3; c++) { const i = (y0 * w + x0) * 4 + c; out[oi + c] = (rgba[i] * (1 - fx) + rgba[i + 4] * fx) * (1 - fy) + (rgba[i + w * 4] * (1 - fx) + rgba[i + w * 4 + 4] * fx) * fy; } }
async function restoreFaces(det, gfp, rgba, w, h, strength) {
  const faces = await detectFaces(det, rgba, w, h);
  const S = 512;
  for (const f of faces) {
    const M = similarity(f.kps, FFHQ.map(([x, y]) => [x * S, y * S])); // image -> crop
    const det2 = M[0] * M[4] - M[1] * M[3]; const inv = [M[4] / det2, -M[1] / det2, 0, -M[3] / det2, M[0] / det2, 0];
    inv[2] = -(inv[0] * M[2] + inv[1] * M[5]); inv[5] = -(inv[3] * M[2] + inv[4] * M[5]);
    const crop = new Float32Array(S * S * 3);
    for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) sample(rgba, w, h, inv[0] * x + inv[1] * y + inv[2], inv[3] * x + inv[4] * y + inv[5], crop, (y * S + x) * 3);
    const n = S * S; const inp = new Float32Array(3 * n); for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++) inp[c * n + i] = (crop[i * 3 + c] / 255 - 0.5) / 0.5;
    const r = await gfp.run({ [gfp.inputNames[0]]: new ort.Tensor('float32', inp, [1, 3, S, S]) });
    const o = r[gfp.outputNames[0]].data;
    // paste back with feathered mask
    const bx0 = Math.max(0, Math.floor(f.box[0] - (f.box[2] - f.box[0]) * 0.3)), by0 = Math.max(0, Math.floor(f.box[1] - (f.box[3] - f.box[1]) * 0.3));
    const bx1 = Math.min(w, Math.ceil(f.box[2] + (f.box[2] - f.box[0]) * 0.3)), by1 = Math.min(h, Math.ceil(f.box[3] + (f.box[3] - f.box[1]) * 0.3));
    for (let y = by0; y < by1; y++) for (let x = bx0; x < bx1; x++) {
      const u = M[0] * x + M[1] * y + M[2], v = M[3] * x + M[4] * y + M[5];
      if (u < 1 || v < 1 || u > S - 2 || v > S - 2) continue;
      const mx = Math.min(u, S - u) / (S * 0.12), my = Math.min(v, S - v) / (S * 0.12); const m = Math.min(1, mx, my) * strength;
      const ui = Math.round(u), vi = Math.round(v), si = vi * S + ui, di = (y * w + x) * 4;
      for (let c = 0; c < 3; c++) { const val = clamp255((o[c * n + si] * 0.5 + 0.5) * 255); rgba[di + c] = rgba[di + c] * (1 - m) + val * m; }
    }
  }
  return faces.length;
}

// ------------------------------------------------------------------ background removal
async function matte(sess, rgba, w, h, kind) {
  const S = kind === 'modnet' ? 512 : 1024;
  const small = resizeRGBA(rgba, w, h, S, S);
  const norm = kind === 'modnet' ? (v) => (v / 255 - 0.5) / 0.5 : (v) => v / 255 - 0.5;
  const r = await sess.run({ [sess.inputNames[0]]: new ort.Tensor('float32', toCHW(small, S, S, norm), [1, 3, S, S]) });
  const m = r[sess.outputNames[0]].data; let mn = Infinity, mx = -Infinity; for (const v of m) { if (v < mn) mn = v; if (v > mx) mx = v; }
  const rng = mx - mn || 1;
  // upsample matte bilinear into alpha
  for (let y = 0; y < h; y++) { const fy = ((y + 0.5) * S) / h - 0.5; const y0 = Math.max(0, Math.floor(fy)), y1 = Math.min(S - 1, y0 + 1), wy = Math.min(1, Math.max(0, fy - y0));
    for (let x = 0; x < w; x++) { const fx = ((x + 0.5) * S) / w - 0.5; const x0 = Math.max(0, Math.floor(fx)), x1 = Math.min(S - 1, x0 + 1), wx = Math.min(1, Math.max(0, fx - x0));
      const a = (m[y0 * S + x0] * (1 - wx) + m[y0 * S + x1] * wx) * (1 - wy) + (m[y1 * S + x0] * (1 - wx) + m[y1 * S + x1] * wx) * wy;
      rgba[(y * w + x) * 4 + 3] = clamp255(((a - mn) / rng) * 255); } }
}

// ------------------------------------------------------------------ main
// ------------------------------------------------------------------ song stems (HT-Demucs: drums, bass, other, vocals)
async function decodeStereo44(file, start, dur) {
  return new Promise((res, rej) => {
    const args = ['-hide_banner', '-v', 'error']; if (start) args.push('-ss', String(start)); args.push('-i', file); if (dur) args.push('-t', String(dur));
    args.push('-vn', '-ac', '2', '-ar', '44100', '-f', 'f32le', 'pipe:1');
    const p = spawn(FF, args, { windowsHide: true }); const ch = []; p.stdout.on('data', (d) => ch.push(d)); p.on('error', rej);
    p.on('close', () => { const b = Buffer.concat(ch); res(new Float32Array(b.buffer, b.byteOffset, Math.floor(b.length / 4))); });
  });
}
function writeWav(file, L, R) {
  const n = L.length, b = Buffer.alloc(44 + n * 8);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 8, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(3, 20); b.writeUInt16LE(2, 22);
  b.writeUInt32LE(44100, 24); b.writeUInt32LE(44100 * 8, 28); b.writeUInt16LE(8, 32); b.writeUInt16LE(32, 34); b.write('data', 36); b.writeUInt32LE(n * 8, 40);
  for (let i = 0; i < n; i++) { b.writeFloatLE(L[i], 44 + i * 8); b.writeFloatLE(R[i], 48 + i * 8); }
  fs.writeFileSync(file, b);
}
async function runStems() {
  // DirectML with full graph fusion runs out of memory on this model → GPU with basic optimisation, then CPU
  let sess = null;
  const mk = async (eps, lvl) => { const s = await ort.InferenceSession.create(cfg.models.demucs, { executionProviders: eps, graphOptimizationLevel: lvl }); s.__ep = eps[0]; return s; };
  const probe = async (s) => { await s.run({ [s.inputNames[0]]: new ort.Tensor('float32', new Float32Array(2 * 343980), [1, 2, 343980]) }); return s; };
  for (const [eps, lvl] of [[['dml'], 'basic'], [['cpu'], 'all']]) { try { sess = await probe(await mk(eps, lvl)); break; } catch (e) { log('PROGRESS 0', 'GPU-Modus nicht möglich, nehme ' + (eps[0] === 'dml' ? 'CPU' : '?')); if (eps[0] === 'cpu') throw e; } }
  log('PROGRESS 0.01', `Song wird zerlegt (${sess.__ep === 'dml' ? 'Grafikkarte' : 'Prozessor'}) …`);
  const inter = await decodeStereo44(cfg.input, cfg.start || 0, cfg.duration || 0);
  const total = inter.length / 2 | 0; if (total < 4410) throw new Error('Audio zu kurz oder nicht lesbar');
  const N = 343980, ov = N >> 2, stride = N - ov, trans = ov;
  const win = new Float32Array(N).fill(1); for (let i = 0; i < trans; i++) { const f = i / (trans - 1); win[i] = f; win[N - 1 - i] = f; }
  const out = Array.from({ length: 4 }, () => [new Float32Array(total), new Float32Array(total)]); const wsum = new Float32Array(total);
  const chunks = Math.max(1, Math.ceil(total / stride)); const t0 = Date.now();
  for (let c = 0; c < chunks; c++) {
    const st = c * stride; if (st >= total) break; const len = Math.min(N, total - st);
    const x = new Float32Array(2 * N); for (let i = 0; i < len; i++) { x[i] = inter[(st + i) * 2]; x[N + i] = inter[(st + i) * 2 + 1]; }
    const r = await sess.run({ [sess.inputNames[0]]: new ort.Tensor('float32', x, [1, 2, N]) });
    const y = r[sess.outputNames[0]].data; // [1,4,2,N]
    for (let s = 0; s < 4; s++) for (let chn = 0; chn < 2; chn++) { const o = out[s][chn], base = (s * 2 + chn) * N; for (let i = 0; i < len; i++) o[st + i] += y[base + i] * win[i]; }
    for (let i = 0; i < len; i++) wsum[st + i] += win[i];
    const el = (Date.now() - t0) / 1000; log('PROGRESS', ((c + 1) / chunks * 0.95).toFixed(4), `Teil ${c + 1}/${chunks} · Rest ${Math.ceil((chunks - c - 1) * el / (c + 1))} s`);
  }
  for (let i = 0; i < total; i++) { const w = Math.max(wsum[i], 1e-8); for (let s = 0; s < 4; s++) { out[s][0][i] /= w; out[s][1][i] /= w; } }
  const names = ['drums', 'bass', 'other', 'vocals']; fs.mkdirSync(cfg.output, { recursive: true });
  names.forEach((n, s) => writeWav(path.join(cfg.output, n + '.wav'), out[s][0], out[s][1]));
  // instrumental = everything but vocals
  const iL = new Float32Array(total), iR = new Float32Array(total); for (let s = 0; s < 3; s++) for (let i = 0; i < total; i++) { iL[i] += out[s][0][i]; iR[i] += out[s][1][i]; }
  writeWav(path.join(cfg.output, 'instrumental.wav'), iL, iR);
  log('DONE', cfg.output); process.exit(0);
}

// ------------------------------------------------------------------ AI rotoscoping (SlimSAM): points → mask that follows the object
const SAM_MEAN = [0.485, 0.456, 0.406], SAM_STD = [0.229, 0.224, 0.225];
async function samEmbed(enc, rgba, sw, sh) {
  const px = new Float32Array(3 * 1024 * 1024);
  for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) { const i = (y * sw + x) * 4, o = y * 1024 + x; for (let c = 0; c < 3; c++) px[c * 1048576 + o] = (rgba[i + c] / 255 - SAM_MEAN[c]) / SAM_STD[c]; }
  const r = await enc.run({ pixel_values: new ort.Tensor('float32', px, [1, 3, 1024, 1024]) });
  return r;
}
async function samMask(dec, emb, pts, ref = null) { // pts in SAM pixel coords [{x,y,l}]
  const P = new Float32Array(pts.length * 2), Lb = new BigInt64Array(pts.length);
  pts.forEach((p, i) => { P[i * 2] = p.x; P[i * 2 + 1] = p.y; Lb[i] = BigInt(p.l); });
  const r = await dec.run({ input_points: new ort.Tensor('float32', P, [1, 1, pts.length, 2]), input_labels: new ort.Tensor('int64', Lb, [1, 1, pts.length]), image_embeddings: emb.image_embeddings, image_positional_embeddings: emb.image_positional_embeddings });
  // pick the mask that contains every positive point and none of the negatives; ties → higher IoU, then bigger
  const iou = r.iou_scores.data, pm = r.pred_masks.data; let best = 0, bs = -1e9;
  for (let k = 0; k < 3; k++) {
    const at = (p) => pm[k * 65536 + Math.min(255, Math.max(0, Math.floor(p.y / 4))) * 256 + Math.min(255, Math.max(0, Math.floor(p.x / 4)))] > 0;
    let area = 0; for (let i = 0; i < 65536; i++) if (pm[k * 65536 + i] > 0) area++;
    const ok = pts.filter((p) => (p.l ? at(p) : !at(p))).length;
    let sc = ok * 10 + iou[k] + area / 65536 * 0.5;
    if (ref) { let inter = 0, uni = 0; for (let i = 0; i < 65536; i++) { const a = pm[k * 65536 + i] > 0, b = ref[i] > 0; if (a && b) inter++; if (a || b) uni++; } sc = (uni ? inter / uni : 0) * 20 + iou[k]; } // stay consistent with the previous frame
    if (sc > bs) { bs = sc; best = k; }
  }
  return { logits: r.pred_masks.data.slice(best * 65536, (best + 1) * 65536), score: iou[best] };
}
// next-frame prompts from a mask: deepest interior point (+ centroid if inside)
function promptsFromMask(lg, vw, vh, scale) {
  let sx = 0, sy = 0, n = 0; const inside = (x, y) => lg[y * 256 + x] > 0;
  for (let y = 0; y < vh; y++) for (let x = 0; x < vw; x++) if (inside(x, y)) { sx += x; sy += y; n++; }
  if (n < 6) return null;
  // chamfer distance inside the mask → deepest point
  const D = new Float32Array(256 * 256); for (let y = 0; y < vh; y++) for (let x = 0; x < vw; x++) D[y * 256 + x] = inside(x, y) ? 1e9 : 0;
  for (let y = 0; y < vh; y++) for (let x = 0; x < vw; x++) { const i = y * 256 + x; if (!D[i]) continue; D[i] = Math.min(D[i], (x ? D[i - 1] : 0) + 1, (y ? D[i - 256] : 0) + 1); }
  for (let y = vh - 1; y >= 0; y--) for (let x = vw - 1; x >= 0; x--) { const i = y * 256 + x; if (!D[i]) continue; D[i] = Math.min(D[i], (x < vw - 1 ? D[i + 1] : 0) + 1, (y < vh - 1 ? D[i + 256] : 0) + 1); }
  // bbox of the mask, then the deepest interior point in the top / middle / bottom third (covers the whole object)
  let x0 = 256, y0 = 256, x1 = 0, y1 = 0; for (let y = 0; y < vh; y++) for (let x = 0; x < vw; x++) if (inside(x, y)) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  const pts = []; const bh = y1 - y0 + 1;
  for (let b = 0; b < 3; b++) { const ya = y0 + Math.floor((bh * b) / 3), yb = y0 + Math.floor((bh * (b + 1)) / 3); let bi = -1, bd = 1.5;
    for (let y = ya; y < yb; y++) for (let x = x0; x <= x1; x++) { const d = D[y * 256 + x]; if (d > bd) { bd = d; bi = y * 256 + x; } }
    if (bi >= 0) pts.push({ x: ((bi % 256) + 0.5) * 4, y: (Math.floor(bi / 256) + 0.5) * 4, l: 1 }); }
  if (!pts.length) return null;
  // negative points just outside the box keep the mask from swallowing neighbours / background
  const mx = Math.max(3, (x1 - x0) * 0.18), my = Math.max(3, (y1 - y0) * 0.12);
  for (const [nx, ny] of [[x0 - mx, (y0 + y1) / 2], [x1 + mx, (y0 + y1) / 2], [(x0 + x1) / 2, y0 - my]]) { const ix = Math.round(nx), iy = Math.round(ny); if (ix >= 0 && iy >= 0 && ix < vw && iy < vh && !inside(ix, iy)) pts.push({ x: (ix + 0.5) * 4, y: (iy + 0.5) * 4, l: 0 }); }
  return { pts, area: n };
}
async function runRoto() {
  const info = await probeSize(cfg.input); if (!info) throw new Error('Video nicht lesbar');
  const enc = await session(cfg.models.samEnc), dec = await session(cfg.models.samDec);
  const W = info.w & ~1, H = info.h & ~1, fps = cfg.fps || info.fps || 30, start = cfg.start || 0, dur = cfg.duration || Math.max(0.04, info.dur - start);
  const sc = 1024 / Math.max(W, H), sw = Math.max(2, Math.round(W * sc)), sh = Math.max(2, Math.round(H * sc)), vw = Math.ceil(sw / 4), vh = Math.ceil(sh / 4);
  const total = Math.max(1, Math.round(dur * fps)); const i0 = Math.max(0, Math.min(total - 1, Math.round(((cfg.t0 || 0) - start) * fps)));
  const userPts = cfg.points.map((p) => ({ x: p.x * sw, y: p.y * sh, l: p.label ? 1 : 0 }));
  const masks = new Array(total).fill(null); let done = 0; const t0 = Date.now();
  const tick = (phase) => { done++; const el = (Date.now() - t0) / 1000; log('PROGRESS', (Math.min(1, done / total) * (cfg.preview ? 1 : 0.6)).toFixed(4), `${phase} ${done}/${total} · ${(done / el).toFixed(1)} fps`); };
  // first frame (user prompt)
  const first = reader(cfg.input, start + i0 / fps, 1.5 / fps, sw, sh, fps); const f0 = await first.next(); first.kill();
  if (!f0) throw new Error('Frame nicht lesbar');
  const m0 = await samMask(dec, await samEmbed(enc, f0, sw, sh), userPts); masks[i0] = m0.logits; tick('Objekt erkennen');
  if (cfg.preview) { // single-frame preview: write mask PNG (frame size)
    const out = Buffer.alloc(W * H * 4); for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const lx = Math.min(vw - 1, (x / W) * vw), ly = Math.min(vh - 1, (y / H) * vh); const v = m0.logits[(ly | 0) * 256 + (lx | 0)] > 0 ? 255 : 0; const i = (y * W + x) * 4; out[i] = 30; out[i + 1] = 200; out[i + 2] = 212; out[i + 3] = v ? 140 : 0; }
    const p = spawn(FF, ['-hide_banner', '-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${W}x${H}`, '-i', 'pipe:0', '-frames:v', '1', cfg.output], { windowsHide: true }); p.stdin.end(out); await new Promise((r) => p.on('close', r));
    log('DONE', cfg.output); process.exit(0);
  }
  const EMPTY = new Float32Array(65536).fill(-20);
  const lumaDiff = (a, b) => { let d = 0, n = 0; for (let i = 0; i < a.length; i += 64) { d += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]); n += 2; } return d / n; };
  const propagate = async (rd, idxOf, prev) => {
    let last = null, cut = false, refArea = 0; for (let i = 0; i < 65536; i++) if (prev[i] > 0) refArea++;
    for (let k = 0; ; k++) {
      const f = await rd.next(); if (!f) break;
      if (last && lumaDiff(f, last) > 38) cut = true; // hard scene cut → the object is gone in this direction
      last = f;
      const idx = idxOf(k); if (idx < 0 || idx >= total || idx === i0) continue;
      if (cut) { masks[idx] = EMPTY; tick('Verfolgen'); continue; }
      const pr = promptsFromMask(prev, vw, vh, sc); if (!pr) { masks[idx] = prev; tick('Verfolgen'); continue; }
      const m = await samMask(dec, await samEmbed(enc, f, sw, sh), pr.pts, prev);
      let n = 0; for (let y = 0; y < vh; y++) for (let x = 0; x < vw; x++) if (m.logits[y * 256 + x] > 0) n++;
      if (n > refArea * 0.7 && n < refArea * 1.35) { prev = m.logits; refArea = refArea * 0.9 + n * 0.1; } // size may drift slowly, never jump (no growth into neighbours)
      masks[idx] = prev; tick('Verfolgen');
      if (cfg.debug) log('DBG', idx, 'pts', pr.pts.map((p) => (p.x / sw).toFixed(2) + ',' + (p.y / sh).toFixed(2)).join(' '), 'area', pr.area, '->', n, 'score', m.score.toFixed(2));
    }
  };
  // forward from the click, then backward (reversed decode) to the clip start
  await propagate(reader(cfg.input, start + i0 / fps, dur - i0 / fps, sw, sh, fps), (k) => i0 + k, m0.logits);
  if (i0 > 0) await propagate(reader(cfg.input, start, i0 / fps, sw, sh, fps, ',reverse'), (k) => i0 - 1 - k, m0.logits);
  for (let i = 0; i < total; i++) if (!masks[i]) masks[i] = masks[i - 1] || m0.logits;
  // a frame with no object right after a cut: keep empty (EMPTY carries through)
  // fill holes: background = negative cells reachable from the border; enclosed negatives belong to the object
  const filled = new Map();
  const fillHoles = (lg) => { if (lg === EMPTY) return lg; if (filled.has(lg)) return filled.get(lg); const out = Float32Array.from(lg); const seen = new Uint8Array(65536); const st = [];
    for (let x = 0; x < vw; x++) { st.push(x, (vh - 1) * 256 + x); } for (let y = 0; y < vh; y++) { st.push(y * 256, y * 256 + vw - 1); }
    while (st.length) { const i = st.pop(); if (seen[i] || lg[i] > 0) continue; seen[i] = 1; const x = i % 256, y = (i / 256) | 0; if (x > 0) st.push(i - 1); if (x < vw - 1) st.push(i + 1); if (y > 0) st.push(i - 256); if (y < vh - 1) st.push(i + 256); }
    for (let y = 0; y < vh; y++) for (let x = 0; x < vw; x++) { const i = y * 256 + x; if (lg[i] <= 0 && !seen[i]) out[i] = 3; }
    filled.set(lg, out); return out; };
  for (let i = 0; i < total; i++) masks[i] = fillHoles(masks[i]);
  // final pass: full-res frames + upsampled soft mask → VP9 with alpha
  let ow = W, oh = H; while (ow > 1920) { ow = Math.round(ow * 0.75) & ~1; oh = Math.round(oh * 0.75) & ~1; }
  const rd = reader(cfg.input, start, dur, ow, oh, fps); const wr = writer(cfg.output, ow, oh, fps, { alpha: true });
  const fx = vw / ow, fy = vh / oh; const feather = cfg.feather ?? 3;
  for (let i = 0; i < total; i++) {
    const f = await rd.next(); if (!f) break; const lg = masks[i];
    for (let y = 0; y < oh; y++) { const ly = Math.max(0, Math.min(vh - 1.001, (y + 0.5) * fy - 0.5)), y0 = ly | 0, wy = ly - y0;
      for (let x = 0; x < ow; x++) { const lx = Math.max(0, Math.min(vw - 1.001, (x + 0.5) * fx - 0.5)), x0 = lx | 0, wx = lx - x0;
        const v = (lg[y0 * 256 + x0] * (1 - wx) + lg[y0 * 256 + x0 + 1] * wx) * (1 - wy) + (lg[(y0 + 1) * 256 + x0] * (1 - wx) + lg[(y0 + 1) * 256 + x0 + 1] * wx) * wy;
        f[(y * ow + x) * 4 + 3] = 255 / (1 + Math.exp(-v * feather)); } }
    await wr.write(f);
    log('PROGRESS', (0.6 + 0.4 * (i + 1) / total).toFixed(4), `Ausschneiden ${i + 1}/${total}`);
  }
  rd.kill(); await wr.end();
  log('DONE', cfg.output); process.exit(0);
}

// ------------------------------------------------------------------ translation (Marian / opus-mt, greedy)
async function runTranslate() {
  const { Tokenizer } = require(cfg.tokPath || '@huggingface/tokenizers');
  const rd = (f) => JSON.parse(fs.readFileSync(path.join(cfg.model, f), 'utf8'));
  const tok = new Tokenizer(rd('tokenizer.json'), rd('tokenizer_config.json')); const conf = rd('config.json');
  const mk = (f) => ort.InferenceSession.create(path.join(cfg.model, 'onnx', f), { executionProviders: ['cpu'], graphOptimizationLevel: 'all' });
  const enc = await mk('encoder_model_quantized.onnx'), dec = await mk('decoder_model_quantized.onnx');
  const start = conf.decoder_start_token_id ?? conf.pad_token_id, eos = conf.eos_token_id ?? 0, pad = conf.pad_token_id;
  const out = [];
  for (let n = 0; n < cfg.texts.length; n++) {
    const text = String(cfg.texts[n] || '').trim(); if (!text) { out.push(''); continue; }
    const e = tok.encode(text); let ids = e.ids; if (ids[ids.length - 1] !== eos) ids = [...ids, eos];
    const I = new ort.Tensor('int64', BigInt64Array.from(ids.map(BigInt)), [1, ids.length]), M = new ort.Tensor('int64', new BigInt64Array(ids.length).fill(1n), [1, ids.length]);
    const h = (await enc.run({ input_ids: I, attention_mask: M })).last_hidden_state;
    const gen = [start]; const maxLen = Math.min(256, ids.length * 3 + 10);
    while (gen.length < maxLen) {
      const r = await dec.run({ encoder_attention_mask: M, input_ids: new ort.Tensor('int64', BigInt64Array.from(gen.map(BigInt)), [1, gen.length]), encoder_hidden_states: h });
      const V = r.logits.dims[2], L0 = r.logits.data, off = (gen.length - 1) * V; let best = 0, bv = -Infinity;
      for (let v = 0; v < V; v++) { if (v === pad) continue; const x = L0[off + v]; if (x > bv) { bv = x; best = v; } }
      if (best === eos) break; gen.push(best);
      if (gen.length > 6 && gen.slice(-3).every((x) => x === gen[gen.length - 1])) break; // stop on loops
    }
    out.push(tok.decode(gen.slice(1), { skip_special_tokens: true }).trim());
    log('PROGRESS', ((n + 1) / cfg.texts.length).toFixed(4), `Übersetze ${n + 1}/${cfg.texts.length}`);
  }
  fs.writeFileSync(cfg.output, JSON.stringify(out)); log('DONE', cfg.output); process.exit(0);
}

(async () => {
  if (cfg.task === 'translate') return runTranslate();
  if (cfg.task === 'stems') return runStems();
  if (cfg.task === 'roto') return runRoto();
  const info = await probeSize(cfg.input);
  if (!info) throw new Error('Video nicht lesbar');
  const start = cfg.start || 0, dur = cfg.duration || Math.max(0.04, info.dur - start);
  const fps = cfg.fps || info.fps || 30;
  let w = info.w & ~1, h = info.h & ~1;
  const isImage = /\.(png|jpe?g|webp|bmp)$/i.test(cfg.input);
  const total = isImage ? 1 : Math.max(1, Math.round(dur * fps));
  let outW = w, outH = h, scale = 1, sess, det, gfp;
  if (cfg.task === 'upscale' || cfg.task === 'detail') {
    // target size (renderer decides), model scale (SPAN ×4 / ESRGAN ×2|×4): input = target / scale
    sess = await session(cfg.models.esrgan); scale = cfg.scale || 2;
    outW = (cfg.outW || (cfg.task === 'detail' ? w : w * scale)) & ~1; outH = (cfg.outH || (cfg.task === 'detail' ? h : h * scale)) & ~1;
    while (outW > 7680 || outH > 4320) { outW = Math.round(outW * 0.75) & ~1; outH = Math.round(outH * 0.75) & ~1; }
    w = Math.max(16, Math.round(outW / scale)) & ~1; h = Math.max(16, Math.round(outH / scale)) & ~1;
  }
  if (cfg.task === 'face') { det = await session(cfg.models.yoloface); gfp = await session(cfg.models.gfpgan); }
  if (cfg.task === 'facedetect') {
    // face boxes only (for censoring): full frame + overlapping 2x2 tiles so small/far faces are found too
    det = await session(cfg.models.yoloface);
    while (w > 1920) { w = Math.round(w * 0.75) & ~1; h = Math.round(h * 0.75) & ~1; }
    const conf = cfg.conf || 0.35; const rd = reader(cfg.input, isImage ? 0 : start, isImage ? 0 : dur, w, h, fps);
    const frames = []; const t0 = Date.now(); let n = 0;
    const tw = Math.round(w * 0.58) & ~1, th = Math.round(h * 0.58) & ~1;
    for (;;) {
      const f = await rd.next(); if (!f) break;
      let faces = await detectFaces(det, f, w, h, conf);
      if (cfg.small !== false && w >= 900) {
        for (const [ox, oy] of [[0, 0], [w - tw, 0], [0, h - th], [w - tw, h - th]]) {
          const sub = Buffer.alloc(tw * th * 4); for (let y = 0; y < th; y++) f.copy(sub, y * tw * 4, ((oy + y) * w + ox) * 4, ((oy + y) * w + ox + tw) * 4);
          for (const x of await detectFaces(det, sub, tw, th, conf + 0.05)) { x.box = [x.box[0] + ox, x.box[1] + oy, x.box[2] + ox, x.box[3] + oy]; faces.push(x); }
        }
        faces.sort((a, b) => b.score - a.score); const keep = [];
        for (const x of faces) if (!keep.some((g) => iou(x.box, g.box) > 0.3 || (x.box[0] >= g.box[0] - 4 && x.box[1] >= g.box[1] - 4 && x.box[2] <= g.box[2] + 4 && x.box[3] <= g.box[3] + 4))) keep.push(x);
        faces = keep;
      }
      frames.push({ t: +(n / fps).toFixed(4), f: faces.map((x) => [x.box[0] / w, x.box[1] / h, (x.box[2] - x.box[0]) / w, (x.box[3] - x.box[1]) / h, +x.score.toFixed(3)]) });
      n++; const el = (Date.now() - t0) / 1000; const total = isImage ? 1 : Math.max(1, Math.round(dur * fps));
      log('PROGRESS', Math.min(1, n / total).toFixed(4), `Gesichter suchen: Frame ${n}/${total} · ${(n / el).toFixed(1)} fps`);
    }
    rd.kill();
    fs.writeFileSync(cfg.output, JSON.stringify({ fps, w, h, frames }));
    log('DONE', cfg.output); process.exit(0);
  }
  if (cfg.task === 'dlss5') {
    // full-res frames; SR runs on a 1/4 copy and re-invents texture detail at full size
    while (w > 3840) { w = Math.round(w * 0.75) & ~1; h = Math.round(h * 0.75) & ~1; }
    outW = w; outH = h; scale = 4;
    if (cfg.detail !== false) sess = await session(cfg.models.sr);
    if (cfg.faces !== false) { det = await session(cfg.models.yoloface); gfp = await session(cfg.models.gfpgan); }
  }
  let sd = null, maskF = null, sdW = 0, sdH = 0;
  if (cfg.task === 'neural') {
    while (w > 3840) { w = Math.round(w * 0.75) & ~1; h = Math.round(h * 0.75) & ~1; }
    outW = w; outH = h;
    const { SD, workSize } = require('./sd.js');
    log('PROGRESS 0', 'Neural Rendering: KI-Modell wird geladen…');
    sd = await new SD(ort, cfg.models.sd, session).load();
    [sdW, sdH] = workSize(w, h, cfg.maxSide || (isImage ? 1024 : 768));
    if (cfg.detail !== false && cfg.models.sr && fs.existsSync(cfg.models.sr) && (w > sdW * 1.3)) sess = await session(cfg.models.sr);
    if (cfg.faces) { det = await session(cfg.models.yoloface); gfp = await session(cfg.models.gfpgan); }
    if (cfg.mask) { const mr = reader(cfg.mask, 0, 0, sdW, sdH, 25); const mf = await mr.next(); mr.kill(); maskF = new Float32Array(sdW * sdH); for (let i = 0; i < maskF.length; i++) maskF[i] = mf[i * 4 + 3] / 255; }
  }
  if (cfg.task === 'bgremove') { sess = await session(cfg.models.matte); while (w > 2560) { w = Math.round(w * 0.75) & ~1; h = Math.round(h * 0.75) & ~1; } outW = w; outH = h; }
  log('PROGRESS 0', `GPU: ${(sess || det || sd?.unet)?.__ep || '?'} · ${w}x${h} → ${outW}x${outH}`);
  const rd = reader(cfg.input, isImage ? 0 : start, isImage ? 0 : dur, w, h, fps);
  const alpha = cfg.task === 'bgremove';
  const wr = isImage ? null : writer(cfg.output, outW, outH, fps, { alpha, audioFrom: cfg.input, start, dur });
  const t0 = Date.now(); let i = 0, facesFound = 0; let prevOut = null, prevIn = null;
  for (;;) {
    let f = await rd.next(); if (!f) break;
    if (cfg.task === 'dlss5') {
      const S = Math.max(0, Math.min(1, cfg.strength ?? 0.6)); const orig = Buffer.from(f);
      if (sess) {
        const sw = Math.max(16, Math.round(w / 4)) & ~1, sh = Math.max(16, Math.round(h / 4)) & ~1;
        let up = await esrgan(sess, resizeRGBA(f, w, h, sw, sh), sw, sh, 4, 384);
        if (sw * 4 !== w || sh * 4 !== h) up = resizeRGBA(up, sw * 4, sh * 4, w, h);
        // blend reconstructed detail in: high-frequency of the AI frame onto the original (keeps colours/shape)
        const k = 0.35 + 0.65 * S;
        for (let j = 0; j < f.length; j += 4) for (let c = 0; c < 3; c++) f[j + c] = clamp255(orig[j + c] + (up[j + c] - orig[j + c]) * k);
      }
      if (det) facesFound += await restoreFaces(det, gfp, f, w, h, Math.min(1, 0.4 + 0.6 * S));
      // temporal stabilisation: where the source barely changed, keep the previous AI result (kills AI flicker)
      if (cfg.temporal !== false && prevOut && prevIn) {
        for (let j = 0; j < f.length; j += 4) {
          const dIn = Math.abs(orig[j] - prevIn[j]) + Math.abs(orig[j + 1] - prevIn[j + 1]) + Math.abs(orig[j + 2] - prevIn[j + 2]);
          const kk = dIn < 12 ? 0.55 : dIn < 30 ? 0.25 : 0;
          if (kk) for (let c = 0; c < 3; c++) f[j + c] = f[j + c] * (1 - kk) + prevOut[j + c] * kk;
        }
      }
      prevOut = Buffer.from(f); prevIn = orig;
    }
    if (cfg.task === 'neural') {
      const S = Math.max(0.05, Math.min(1, cfg.strength ?? 0.35)); const orig = Buffer.from(f);
      const small = resizeRGBA(f, w, h, sdW, sdH);
      let gen = await sd.run(small, sdW, sdH, { prompt: cfg.prompt, strength: S, steps: cfg.steps || (S <= 0.22 ? 1 : 2), seed: cfg.seed ?? 42, mask: maskF });
      if (!maskF) colorMatch(gen, small, 0.75);
      if (cfg.debug) log('TIMING', JSON.stringify(sd.timing));
      // back to full size: AI detail upscale (SPAN ×4) when the source is much larger
      if (sess) { let up = await esrgan(sess, gen, sdW, sdH, 4, 256); f = resizeRGBA(up, sdW * 4, sdH * 4, w, h); }
      else f = resizeRGBA(gen, sdW, sdH, w, h);
      // keep fine structure of the source (edges/text) – stronger rendering keeps less
      const keep = Math.max(0, 0.55 - S * 0.75);
      if (keep > 0.01) { const blurO = resizeRGBA(resizeRGBA(orig, w, h, sdW, sdH), sdW, sdH, w, h); for (let j = 0; j < f.length; j += 4) { const hp = (orig[j] - blurO[j] + orig[j + 1] - blurO[j + 1] + orig[j + 2] - blurO[j + 2]) / 3 * keep; for (let c = 0; c < 3; c++) f[j + c] = clamp255(f[j + c] + hp); } }
      if (maskF) { const mFull = resizeRGBA(Buffer.from(Uint8Array.from(maskF, (v) => v * 255).reduce((b, v, i) => { b[i * 4] = b[i * 4 + 1] = b[i * 4 + 2] = b[i * 4 + 3] = v; return b; }, Buffer.alloc(sdW * sdH * 4))), sdW, sdH, w, h);
        for (let j = 0; j < f.length; j += 4) { const m = mFull[j] / 255; for (let c = 0; c < 3; c++) f[j + c] = orig[j + c] * (1 - m) + f[j + c] * m; } }
      for (let j = 3; j < f.length; j += 4) f[j] = orig[j];
      if (det) facesFound += await restoreFaces(det, gfp, f, w, h, 0.75);
      if (!isImage && cfg.temporal !== false && prevOut && prevIn) {
        for (let j = 0; j < f.length; j += 4) { const dIn = Math.abs(orig[j] - prevIn[j]) + Math.abs(orig[j + 1] - prevIn[j + 1]) + Math.abs(orig[j + 2] - prevIn[j + 2]); const kk = dIn < 10 ? 0.6 : dIn < 28 ? 0.3 : 0.08; for (let c = 0; c < 3; c++) f[j + c] = f[j + c] * (1 - kk) + prevOut[j + c] * kk; }
      }
      prevOut = Buffer.from(f); prevIn = orig;
    }
    else if (cfg.task === 'upscale' || cfg.task === 'detail') { f = await esrgan(sess, f, w, h, scale, cfg.tile || 384); if (w * scale !== outW || h * scale !== outH) f = resizeRGBA(f, w * scale, h * scale, outW, outH); }
    else if (cfg.task === 'face') facesFound += await restoreFaces(det, gfp, f, w, h, cfg.strength ?? 1);
    else if (cfg.task === 'bgremove') await matte(sess, f, w, h, cfg.matteKind || 'rmbg');
    if (isImage) {
      const p = spawn(FF, ['-hide_banner', '-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${outW}x${outH}`, '-i', 'pipe:0', '-frames:v', '1', cfg.output], { windowsHide: true });
      p.stdin.end(f); await new Promise((r) => p.on('close', r));
    } else await wr.write(f);
    i++;
    const el = (Date.now() - t0) / 1000; log('PROGRESS', (i / total).toFixed(4), `Frame ${i}/${total} · ${(i / el).toFixed(2)} fps · Rest ${Math.ceil((total - i) / Math.max(0.01, i / el))}s${cfg.task === 'face' || cfg.task === 'dlss5' || (cfg.task === 'neural' && det) ? ' · Gesichter ' + facesFound : ''}`);
  }
  rd.kill();
  if (wr) await wr.end();
  log('DONE', cfg.output);
  process.exit(0);
})().catch((e) => { log('ERROR', String(e.message || e).replace(/\n/g, ' ')); process.exit(1); });
