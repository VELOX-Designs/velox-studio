// Exact song analysis without any dependency (also runs in a worker / Node): kick attacks (a few ms exact), other strong
// hits, beat grid (tempo + phase) and drops. The older detectBeats() is a tempo tracker with ±20 ms; cuts need better.
export const KSR = 22050, KHOP = 22; // about 1 ms per step
const MS = (KSR / KHOP) / 1000; // steps per millisecond

// ------------------------------------------------------------------ filters
function biquad(x, type, f, q) {
  const w = (2 * Math.PI * f) / KSR, c = Math.cos(w), al = Math.sin(w) / (2 * q); let b0, b1, b2; const a0 = 1 + al, a1 = -2 * c, a2 = 1 - al;
  if (type === 'lp') { b0 = (1 - c) / 2; b1 = 1 - c; b2 = b0; } else { b0 = (1 + c) / 2; b1 = -(1 + c); b2 = b0; }
  const y = new Float32Array(x.length); let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < x.length; i++) { const v = x[i], o = (b0 * v + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2) / a0; x2 = x1; x1 = v; y2 = y1; y1 = o; y[i] = o; }
  return y;
}
const lp4 = (x, f) => biquad(biquad(x, 'lp', f, 0.5412), 'lp', f, 1.3066);
// level in dB per step: instant attack, slow fall (bridges the half waves of a 50 Hz tone)
function follow(x, tauMs) {
  const n = Math.floor(x.length / KHOP), e = new Float32Array(n), k = Math.exp(-1 / (tauMs * MS)); let v = 0;
  for (let i = 0; i < n; i++) { let m = 0; for (let j = i * KHOP, z = j + KHOP; j < z; j++) { const a = Math.abs(x[j]); if (a > m) m = a; } v = Math.max(m, v * k); e[i] = 20 * Math.log10(v + 1e-5); }
  return e;
}
function rmsDb(x) { const n = Math.floor(x.length / KHOP), e = new Float32Array(n); for (let i = 0; i < n; i++) { let s = 0; for (let j = i * KHOP, z = j + KHOP; j < z; j++) s += x[j] * x[j]; e[i] = 10 * Math.log10(s / KHOP + 1e-10); } return e; }
const pct = (arr, p) => { const s = Float32Array.from(arr).sort(); return s.length ? s[Math.min(s.length - 1, Math.max(0, Math.floor(s.length * p)))] : 0; };
const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
export const T = (i) => ((i + 0.5) * KHOP) / KSR;
const I = (t) => Math.round((t * KSR) / KHOP - 0.5);

// biggest rise of `e` over w steps with its middle inside [a, b]
function steepest(e, a, b, w) {
  let best = -1e9, at = a; a = Math.max(0, a); b = Math.min(e.length - w - 1, b);
  for (let i = a; i <= b; i++) { const r = e[i + w] - e[i]; if (r > best) { best = r; at = i; } }
  return { r: best, i: at };
}

// ------------------------------------------------------------------ onsets
export function analysePcm(pcm) {
  const low = biquad(lp4(pcm, 130), 'hp', 32, 0.707), high = biquad(pcm, 'hp', 1800, 0.707);
  const EL = follow(low, 38), EF = rmsDb(pcm), EH = follow(high, 14), EA = follow(pcm, 20), n = EL.length;
  const topL = pct(EL.filter((_, i) => i % 7 === 0), 0.96), topA = pct(EA.filter((_, i) => i % 7 === 0), 0.96), topH = pct(EH.filter((_, i) => i % 7 === 0), 0.96);
  const w = Math.round(10 * MS), gap = Math.round(75 * MS), after = Math.round(28 * MS);
  // rise of the bass, and of everything together
  const RL = new Float32Array(n), RA = new Float32Array(n);
  for (let i = 0; i + w < n; i++) { RL[i] = Math.max(0, EL[i + w] - EL[i]); RA[i] = Math.max(0, EA[i + w] - EA[i]) + 0.6 * Math.max(0, EH[i + w] - EH[i]); }
  const peaks = (R, min) => { const out = []; for (let i = 1; i < n - 1; i++) { if (R[i] < min || R[i] < R[i - 1] || R[i] <= R[i + 1]) continue; let ok = true; for (let j = Math.max(0, i - gap); j < Math.min(n, i + gap); j++) if (R[j] > R[i]) { ok = false; break; } if (ok) { out.push(i); i += Math.round(20 * MS); } } return out; };
  const top = (R, i, d) => { let v = 0; for (let j = Math.max(0, i - d); j <= Math.min(n - 1, i + d); j++) if (R[j] > v) v = R[j]; return v; };
  const d20 = Math.round(20 * MS), clamp1 = (v) => Math.max(0, Math.min(1, v));
  // every strike with its share of bass (b) and click (c); s = punch
  const add = (list, i, at) => {
    const lev = EL[Math.min(n - 1, i + after)] - topL, la = Math.max(EA[Math.min(n - 1, i + after)] - topA, EH[Math.min(n - 1, i + Math.round(8 * MS))] - topH);
    const bass = clamp1(top(RL, i, d20) / 10) * clamp1((lev + 17) / 14), click = clamp1(top(RA, i, d20) / 24) * clamp1((la + 15) / 12);
    list.push({ t: at, b: bass, c: click, s: 0.5 * bass + 0.5 * click });
  };
  const raw = [];
  for (const i of peaks(RL, 2.2)) {
    if (EL[Math.min(n - 1, i + after)] - topL < -17) continue;
    // the exact start: the click of the kick (all frequencies), else the bass itself (its filter is about 5 ms late)
    const c = steepest(EF, i - Math.round(14 * MS), i + Math.round(12 * MS), 4), k = steepest(EL, i - Math.round(6 * MS), i + Math.round(12 * MS), 5);
    add(raw, i, c.r > 5 ? T(c.i) + 0.0025 : T(k.i) - 0.002);
  }
  for (const i of peaks(RA, 7)) { const c = steepest(EF, i - Math.round(8 * MS), i + Math.round(12 * MS), 4); add(raw, i, T(c.i) + 0.0025); }
  raw.sort((x, y) => x.t - y.t); const ev = [];
  for (const e of raw) { const l = ev[ev.length - 1]; if (l && e.t - l.t < 0.03) { if (e.c > l.c || (e.c === l.c && e.s > l.s)) ev[ev.length - 1] = { ...e, b: Math.max(e.b, l.b), s: Math.max(e.s, l.s) }; else { l.b = Math.max(l.b, e.b); l.s = Math.max(l.s, e.s); } } else if (e.s > 0.08) ev.push(e); }
  return { dur: pcm.length / KSR, ev, EL, EA, RL, RA, topL, topA };
}

