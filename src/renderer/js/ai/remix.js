// Song auf Videolänge: shortens (or extends) a song to an exact length by jumping between two bar lines that sound
// alike, so the jump is inaudible and the song ends on its REAL ending instead of a fade. Uses the beat / bar
// analysis of the Beat-Cutter plus a small timbre fingerprint per bar.
import { store, clipEnd, newClip } from '../core/project.js';
import { el, uid, deepClone } from '../core/util.js';
import { L } from '../core/i18n.js';
import { registerCommands } from '../core/commands.js';
import { decodePcm } from '../core/ffmpeg.js';
import { modal, toast, progressModal } from '../ui/dialogs.js';
import { analyseSong, withTempo, findSections } from './beatcut.js';

const fmt = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
function songClip(id) {
  if (id) return store.clip(id);
  const s = store.selectedClips().find((c) => c.type === 'audio'); if (s) return s;
  return store.p.clips.filter((c) => c.type === 'audio' && store.media(c.mediaId)?.type === 'audio').sort((a, b) => b.dur - a.dur)[0] || null;
}
export function videoLength(from = 0) { const v = store.p.clips.filter((c) => c.type !== 'audio'); return v.length ? Math.max(...v.map(clipEnd)) - from : 0; }

// radix-2 FFT magnitude (in place on re/im)
function fft(re, im) { const n = re.length; for (let i = 1, j = 0; i < n; i++) { let bit = n >> 1; for (; j & bit; bit >>= 1) j ^= bit; j ^= bit; if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; } }
  for (let len = 2; len <= n; len <<= 1) { const ang = (-2 * Math.PI) / len, wr = Math.cos(ang), wi = Math.sin(ang); for (let i = 0; i < n; i += len) { let cr = 1, ci = 0; for (let k = 0; k < len / 2; k++) { const ur = re[i + k], ui = im[i + k], vr = re[i + k + len / 2] * cr - im[i + k + len / 2] * ci, vi = re[i + k + len / 2] * ci + im[i + k + len / 2] * cr; re[i + k] = ur + vr; im[i + k] = ui + vi; re[i + k + len / 2] = ur - vr; im[i + k + len / 2] = ui - vi; const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t; } } } }
// 12-bin chroma of one bar (harmony) – matching chords make the jump inaudible
function chroma(pcm, sr, a, b) {
  const N = 4096, out = new Float32Array(12); const win = 4;
  for (let w = 0; w < win; w++) {
    const st = Math.floor(a + ((b - a - N) * w) / Math.max(1, win - 1)); if (st < 0 || st + N > pcm.length) continue;
    const re = new Float32Array(N), im = new Float32Array(N); for (let i = 0; i < N; i++) re[i] = pcm[st + i] * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N));
    fft(re, im);
    for (let k = 1; k < N / 2; k++) { const f = (k * sr) / N; if (f < 55 || f > 2000) continue; const pc = ((Math.round(12 * Math.log2(f / 440) + 69) % 12) + 12) % 12; out[pc] += Math.hypot(re[k], im[k]); }
  }
  const n = Math.hypot(...out) || 1; return out.map((v) => v / n);
}
// per-bar fingerprint: loudness, brightness (zero crossings), bass share
function barFeatures(pcm, sr, bars) {
  const f = bars.map((t, i) => {
    const a = Math.floor(t * sr), b = Math.min(pcm.length, Math.floor((bars[i + 1] ?? t + 2) * sr)); let e = 0, z = 0, lo = 0, lp = 0;
    for (let k = a + 1; k < b; k++) { const v = pcm[k]; e += v * v; if ((v >= 0) !== (pcm[k - 1] >= 0)) z++; lp += (v - lp) * 0.02; lo += lp * lp; }
    const n = Math.max(1, b - a); return [Math.sqrt(e / n), z / n, Math.sqrt(lo / n) / (Math.sqrt(e / n) + 1e-6)];
  });
  f.forEach((x, i) => { const a = Math.floor(bars[i] * sr), b = Math.min(pcm.length, Math.floor((bars[i + 1] ?? bars[i] + 2) * sr)); x.push(chroma(pcm, sr, a, b)); });
  for (let d = 0; d < 3; d++) { const v = f.map((x) => x[d]); const m = v.reduce((s, x) => s + x, 0) / v.length; const sd = Math.sqrt(v.reduce((s, x) => s + (x - m) ** 2, 0) / v.length) || 1; f.forEach((x) => (x[d] = (x[d] - m) / sd)); }
  return f;
}
const dist = (a, b) => { if (!a || !b) return 9; let c = 0; for (let k = 0; k < 12; k++) c += a[3][k] * b[3][k]; return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) * 0.6 + (1 - c) * 6; };

