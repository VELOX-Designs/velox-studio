// "Fenster-Portal" (from the user's Feuerwehr edit, portal5.py): clip A shows a window; at a chosen moment clip B lights
// up INSIDE the tracked glass (perspective via the tracked affine, glass details kept as high-pass, edges shaded), then
// the camera flies into the glass (ease-in, motion blur from sub-frames) and lands exactly on clip B's first frame.
// Window of the transition = BEFORE the cut (tr.before). Everything is one shader → preview and export are identical.
import { defineTransition as def } from './transitions.js';
import { GLSL_HEADER } from './gl.js';
import { clipEnd } from '../core/project.js';

const MAXP = 32;
export const FS_PORTAL = `${GLSL_HEADER}
uniform sampler2D u_a; uniform sampler2D u_as; uniform sampler2D u_al; uniform sampler2D u_b;
uniform vec2 u_poly[${MAXP}]; uniform float u_n; uniform vec2 u_proj; uniform vec3 u_z; uniform vec3 u_r0; uniform vec3 u_r1;
uniform float u_glow, u_gw, u_gmix, u_night, u_shade, u_hp, u_lp;
float polyDist(vec2 p){ float d = 1e9; bool inside = false; int n = int(u_n);
  for (int i = 0; i < ${MAXP}; i++){ if (i >= n) break; vec2 a = u_poly[i], b = u_poly[i == n-1 ? 0 : i+1];
    vec2 e = b - a, w = p - a; float t = clamp(dot(w, e) / max(dot(e, e), 1e-6), 0.0, 1.0); d = min(d, length(w - e * t));
    if (((a.y > p.y) != (b.y > p.y)) && (p.x < (b.x - a.x) * (p.y - a.y) / (b.y - a.y) + a.x)) inside = !inside; }
  return inside ? d : -d; }
void main(){
  vec2 q = vec2(v_uv.x, 1.0 - v_uv.y) * u_proj; vec2 p = (q - u_z.yz) / u_z.x;
  vec2 auv = vec2(p.x / u_proj.x, 1.0 - p.y / u_proj.y);
  vec4 day = texture(u_a, clamp(auv, 0.0, 1.0));
  float d = polyDist(p); float m = clamp(d * u_z.x + 0.5, 0.0, 1.0);
  if (m <= 0.0 || u_glow <= 0.0) { o = day; return; }
  vec2 buv = vec2(dot(u_r0, vec3(p, 1.0)), dot(u_r1, vec3(p, 1.0)));
  vec4 ins = texture(u_b, vec2(buv.x, 1.0 - buv.y));
  vec3 hp = day.rgb - texture(u_as, clamp(auv, 0.0, 1.0)).rgb, lp = texture(u_al, clamp(auv, 0.0, 1.0)).rgb;
  float shade = (1.0 - u_shade * (1.0 - clamp(d / 12.0, 0.0, 1.0)) * u_gw) * (1.0 + u_night * (1.0 - u_gmix));
  vec3 win = clamp(ins.rgb * shade + (u_hp * hp + u_lp * lp) * u_gw, 0.0, 1.0);
  win = mix(day.rgb, win, u_glow);
  o = vec4(mix(day.rgb, win, m), max(day.a, m * u_glow));
}`;

