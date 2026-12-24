// Pictures of a video file for the export and for single frames. One FFmpeg run goes through the file once and hands out
// exactly the pictures that were ordered, in their original colours (NV12 / planar 4:2:0, the GPU converts them exactly).
// A Rockstar recording has a single keyframe: every new start would have to decode it from the very beginning again.
import { FFMPEG, FFPROBE, vpxAlpha } from './ffmpeg.js';
const { spawn, execFile } = require('child_process');
const net = require('net');
const fs = require('fs');
const os = require('os');

// ------------------------------------------------------------------ what the pictures of a file look like
const KRKB = { bt709: [0.2126, 0.0722], smpte170m: [0.299, 0.114], bt470bg: [0.299, 0.114], fcc: [0.3, 0.11], smpte240m: [0.212, 0.087], bt2020nc: [0.2627, 0.0593], bt2020c: [0.2627, 0.0593] };
const HW = ['h264', 'hevc', 'vp9', 'av1'], broken = new Set(); // files the graphics card failed to decode in this session; the others still get their chance: a damaged one must not slow them down
function describe(v) {
  const pix = v?.pix_fmt || '', codec = v?.codec_name || '', tag = (k) => v?.tags?.[k] ?? v?.tags?.[k.toUpperCase()], turned = +((v?.side_data_list || []).find((x) => x.rotation !== undefined)?.rotation ?? tag('rotate') ?? 0) % 360 !== 0;
  const alpha = /^vp[89]$/.test(codec) && String(tag('alpha_mode') ?? '') === '1', yuv = !alpha && /^(yuv420p|yuvj420p|nv12)$/.test(pix);
  // no colour matrix written down: guessed like the browser does it (SD = BT.601, HD = BT.709), so that the export looks like the preview
  const space = KRKB[v?.color_space] ? v.color_space : (v?.height || 1080) < 720 ? 'smpte170m' : 'bt709';
  const [h, mi, s] = String(tag('duration') || '').split(':').map(Number), dur = +v?.duration || (s >= 0 ? h * 3600 + mi * 60 + s : 0); // of the pictures alone: the sound may go on longer
  return { codec, pix, dur, yuv, alpha, clear: alpha || /^(yuva|gbrap|rgba|bgra|argb|abgr|ya\d|pal8)/.test(pix), space, size: (v?.width || 1920) * (v?.height || 1080), k: KRKB[space], full: v?.color_range === 'pc' || /^yuvj/.test(pix), rgb: /^(gbr|rgb|bgr|argb|abgr|0rgb|0bgr|pal8|gray|ya|mono)/.test(pix), hw: yuv && !turned && !/^(tt|bb|tb|bt)$/.test(v?.field_order || '') && HW.includes(codec) && (v?.width || 0) * (v?.height || 0) > 2.5e6 && process.platform === 'win32' };
}
const infos = new Map();
export function pictureInfo(file) {
  let st = { size: 0, mtimeMs: 0 }; try { st = fs.statSync(file); } catch {}
  const key = `${file}|${st.size}|${st.mtimeMs}`; let p = infos.get(key);
  if (!p) { p = new Promise((resolve) => execFile(FFPROBE, ['-v', 'error', '-select_streams', 'v', '-show_streams', '-of', 'json', file], { windowsHide: true, maxBuffer: 1 << 25 }, (err, out) => { let v = null; try { v = JSON.parse(out).streams.find((s) => !s.disposition?.attached_pic); } catch {} resolve(describe(v)); })); infos.set(key, p); }
  return p;
}