export async function planRemix(c, target) {
  const m = store.media(c.mediaId); const END = Math.max(0.5, (m.duration || 0) - c.in);
  const pseudo = { ...c, start: 0, dur: END, speed: 1, ramp: null, reverse: false };
  const an0 = await analyseSong(pseudo); const an = withTempo(an0, an0.bpm > 150 ? 0.5 : 1);
  const beatLen = 60 / Math.max(40, an.bpm);
  const bars = an.beats.filter((b) => b.down).map((b) => b.t).filter((t) => t > 0.05 && t < END - 0.05);
  if (target >= END - 0.05 && target <= END + 0.05) return { cuts: [], length: END, end: END };
  if (bars.length < 6) throw new Error(L('Zu wenige Takte erkannt – Song zu kurz oder ohne klaren Beat', 'Too few bars detected'));
  const pcm = await decodePcm(m.path, 11025, 1, c.in, END); const F = barFeatures(pcm, 11025, bars);
  const secStarts = new Set(findSections(an0, an0.bpm > 150 ? 0.5 : 1).map((s) => bars.findIndex((t) => Math.abs(t - s.t) < beatLen)));
  const barLen = bars.length > 1 ? (bars[bars.length - 1] - bars[0]) / (bars.length - 1) : beatLen * 4;
  const beats = an.beats.map((x) => x.t).filter((t) => t >= 0);
  let best = null;
  // jump from bar line a (keep s0..a) to bar line b (keep b..END). b is chosen so the result is at most one bar
  // too long; the rest is absorbed by starting the song a few beats later (s0) – the real ending stays intact.
  for (let i = 0; i < bars.length; i++) {
    const a = bars[i]; if (target - a < 2) continue;
    const need = END - (target - a);
    for (let j = 0; j < bars.length; j++) {
      if (j === i) continue; const b = bars[j]; const over = a + END - b - target; if (over < -0.05 || over > barLen + 0.05) continue;
      const s0 = over <= 0.05 ? 0 : beats.reduce((x, t) => (Math.abs(t - over) < Math.abs(x - over) ? t : x), beats[0] ?? 0);
      if (s0 > a - 2) continue;
      const sim = dist(F[i - 1], F[j - 1]) + dist(F[i], F[j]) + 0.5 * dist(F[i - 2], F[j - 2]);
      const phrase = (i % 4 === j % 4 ? -0.5 : 0) + (secStarts.has(j) ? -0.4 : 0) + (a - s0 < 4 ? 0.8 : 0) + (s0 > 0 ? 0.15 + s0 * 0.05 : 0);
      const score = sim + phrase;
      if (!best || score < best.score) best = { a, b, s0, score };
    }
  }
  if (!best) throw new Error(L('Kein sauberer Sprung für diese Länge – Ziel etwas länger oder kürzer wählen', 'No clean jump for this length – choose a slightly different one'));
  return { cuts: [best], start: best.s0, length: best.a - best.s0 + END - best.b, end: END, bpm: an.bpm, quality: best.score };
}