// ------------------------------------------------------------------ geometry (project px, y down)
const app = (M, x, y) => [M[0] * x + M[1] * y + M[2], M[3] * x + M[4] * y + M[5]];
const mul = (A, B) => [A[0] * B[0] + A[1] * B[3], A[0] * B[1] + A[1] * B[4], A[0] * B[2] + A[1] * B[5] + A[2], A[3] * B[0] + A[4] * B[3], A[3] * B[1] + A[4] * B[4], A[3] * B[2] + A[4] * B[5] + A[5]];
const inv = (M) => { const det = M[0] * M[4] - M[1] * M[3]; const a = M[4] / det, b = -M[1] / det, d = -M[3] / det, e = M[0] / det; return [a, b, -(a * M[2] + b * M[5]), d, e, -(d * M[2] + e * M[5])]; };
export function insidePoly(poly, x, y) { let c = false; for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) { const [xi, yi] = poly[i], [xj, yj] = poly[j]; if (((yi > y) !== (yj > y)) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c; } return c; }
// insert rectangle (covers the glass) and end view (largest frame-shaped rect fully inside the glass), frame 0
export function portalGeometry(poly, W, H) {
  const xs = poly.map((p) => p[0]), ys = poly.map((p) => p[1]);
  const bx0 = Math.min(...xs), bx1 = Math.max(...xs), by0 = Math.min(...ys), by1 = Math.max(...ys);
  const asp = W / H; let rw = bx1 - bx0, rh = rw / asp; if (rh < by1 - by0) { rh = by1 - by0; rw = rh * asp; }
  const rect = [(bx0 + bx1) / 2 - rw / 2, (by0 + by1) / 2 - rh / 2, rw, rh];
  // view: centred on the polygon's area centroid, grown until a corner leaves the glass
  let cx = 0, cy = 0, A = 0; for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) { const f = poly[j][0] * poly[i][1] - poly[i][0] * poly[j][1]; A += f; cx += (poly[j][0] + poly[i][0]) * f; cy += (poly[j][1] + poly[i][1]) * f; }
  if (Math.abs(A) > 1e-6) { cx /= 3 * A; cy /= 3 * A; } else { cx = (bx0 + bx1) / 2; cy = (by0 + by1) / 2; }
  let lo = 2, hi = rw; const ok = (w) => { const h = w / asp; return [[-1, -1], [1, -1], [1, 1], [-1, 1], [0, -1], [0, 1], [-1, 0], [1, 0]].every(([a, b]) => insidePoly(poly, cx + (a * w) / 2, cy + (b * h) / 2)); };
  for (let k = 0; k < 30; k++) { const mid = (lo + hi) / 2; if (ok(mid)) lo = mid; else hi = mid; }
  const vw = lo * 0.96; const view = [cx - vw / 2, cy - vw / asp / 2, vw, vw / asp];
  return { rect, view };
}
// B's transform so that its first frame shows exactly the end view (landing)
export function landingTransform(g, W, H) {
  const [rx, ry, rw, rh] = g.rect, [vx, vy, vw, vh] = g.view; const zoom = rw / vw;
  const nu = (vx + vw / 2 - rx) / rw, nv = (vy + vh / 2 - ry) / rh;
  return { scale: +zoom.toFixed(5), x: +(-(nu - 0.5) * W * zoom).toFixed(2), y: +(-(nv - 0.5) * H * zoom).toFixed(2) };
}
// tracked affine (frame 0 px → frame at time t px), with correction offsets
export function trackAt(P, t) {
  const tr = P.track; if (!tr?.mats?.length) return [1, 0, 0, 0, 1, 0];
  const k = Math.max(0, Math.min(tr.mats.length - 1, t * tr.fps)); const i = Math.floor(k), f = k - i;
  const a = tr.mats[i], b = tr.mats[Math.min(tr.mats.length - 1, i + 1)];
  const M = a.map((v, j) => v + (b[j] - v) * f);
  const cs = (P.corr || []).slice().sort((x, y) => x.t - y.t);
  if (cs.length) { let dx = cs[0].dx, dy = cs[0].dy; for (let j = 0; j < cs.length; j++) { if (t >= cs[j].t) { dx = cs[j].dx; dy = cs[j].dy; const n = cs[j + 1]; if (n && t < n.t) { const u = (t - cs[j].t) / (n.t - cs[j].t); dx += (n.dx - dx) * u; dy += (n.dy - dy) * u; } } } M[2] += dx; M[5] += dy; }
  return M;
}
const easeFn = (u, e, mode) => { const x = Math.pow(Math.max(0, Math.min(1, u)), e); return mode === 'inout' ? x * x * x * (x * (x * 6 - 15) + 10) : x; };