// ------------------------------------------------------------------ colours, whenever FFmpeg has to make RGB or gets RGB
// Left alone it rounds every tone down, and takes the old SD table for a recording without a valid label. Rockstar exports are such recordings
// (they carry 255 instead of 1): strong reds came out up to 11 steps darker than in the preview. So both ways always say what is meant.
const EXACT = ':flags=bicubic+accurate_rnd+full_chroma_int';
export const LABEL = 'setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709'; // on the pictures themselves: as mere output options FFmpeg would convert once more
export const toRgb = (info) => (info.rgb ? '' : `:in_color_matrix=${info.space.replace(/^bt2020n?c$/, 'bt2020').replace('bt470bg', 'bt470')}:in_range=${info.full ? 'pc' : 'tv'}`) + EXACT; // goes behind scale=w:h
export const fromRgb = (pix = 'yuv420p') => `scale=out_color_matrix=bt709:out_range=tv${EXACT}+full_chroma_inp,format=${pix},${LABEL}`;

// ------------------------------------------------------------------ keyframes, read from the index of an MP4/MOV without touching its pictures
// → times in seconds, 'all' = every picture is one, null = not known
function* boxes(b, from, to) {
  for (let i = from; i + 8 <= to;) { let n = b.readUInt32BE(i), h = 8; const type = b.toString('latin1', i + 4, i + 8); if (n === 1) { n = Number(b.readBigUInt64BE(i + 8)); h = 16; } else if (n === 0) n = to - i; if (n < h || i + n > to) return; yield [type, i + h, i + n]; i += n; }
}
const inside = (b, r, ...path) => { for (const p of path) { let hit = null; if (r) for (const [t, a, e] of boxes(b, r[0], r[1])) if (t === p) { hit = [a, e]; break; } r = hit; } return r; };
function readKeys(file) {
  let fd; try { fd = fs.openSync(file, 'r'); } catch { return null; }
  try {
    const size = fs.fstatSync(fd).size, get = (at, n) => { const b = Buffer.alloc(n); return b.subarray(0, fs.readSync(fd, b, 0, n, at)); }; let moov = null;
    for (let at = 0, k = 0; at + 8 <= size && k < 200; k++) { const h = get(at, 16), type = h.toString('latin1', 4, 8); let n = h.readUInt32BE(0); if (n === 1) n = Number(h.readBigUInt64BE(8)); else if (n === 0) n = size - at; if (n < 8 || (!at && type !== 'ftyp' && type !== 'moov' && type !== 'mdat' && type !== 'wide')) return null; if (type === 'moov') { if (n > 2e8) return null; moov = get(at, n); break; } at += n; }
    if (!moov) return null; const [, a0, e0] = [...boxes(moov, 0, moov.length)][0]; if (inside(moov, [a0, e0], 'mvex')) return null; // in pieces: the index is elsewhere
    for (const [t, a, e] of boxes(moov, a0, e0)) {
      if (t !== 'trak') continue; const md = inside(moov, [a, e], 'mdia'), hd = inside(moov, md, 'hdlr'); if (!hd || moov.toString('latin1', hd[0] + 8, hd[0] + 12) !== 'vide') continue;
      const mh = inside(moov, md, 'mdhd'), st = inside(moov, md, 'minf', 'stbl'), tts = inside(moov, st, 'stts'), ss = inside(moov, st, 'stss'); if (!mh || !tts) return null; if (!ss) return 'all';
      const scale = moov.readUInt32BE(mh[0] + (moov[mh[0]] === 1 ? 20 : 12)) || 1, nk = moov.readUInt32BE(ss[0] + 4), nt = moov.readUInt32BE(tts[0] + 4), out = []; let i = 0, first = 1, time = 0;
      for (let k = 0; k < nk && i < nt; k++) { const no = moov.readUInt32BE(ss[0] + 8 + 4 * k); for (; i < nt; i++) { const c = moov.readUInt32BE(tts[0] + 8 + 8 * i), d = moov.readUInt32BE(tts[0] + 12 + 8 * i); if (no < first + c) { out.push((time + (no - first) * d) / scale); break; } first += c; time += c * d; } }
      return out.length ? out : null;
    }
    return null;
  } catch { return null; } finally { try { fs.closeSync(fd); } catch {} }
}
const keysOf = new Map();
export function keyTimes(file) { let st; try { st = fs.statSync(file); } catch { return null; } const key = `${file}|${st.size}|${st.mtimeMs}`; if (!keysOf.has(key)) keysOf.set(key, readKeys(file)); return keysOf.get(key); }
// how many seconds FFmpeg has to decode before it reaches this place in a file it opens anew
export function leadIn(file, t) { const k = keyTimes(file); if (k === 'all') return 0; if (!k) return Math.min(t, 2); let best = 0; for (const x of k) if (x <= t) best = x; else break; return t - best; }