export async function remixSong({ clipId, target } = {}) {
  const c = songClip(clipId); if (!c) throw new Error(L('Keinen Song in der Timeline gefunden', 'No song on the timeline'));
  target = target || videoLength(c.start); if (!(target > 1)) throw new Error(L('Ziellänge fehlt – erst Videoclips in die Timeline legen', 'No target length – add video clips first'));
  const pm = progressModal(L('Analysiere den Song…', 'Analysing the song…'));
  let plan; try { plan = await planRemix(c, target); } finally { pm.close(); }
  const fps = store.fps; const fr = (t) => Math.round(t * fps) / fps;
  store.edit(L('Song auf Länge', 'Song to length'), (p) => {
    const o = p.clips.find((x) => x.id === c.id); const in0 = o.in;
    if (!plan.cuts.length) { o.dur = fr(Math.min(target, plan.end)); return; }
    const { a, b } = plan.cuts[0];
    if (plan.startOnly) { o.in = in0 + b; o.dur = fr(Math.min(target, plan.end - b)); o.fadeIn = 0; return; }
    const s0 = plan.start || 0; o.in = in0 + s0;
    const tail = Math.min(plan.end - b, target - (a - s0));
    o.dur = fr(a - s0); o.fadeOut = 0.02;
    const n = newClip({ ...deepClone(o), id: uid('clp'), start: fr(o.start + a - s0), in: in0 + b, dur: fr(tail), fadeIn: 0.02, fadeOut: tail < plan.end - b - 0.05 ? 0.35 : 0, linkId: null });
    p.clips.push(n);
  });
  const j = plan.cuts[0];
  toast(plan.cuts.length ? L(`Song auf ${target.toFixed(1)} s angepasst – Sprung ${fmt(j.a)} → ${fmt(j.b)}, endet auf dem echten Schluss`, `Song fitted to ${target.toFixed(1)} s`) : L('Song passt bereits', 'Song already fits'), 'ok', 7000);
  return { target, ...plan };
}

async function remixDialog() {
  const c = songClip(); if (!c) { toast(L('Keinen Song in der Timeline gefunden', 'No song on the timeline'), 'err'); return; }
  const P = store.p; const vl = videoLength(c.start); const io = P.inPoint != null && P.outPoint != null ? P.outPoint - P.inPoint : 0;
  const st = { mode: vl > 1 ? 'video' : 'custom', sec: Math.round((vl || 30) * 10) / 10 };
  const opt = (k, label, dis) => el('label', { class: 'row', style: { gap: '6px', alignItems: 'center', margin: 0, opacity: dis ? 0.5 : 1 } }, (() => { const r = el('input', { type: 'radio', name: 'rmx', checked: st.mode === k, disabled: !!dis }); r.onchange = () => (st.mode = k); return r; })(), label);
  const inp = el('input', { type: 'number', value: st.sec, min: 2, step: 0.1, style: { width: '90px' } }); inp.oninput = () => { st.sec = +inp.value; st.mode = 'custom'; }; inp.addEventListener('keydown', (e) => e.stopPropagation());
  const ok = await new Promise((res) => modal({ title: '🎼 ' + L('Song auf Videolänge', 'Fit song to video'), width: 480, body: el('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
    el('p', { class: 'muted', style: { marginTop: 0 } }, L('VELOX kürzt den Song an einer Taktgrenze, an der es gleich klingt – der Sprung ist nicht hörbar und der Song endet auf seinem echten Schluss.', 'VELOX cuts the song at a bar line where it sounds the same – the jump is inaudible and the song ends on its real ending.') + ' · ' + (c.name || '')),
    opt('video', L(`Videolänge (${vl.toFixed(1)} s)`, `Video length (${vl.toFixed(1)} s)`), vl <= 1),
    opt('io', L(`In bis Out (${io.toFixed(1)} s)`, `In to out (${io.toFixed(1)} s)`), !io),
    el('div', { class: 'row', style: { gap: '6px', alignItems: 'center', margin: 0 } }, opt('custom', L('Eigene Länge:', 'Custom length:')), inp, el('span', { class: 'muted' }, 's'))),
    buttons: [{ label: L('Abbrechen', 'Cancel'), value: false }, { label: L('Anpassen', 'Fit'), cls: 'primary', value: true }], onClose: res }));
  if (!ok) return;
  const target = st.mode === 'video' ? vl : st.mode === 'io' ? io : st.sec;
  try { return await remixSong({ clipId: c.id, target }); } catch (e) { toast(e.message, 'err', 6000); }
}

registerCommands([
  { id: 'remixDialog', name: { de: 'Song auf Videolänge anpassen…', en: 'Fit song to video length…' }, cat: 'audio', key: 'Ctrl+Alt+L', run: () => remixDialog() },
  { id: 'remixSong', name: { de: 'Song auf Länge (API)', en: 'Song to length (API)' }, cat: 'audio', hidden: true, args: '{ clipId?, target? (s, default = video length) }', run: (a = {}) => remixSong(a) },
]);