// state of the effect at time t (seconds from the window start); u_extra = sub-frame offset (s)
export function portalState(P, L, W, H, t) {
  const g = P.geo, tc = L.dur; // window length
  const A = trackAt(P, t);
  const poly = P.poly.map(([x, y]) => app(A, x, y));
  const [rx, ry, rw, rh] = g.rect; const S = [rw, 0, rx, 0, rh, ry];
  const Binv = inv(mul(A, S));
  const view = [[g.view[0], g.view[1]], [g.view[0] + g.view[2], g.view[1]]].map(([x, y]) => app(A, x, y));
  const vwi = Math.hypot(view[1][0] - view[0][0], view[1][1] - view[0][1]);
  const vc = app(A, g.view[0] + g.view[2] / 2, g.view[1] + g.view[3] / 2);
  const sf = Math.max(1.0001, W / vwi);
  const tPush = P.push * tc, tGlow = P.glow * tc;
  let s = 1, gmix = 0, tx = 0, ty = 0;
  if (t >= tPush) {
    const u = Math.min(1, (t - tPush + 1 / (L.fps || 30)) / Math.max(1e-3, tc - tPush));
    s = Math.pow(sf, easeFn(u, P.ease ?? 1.6, P.mode)); gmix = (s - 1) / (sf - 1);
    tx = -s * vc[0] + vc[0] + (W / 2 - vc[0]) * gmix; ty = -s * vc[1] + vc[1] + (H / 2 - vc[1]) * gmix;
  }
  const glow = Math.max(0, Math.min(1, (t - tGlow) / Math.max(1e-3, P.fadeIn ?? 0.25)));
  const gx = Math.max(0, Math.min(1, (gmix - 0.3) / 0.4)); const gw = 1 - gx * gx * (3 - 2 * gx);
  return { poly, Binv, s, tx, ty, gmix, gw, glow };
}

def('portal', { name: { de: 'Fenster-Portal', en: 'Window portal' }, cat: 'custom', before: true, custom: true, glsl: 'vec4 tr(vec2 uv, float p){ return Bt(uv); }',
  // compositor hook: draws A, B (untransformed insert) and the effect with motion-blur sub-frames
  render(comp, L, provider, Pj) {
    const P = L.tr.params || {}; const W = Pj.settings.width, H = Pj.settings.height;
    if (!P.poly?.length || !P.geo) return null;
    const la = comp.drawClipLayer(L.a, L.ltA, provider, Pj) || comp.emptyLayer();
    const bPlain = { ...L.b, transform: { ...L.b.transform, x: 0, y: 0, scale: 1, scaleX: 1, scaleY: 1, rotation: 0, rotX: 0, rotY: 0, cropL: 0, cropR: 0, cropT: 0, cropB: 0 }, tIn: null, tOut: null };
    const lb = comp.drawClipLayer(bPlain, L.ltB, provider, Pj) || comp.emptyLayer();
    const as = comp.temp(), al = comp.temp(); comp.blur(la, as, 2.5 * comp.scale); comp.blur(la, al, 12 * comp.scale);
    const a = clipEnd(L.a); const w0 = a - L.tr.dur; const t = L.ltA + L.a.start - w0;
    const fps = Pj.settings.fps || 30; const ctx = { dur: L.tr.dur, fps };
    const pushing = t >= P.push * L.tr.dur; const K = pushing ? Math.max(1, Math.round(P.sub ?? 16)) : 1;
    let acc = null;
    for (let k = 0; k < K; k++) {
      const ts = K > 1 ? t - (k / (K - 1)) / fps : t;
      const st = portalState(P, ctx, W, H, Math.max(0, ts));
      const flat = new Float32Array(MAXP * 2); st.poly.slice(0, MAXP).forEach(([x, y], i) => { flat[i * 2] = x; flat[i * 2 + 1] = y; }); flat._vec2 = true;
      const out = comp.temp();
      comp.pass('portal', FS_PORTAL, null, out, { u_poly: flat, u_n: Math.min(MAXP, st.poly.length), u_proj: [W, H], u_z: [st.s, st.tx, st.ty], u_r0: [st.Binv[0], st.Binv[1], st.Binv[2]].map((v, i) => v / (i === 2 ? 1 : 1)), u_r1: [st.Binv[3], st.Binv[4], st.Binv[5]], u_glow: st.glow, u_gw: st.gw, u_gmix: st.gmix, u_night: P.night ?? 0.3, u_shade: P.shade ?? 0.38, u_hp: P.hp ?? 0.5, u_lp: P.lp ?? 0.08 }, { u_a: la, u_as: as, u_al: al, u_b: lb });
      if (!acc) acc = out; else { const mixed = comp.temp(); comp.pass('mix', `${GLSL_HEADER} uniform sampler2D u_b; uniform float u_k; void main(){ o = mix(texture(u_tex, v_uv), texture(u_b, v_uv), u_k); }`, acc, mixed, { u_k: 1 / (k + 1) }, { u_b: out }); comp.free(acc, out); acc = mixed; }
    }
    comp.free(la, lb, as, al);
    return acc;
  },
});
