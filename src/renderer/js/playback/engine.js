// Preview playback engine: drives <video> elements, keeps them in sync with the timeline clock, routes the sound (sound.js;
// <audio> elements only while shuttling) through Web Audio (volume, pan, EQ, voice, echo, ducking) and asks the compositor
// for a frame every animation tick.
import { store, sourceTime, clipEnd, speedAt, evalParam, audibleClips, sourceLength } from '../core/project.js';
import { bus, fileUrl, clamp, debounce } from '../core/util.js';
import { activeVisualLayers, neededClips, comingClips } from '../render/compositor.js';
import { settings } from '../core/settings.js';
import { makeReversed } from '../core/ffmpeg.js';
import { renderCache } from './rendercache.js';
import { Sound, forgetFiles } from './sound.js';
import { HALL, ECHO, balance } from '../core/sound.js';
const fs = require('fs');

const LOOKAHEAD = 2.5, PRE = 0.5; // the next shots are opened this long before their cut, and run along unseen for the last bit: a decoder may take 0.1 s to get going

class Engine {
  constructor() {
    this.playing = false;
    this.rate = 1;
    this.videos = new Map(); // clipId -> {el, src, ready}
    this.audios = new Map(); // clipId -> {el, nodes}
    this.images = new Map(); // mediaId -> HTMLImageElement
    this.reversed = new Map(); // key -> path | 'pending'
    this.ac = null;
    this.master = null;
    this.loopRange = false;
    this.compositor = null;
    this.needsRender = true;
    this.lastTick = 0;
    this.meter = { l: 0, r: 0 };
    this.scrubbing = false;
    this.hold = 0; // starting: the clock waits (until then at most) for the first sound
    this.running = false; // playing, and the clock has begun
    this.frameMs = 16.7; // between two refreshes of the screen
    this.sound = new Sound(this, (c) => this.soundFile(c));
  }
  init(compositor) {
    this.compositor = compositor;
    bus.on('changed', () => { this.needsRender = true; this._snd = null; this.syncAudioParams(); });
    bus.on('time', () => { this.needsRender = true; });
    bus.on('cache:clear', () => { this.reversed.clear(); });
    // the file behind a media entry moved or is a new recording: let go of the old one, the next tick opens the right one (the last picture stays on screen until then)
    bus.on('media:replaced', (id) => {
      const of = (cid) => (store.clip(cid) || (store.p.sequences || []).flatMap((q) => q.clips).find((x) => x.id === cid))?.mediaId;
      for (const [cid, v] of this.videos) if (of(cid) === id) { v.el.pause(); v.el.removeAttribute('src'); v.el.load(); this.videos.delete(cid); }
      for (const [cid, a] of this.audios) if (of(cid) === id && a.el) { a.el.pause(); a.el.removeAttribute('src'); a.el.load(); a.src = null; }
      forgetFiles();
      for (const k of this.reversed.keys()) if (k.startsWith(id + '|')) this.reversed.delete(k);
      if (this.images.delete(id)) this.compositor?.dropTexture('img_' + id); this.needsRender = true;
    });
    // the sound around the playhead lies ready before anybody presses Play; a short edit altogether
    const ahead = debounce(() => {
      if (this.playing) return; const t = store.time, all = this.audioClipsActive(t, 1e9, true); this.sound.fetch(all.filter((c) => c.start < t + 8 && clipEnd(c) > t), t, t + 8);
      if (all.reduce((s, c) => s + c.dur, 0) < 180) this.sound.fetch(all, 0, 1e9);
    }, 250);
    for (const e of ['changed', 'project:loaded', 'time']) bus.on(e, ahead);
    const loop = (ts) => { const d = ts - this.lastTick; if (d > 2 && d < 40) this.frameMs += (d - this.frameMs) * 0.05; this.lastTick = ts; this.tick(ts); requestAnimationFrame(loop); };
    setInterval(() => { if (this.playing && performance.now() - this.lastTick > 400) this.tick(); }, 200); // the window is minimised: the song goes on
    requestAnimationFrame(loop);
  }
  audioCtx() {
    if (!this.ac) {
      this.ac = new AudioContext({ latencyHint: 'interactive', sampleRate: 48000 });
      this.master = this.ac.createGain();
      this.splitter = this.ac.createChannelSplitter(2);
      this.anL = this.ac.createAnalyser(); this.anR = this.ac.createAnalyser();
      this.anL.fftSize = 1024; this.anR.fftSize = 1024;
      // limiter like the export (alimiter 0.98) so loud clips don't clip in the preview either
      this.limiter = this.ac.createDynamicsCompressor();
      this.limiter.threshold.value = -1; this.limiter.knee.value = 0; this.limiter.ratio.value = 20; this.limiter.attack.value = 0.002; this.limiter.release.value = 0.08;
      this.master.connect(this.limiter); const back = this.ac.createGain(); back.gain.value = 10 ** (-0.4 / 20); this.limiter.connect(back); back.connect(this.ac.destination); // the browser's limiter adds 0.4 dB to make up for what it takes, the one of the export does not
      this.master.connect(this.splitter);
      this.splitter.connect(this.anL, 0); this.splitter.connect(this.anR, 1);
      this.meterBuf = new Float32Array(1024);
    }
    if (this.ac.state === 'suspended') this.ac.resume();
    return this.ac;
  }
  levels() {
    if (!this.anL) return [0, 0];
    const rms = (an) => { an.getFloatTimeDomainData(this.meterBuf); let m = 0; for (const v of this.meterBuf) m = Math.max(m, Math.abs(v)); return m; };
    return [rms(this.anL), rms(this.anR)];
  }
  // -------------------------------------------------------------- media path resolution (proxy aware)
  mediaSrc(m) { return (settings.useProxies !== false && m.proxyPath) ? m.proxyPath : m.path; }
  revKey(clip) { const m = store.media(clip.mediaId); return `${m.id}|${clip.in.toFixed(3)}|${(clip.dur * 1).toFixed(3)}|${clip.speed}`; }
  ensureReversed(clip) {
    const m = store.media(clip.mediaId); if (!m) return null;
    const srcLen = sourceLength(clip);
    const start = Math.max(0, clip.in - 0.5), len = Math.min(m.duration - start, srcLen + 1);
    const key = `${m.id}|${start.toFixed(3)}|${len.toFixed(3)}`;
    const r = this.reversed.get(key);
    if (r === 'failed') return null; // plays by seeking instead; not again on every frame
    if (r && r !== 'pending') return { path: r, start, len };
    if (!r) {
      this.reversed.set(key, 'pending');
      makeReversed(m, start, len, { height: Math.min(720, m.height || 720) }).then((p) => { this.reversed.set(key, p); this.needsRender = true; bus.emit('toast', 'Rückwärts-Vorschau bereit'); })
        .catch((e) => { console.warn(e); this.reversed.set(key, 'failed'); });
    }
    return null;
  }
  // element source and time for a clip at local time lt
  elementTarget(clip, lt) {
    const m = store.media(clip.mediaId); if (!m) return null;
    let st = sourceTime(clip, lt);
    if (clip.reverse) {
      const r = this.ensureReversed(clip);
      if (r) { const raw = r.start + r.len - st + 0.001; return { src: r.path, time: clamp(raw, 0, r.len - 0.001), raw, reversedFile: true }; }
    }
    return { src: this.mediaSrc(m), time: clamp(st + 0.001, 0, Math.max(0, (m.duration || 0) - 0.001)), raw: st + 0.001 }; // a hair past the start of the picture: exactly on it the browser often still shows the one before
  }
  getVideo(clip) {
    let v = this.videos.get(clip.id);
    if (!v) {
      const el = document.createElement('video');
      el.muted = true; el.preload = 'auto'; el.playsInline = true; el.crossOrigin = 'anonymous';
      el.addEventListener('seeked', () => { this.needsRender = true; });
      el.addEventListener('loadeddata', () => { this.needsRender = true; });
      el.addEventListener('error', () => bus.emit('media:error', clip.mediaId));
      if ('requestVideoFrameCallback' in el) {
        const cb = (now, d) => { v.pic = d.mediaTime; this.needsRender = true; el.requestVideoFrameCallback(cb); }; // the picture that is handed over now
        el.requestVideoFrameCallback(cb);
      }
      v = { el, src: null, pic: null, off: null, offAt: 0 };
      this.videos.set(clip.id, v);
    }
    return v;
  }
  getImage(media) {
    let im = this.images.get(media.id);
    if (!im) {
      im = new Image(); im.decoding = 'async';
      im.onload = () => { this.needsRender = true; };
      im.src = fileUrl(media.path);
      this.images.set(media.id, im);
    }
    return im;
  }
  framesReady(t) {
    for (const L of activeVisualLayers(store.p, t)) {
      const cs = L.kind === 'transition' ? [L.side !== 1 ? L.a : null, L.side !== 0 ? L.b : null] : [L.clip]; // Wipp V2 draws one side only
      for (const c of cs) {
        if (!c || c.type !== 'video') continue;
        const v = this.videos.get(c.id);
        const ok = v && v.el.readyState >= 2 && !v.el.seeking;
        if (!ok && !this.compositor?.texCache.has('vid_' + c.id)) return false;
      }
    }
    return true;
  }
  // provider interface used by the compositor
  source(clip, lt) {
    const m = store.media(clip.mediaId); if (!m) return null;
    if (clip.type === 'image') {
      const im = this.getImage(m);
      if (!im.complete || !im.naturalWidth) return null;
      return { key: 'img_' + m.id, img: im, w: im.naturalWidth, h: im.naturalHeight, version: m.id };
    }
    const v = this.videos.get(clip.id);
    const key = 'vid_' + clip.id;
    // while the element seeks/decodes it has no valid frame: keep showing the last uploaded one (no black flash)
    if (!v || v.el.readyState < 2 || v.el.seeking) {
      if (this.compositor?.texCache.has(key)) return { key, img: null, w: m.width || v?.el.videoWidth || 1920, h: m.height || v?.el.videoHeight || 1080, hold: true };
      return null;
    }
    const el = v.el;
    // report source dimensions of the ORIGINAL media so proxies frame identically
    return { key: 'vid_' + clip.id, img: el, w: m.width || el.videoWidth, h: m.height || el.videoHeight, version: undefined };
  }
  // -------------------------------------------------------------- audio graph per clip
  // all sounds incl. those inside nested clips; built again only when the project changed
  sounds() {
    if (!store.p.clips.some((c) => c.type === 'compound')) { this._snd = null; return store.p.clips.filter((c) => c.type === 'audio'); }
    if (!this._snd || this._sndP !== store.p) { this._snd = audibleClips(store.p); this._sndP = store.p; }
    return this._snd;
  }
  // all: also those that ended before t
  audioClipsActive(t, lookahead = 0, all = false) {
    const tracks = store.p.tracks.filter((tr) => tr.kind === 'audio');
    const anySolo = tracks.some((tr) => tr.solo);
    return this.sounds().filter((c) => {
      if (!(t + lookahead >= c.start && (all || t < clipEnd(c))) || c.muted || c.off) return false;
      if (c._track) return !anySolo; // inside a nested clip (its own track settings are applied already)
      const tr = store.track(c.trackId);
      return !!tr && !tr.muted && !(anySolo && !tr.solo);
    });
  }
  soundFile(c) { const b = c.audio?.bakedPath; return b && fs.existsSync(b) ? b : store.media(c.mediaId)?.path || null; }
  // only for shuttling: a media element keeps the pitch at any speed
  element(a) {
    if (!a.el) { a.el = document.createElement('audio'); a.el.preload = 'auto'; a.el.crossOrigin = 'anonymous'; this.ac.createMediaElementSource(a.el).connect(a.nodes.inp); }
    return a.el;
  }
  getAudio(clip) {
    let a = this.audios.get(clip.id);
    if (!a) {
      const ac = this.audioCtx();
      // equalizer, hall, echo, volume, balance: step by step what buildAudioGraph() of the export does (noise and voice: core/sound.js)
      const inp = ac.createGain(), eq = this.eqNodes(inp), room = ac.createGain(), wide = ac.createGain(), gain = ac.createGain(), bal = this.balanceNodes(gain);
      const taps = (list, from, to) => { from.connect(to); return list.map(([s]) => { const d = ac.createDelay(1), g = ac.createGain(); d.delayTime.value = s; g.gain.value = 0; from.connect(d); d.connect(g); g.connect(to); return g; }); };
      const hall = taps(HALL, eq.high, room), echo = taps(ECHO, room, wide); wide.connect(gain); bal.out.connect(this.trackNode(clip.trackId).input);
      a = { el: null, src: null, trackId: clip.trackId, nodes: { inp, ...eq, hall, echo, gain, bal } };
      this.audios.set(clip.id, a);
      this.applyAudioParams(clip, a);
    }
    return a;
  }
  applyAudioParams(clip, a) {
    const n = a.nodes, A = clip.audio || {};
    this.setEq(n, A); this.setBalance(n.bal, A.pan);
    n.hall.forEach((g, i) => (g.gain.value = HALL[i][1] * (A.reverb || 0))); n.echo.forEach((g, i) => (g.gain.value = ECHO[i][1] * (A.echo || 0)));
  }
  eqNodes(from) {
    const [low, mid, high] = [['lowshelf', 200], ['peaking', 1500], ['highshelf', 6000]].map(([type, f]) => { const n = this.ac.createBiquadFilter(); n.type = type; n.frequency.value = f; from.connect(n); from = n; return n; }); mid.Q.value = 0.8;
    return { low, mid, high };
  }
  setEq(n, o) { n.low.gain.value = o.eqLow || 0; n.mid.gain.value = o.eqMid || 0; n.high.gain.value = o.eqHigh || 0; }
  balanceNodes(from) { from.channelCount = 2; from.channelCountMode = 'explicit'; const s = this.ac.createChannelSplitter(2), out = this.ac.createChannelMerger(2), lr = [0, 1].map((i) => { const g = this.ac.createGain(); s.connect(g, i); g.connect(out, 0, i); return g; }); from.connect(s); return { lr, out }; }
  setBalance(b, p) { balance(p).forEach((v, i) => (b.lr[i].gain.value = v)); }
  trackNode(id) {
    this.tracks ||= new Map();
    let t = this.tracks.get(id);
    if (!t) {
      const ac = this.audioCtx();
      const input = ac.createGain(), eq = this.eqNodes(input), side = ac.createGain(), bal = this.balanceNodes(side), vol = ac.createGain(), an = ac.createAnalyser(); an.fftSize = 512;
      eq.high.connect(side); bal.out.connect(vol); vol.connect(this.master); vol.connect(an);
      t = { input, ...eq, bal, vol, an, buf: new Float32Array(512) }; this.tracks.set(id, t);
      this.applyTrackParams();
    }
    return t;
  }
  applyTrackParams() {
    for (const [id, t] of this.tracks || []) { const own = store.track(id), tr = own || (store.p.sequences || []).flatMap((q) => q.tracks).find((x) => x.id === id); if (!tr) continue; t.vol.gain.value = own ? tr.volume ?? 1 : 1; this.setBalance(t.bal, tr.pan); this.setEq(t, tr); } // inside a nested clip clipGain() knows the volume of the track
  }
  trackLevel(id) { const t = this.tracks?.get(id); if (!t || !this.playing) return 0; t.an.getFloatTimeDomainData(t.buf); let m = 0; for (const v of t.buf) m = Math.max(m, Math.abs(v)); return m; }
  syncAudioParams() {
    this.applyTrackParams(); for (const [id, a] of this.audios) { const c = store.clip(id) || (id.includes('~') && this.sounds().find((x) => x.id === id)); if (c) this.applyAudioParams(c, a); } }
  clipGain(c, lt) {
    const tr = store.track(c.trackId);
    let g = evalParam(c.volume, lt) * Math.pow(10, (c.audio?.gainDb || 0) / 20) * (c._track?.volume ?? 1);
    if (c.fadeIn > 0 && lt < c.fadeIn) g *= Math.max(0, lt / c.fadeIn);
    if (c.fadeOut > 0 && lt > c.dur - c.fadeOut) g *= Math.max(0, (c.dur - lt) / c.fadeOut);
    // ducking: lower this clip while any non-duck clip on another track with voice flag plays
    if (c.audio?.duck) {
      const t = c.start + lt;
      const voice = store.p.clips.some((o) => o.type === 'audio' && o.id !== c.id && o.audio?.voice && !o.off && !o.muted && t >= o.start && t < clipEnd(o) && !store.track(o.trackId)?.muted);
      if (voice) g *= 0.25;
    }
    return Math.max(0, g);
  }
  // -------------------------------------------------------------- transport
  play() {
    if (this.playing) return;
    this.audioCtx();
    const dur = store.duration();
    if (store.time >= dur - 0.02) store.setTime(this.loopRange && store.p.inPoint != null ? store.p.inPoint : 0);
    this.playing = true; this._run(store.time);
    bus.emit('play', true);
  }
  pause() {
    if (!this.playing) return;
    this.playing = this.running = false;
    for (const v of this.videos.values()) v.el.pause();
    for (const a of this.audios.values()) a.el?.pause();
    this.sound.halt();
    store.setTime(Math.round(store.time * store.fps) / store.fps);
    bus.emit('play', false);
  }
  toggle() { this.playing ? this.pause() : this.play(); }
  duck(on) { if (this.master) this.master.gain.setTargetAtTime(on ? 0.1 : 1, this.ac.currentTime, on ? 0.03 : 0.12); } // quieter while somebody talks into the microphone
  // the clock runs from here on: picture and sound together, as soon as the sound of this place is there (it takes a moment at most)
  _run(t) { const now = performance.now(); this.sound.halt(); this.sound.map = null; this.playStartT = t; this.playStartWall = now; this.hold = this.rate === 1 ? now + 500 : 0; }
  setRate(r) { this.rate = r; if (this.playing) this._run(store.time); bus.emit('rate', r); }
  seek(t) { store.setTime(Math.max(0, t)); if (this.playing) this._run(store.time); this.needsRender = true; }
  step(frames) { this.pause(); this.seek(Math.round(store.time * store.fps + frames) / store.fps); }
  // -------------------------------------------------------------- per-frame
  tick() {
    const P = store.p;
    if (this.playing) {
      const now = performance.now(), S = this.sound;
      if (this.hold) { if (now > this.hold || S.ready(this.audioClipsActive(this.playStartT, 0.3), this.playStartT, now)) { this.hold = 0; this.playStartWall = S.begin(this.playStartT, now); } }
      else if (this.rate === 1) { // the clock follows what is heard, evenly; it only jumps when the sound card did
        const t0 = this.playStartT + (now - this.playStartWall) / 1000, k = now > this.playStartWall ? S.clock(now) : null, off = k === null ? 0 : k - t0; if (k !== null) this.playStartWall -= off * 1000 * (Math.abs(off) > 0.12 ? 1 : 0.04); else if (!S.map && S.alive(now)) S.join(t0, now);
      }
      let t = this.playStartT + (this.hold ? 0 : Math.max(0, now - this.playStartWall) / 1000) * this.rate;
      const end = this.loopRange && P.outPoint != null ? P.outPoint : store.duration();
      this.running = !this.hold && now >= this.playStartWall;
      if (this.rate < 0 && t <= 0) { t = 0; this.pause(); }
      if (t >= end) {
        if (this.loopRange && P.inPoint != null) {
          if (this.rate === 1 && t - end < 0.2 && S.wrap(P.inPoint, end)) { this.playStartWall += (end - this.playStartT) * 1000; this.playStartT = P.inPoint; t = P.inPoint + t - end; } // the next round is laid out already: not a sample is missing
          else { t = P.inPoint; this._run(t); this.running = false; }
        }
        else { t = end; this.pause(); }
      }
      store.time = t; bus.emit('time', t);
      this.needsRender = true;
    }
    const t = store.time;
    this.syncVideos(t);
    this.syncAudio(t);
    if (this.needsRender && this.compositor && this.onRender) {
      // a visible video that has never shown a frame yet → keep the previous picture instead of drawing black
      if (!this.playing && !this.framesReady(t) && (this._holdTries = (this._holdTries || 0) + 1) < 40) return;
      this._holdTries = 0; this.needsRender = this.playing;
      const bm = this.playing && this.onCached ? renderCache.frameFor(t) : null;
      if (bm && this.onCached(bm)) return;
      this.onRender(t);
    }
  }
  syncVideos(t) {
    const P = store.p, needed = new Map(), go = this.playing && this.running && this.rate > 0, begin = this.playing && !this.running && this.rate > 0, pre = PRE * Math.max(1, this.rate), now = performance.now();
    const put = (clip, lt, k = 1, preload = false, ahead = false) => { if (clip.type === 'video' && !needed.has(clip.id)) needed.set(clip.id, { clip, lt, k, preload, ahead }); };
    for (const L of activeVisualLayers(P, t)) { if (L.kind === 'transition') { put(L.a, L.ltA); put(L.b, L.ltB); } else put(L.clip, L.lt); }
    for (const n of neededClips(P, t)) put(n.clip, n.lt, n.k);
    for (const [c, at, lt, k] of comingClips(P, t, t + LOOKAHEAD)) {
      const to = at - t, m = store.media(c.mediaId);
      if (m && this.mediaSrc(m) === m.path && Math.min(m.width, m.height) > 1080) put(c, lt, k, 'set'); // a big original without a proxy: decoding two at a time would be too much
      else if (go && to <= pre) put(c, lt - to * k, k, false, true); // runs along unseen
      else if (begin && to <= pre && to > 0.2 && m && this.mediaSrc(m) !== m.path) put(c, lt - to * k, k, 'set'); // Play was pressed shortly before its cut: it starts together with the clock (jumping back is quick in a preview file only)
      else put(c, lt - (this.playing ? pre : to > 1 ? PRE : 0) * k, k, this.playing && to < pre + 0.25 ? 'stay' : 'set'); // waits where it will begin to run; close to a paused playhead on its first picture
    }
    for (const [id, n] of needed) {
      const v = this.getVideo(n.clip);
      const tgt = this.elementTarget(n.clip, n.lt);
      if (!tgt) continue;
      const url = fileUrl(tgt.src);
      if (v.src !== url) { v.src = url; v.el.src = url; v.el.currentTime = tgt.time; continue; }
      const el = v.el;
      if (n.preload) { if (!el.paused) el.pause(); if (n.preload === 'set' && v.at !== tgt.time && !el.seeking) { v.at = tgt.time; if (Math.abs(el.currentTime - tgt.time) > 0.004) el.currentTime = tgt.time; } continue; }
      v.at = null;
      if (go) {
        const sp = n.clip.freeze ? 0 : speedAt(n.clip, clamp(n.lt / n.clip.dur, 0, 1)) * n.k * this.rate;
        const isRevSeek = n.clip.reverse && !tgt.reversedFile;
        if (sp <= 0.06 || sp > 16 || isRevSeek) {
          if (!el.paused) el.pause();
          if (Math.abs(el.currentTime - tgt.time) > 0.5 / store.fps && !el.seeking) el.currentTime = tgt.time;
        } else {
          // a new picture should come when it is due, on average half a refresh later (and it is reported one refresh after it can be drawn); the clock of the element itself is a picture off now and then
          if (v.pic !== null && !el.paused) { const e = tgt.raw - v.pic - 0.00125 * this.frameMs * sp; v.off = v.off === null ? e : v.off + (e - v.off) * 0.5; v.offAt = now; } else if (now - v.offAt > 120) v.off = null; v.pic = null;
          const late = tgt.raw - el.currentTime, off = v.off !== null && Math.abs(v.off - late) < 0.08 * Math.max(1, sp) ? v.off : late, seen = !n.ahead, d = tgt.time - el.currentTime; // out of step: a bit faster or slower until it fits, more of it as long as nobody sees it
          const r = clamp(Math.abs(off) < (seen ? 0.008 : 0.002) || Math.abs(late) > 0.25 ? sp : sp * (1 + (seen ? clamp(Math.round(off * 100) / 50, -0.1, 0.1) : clamp(Math.round(off * 500) / 50, -0.5, 0.5))), 0.0625, 16); // the browser refuses anything outside of this
          if (Math.abs(el.playbackRate - r) > 0.01) el.playbackRate = r;
          if ((d > 0.25 || (d < -0.25 && seen)) && !el.seeking) { el.currentTime = tgt.time; v.off = null; } else if (d < -0.25 && !el.paused) el.pause(); // too far ahead and unseen: it only has to wait
          if (el.paused && el.readyState >= 2 && late > -0.004) { v.off = v.pic = null; el.play().catch(() => {}); } // ahead (its file begins here): it waits for the clock
        }
      } else {
        if (!el.paused) el.pause();
        if (Math.abs(el.currentTime - tgt.time) > 0.4 / store.fps) {
          if (!el.seeking) { el.currentTime = tgt.time; v.pendingSeek = null; }
          else v.pendingSeek = tgt.time;
        } else if (v.pendingSeek != null && !el.seeking) { el.currentTime = v.pendingSeek; v.pendingSeek = null; }
      }
    }
    // release elements no longer needed
    for (const [id, v] of this.videos) {
      if (!needed.has(id)) {
        const c = store.clip(id) || (store.p.sequences || []).flatMap((q) => q.clips).find((x) => x.id === id);
        if (!c || !store.clip(id) || c.start > t + LOOKAHEAD + 2 || clipEnd(c) < t - 2) { v.el.pause(); v.el.removeAttribute('src'); v.el.load(); this.videos.delete(id); this.compositor?.dropTexture('vid_' + id); }
        else if (!v.el.paused) v.el.pause();
      }
    }
  }
  syncAudio(t) {
    const active = this.playing && this.rate > 0 ? this.audioClipsActive(t, LOOKAHEAD) : [];
    const ids = new Set(active.map((c) => c.id));
    for (const c of active) {
      const a = this.getAudio(c);
      if (a.trackId !== c.trackId) { try { a.nodes.bal.out.disconnect(); a.nodes.bal.out.connect(this.trackNode(c.trackId).input); } catch {} a.trackId = c.trackId; }
      const file = this.soundFile(c); if (!file) continue;
      const lt = t - c.start;
      if (this.rate === 1) { // sound.js plays it; the volume is set for the moment that is being worked on, before the first sample
        const at = (this.sound.at ?? t) - c.start, g = a.nodes.gain.gain, v = this.clipGain(c, clamp(at < 0 ? 0 : at + 0.015, 0, c.dur)); if (at < 0) { g.cancelScheduledValues(0); g.value = v; } else g.setTargetAtTime(v, this.ac.currentTime, 0.015);
        if (a.el && !a.el.paused) a.el.pause(); continue;
      }
      const url = fileUrl(file), el = this.element(a);
      if (a.src !== url) { a.src = url; el.src = url; }
      if (lt < 0) { if (!el.paused) el.pause(); const st = sourceTime(c, 0); if (Math.abs(el.currentTime - st) > 0.2) el.currentTime = st; continue; }
      const sp = c.freeze ? 0 : speedAt(c, clamp(lt / c.dur, 0, 1)) * this.rate;
      a.nodes.gain.gain.setTargetAtTime(this.clipGain(c, lt), this.ac.currentTime, 0.015);
      if (c.reverse || sp < 0.25 || sp > 4) { if (!el.paused) el.pause(); continue; }
      el.preservesPitch = !c.audio?.pitchShift;
      if (Math.abs(el.playbackRate - sp) > 0.01) el.playbackRate = sp;
      const st = sourceTime(c, lt);
      if (Math.abs(el.currentTime - st) > 0.12 && !el.seeking) el.currentTime = st;
      if (el.paused && el.readyState >= 2) el.play().catch(() => {});
    }
    if (this.playing && this.rate === 1 && this.sound.map) {
      const P = store.p, loop = this.loopRange && P.inPoint != null ? { from: P.inPoint, to: P.outPoint ?? store.duration() } : null;
      this.sound.play(active, loop && loop.to - loop.from > 0.1 ? loop : null, () => this.audioClipsActive(loop.from, LOOKAHEAD));
    }
    for (const [id, a] of this.audios) {
      if (!ids.has(id)) {
        if (a.el && !a.el.paused) a.el.pause();
        const c = store.clip(id);
        // far away from the playhead: give the decoder back (long timelines with many sounds)
        if (!c || (this.playing && (c.start > t + 20 || clipEnd(c) < t - 20))) { a.el?.removeAttribute('src'); try { a.nodes.bal.out.disconnect(); } catch {} this.audios.delete(id); }
      }
    }
  }
  // scrub audio blip when dragging playhead
  scrubAudio(t) {
    const cs = this.audioClipsActive(t, 0).slice(0, 3); if (!cs.length || this.playing) return;
    this.audioCtx(); for (const c of cs) { const g = this.getAudio(c).nodes.gain.gain; g.cancelScheduledValues(0); g.value = this.clipGain(c, t - c.start); }
    this.sound.blip(cs, t);
  }
}
export const engine = new Engine();
