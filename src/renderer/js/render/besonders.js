// "Selbst gemacht" – the Edit Studio effect moments as fixed VELOX tools (1:1 ports of the Python recipes):
//   flyin      transition  vehicle cut out of B's first frame flies over the end of A (speed ramp 3x → 1x), lands exactly
//                          (projects/hawk2/cutout5.py + build_hawk5.py)
//   dive       transition  object cut out of A tips nose-down and dives out of frame, camera banks after it, impact light,
//                          white flash on the drop (projects/event/dive.py)
//   lightson   effect      lights off until a moment, then on with a short bloom that decays (projects/xmas/lights.py)
//   namecard   effect      freeze B/W + dark with a flash, the person in colour with a white rim in front of a huge name
//                          (projects/hobo/build_hobo.py)
// Everything runs in shaders inside the compositor, so preview and export are identical.
import { defineTransition as defTr } from './transitions.js';
import { defineEffect as defFx } from './effects.js';
import { GLSL_HEADER } from './gl.js';
import { clipEnd } from '../core/project.js';
import { cutTexture } from './cutimg.js';

const easeOut = (x) => 1 - Math.pow(1 - x, 3); // VELOX keyframe easeOut (used by the Hobo exposure keyframes)
const cl = (x, a = 0, b = 1) => Math.max(a, Math.min(b, x));

// ------------------------------------------------------------------ FLY-IN
const FS_FLY = `${GLSL_HEADER}
uniform sampler2D u_a; uniform sampler2D u_s; uniform vec2 u_proj; uniform vec2 u_o0; uniform vec2 u_o1; uniform float u_n;
void main(){
  vec2 q = vec2(v_uv.x, 1.0 - v_uv.y) * u_proj; vec4 a = texture(u_a, v_uv); vec4 acc = vec4(0.0); int n = int(u_n);
  for (int i = 0; i < 24; i++){ if (i >= n) break; float f = n > 1 ? float(i) / float(n - 1) : 0.5;
    vec2 uv = (q - mix(u_o0, u_o1, f)) / u_proj; if (uv.x < 0.0 || uv.y < 0.0 || uv.x > 1.0 || uv.y > 1.0) continue; acc += texture(u_s, uv); }
  acc /= float(max(n, 1)); o = acc + a * (1.0 - acc.a);
}`;
// start offset (project px): fully off-screen on the chosen side. dir: 0 = from the left, 1 = right, 2 = top, 3 = bottom
export function flyFrom(P, W, H) {
  const [x0, y0, x1, y1] = P.bbox || [0, 0, W, H]; const d = P.dir ?? 1;
  return d === 0 ? [-(x1 + 0.03 * W), 0] : d === 1 ? [W - x0 + 0.03 * W, 0] : d === 2 ? [0, -(y1 + 0.03 * H)] : [0, H - y0 + 0.03 * H];
}
// speed ramp 3x → 1x over the flight: v(u) ∝ 3 − 2u → s(u) = (3u − u²) / 2 (s(1) = 1 = landed)
export const flyS = (u) => { u = cl(u); return (3 * u - u * u) / 2; };
defTr('flyin', { name: { de: 'Fly-in (Fahrzeug fliegt rein)', en: 'Fly-in (vehicle flies in)' }, cat: 'custom', before: true, custom: true, setup: 'flyinDialog',
  glsl: 'vec4 tr(vec2 uv, float p){ return A(uv); }',
  render(comp, L, provider, Pj) {
    const P = L.tr.params || {}; const W = Pj.settings.width, H = Pj.settings.height;
    const tex = cutTexture(comp, P.cut); if (!tex) return null;
    const la = comp.drawClipLayer(L.a, L.ltA, provider, Pj) || comp.emptyLayer();
    const fps = Pj.settings.fps || 30, dur = L.tr.dur; const w0 = clipEnd(L.a) - dur; const t = L.a.start + L.ltA - w0;
    const from = flyFrom(P, W, H);
    // motion blur like build_hawk5 (motionblur shutter 540°, 24 samples) → span 1.5 frames around the frame time
    const span = ((P.shutter ?? 540) / 360) / fps; const n = Math.max(1, Math.round(P.samples ?? 24));
    const off = (tt) => { const s = flyS((tt + 1 / fps) / dur); return [from[0] * (1 - s), from[1] * (1 - s)]; };
    const out = comp.temp();
    comp.pass('flyin', FS_FLY, null, out, { u_proj: [W, H], u_o0: off(t - span / 2), u_o1: off(Math.min(t + span / 2, dur - 1 / fps)), u_n: n }, { u_a: la, u_s: tex });
    comp.free(la);
    return out;
  },
});