// ------------------------------------------------------------------ which parts of a file can be read in one go
// uses: in the order of the timeline, { file, w, h, F, parts: [[first, last], …] picture numbers, from, to: timeline pictures }
export function readPlan(uses, lead = leadIn) {
  const runs = [];
  for (const u of uses) {
    const lo = u.parts[0][0], hi = u.parts[u.parts.length - 1][1]; let best = null, cost = lead(u.file, lo / u.F) + 0.15; // a new start costs a little by itself
    for (const r of runs) if (r.file === u.file && r.w === u.w && r.h === u.h && r.to < u.from && r.last <= lo) { const gap = (lo - r.last) / u.F; if (gap < cost) { cost = gap; best = r; } } // free by then, and still before this part
    if (!best) runs.push(best = { file: u.file, w: u.w, h: u.h, F: u.F, parts: [], from: u.from, to: u.to, last: hi });
    for (const [a, b] of u.parts) { const p = best.parts[best.parts.length - 1]; if (p && a <= p[1] + 1) p[1] = Math.max(p[1], b); else best.parts.push([a, b]); }
    best.to = u.to; best.last = hi; u.run = best;
  }
  // a command line has an end: many small parts are joined over their smallest gaps (the pictures between are read and left out)
  for (const r of runs) for (let max = 1; r.parts.length > 700; max *= 2) { const out = []; for (const p of r.parts) { const q = out[out.length - 1]; if (q && p[0] - q[1] <= max + 1) q[1] = p[1]; else out.push(p); } r.parts = out; }
  return runs;
}

