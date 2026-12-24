// Pictures in and out of the compositor in the colours of the video itself (BT.709 4:2:0) instead of RGB: a third of the
// data, and no conversion by FFmpeg that rounds every colour down. In → RGB → out gives the same numbers back.
const HEAD = `#version 300 es
precision highp float; precision highp int; precision highp sampler2D;
out vec4 o;
vec4 r8(vec4 c){ return floor(clamp(c, 0.0, 1.0) * 255.0 + 0.5) / 255.0; }
`;
// 4:2:0 → RGB. Colour samples sit on the even columns, between two rows. The two rows of one sample keep its mean, so the way back finds it again.
const FS_YUV = `${HEAD}uniform sampler2D u_y, u_c, u_v; uniform float u_nv, u_full; uniform vec2 u_k;
vec2 ch(ivec2 p){ p = clamp(p, ivec2(0), textureSize(u_c, 0) - 1); return u_nv > 0.5 ? texelFetch(u_c, p, 0).rg : vec2(texelFetch(u_c, p, 0).r, texelFetch(u_v, p, 0).r); }
vec2 col(ivec2 c, float s){ return ch(c) + s * (ch(c - ivec2(0, 1)) - ch(c + ivec2(0, 1))); }
void main(){
  ivec2 p = ivec2(gl_FragCoord.xy), c = p / 2; float s = p.y - c.y * 2 == 0 ? 0.125 : -0.125;
  vec2 uv = p.x - c.x * 2 == 0 ? col(c, s) : 0.5 * (col(c, s) + col(c + ivec2(1, 0), s));
  float y = texelFetch(u_y, p, 0).r * 255.0; uv = uv * 255.0 - 128.0;
  if (u_full > 0.5) { y /= 255.0; uv /= 255.0; } else { y = (y - 16.0) / 219.0; uv /= 224.0; }
  float kr = u_k.x, kb = u_k.y, kg = 1.0 - kr - kb;
  o = r8(vec4(y + 2.0 * (1.0 - kr) * uv.y, y - 2.0 * (kb * (1.0 - kb) * uv.x + kr * (1.0 - kr) * uv.y) / kg, y + 2.0 * (1.0 - kb) * uv.x, 1.0)); }`;
// RGB (lowest row first) → NV12, four bytes per target pixel, top row first
const FS_NV12 = `${HEAD}uniform sampler2D u_tex; ivec2 S;
const vec3 K = vec3(0.2126, 0.7152, 0.0722);
vec3 px(int x, int y){ return texelFetch(u_tex, ivec2(clamp(x, 0, S.x - 1), S.y - 1 - y), 0).rgb; }
float luma(int x, int y){ return (16.0 + 219.0 * dot(px(x, y), K)) / 255.0; }
vec2 chroma(int i, int j){ int x = i * 2, y = j * 2; vec3 s = vec3(0.0);
  for (int r = 0; r < 2; r++) s += 6.0 * px(x, y + r) + 2.0 * (px(x - 1, y + r) + px(x + 1, y + r)) - px(x - 2, y + r) - px(x + 2, y + r);
  s /= 16.0; float l = dot(s, K); return (128.0 + 224.0 * vec2((s.b - l) / 1.8556, (s.r - l) / 1.5748)) / 255.0; }
void main(){ S = textureSize(u_tex, 0); ivec2 p = ivec2(gl_FragCoord.xy);
  if (p.y < S.y) { int x = p.x * 4; o = r8(vec4(luma(x, p.y), luma(x + 1, p.y), luma(x + 2, p.y), luma(x + 3, p.y))); }
  else { int i = p.x * 2, j = p.y - S.y; o = r8(vec4(chroma(i, j), chroma(i + 1, j))); } }`;