// ------------------------------------------------------------------ beat grid: one tempo (produced music), optionally fitted to a part only
export function fitGrid(an, from = 0, to = an.dur) {
  const E = an.ev.filter((e) => e.t >= from && e.t <= to); if (E.length < 12) return null;
  const step = 10, i0 = Math.floor(I(from) / step), n = Math.floor(Math.min(an.RL.length, I(to)) / step) - i0; if (n < 300) return null;
  // onset curve at 100 steps/s → rough tempo (autocorrelation at 1, 2 and 4 beats)
  const O = new Float32Array(n); for (let i = 0; i < n; i++) { let a = 0, b = 0; for (let j = (i + i0) * step, z = j + step; j < z; j++) { if (an.RL[j] > a) a = an.RL[j]; if (an.RA[j] > b) b = an.RA[j]; } O[i] = Math.min(a, 12) + 0.8 * Math.min(b, 26); }
  const m0 = mean(Array.from(O)); for (let i = 0; i < n; i++) O[i] = Math.max(0, O[i] - m0);
  const rate = KSR / KHOP / step, at = (x) => { const i = Math.floor(x), f = x - i; return i < 0 || i + 1 >= n ? 0 : O[i] * (1 - f) + O[i + 1] * f; };
  const ac = (lag) => { let s = 0; for (let i = Math.ceil(lag); i < n; i++) s += O[i] * at(i - lag); return s / Math.max(1, n - lag); };
  let best = 0, B = 0.5; for (let bpm = 68; bpm <= 185; bpm += 0.4) { const lag = (60 / bpm) * rate, s = (ac(lag) + 0.8 * ac(2 * lag) + 0.6 * ac(4 * lag)) * Math.exp(-0.5 * Math.pow(Math.log2(bpm / 128) / 0.75, 2)); if (s > best) { best = s; B = 60 / bpm; } }
  // exact length: fold all strikes over the beat, the right length gives the sharpest pile (window grows, search range shrinks)
  const NB = 96, h = new Float64Array(NB), wt = (e) => e.c * (0.35 + 0.65 * e.b) + 0.15 * e.b;
  const fold = (b, set, c) => { h.fill(0); for (const e of set) { let p = (e.t - c) / b; p = (p - Math.floor(p)) * NB; const i = Math.floor(p), f = p - i; h[i % NB] += wt(e) * (1 - f); h[(i + 1) % NB] += wt(e) * f; } let s = 0; for (let i = 0; i < NB; i++) { const v = h[i] + 0.7 * (h[(i + 1) % NB] + h[(i + NB - 1) % NB]); s += v * v; } return s; };
  let dens = 0, c0 = E[0].t; for (let i = 0, j = 0, s = 0; i < E.length; i++) { while (j < E.length && E[j].t < E[i].t + 20) s += wt(E[j++]); if (s > dens) { dens = s; c0 = E[i].t + 10; } s -= wt(E[i]); }
  let span = 0.02;
  for (const half of [10, 22, 45, 90, 1e9]) {
    const set = E.filter((e) => Math.abs(e.t - c0) <= half), len = Math.min(half, Math.max(c0 - from, to - c0)); const db = (0.004 * B) / Math.max(4, len); // 4 ms drift at the edge of the window
    let bs = -1, bb = B; for (let b = B * (1 - span); b <= B * (1 + span); b += db) { const s = fold(b, set, c0); if (s > bs) { bs = s; bb = b; } }
    B = bb; span = Math.max(0.0004, (0.012 / Math.max(4, len)) * 1.5); if (half > len) break;
  }
  // phase: where the full strikes (click + bass) pile up
  let bp = 0, bs = -1; for (let p = 0; p < B; p += 0.002) { let s = 0; for (const e of E) { let d = (e.t - c0 - p) / B; d = Math.abs(d - Math.round(d)) * B; if (d < 0.024) s += wt(e) * (1 - d / 0.024); } if (s > bs) { bs = s; bp = p; } }
  let P0 = c0 + bp;
  for (let it = 0; it < 4; it++) { let sw = 0, sx = 0, sy = 0, sxx = 0, sxy = 0; for (const e of E) { const x = Math.round((e.t - P0) / B), d = e.t - (P0 + x * B); if (Math.abs(d) > 0.018) continue; const w = wt(e); sw += w; sx += w * x; sy += w * e.t; sxx += w * x * x; sxy += w * x * e.t; } const det = sw * sxx - sx * sx; if (sw < 2 || det < 1e-6) break; const nb = (sw * sxy - sx * sy) / det; if (Math.abs(nb / B - 1) > 0.002) break; B = nb; P0 = (sy - B * sx) / sw; }
  P0 -= Math.floor(P0 / B) * B;
  let on = 0, all = 0; for (const e of E) { const d = (e.t - P0) / B; all += wt(e); if (Math.abs(d - Math.round(d)) * B < 0.022) on += wt(e); }
  return { B, P0, conf: all ? on / all : 0 };
}

