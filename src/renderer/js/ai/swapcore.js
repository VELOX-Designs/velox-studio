// Song swap, the maths (pure, also runs in Node): which kick of the new song every cut moves to.
// want = wished second of every cut in the new song (same beat distance to the drop as before). The cut then takes a real
// strike nearby. All cuts are chosen together, so that the rhythm between them stays as it was.

// { want:[s], fixed:[s|null], onBeat:[bool], start, strikes:[{t,s,b}], grid:{B,P0}|null, maxLen:[s], minLen } → [{t, s, k, hit}]
export function fitCuts({ want, fixed = [], onBeat = [], start = 0, strikes, grid = null, maxLen = [], minLen = 0.2 }) {
  const n = want.length; if (!n) return []; const B = grid ? grid.B : 0.5, reach = 1.2 * B, beat = (t) => { if (!grid) return null; const k = Math.round((t - grid.P0) / B); return { k, off: Math.abs(t - grid.P0 - k * B), t: grid.P0 + k * B }; };
  const at = (t) => { let lo = 0, hi = strikes.length; while (lo < hi) { const m = (lo + hi) >> 1; if (strikes[m].t < t) lo = m + 1; else hi = m; } return lo; };
  const cand = want.map((w, i) => {
    if (fixed[i] != null) return [{ t: fixed[i], c: 0, s: 1, hit: true }];
    const out = []; for (let j = at(w - reach); j < strikes.length && strikes[j].t <= w + reach; j++) {
      const e = strikes[j]; if (e.s < 0.1) continue; const b = beat(e.t), off = b && b.off > 0.024;
      out.push({ t: e.t, s: e.s, hit: true, c: Math.abs(e.t - w) / B + 0.95 * (1 - Math.min(1, (e.s + 0.12 * (e.b || 0)) / 0.55)) + (off ? (onBeat[i] === false ? 0.1 : 0.45) : 0) });
    }
    if (grid) for (let k = Math.ceil((w - reach - grid.P0) / B); grid.P0 + k * B <= w + reach; k++) { const t = grid.P0 + k * B; if (!out.some((o) => Math.abs(o.t - t) < 0.024)) out.push({ t, s: 0, hit: false, c: Math.abs(t - w) / B + 1.2 }); }
    out.push({ t: w, s: 0, hit: false, c: 1.7 }); return out;
  });
  const cost = [], from = [];
  for (let i = 0; i < n; i++) {
    cost.push(new Float64Array(cand[i].length).fill(Infinity)); from.push(new Int32Array(cand[i].length).fill(-1));
    const E = Math.max(0.05, want[i] - (i ? want[i - 1] : start)), least = Math.max(minLen, 0.45 * E);
    cand[i].forEach((x, a) => {
      const step = (d) => (d < least ? 60 + 40 * (least - d) : 0.8 * Math.abs(d - E) / E + (d > (maxLen[i] ?? 1e9) + 0.01 ? 4 + 3 * (d - maxLen[i]) : 0)); // too short is never wanted, too long has no picture
      if (!i) { cost[0][a] = x.c + step(x.t - start); return; }
      for (let b = 0; b < cand[i - 1].length; b++) { const v = cost[i - 1][b] + x.c + step(x.t - cand[i - 1][b].t); if (v < cost[i][a]) { cost[i][a] = v; from[i][a] = b; } }
    });
  }
  let a = 0; for (let j = 1; j < cost[n - 1].length; j++) if (cost[n - 1][j] < cost[n - 1][a]) a = j;
  const res = new Array(n); for (let i = n - 1; i >= 0; i--) { const x = cand[i][a]; res[i] = { t: x.t, s: x.s, hit: x.hit, off: x.t - want[i] }; a = from[i][a]; }
  return res;
}

// how many new beats stand for one old beat, so that the shots stay about as long as they were
export const beatFactor = (oldB, newB) => [0.5, 1, 2].reduce((a, m) => (Math.abs(Math.log(m * newB / oldB)) < Math.abs(Math.log(a * newB / oldB)) - 1e-6 ? m : a), 1);

// the drop to start with: the earliest strong one with enough song before and after it
export function pickDrop(drops, lead, tail, dur) {
  if (!drops.length) return -1; const top = Math.max(...drops.map((d) => d.s)); let best = -1, bw = -Infinity;
  drops.forEach((d, i) => { const w = (d.s >= 0.72 * top ? 1 : d.s / top - 0.6) - (d.t < lead - 0.05 ? 1.5 + (lead - d.t) / lead : 0) - (dur - d.t < tail ? 1.5 : 0) - 0.002 * i; if (w > bw) { bw = w; best = i; } });
  return best;
}

// places the pieces of one camera segment: order stays, nothing is shown twice, nothing outside [A, B].
// pieces:[{in, len, old}] (source seconds) → [in…] and how much is missing
export function layPieces(pieces, A, B) {
  const need = pieces.reduce((s, x) => s + x.len, 0), gap = pieces.map((x, i) => (i ? Math.max(0, x.in - (pieces[i - 1].in + pieces[i - 1].old)) : 0)); let out = [], end = -Infinity;
  pieces.forEach((x, i) => { const v = i ? Math.max(x.in, end + Math.min(gap[i], 0.12)) : Math.max(A, x.in); out.push(v); end = v + x.len; });
  if (end <= B + 1e-6) return { ins: out, short: 0 };
  // too long: everything moves to the front, the jumps between the pieces get smaller, in the end none are left
  const free = B - A - need, jumps = gap.map((g) => Math.min(g, 0.6)), sum = jumps.reduce((a, b) => a + b, 0); if (free < 0) { out = []; let t = A; for (const x of pieces) { out.push(t); t += x.len; } return { ins: out, short: -free }; }
  const k = sum > 0 ? Math.min(1, free / sum) : 0, total = need + k * sum; let t = Math.min(Math.max(A, pieces[0].in), B - total); out = []; pieces.forEach((x, i) => { t += k * jumps[i]; out.push(t); t += x.len; });
  return { ins: out, short: 0 };
}