function plane(g, w, h, two) {
  const gl = g.gl, t = g.newTexture(0, 0, 'nearest'); gl.texImage2D(gl.TEXTURE_2D, 0, two ? gl.RG8 : gl.R8, w, h, 0, two ? gl.RG : gl.RED, gl.UNSIGNED_BYTE, null); return { ...t, w, h, f: two ? gl.RG : gl.RED };
}
// uploads a 4:2:0 picture { data, width, height, yuv, k, full } and converts it into the texture of e
export function fromYuv(comp, e, img) {
  const g = comp.g, gl = g.gl, { width: w, height: h, data } = img, nv = img.yuv === 'nv12', key = `${w}x${h}${img.yuv}`, all = (comp.planes ||= new Map()); let P = all.get(key);
  if (!P) { if (all.size > 5) { for (const q of all.values()) for (const t of q) gl.deleteTexture(t.tex); all.clear(); } P = nv ? [plane(g, w, h), plane(g, w / 2, h / 2, true)] : [plane(g, w, h), plane(g, w / 2, h / 2), plane(g, w / 2, h / 2)]; all.set(key, P); }
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false); gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1); let at = 0;
  for (const t of P) { const n = t.w * t.h * (t.f === gl.RG ? 2 : 1); gl.bindTexture(gl.TEXTURE_2D, t.tex); gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, t.w, t.h, t.f, gl.UNSIGNED_BYTE, data, at); at += n; }
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4); gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
  const T = e.tex; if (!T.fb || T.w !== w || T.h !== h) {
    gl.bindTexture(gl.TEXTURE_2D, T.tex); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null); T.w = w; T.h = h;
    T.fb ||= gl.createFramebuffer(); gl.bindFramebuffer(gl.FRAMEBUFFER, T.fb); gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, T.tex, 0);
  }
  comp.pass('yuv', FS_YUV, null, T, { u_k: img.k, u_full: img.full ? 1 : 0, u_nv: nv ? 1 : 0 }, { u_y: P[0], u_c: P[1], u_v: P[2] || P[1] });
}

// gives the browser a turn without the 4 ms a timer would cost
const ch = new MessageChannel(), due = []; ch.port1.onmessage = () => due.shift()?.();
export const breathe = () => new Promise((r) => { due.push(r); ch.port2.postMessage(0); });

// Finished pictures on their way out: the graphics card packs them and hands them over while it already draws the next ones.
// nv12: 1.5 bytes per pixel, top row first; otherwise RGBA with the lowest row first.
export class PictureOut {
  constructor(comp, W, H, nv12) { this.comp = comp; this.nv12 = nv12; this.w = nv12 ? W / 4 : W; this.h = nv12 ? H * 1.5 : H; this.bytes = this.w * this.h * 4; this.free = []; this.wait = []; }
  get length() { return this.wait.length; }
  push(target) {
    const { comp } = this, g = comp.g, gl = g.gl; let t = target; if (this.nv12) { t = g.target(this.w, this.h); comp.pass('nv12', FS_NV12, target, t); }
    let b = this.free.pop(); if (!b) { b = gl.createBuffer(); gl.bindBuffer(gl.PIXEL_PACK_BUFFER, b); gl.bufferData(gl.PIXEL_PACK_BUFFER, this.bytes, gl.STREAM_READ); } else gl.bindBuffer(gl.PIXEL_PACK_BUFFER, b);
    g.bind(t); gl.readPixels(0, 0, this.w, this.h, gl.RGBA, gl.UNSIGNED_BYTE, 0); gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null); if (t !== target) g.release(t);
    this.wait.push({ b, sync: gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0) }); gl.flush();
  }
  async pull(dst) { // the oldest picture, as soon as it is there
    const gl = this.comp.g.gl, x = this.wait.shift();
    for (let i = 0; ; i++) { const s = gl.clientWaitSync(x.sync, 0, 0); if (s === gl.ALREADY_SIGNALED || s === gl.CONDITION_SATISFIED) break; if (s === gl.WAIT_FAILED || gl.isContextLost()) throw new Error('WebGL: ' + (gl.isContextLost() ? 'context lost' : 'wait failed')); if (i < 40) await breathe(); else await new Promise((r) => setTimeout(r, 1)); }
    gl.deleteSync(x.sync); gl.bindBuffer(gl.PIXEL_PACK_BUFFER, x.b); gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, dst); gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null); this.free.push(x.b); return dst;
  }
}