// ------------------------------------------------------------------ the reader
let serial = 0;
export class FrameReader {
  // parts: [[first, last], …] numbers of the pictures at `fps`, rising; the last one may be Infinity (read on as long as asked)
  // soft: decode on the processor even if the graphics card could; onIdle: called when there is nothing to do for the moment;
  // pace: how fast card and processor got through their last long search (pixels per millisecond), kept up to date for all readers of one export
  constructor(file, { width, height, fps, parts, info, room = 6, soft = false, onIdle = null, pace = {} }) {
    this.file = file; this.w = width & ~1; this.h = height & ~1; this.fps = fps; this.info = info; this.room = room; this.onIdle = onIdle; this.pace = pace; this.id = ++serial;
    this.yuv = info.yuv; this.size = this.yuv ? this.w * this.h * 3 / 2 : this.w * this.h * 4; this.hw = info.hw && !soft && !broken.has(file); this.dec = info.alpha ? vpxAlpha(info.codec) : [];
    this.queue = []; this.spare = []; this.frame = null; this.no = -1; this.waiters = []; this.again = 0; this._from(parts);
  }
  get img() { return { data: this.frame, width: this.w, height: this.h, yuv: this.yuv ? this.fmt : null, clear: this.info.clear, k: this.info.k, full: this.info.full, idx: this.id + '.' + this.run.no + '.' + this.no }; }
  get working() { return !this.ended && !this.held && this.coming !== null; } // on its way to a picture; otherwise enough of them are waiting
  _from(parts) { this.held = false; this.parts = parts; this.at = 0; this.coming = parts[0][0]; this.queue.length = 0; this._start(); }
  _start() {
    const F = this.fps, I = this.info, a = this.coming, lead = Array.isArray(keyTimes(this.file)) ? leadIn(this.file, a / F) : 0;
    this.stop(); const run = this.run = { no: ++serial, got: 0, code: null, eof: false, since: performance.now(), px: lead > 1.5 ? lead * F * I.size : 0 }; this.ended = false; this.fmt = this.hw ? 'nv12' : 'yuv420p';
    const left = [[a, this.parts[this.at][1]], ...this.parts.slice(this.at + 1)], count = left.reduce((s, [x, y]) => s + y - x + 1, 0), at = Math.max(0, (a - 0.5) / F);
    // everything from the keyframe on goes through fps: where a recording has gaps, it still knows the picture that is showing
    const vf = [`fps=${F}:start_time=${(a / F).toFixed(6)}`]; if (left.length > 1) vf.push(`select='${left.map(([x, y]) => (x === y ? `eq(pts,${x})` : y === Infinity ? `gte(pts,${x})` : `between(pts,${x},${y})`)).join('+')}'`);
    if (this.hw) vf.push('hwdownload', 'format=nv12');
    const size = `scale=${this.w}:${this.h}`, q = I.full ? 'pc' : 'tv'; if (this.yuv) vf.push(`${size}:in_range=${q}:out_range=${q}:flags=bicubic+accurate_rnd`, `format=${this.fmt}${I.full && !this.hw ? '|yuvj420p' : ''}`); // the numbers stay as they are, only the size may change
    else vf.push(size + toRgb(I), 'format=rgba');
    const args = ['-hide_banner', '-v', 'error', '-nostdin', '-filter_threads', '0', '-copyts', '-start_at_zero', ...(this.hw ? ['-hwaccel', 'd3d11va', '-hwaccel_output_format', 'd3d11'] : []), ...(at > 0 ? ['-noaccurate_seek', '-ss', at.toFixed(6)] : []), '-reinit_filter', '0', ...this.dec, '-i', this.file, '-an', '-sn', '-dn',
      '-vf', vf.join(','), '-fps_mode', 'passthrough', ...(Number.isFinite(count) ? ['-frames:v', String(count)] : []), '-threads', '1', '-f', 'rawvideo', '-avioflags', 'direct', 'pipe:1']; // one thread for the output: with several it keeps the last pictures of a part back until the next part has been found (the filters would follow this number, so they get theirs above)
    const proc = this.proc = spawn(FFMPEG, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }); try { os.setPriority(proc.pid, os.constants.priority[this.hw ? 'PRIORITY_NORMAL' : 'PRIORITY_BELOW_NORMAL']); } catch {} // the PC stays usable; a search on the card needs little of the processor and must not starve beside a busy program
    let err = ''; proc.stderr.on('data', (d) => { if (err.length < 4000) err += d; }); run.err = () => err.trim();
    this.cur = this._buffer(); this.off = 0;
    const eof = () => { run.eof = true; this._over(run); }, h = proc.stdout._handle;
    if (h && typeof h.useUserBuffer === 'function') { // straight into the picture's memory, without a detour through thousands of small buffers
      proc.stdout._handle = null; const s = this.sock = new net.Socket({ handle: h, readable: true, writable: false, onread: { buffer: () => this.cur.subarray(this.off), callback: (n) => (run === this.run ? this._got(run, n) : false) } });
      s.on('end', eof); s.on('close', eof); s.on('error', eof); s.resume();
    } else {
      const s = this.sock = proc.stdout; s.on('data', (d) => { if (run !== this.run) return; let on = true; for (let i = 0; i < d.length;) { const n = Math.min(d.length - i, this.size - this.off); d.copy(this.cur, this.off, i, i + n); i += n; on = this._got(run, n); } if (!on) s.pause(); }); s.on('end', eof); s.on('error', eof);
    }
    proc.on('exit', (c) => { run.code = c ?? -1; this._over(run); }); proc.on('error', () => { run.code = -1; run.eof = true; this._over(run); });
  }
  _buffer() { return this.spare.pop() || Buffer.allocUnsafeSlow(this.size); }
  _got(run, n) {
    this.off += n; if (this.off < this.size) return true;
    this.off = 0; if (this.coming === null) return true; // more than was ordered: left out
    this.queue.push({ no: this.coming, data: this.cur }); this.cur = this._buffer();
    if (this.coming < this.parts[this.at][1]) this.coming++; else this.coming = ++this.at < this.parts.length ? this.parts[this.at][0] : null;
    if (!run.got++ && run.px) this.pace[this.hw ? 'hw' : 'sw'] = run.px / (performance.now() - run.since); this._wake();
    this.held = this.queue.length >= this.room; if (!this.working) this.onIdle?.(); return !this.held;
  }
  _over(run) { // both the pipe and the program have to be through
    if (run !== this.run || !run.eof || run.code === null || this.ended) return;
    if (this.coming !== null && (run.code !== 0 || !run.got)) { // failed, or nothing came at all: once more the plain way, from the first missing picture on
      if (this.hw) { broken.add(this.file); this.hw = false; console.warn('decoding on the graphics card failed, software takes over:', run.err()); return this._start(); }
      if (this.dec.length && !run.got) { this.dec = []; return this._start(); }
      if (run.code !== 0 && ++this.again < 3 && fs.existsSync(this.file)) return this._start();
      if (run.err()) console.warn('reader', this.file, run.err());
    }
    this.ended = true; this._wake(); this.onIdle?.();
  }
  // Another program may be keeping the processor busy (a game, say). Would the card, although it has to begin anew, save k times the time it needs?
  // Nobody can see how far a search has got: a bit more than double the time already spent is taken for the whole.
  late(k) {
    const r = this.run, p = this.pace; if (this.hw || !this.info.hw || broken.has(this.file) || !r.px || r.got || !this.working) return false;
    const age = performance.now() - r.since, all = Math.max(age * 2.3, p.sw ? r.px / p.sw : 0); return all - age > k * (r.px / (p.hw || 1.2e6) + 200);
  }
  toCard() { const r = this.run, p = this.pace; p.sw = Math.min(p.sw || Infinity, r.px / (performance.now() - r.since) / 2.3); this.hw = true; this._start(); }
  _wake() { const w = this.waiters; this.waiters = []; w.forEach((f) => f()); }
  // the picture with this number; if the file has no such picture, the last one before it
  async get(no) {
    const open = this.parts[this.parts.length - 1][1] === Infinity;
    if (no < this.no || (open && no > Math.max(this.no, this.coming ?? 0) + this.fps * 4)) { this.no = -1; if (this.frame) { this.spare.push(this.frame); this.frame = null; } this._from([[no, Infinity]]); } // back, or far ahead: a new start is quicker
    for (;;) {
      while (this.queue.length && (this.queue[0].no <= no || !this.frame)) { if (this.frame && this.spare.length < this.room) this.spare.push(this.frame); const x = this.queue.shift(); this.frame = x.data; this.no = x.no; }
      if (this.held && this.queue.length < this.room / 2) { this.held = false; this.sock?.resume(); }
      if (this.no >= no || this.queue.length || this.ended || this.coming === null) return this.ended && this.parts.some((p) => p[0] <= no && no <= p[1] && this.no < p[0]) ? null : this.frame; // the file ended before this part: nothing rather than another shot
      await new Promise((r) => this.waiters.push(r));
    }
  }
  stop() { const p = this.proc, s = this.sock; this.proc = this.sock = null; if (p) { try { p.kill('SIGKILL'); } catch {} } if (s) { try { s.destroy(); } catch {} } }
  kill() { this.run = { no: 0 }; this.ended = true; this.stop(); this.queue.length = this.spare.length = 0; this._wake(); }
}
