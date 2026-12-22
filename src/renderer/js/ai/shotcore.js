// Camera segments of a video, measured from small grey frames (no dependency, also runs in Node): where the camera
// changes, how it moves (% of the picture width per second, camera direction), brightness, and which part is clean.
export const SW = 160, SH = 90, SFPS = 30, GAP = 3; // motion between frames 0.1 s apart: slow moves are far below 1 px per frame
const CW = SW / 4, CH = Math.floor(SH / 4);

function shrink(f) { const o = new Float32Array(CW * CH); for (let y = 0; y < CH; y++) for (let x = 0; x < CW; x++) { let s = 0; for (let j = 0; j < 4; j++) { const r = (y * 4 + j) * SW + x * 4; s += f[r] + f[r + 1] + f[r + 2] + f[r + 3]; } o[y * CW + x] = s / 16; } return o; }
const med = (v) => { const s = [...v].sort((a, b) => a - b); return s.length ? s[s.length >> 1] : 0; };
export const pctl = (v, p) => { const s = [...v].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(s.length * p))] : 0; };

// global shift of the picture content a → b (px) + zoom; res = how much of the picture cannot be explained by it (0…1+)
export function flow(a, b, ca, cb) {
  let bx = 0, by = 0, be = 1e9; const R = 9, Q = 5;
  for (let dy = -Q; dy <= Q; dy++) for (let dx = -R; dx <= R; dx++) {
    let e = 0, n = 0; const y0 = Math.max(0, dy), y1 = Math.min(CH, CH + dy), x0 = Math.max(0, dx), x1 = Math.min(CW, CW + dx);
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { e += Math.abs(cb[y * CW + x] - ca[(y - dy) * CW + x - dx]); n++; }
    e = e / n + 0.02 * (Math.abs(dx) + Math.abs(dy)); if (e < be) { be = e; bx = dx; by = dy; }
  }
  let m = 0; for (const v of ca) m += v; m /= ca.length; let dev = 0; for (const v of ca) dev += Math.abs(v - m); dev = dev / ca.length + 1.5;
  // exact part: Lucas-Kanade on blocks, the median ignores moving people and cars
  const fx = [], fy = [], px = [], py = []; const S = 16;
  for (let by0 = 5; by0 + S <= SH - 5; by0 += 16) for (let bx0 = 8; bx0 + S <= SW - 8; bx0 += 16) {
    let gxx = 0, gxy = 0, gyy = 0; const o = [];
    for (let y = by0; y < by0 + S; y += 1) for (let x = bx0; x < bx0 + S; x += 1) { const i = y * SW + x, gx = (a[i + 1] - a[i - 1]) / 2, gy = (a[i + SW] - a[i - SW]) / 2; gxx += gx * gx; gxy += gx * gy; gyy += gy * gy; o.push(i, gx, gy); }
    const det = gxx * gyy - gxy * gxy; if (gxx + gyy < 180 || det < 0.02 * (gxx + gyy) * (gxx + gyy)) continue; // flat or only one edge direction
    let u = bx * 4, w = by * 4, ok = true;
    for (let it = 0; it < 4 && ok; it++) {
      let ex = 0, ey = 0;
      for (let k = 0; k < o.length; k += 3) { const i = o[k], x = (i % SW) + u, y = Math.floor(i / SW) + w; if (x < 0 || y < 0 || x >= SW - 1 || y >= SH - 1) { ok = false; break; } const xi = x | 0, yi = y | 0, fx1 = x - xi, fy1 = y - yi, q = yi * SW + xi; const v = (b[q] * (1 - fx1) + b[q + 1] * fx1) * (1 - fy1) + (b[q + SW] * (1 - fx1) + b[q + SW + 1] * fx1) * fy1; const d = a[i] - v; ex += d * o[k + 1]; ey += d * o[k + 2]; }
      if (!ok) break; const du = (gyy * ex - gxy * ey) / det, dw = (gxx * ey - gxy * ex) / det; u += Math.max(-3, Math.min(3, du)); w += Math.max(-3, Math.min(3, dw)); if (Math.abs(du) + Math.abs(dw) < 0.02) break;
    }
    if (ok && Math.abs(u - bx * 4) < 7 && Math.abs(w - by * 4) < 7) { fx.push(u); fy.push(w); px.push((bx0 + S / 2 - SW / 2) / (SW / 2)); py.push((by0 + S / 2 - SH / 2) / (SW / 2)); }
  }
  if (fx.length < 4) return { dx: bx * 4, dy: by * 4, z: 0, res: be / dev, n: fx.length };
  // zoom first (content runs away from the middle), then the shift without it
  const mx = med(fx), my = med(fy), zs = []; for (let i = 0; i < fx.length; i++) { const r2 = px[i] * px[i] + py[i] * py[i]; if (r2 > 0.08) zs.push(((fx[i] - mx) * px[i] + (fy[i] - my) * py[i]) / r2); }
  const z = zs.length > 3 ? med(zs) : 0;
  return { dx: med(fx.map((v, i) => v - z * px[i])), dy: med(fy.map((v, i) => v - z * py[i])), z: z / (SW / 2), res: be / dev, n: fx.length };
}