// ------------------------------------------------------------------ STURZFLUG (dive)
const KS = 10; // motion-blur sub-frames (dive.py K)
const FS_DIVE = `${GLSL_HEADER}
uniform sampler2D u_a; uniform sampler2D u_s; uniform sampler2D u_pl; uniform vec2 u_proj;
uniform vec3 u_c0[${KS}]; uniform vec3 u_c1[${KS}]; uniform vec3 u_j0[${KS}]; uniform vec3 u_j1[${KS}];
uniform float u_g; uniform float u_flash; uniform float u_mir;
vec2 refl(vec2 u){ u = abs(u); return 1.0 - abs(1.0 - u); }
vec4 bg(vec2 p){ vec2 uv = refl(p / u_proj); vec4 l = texture(u_a, vec2(uv.x, 1.0 - uv.y)); vec4 pl = texture(u_pl, uv); return l * (1.0 - pl.a) + vec4(pl.rgb, pl.a); }
void main(){
  vec2 q = vec2(v_uv.x, 1.0 - v_uv.y) * u_proj; vec4 acc = vec4(0.0);
  for (int i = 0; i < ${KS}; i++){
    vec3 p3 = vec3(q, 1.0); vec2 sb = vec2(dot(u_c0[i], p3), dot(u_c1[i], p3)); vec4 b = bg(sb);
    vec2 sj = vec2(dot(u_j0[i], p3), dot(u_j1[i], p3)) / u_proj; vec4 j = vec4(0.0);
    if (sj.x >= 0.0 && sj.y >= 0.0 && sj.x <= 1.0 && sj.y <= 1.0) j = texture(u_s, sj);
    acc += b * (1.0 - j.a) + j; }
  vec3 c = acc.rgb / float(${KS});
  if (u_g > 0.0) { // impact light from below (orange), white-out on the last frames
    float gx = u_mir > 0.5 ? u_proj.x - q.x : q.x;
    float r = sqrt(pow((gx - 0.22 * u_proj.x) / (0.55 * u_proj.x), 2.0) + pow((q.y - 1.08 * u_proj.y) / (0.50 * u_proj.y), 2.0));
    float glow = pow(clamp(1.0 - r, 0.0, 1.0), 1.3) * u_g;
    c = c + glow * vec3(1.0, 0.70, 0.35) * 2.8 * (1.0 + 2.0 * u_g);
    if (u_flash > 0.5) c = c + (1.0 - c) * pow(u_g, 3.0);
  }
  o = vec4(clamp(c, 0.0, 1.0), 1.0);
}`;
const FS_WHITE = `${GLSL_HEADER} uniform float u_k; void main(){ vec4 c = texture(u_tex, v_uv); o = vec4(mix(c.rgb, vec3(1.0), u_k), max(c.a, u_k)); }`;
// cv2.getRotationMatrix2D (angle in degrees, CCW positive with y down) as [a,b,c,d,e,f]
function rotM(cx, cy, ang, sc) { const r = (ang * Math.PI) / 180, a = sc * Math.cos(r), b = sc * Math.sin(r); return [a, b, (1 - a) * cx - b * cy, -b, a, b * cx + (1 - a) * cy]; }
const mul3 = (A, B) => [A[0] * B[0] + A[1] * B[3], A[0] * B[1] + A[1] * B[4], A[0] * B[2] + A[1] * B[5] + A[2], A[3] * B[0] + A[4] * B[3], A[3] * B[1] + A[4] * B[4], A[3] * B[2] + A[4] * B[5] + A[5]];
const inv3 = (M) => { const det = M[0] * M[4] - M[1] * M[3]; const a = M[4] / det, b = -M[1] / det, d = -M[3] / det, e = M[0] / det; return [a, b, -(a * M[2] + b * M[5]), d, e, -(d * M[2] + e * M[5])]; };
const mirM = (M, W) => { const S = [-1, 0, W, 0, 1, 0]; return mul3(mul3(S, M), S); }; // mirror left/right
const easeIn = (u, p) => Math.pow(cl(u), p);
// dive.py, all distances in 1080p px scaled to the project; tau in seconds from the tip (window start), tEnd = jet leaves
export function diveMatrices(P, W, H, tau, tEnd, base = true) {
  const k = H / 1080, fps60 = 60; const fr = tau * fps60; // shake is defined in 60 fps frames
  const shake = (amp) => [amp * (0.6 * Math.sin(2 * Math.PI * 13 * fr / fps60 + 0.7) + 0.4 * Math.sin(2 * Math.PI * 21 * fr / fps60 + 2.1)),
    amp * (0.6 * Math.sin(2 * Math.PI * 11 * fr / fps60 + 1.9) + 0.4 * Math.sin(2 * Math.PI * 19 * fr / fps60 + 0.3))];
  const u = tau / tEnd; const e = easeIn(u, 2.0);
  const ramp = cl(fr / 6); // no jump against the untouched frames of A before the window
  const amp = (2.0 + 6.0 * easeIn(u, 1.5)) * k * ramp; const [sx, sy] = shake(amp);
  const Mc = rotM(0.36 * W, 0.97 * H, 7.0 * e * (P.bank ?? 1), 1.0 + 0.38 * e); Mc[2] += sx; Mc[5] += sy - 0.06 * H * e;
  const bs = base ? 1 + 0.012 * ramp : 1; // dive.py base crop (1.2 %), eased in over 6 frames
  Mc[0] *= bs; Mc[1] *= bs; Mc[3] *= bs; Mc[4] *= bs; Mc[2] -= (bs - 1) / 2 * W; Mc[5] -= (bs - 1) / 2 * H;
  const ej = easeIn(u, 2.4); const ang = (P.angle ?? 72) * easeIn(u, 1.6);
  const [CX, CY] = P.center || [W / 2, H / 2];
  const Mj0 = rotM(CX, CY, ang, 1.0 + 0.18 * ej); Mj0[2] += -0.17 * W * ej + sx; Mj0[5] += 0.72 * H * ej + sy;
  const BASE = [bs, 0, -(bs - 1) / 2 * W, 0, bs, -(bs - 1) / 2 * H];
  let C = Mc, J = mul3(BASE, Mj0);
  if (P.dir === 1) { C = mirM(C, W); J = mirM(J, W); }
  return { cam: C, jet: J };
}
defTr('dive', { name: { de: 'Sturzflug in den Drop', en: 'Nosedive into the drop' }, cat: 'custom', before: true, custom: true, setup: 'diveDialog',
  glsl: 'vec4 tr(vec2 uv, float p){ return A(uv); }',
  render(comp, L, provider, Pj) {
    const P = L.tr.params || {}; const W = Pj.settings.width, H = Pj.settings.height; const fps = Pj.settings.fps || 30;
    const cut = clipEnd(L.a), dur = L.tr.dur, w0 = cut - dur; const T = L.a.start + L.ltA; const t = T - w0;
    if (T >= cut - 1e-6) { // white flash on the drop, fades out over B (white.png on its own track, 0.25 s)
      const lb = comp.drawClipLayer(L.b, L.ltB, provider, Pj) || comp.emptyLayer();
      const k = P.flash === false ? 0 : 1 - cl((T - cut) / Math.max(0.01, L.tr.post || 0.25));
      const out = comp.temp(); comp.pass('dive_white', FS_WHITE, lb, out, { u_k: k }); comp.free(lb); return out;
    }
    const sprite = cutTexture(comp, P.cut), plate = cutTexture(comp, P.plate); if (!sprite || !plate) return null;
    const la = comp.drawClipLayer(L.a, L.ltA, provider, Pj) || comp.emptyLayer();
    const tEnd = Math.max(0.1, dur - 5 / 60), tGlow = dur - 9 / 60;
    const c0 = new Float32Array(KS * 3), c1 = new Float32Array(KS * 3), j0 = new Float32Array(KS * 3), j1 = new Float32Array(KS * 3);
    for (let s = 0; s < KS; s++) {
      const tau = Math.max(0, t + (-0.5 + (s + 0.5) / KS) / fps);
      const { cam, jet } = diveMatrices(P, W, H, tau, tEnd);
      const ci = inv3(cam), ji = inv3(jet);
      c0.set([ci[0], ci[1], ci[2]], s * 3); c1.set([ci[3], ci[4], ci[5]], s * 3); j0.set([ji[0], ji[1], ji[2]], s * 3); j1.set([ji[3], ji[4], ji[5]], s * 3);
    }
    for (const a of [c0, c1, j0, j1]) a._vec3 = true;
    const g = t >= tGlow ? Math.pow(cl((t - tGlow + 1 / fps) / Math.max(1e-3, dur - tGlow)), 2) : 0;
    const out = comp.temp();
    comp.pass('dive', FS_DIVE, null, out, { u_proj: [W, H], u_c0: c0, u_c1: c1, u_j0: j0, u_j1: j1, u_g: g, u_flash: P.flash === false ? 0 : 1, u_mir: P.dir === 1 ? 1 : 0 }, { u_a: la, u_s: sprite, u_pl: plate });
    comp.free(la);
    return out;
  },
});