// ------------------------------------------------------------------ drops: the beat where the bass comes back for good
export function findDrops(an, grid) {
  if (!grid) return [];
  const { B, P0 } = grid, N = Math.floor((an.dur - P0) / B), K = new Float32Array(N), E = new Float32Array(N), A = new Float32Array(N);
  let j = 0; for (let k = 0; k < N; k++) { const t = P0 + k * B; while (j < an.ev.length && an.ev[j].t < t - 0.05) j++; for (let q = j; q < an.ev.length && an.ev[q].t < t + 0.05; q++) K[k] = Math.max(K[k], an.ev[q].s);
    let s = 0, u = 0, c = 0; for (let i = Math.max(0, I(t)); i < Math.min(an.EL.length, I(t + B)); i += 4) { s += Math.pow(10, (an.EL[i] - an.topL) / 10); u += Math.pow(10, (an.EA[i] - an.topA) / 10); c++; } E[k] = c ? Math.sqrt(s / c) : 0; A[k] = c ? Math.sqrt(u / c) : 0; }
  const avg = (a, x, y) => { let s = 0, c = 0; for (let i = Math.max(0, x); i < Math.min(N, y); i++) { s += a[i]; c++; } return c ? s / c : 0; };
  const D = new Float32Array(N);
  for (let k = 4; k < N - 6; k++) { const up = (a) => avg(a, k, k + 12) - avg(a, k - 8, k); D[k] = up(E) + 0.7 * up(K) + 0.5 * up(A) + 0.25 * K[k] + 0.35 * (avg(E, k, k + 2) - avg(E, k - 2, k)); }
  const out = [];
  for (let k = 4; k < N - 6; k++) { if (D[k] < 0.45) continue; let ok = true; for (let i = Math.max(0, k - 12); i <= Math.min(N - 1, k + 12); i++) if (D[i] > D[k]) { ok = false; break; } if (!ok) continue;
    const t = P0 + k * B, hit = an.ev.filter((x) => Math.abs(x.t - t) < 0.06).sort((a, b) => b.s - a.s)[0]; out.push({ t: hit ? hit.t : t, k, s: +D[k].toFixed(3) }); }
  return out;
}
export function analyseSongPcm(pcm) {
  const an = analysePcm(pcm), grid = fitGrid(an), hard = an.ev.filter((e) => e.s >= 0.2);
  // steady: how much more often than by chance the strikes sit on the beat (produced music 2 … 7, live-played swing/rock below 1.8)
  const steady = grid ? hard.filter((e) => { const x = (e.t - grid.P0) / grid.B; return Math.abs(x - Math.round(x)) * grid.B < 0.022; }).length / Math.max(1, hard.length) / (0.044 / grid.B) : 0;
  const r4 = (v) => +v.toFixed(4), r2 = (v) => +v.toFixed(2);
  return { dur: an.dur, ev: an.ev.map((e) => ({ t: r4(e.t), s: r2(e.s), b: r2(e.b), c: r2(e.c) })), grid: grid && { B: grid.B, P0: grid.P0, conf: r2(grid.conf), steady: r2(steady) }, drops: findDrops(an, grid) };
}