// feed frames one by one (Uint8Array SW*SH); start = source time of the first frame
export class ShotMeter {
  constructor(start = 0, ky = 1) { this.start = start; this.ky = ky; this.n = 0; this.last = []; this.diff = []; this.luma = []; this.res = []; this.mo = []; }
  push(f) {
    let l = 0; for (let i = 0; i < f.length; i++) l += f[i]; this.luma.push(l / f.length);
    const c = shrink(f), p = this.last[this.last.length - 1];
    if (p) { let d = 0; for (let i = 0; i < f.length; i++) d += Math.abs(f[i] - p.f[i]); this.diff.push(d / f.length); const q = flowCoarse(p.c, c); this.res.push(q); } else { this.diff.push(0); this.res.push(0); }
    const g = this.last[this.last.length - GAP];
    if (g && this.n % 2 === 0) { const m = flow(g.f, f, g.c, c), k = (SFPS / GAP) * (100 / SW); this.mo.push({ i: this.n - GAP / 2, vx: -m.dx * k, vy: -m.dy * k * this.ky, z: m.z * (SFPS / GAP), n: m.n, res: m.res }); }
    this.last.push({ f, c }); if (this.last.length > GAP) this.last.shift(); this.n++;
  }
  time(i) { return this.start + i / SFPS; }
  // camera changes: a frame that differs far more than its neighbours and cannot be explained by a camera move
  cuts() {
    const D = this.diff, out = [];
    for (let i = 1; i < D.length; i++) {
      const near = []; for (let j = Math.max(1, i - 12); j <= Math.min(D.length - 1, i + 12); j++) if (Math.abs(j - i) > 1) near.push(D[j]);
      const m = med(near), min = 2.2 + 0.07 * Math.min(this.luma[i], this.luma[i - 1]);
      if (D[i] < Math.max(min, 2.6 * m) || D[i] < (D[i - 1] || 0) || D[i] < (D[i + 1] || 0) || this.res[i] < 0.28) continue;
      if (!out.length || i - out[out.length - 1] > 0.3 * SFPS) out.push(i); else if (D[i] > D[out[out.length - 1]]) out[out.length - 1] = i;
    }
    return out;
  }
  segments({ trim = 0.5, fileStart = true, fileEnd = true } = {}) {
    const c = this.cuts(), E = [0, ...c, this.n], out = [];
    for (let s = 0; s + 1 < E.length; s++) {
      const a = E[s], b = E[s + 1]; if (b - a < 3) continue;
      const mo = this.mo.filter((m) => m.i - GAP / 2 >= a && m.i + GAP / 2 <= b - 0.5), sp = mo.map((m) => Math.hypot(m.vx, m.vy) + Math.abs(m.z) * 28), ta = this.time(a), tb = this.time(b), len = tb - ta;
      // clean part: away from both edges, and where the camera already runs (Rockstar Editor eases in and out)
      const p80 = pctl(sp, 0.8); let ia = 0, ib = mo.length - 1;
      if (p80 > 1.5) { while (ia < mo.length && sp[ia] < 0.55 * p80) ia++; while (ib > ia && sp[ib] < 0.55 * p80) ib--; }
      const cap = Math.min(1.2, len * 0.3), tr = Math.min(trim, len * 0.25); // short segments keep their middle
      const pa = ta + Math.max(tr, Math.min(cap, mo.length && ia ? this.time(mo[ia].i) - ta : 0)), pb = tb - Math.max(tr, Math.min(cap, mo.length && ib < mo.length - 1 ? tb - this.time(mo[Math.max(0, ib)].i) : 0));
      const K = mo.filter((m) => this.time(m.i) >= pa && this.time(m.i) <= pb), U = K.length > 2 ? K : mo, V = U.map((m) => Math.hypot(m.vx, m.vy));
      const vx = med(U.map((m) => m.vx)), vy = med(U.map((m) => m.vy)), z = med(U.map((m) => m.z)), sp50 = med(V), sp95 = pctl(V, 0.95);
      // jerk: how much the speed jumps from one measurement to the next
      const J = []; for (let i = 2; i < U.length; i++) J.push(Math.hypot(U[i].vx - 2 * U[i - 1].vx + U[i - 2].vx, U[i].vy - 2 * U[i - 1].vy + U[i - 2].vy));
      const lum = []; for (let i = Math.max(a, Math.round((pa - this.start) * SFPS)); i < Math.min(b, Math.round((pb - this.start) * SFPS)); i++) lum.push(this.luma[i]);
      const still = V.length ? V.filter((v, i) => v < 0.35 && Math.abs(U[i].z) < 0.004).length / V.length : 1;
      out.push({ a: +ta.toFixed(3), b: +tb.toFixed(3), pa: +Math.min(pa, pb).toFixed(3), pb: +Math.max(pa, pb).toFixed(3), vx: +vx.toFixed(2), vy: +vy.toFixed(2), z: +z.toFixed(4), sp: +sp50.toFixed(2), spMax: +sp95.toFixed(2), jerk: +pctl(J, 0.9).toFixed(2), still: +still.toFixed(2), luma: +(lum.length ? lum.reduce((x, y) => x + y, 0) / lum.length : this.luma[a] || 0).toFixed(1), edgeA: s > 0 || fileStart, edgeB: s + 2 < E.length || fileEnd });
    }
    return out;
  }
}
function flowCoarse(ca, cb) { // leftover difference after the best shift, relative to the contrast of the picture
  let be = 1e9; for (let dy = -4; dy <= 4; dy++) for (let dx = -7; dx <= 7; dx++) { let e = 0, n = 0; for (let y = Math.max(0, dy); y < Math.min(CH, CH + dy); y += 1) for (let x = Math.max(0, dx); x < Math.min(CW, CW + dx); x += 1) { e += Math.abs(cb[y * CW + x] - ca[(y - dy) * CW + x - dx]); n++; } e /= n; if (e < be) be = e; }
  let m = 0; for (const v of ca) m += v; m /= ca.length; let d = 0; for (const v of ca) d += Math.abs(v - m); return be / (d / ca.length + 1.5);
}

// what the shot is good for: static / tilt (camera swings up or down) / whip / jerky / dark
export function judge(s) {
  const f = [], v = Math.hypot(s.vx, s.vy), z = Math.abs(s.z) * 100;
  if (s.sp < 0.9 && z < 0.8) f.push('static');
  if (Math.abs(s.vy) >= 3 && Math.abs(s.vy) > 1.1 * Math.abs(s.vx)) f.push('tilt');
  if (s.spMax > 95) f.push('whip'); else if (s.jerk > Math.max(9, 1.1 * s.sp)) f.push('jerky');
  if (s.luma < 14) f.push('dark');
  let dir = 'static'; if (z > 1.2 && z > v * 0.55) dir = s.z > 0 ? 'in' : 'out'; else if (v > 0.9) dir = Math.abs(s.vx) >= Math.abs(s.vy) ? (s.vx > 0 ? 'right' : 'left') : (s.vy > 0 ? 'down' : 'up');
  return { flags: f, dir };
}