// ------------------------------------------------------------------ LICHTER AN (lights switch on)
const R = (k, de, en, min, max, def, step = 0.01) => ({ k, de, en, type: 'range', min, max, def, step });
const LIGHT_MASK = `float sm(float a, float b, float x){ float t = clamp((x - a) / (b - a), 0.0, 1.0); return t * t * (3.0 - 2.0 * t); }
  vec2 lmask(vec3 c){ float y = dot(c, vec3(0.2126, 0.7152, 0.0722)); float warm = sm(u_warm0, u_warm1, c.r - c.b);
    return vec2(sm(u_y0, u_y1, y) * warm, sm(0.16, u_y0 + 0.05, y) * warm); }`;
defFx('lightson', {
  name: { de: 'Lichter gehen an (auf dem Beat)', en: 'Lights switch on (on the beat)' }, cat: 'custom', setup: 'lightsOn',
  params: [R('on', 'Zeitpunkt (s im Clip)', 'Moment (s in clip)', 0, 60, 0.5, 0.001), R('bloom', 'Leuchten', 'Bloom', 0, 2, 0.55), R('decay', 'Abklingzeit (s)', 'Decay (s)', 0.02, 2, 0.22),
    R('y0', 'Schwelle (Helligkeit)', 'Threshold (brightness)', 0, 1, 0.42), R('y1', 'Schwelle oben', 'Threshold top', 0, 1, 0.78), R('warm0', 'Wärme ab', 'Warmth from', -0.5, 0.5, 0), R('warm1', 'Wärme voll', 'Warmth full', -0.5, 0.5, 0.10),
    R('amount', 'Aus-Stärke', 'Off amount', 0, 1, 1)],
  passes(ctx, src, dst, P) {
    const U = { u_y0: P.y0, u_y1: P.y1, u_warm0: P.warm0, u_warm1: P.warm1, u_amount: P.amount };
    const HDR = `${GLSL_HEADER} uniform float u_y0, u_y1, u_warm0, u_warm1, u_amount; ${LIGHT_MASK}`;
    if (ctx.lt < P.on) { // lights_off()
      ctx.runShader('lights_off', `${HDR} void main(){ vec4 s = unpm(tex(v_uv)); vec3 f = s.rgb; vec2 m = lmask(f);
        float k = clamp(0.88 * m.x + 0.55 * m.y, 0.0, 0.92) * u_amount; float grey = (f.r + f.g + f.b) / 3.0;
        vec3 d = f * (1.0 - k); d = d * (1.0 - 0.5 * k) + grey * (1.0 - k) * 0.5 * k;
        o = pm(vec4(clamp(d * (1.0 - 0.10 * u_amount), 0.0, 1.0), s.a)); }`, src, dst, U);
      return;
    }
    const strength = P.bloom * Math.exp(-(ctx.lt - P.on) / Math.max(0.01, P.decay));
    if (strength <= 0.02) { ctx.runShader('copy_l', `${GLSL_HEADER} void main(){ o = tex(v_uv); }`, src, dst); return; }
    // bloom(): core-masked light, Gaussian σ 5 and 16 px at quarter-4K (= 20 / 64 px at 4K)
    const core = ctx.temp(), b1 = ctx.temp(), b2 = ctx.temp(); const k = ctx.w / 3840;
    ctx.runShader('lights_core', `${HDR} void main(){ vec4 s = unpm(tex(v_uv)); o = vec4(s.rgb * lmask(s.rgb).x * s.a, s.a); }`, src, core, U);
    ctx.blur(core, b1, 2 * 20 * k); ctx.blur(core, b2, 2 * 64 * k);
    ctx.runShader('lights_on', `${GLSL_HEADER} uniform sampler2D u_b1; uniform sampler2D u_b2; uniform float u_s;
      void main(){ vec4 s = tex(v_uv); vec3 g = texture(u_b1, v_uv).rgb + 0.6 * texture(u_b2, v_uv).rgb; o = vec4(clamp(s.rgb + u_s * g * s.a, 0.0, 1.0), s.a); }`, src, dst, { u_s: strength }, { u_b1: b1, u_b2: b2 });
    ctx.free(core, b1, b2);
  },
});

