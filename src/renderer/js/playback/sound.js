// Sound of the preview. A media element starts when it likes: 70 to 115 ms after the picture, an OGG even half a second, and it
// does not tell. So every sound is decoded by FFmpeg exactly like for the export, in parts of a few seconds, and handed to Web
// Audio together with the sample it has to begin on. The clock of the preview follows what comes out of the loudspeaker.
import { SR, soundCut, clipSound, plainSound, cleaning } from '../core/sound.js';
import { clipEnd, avgSpeed } from '../core/project.js';
import { FFMPEG } from '../core/ffmpeg.js';
import { deepClone } from '../core/util.js';
const { spawn } = require('child_process');
const fs = require('fs');

const PART = 4 * SR, RUN = 8, KEEP = 240e6; // samples per part, parts per run of FFmpeg, bytes kept
const AHEAD = 1.5 * SR, SOON = 0.03 * SR, NEAR = 0.012 * SR; // handed over this far ahead, first sound after this, nothing closer than this
const INSIDE = 0.006 * SR; // on its way: the limiter behind everything looks 6 ms ahead

// ------------------------------------------------------------------ the decoded parts
const sources = new Map(), stamps = new Map(), jobs = []; let live = 0, bytes = 0;
function stamp(file) { let s = stamps.get(file); const now = performance.now(); if (!s || now - s.at > 2000) { let k = ''; try { const x = fs.statSync(file); k = x.size + '|' + x.mtimeMs; } catch {} stamps.set(file, (s = { k, at: now })); } return s.k; }
// a file as it is, or a clip that is faster, slower or reversed (then the parts count from the start of the clip)
function sourceOf(c, file) {
  const plain = plainSound(c), first = cleaning(c.audio), key = `${file}|${stamp(file)}|${first}` + (plain ? '' : `|${c.in.toFixed(5)}|${c.dur.toFixed(5)}|${avgSpeed(c).toFixed(5)}|${c.reverse ? 1 : 0}${c.audio?.pitchShift ? 1 : 0}`);
  let s = sources.get(key);
  if (!s) {
    const own = plain ? null : deepClone(c), end = plain ? Infinity : Math.ceil((c.dur * SR) / PART);
    s = { key, end, parts: new Map(), busy: new Set(), bad: 0, wait: 0, run: plain ? (k, n) => { const { input, filter } = soundCut(file, (k * PART) / SR, (n * PART) / SR, SR, first); return { input, filters: [filter] }; } : (k, n) => clipSound(own, file, (k * PART) / SR, Math.min(n * PART, own.dur * SR - k * PART) / SR) };
    sources.set(key, s); if (sources.size > 400) for (const [q, x] of sources) { if (sources.size <= 300) break; if (!x.busy.size && !x.parts.size) sources.delete(q); }
  }
  return { s, from: plain ? Math.round(c.in * SR) : 0 };
}
function want(s, k0, k1, first = false) {
  k0 = Math.max(0, k0); k1 = Math.min(k1, s.end - 1); if (performance.now() < s.wait) return;
  for (let k = k0; k <= k1; k++) {
    if (s.parts.has(k) || s.busy.has(k)) continue; let n = 1; while (n < RUN && k + n <= k1 && !s.parts.has(k + n) && !s.busy.has(k + n)) n++;
    for (let i = 0; i < n; i++) s.busy.add(k + i); const j = { s, k, n }; if (first) jobs.unshift(j); else jobs.push(j); k += n - 1;
  }
  pump();
}
function pump() { while (live < 3 && jobs.length) { live++; decode(jobs.shift()).finally(() => { live--; pump(); }); } }
function decode({ s, k, n }) {
  return new Promise((done) => {
    const { input, filters } = s.run(k, n); let raw = new Float32Array(PART * 2), u8 = new Uint8Array(raw.buffer), at = 0, no = k;
    const p = spawn(FFMPEG, ['-hide_banner', '-v', 'error', '-nostdin', ...input, '-map', '0:a:0', '-af', filters.join(','), '-ac', '2', '-ar', String(SR), '-f', 'f32le', 'pipe:1'], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const put = () => { const b = new AudioBuffer({ length: PART, numberOfChannels: 2, sampleRate: SR }), l = b.getChannelData(0), r = b.getChannelData(1); for (let i = 0, j = 0; i < PART; i++) { l[i] = raw[j++]; r[i] = raw[j++]; } s.parts.set(no, { b, used: performance.now() }); s.busy.delete(no++); bytes += PART * 8; at = 0; };
    p.stdout.on('data', (d) => { for (let i = 0; i < d.length && no < k + n;) { const m = Math.min(d.length - i, u8.length - at); u8.set(d.subarray(i, i + m), at); at += m; i += m; if (at === u8.length) put(); } });
    const end = (code) => {
      if (!done) return; if (code === 0) { s.bad = 0; if (at) { raw.fill(0, at >> 2); put(); } for (; no < k + n; no++) s.parts.set(no, { b: null, used: 0 }); } // behind the end of the file: silence
      else s.wait = performance.now() + Math.min(60e3, 1000 * 2 ** s.bad++); // cannot be read: again a little later
      for (let i = k; i < k + n; i++) s.busy.delete(i); raw = u8 = null; tidy(); const f = done; done = null; f();
    };
    p.on('error', () => end(-1)); p.on('close', end);
  });
}
function tidy() {
  if (bytes < KEEP) return; const now = performance.now(), all = []; for (const s of sources.values()) for (const [k, x] of s.parts) if (x.b && now - x.used > 15e3) all.push([x.used, s, k]);
  for (const [, s, k] of all.sort((a, b) => a[0] - b[0])) { s.parts.delete(k); bytes -= PART * 8; if (bytes < KEEP * 0.8) break; }
}
export const forgetFiles = () => stamps.clear(); // a file was replaced: look at it again at once
export const soundStore = { get bytes() { return bytes; }, sources, jobs, get live() { return live; } };

// ------------------------------------------------------------------ playing them
export class Sound {
  // e: the engine (its AudioContext, the nodes of a clip); file(c): where the sound of a clip lies
  constructor(e, file) { this.e = e; this.file = file; this.voices = new Map(); this.map = null; this.ct = -1; this.ctAt = 0; this.dead = false; }
  // Is the sound card running? A dead one must not hold up the picture.
  alive(now) { const ac = this.e.ac; if (!ac || ac.state !== 'running') return false; if (ac.currentTime !== this.ct) { this.ct = ac.currentTime; this.ctAt = now; } return ac.currentTime > 0 && now - this.ctAt < 300; }
  // the sample of the AudioContext that is heard at this moment
  heard(now) {
    const ac = this.e.ac, o = ac.getOutputTimestamp(), s = ac.currentTime - (ac.outputLatency || ac.baseLatency || 0.03), x = o.contextTime + (now - o.performanceTime) / 1000;
    return (o.performanceTime > 0 && o.contextTime > 0 && Math.abs(x - s) < 0.3 ? x : s) * SR - INSIDE;
  }
  // a picture drawn now is seen about two refreshes later: the sound waits for it
  get screen() { return Math.min(40, Math.max(12, 2 * (this.e.frameMs || 16.7))); }
  part(c, k0, k1, first) { const f = this.file(c); if (!f) return null; const { s, from } = sourceOf(c, f), a = Math.floor((from + k0) / PART), b = Math.floor((from + Math.max(k0, k1)) / PART); want(s, a, b, first); return { s, a, b }; }
  // fetches the sound of these clips between two places of the timeline
  fetch(clips, t0, t1, first = false) { for (const c of clips) { const a = Math.max(t0, c.start), b = Math.min(t1, clipEnd(c)); if (b > a) this.part(c, Math.round((a - c.start) * SR), Math.round((b - c.start) * SR) - 1, first); } }
  ready(clips, t, now) {
    let ok = !clips.length || this.dead || this.alive(now); this.fetch(clips, t, t + 4, true);
    for (const c of clips) { const a = Math.max(t, c.start), b = Math.min(t + 0.3, clipEnd(c)); if (b <= a) continue; const p = this.part(c, Math.round((a - c.start) * SR), Math.round((b - c.start) * SR) - 1, true); if (p && performance.now() >= p.s.wait) for (let k = p.a; k <= p.b; k++) if (!p.s.parts.has(k)) ok = false; }
    return ok;
  }
  // sound and picture of the place t start together: returns when the clock of the picture begins
  begin(t, now) { this.halt(); this.map = null; this.dead = !this.alive(now); if (this.dead) return now; const F = Math.ceil(this.e.ac.currentTime * SR + SOON); this.map = { S: Math.round(t * SR), F }; return Math.max(now, now + ((F - this.heard(now)) / SR) * 1000 - this.screen); }
  // the clock runs already (at t), the sound card comes back: joins in
  join(t, now) { this.halt(); this.map = { S: Math.round(t * SR), F: Math.round(this.heard(now) + (this.screen / 1000) * SR) }; }
  // where the picture has to be now, judging by what is heard; null: no sound card
  clock(now) { if (!this.map) return null; if (!this.alive(now)) { this.map = null; this.halt(); return null; } return (this.map.S + this.heard(now) - this.map.F) / SR + this.screen / 1000; }
  // the place of the timeline (seconds) whose sound is being worked on, a little ahead of the picture: fades and volume points use it
  get at() { const now = this.e.ac.currentTime * SR, n = this.next?.map, m = n && now >= n.F ? n : this.map; return m ? (m.S + now - m.F) / SR : null; }
  // loop: { from, to } in seconds: nothing sounds beyond its end, and shortly before it the next round is laid out as well (again(): its clips)
  play(clips, loop = null, again = null) {
    const end = loop ? Math.round(loop.to * SR) : Infinity, first = this._lay(clips, this.map, this.voices, end), key = loop ? `${loop.from}|${loop.to}` : '';
    if (this.next && this.next.key !== key) { for (const v of this.next.voices.values()) this.drop(v); this.next = null; }
    if (!loop || end - first > 0.5 * SR || first > end + 0.2 * SR) return;
    this.next ||= { key, map: { S: Math.round(loop.from * SR), F: this.map.F + end - this.map.S }, voices: new Map() }; this._lay(again(), this.next.map, this.next.voices, end);
  }
  // the clock passes the end of the loop: the next round becomes the present one
  wrap(from, to) { const n = this.next; if (!n || n.key !== `${from}|${to}`) return false; for (const v of this.voices.values()) this.drop(v, 0.1); this.voices = n.voices; this.map = n.map; this.next = null; return true; }
  _lay(clips, map, voices, end) {
    const { S, F } = map, now = this.e.ac.currentTime * SR, first = S + now - F + NEAR, last = Math.min(first + AHEAD, end), seen = new Set(); // in samples of the timeline
    for (const c of clips) {
      const f = this.file(c); if (!f) continue; const { s, from } = sourceOf(c, f), cs = Math.round(c.start * SR), ce = Math.min(end, Math.round(clipEnd(c) * SR)); seen.add(c.id); if (ce <= cs) continue;
      let v = voices.get(c.id); const sig = `${s.key}|${from}|${cs}|${ce}`; if (v && v.sig !== sig) { this.drop(v); v = null; }
      if (!v) { const g = this.e.ac.createGain(); g.connect(this.e.getAudio(c).nodes.inp); voices.set(c.id, (v = { sig, g, next: cs, nodes: [] })); }
      want(s, Math.floor((from + Math.max(0, Math.max(v.next, first) - cs)) / PART), Math.floor((from + Math.min(ce, first + 3 * AHEAD) - cs - 1) / PART), true);
      while (v.next < Math.min(ce, last)) {
        const at = Math.max(v.next, Math.ceil(first), S); if (at >= ce) break; const o = from + at - cs, k = Math.floor(o / PART), x = s.parts.get(k); if (!x && k < s.end) break; const off = o - k * PART, n = Math.min(PART - off, ce - at); // not there yet: it joins in as soon as it is
        if (x?.b) {
          const q = this.e.ac.createBufferSource(), w = (F + at - S) / SR; x.used = performance.now(); q.buffer = x.b; q.connect(v.g); q.start(w, off / SR, n / SR); q.onended = () => { q.disconnect(); v.nodes = v.nodes.filter((y) => y !== q); }; v.nodes.push(q);
          if (at > cs && at !== v.next) { v.g.gain.setValueAtTime(0, w); v.g.gain.linearRampToValueAtTime(1, w + 0.003); } // begins in the middle: no click
        }
        v.next = at + n;
      }
    }
    for (const [id, v] of voices) if (!seen.has(id)) { this.drop(v); voices.delete(id); }
    return first;
  }
  drop(v, wait = 0) { const t = this.e.ac.currentTime + wait; v.g.gain.cancelScheduledValues(t); v.g.gain.setTargetAtTime(0, t, 0.002); for (const q of v.nodes) { try { q.stop(t + 0.02); } catch {} } setTimeout(() => v.g.disconnect(), 300 + wait * 1000); }
  halt() { for (const m of [this.voices, this.next?.voices]) if (m) { for (const v of m.values()) this.drop(v); m.clear(); } this.next = null; this.blipEnd(); }
  // a short piece at the playhead while it is dragged
  blip(clips, t, len = 0.09) {
    this.blipEnd(); const ac = this.e.ac, no = (this.blipNo = (this.blipNo || 0) + 1);
    for (const c of clips) {
      const f = this.file(c); if (!f || t < c.start || t >= clipEnd(c)) continue; const { s, from } = sourceOf(c, f), o = from + Math.round((t - c.start) * SR), k = Math.floor(o / PART), off = o - k * PART, n = Math.min(len * SR, PART - off);
      const go = () => { const x = s.parts.get(k); if (!x?.b || no !== this.blipNo) return; x.used = performance.now(); const q = ac.createBufferSource(), g = ac.createGain(), w = ac.currentTime + 0.005; q.buffer = x.b; q.connect(g); g.connect(this.e.getAudio(c).nodes.inp); g.gain.setValueAtTime(0, w); g.gain.linearRampToValueAtTime(1, w + 0.003); g.gain.setValueAtTime(1, w + n / SR - 0.012); g.gain.linearRampToValueAtTime(0, w + n / SR); q.start(w, off / SR, n / SR); q.onended = () => { q.disconnect(); g.disconnect(); }; (this.blips ||= []).push([q, g]); };
      if (s.parts.has(k)) go(); else { want(s, k, k, true); const t0 = performance.now(), iv = setInterval(() => { if (s.parts.has(k) || no !== this.blipNo || performance.now() - t0 > 400) { clearInterval(iv); go(); } }, 15); }
    }
  }
  blipEnd() { const b = this.blips; this.blips = null; this.blipNo = (this.blipNo || 0) + 1; if (b) for (const [q, g] of b) { try { g.gain.cancelScheduledValues(0); g.gain.setTargetAtTime(0, this.e.ac.currentTime, 0.002); q.stop(this.e.ac.currentTime + 0.015); } catch {} } }
}