// ------------------------------------------------------------------ NAMENS-KARTE (name card)
const textCache = new Map();
function nameCanvas(P, w, h, s) {
  const key = [P.name, P.size, P.x, P.y, w, h, P.font].join('|'); let cv = textCache.get(key);
  if (cv) return { cv, key };
  cv = document.createElement('canvas'); cv.width = w; cv.height = h; const g = cv.getContext('2d');
  g.font = `400 ${P.size * s}px "${P.font || 'Impact'}"`; g.fillStyle = '#ffffff'; g.textAlign = 'center'; g.textBaseline = 'alphabetic';
  const asc = g.measureText('H').actualBoundingBoxAscent; // the y param is the centre of the caps (build_hobo NAME layout)
  g.fillText(String(P.name || '').toUpperCase(), P.x * s, P.y * s + asc / 2);
  if (textCache.size > 12) textCache.clear(); textCache.set(key, cv);
  return { cv, key };
}
const FLASH = 0.12;
defFx('namecard', {
  name: { de: 'Namens-Karte (Freisteller vor Namen)', en: 'Name card (cutout in front of name)' }, cat: 'custom', setup: 'nameCardDialog',
  params: [{ k: 'name', de: 'Name', en: 'Name', type: 'text', def: 'NAME' }, R('size', 'Schriftgröße (px)', 'Font size (px)', 40, 900, 340, 1), R('x', 'Name Mitte X (px)', 'Name centre X (px)', -500, 4500, 1425, 1), R('y', 'Name Mitte Y (px)', 'Name centre Y (px)', -500, 4500, 300, 1),
    R('dim', 'Abdunkeln (Blenden)', 'Darken (stops)', -4, 0, -1.152), R('contrast', 'Kontrast SW', 'B/W contrast', -1, 1, 0.15), R('outline', 'Rand (px)', 'Rim (px)', 0, 30, 5, 0.5)],
  passes(ctx, src, dst, P, { fx } = {}) {
    const lt = ctx.lt; const u = cl(lt / FLASH);
    const eBg = lt < FLASH ? 0.9 + (P.dim - 0.9) * easeOut(u) : P.dim; // exposure kf 0.9 → dim (easeOut over the flash)
    const eCut = lt < FLASH ? 0.9 + (0.3219 - 0.9) * easeOut(u) : 0.3219;
    const s = ctx.scale; const { cv, key } = nameCanvas(P, ctx.w, ctx.h, s);
    const nameTex = ctx.uploadCanvas('namecard_' + key, cv);
    const tex = fx?.data?.cut ? cutTexture(ctx.comp, fx.data.cut) : null;
    ctx.runShader('namecard', `${GLSL_HEADER} uniform sampler2D u_n; uniform sampler2D u_c; uniform float u_hasc, u_eb, u_ec, u_con, u_ow;
      void main(){ vec4 s = unpm(tex(v_uv)); float L = luma(s.rgb); L = (L - 0.5) * (1.0 + u_con) + 0.5;
        vec4 bg = pm(vec4(clamp(vec3(L), 0.0, 1.0) * exp2(u_eb), s.a));
        vec2 iuv = vec2(v_uv.x, 1.0 - v_uv.y); vec4 nm = texture(u_n, iuv); vec4 out1 = nm + bg * (1.0 - nm.a);
        if (u_hasc > 0.5) { vec4 c = texture(u_c, iuv); c.rgb *= exp2(u_ec); float a = 0.0;
          for (int i = 0; i < 16; i++){ float ang = float(i) * 0.3927; a = max(a, texture(u_c, iuv + vec2(cos(ang), sin(ang)) * u_ow * u_scale / u_res).a); }
          vec4 lay = c + vec4(vec3(a), a) * (1.0 - c.a); out1 = lay + out1 * (1.0 - lay.a); }
        o = out1; }`, src, dst, { u_hasc: tex ? 1 : 0, u_eb: eBg, u_ec: eCut, u_con: P.contrast, u_ow: P.outline }, { u_n: nameTex, u_c: tex || nameTex });
  },
});
