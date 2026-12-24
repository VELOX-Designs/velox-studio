// Sound out of a file, exact to the sample: one way for the export, the preview and the search for beats.
import { avgSpeed, sourceLength } from './project.js';

export const SR = 48000;
const LEAD = 0.3, LATE = 1200; // read earlier (seconds); samples by which afftdn hands everything on late
// Less noise and a clearer voice: the browser has nothing like it, so FFmpeg does it while the file is read, for the preview and the export alike
export const cleaning = (A = {}) => [...(A.denoise > 0 ? [`afftdn=nr=${(8 + A.denoise * 24).toFixed(1)}:nf=-30`] : []), ...(A.voice ? ['highpass=f=90', 'equalizer=f=3200:t=q:w=1:g=4', 'acompressor=threshold=-24dB:ratio=4:attack=5:release=80:makeup=2'] : [])];
// Repeats of hall and echo: [seconds, how loud at full strength], the same in the preview (engine.js) and in the export
export const HALL = [[0.04, 0.375], [0.07, 0.3125], [0.11, 0.25]], ECHO = [[0.28, 0.625], [0.56, 0.375]];
export const repeats = (list, v) => `volume=0.2,aecho=1:1:${list.map((x) => Math.round(x[0] * 1000)).join('|')}:${list.map((x) => (x[1] * v).toFixed(4)).join('|')},volume=5`; // aecho cuts off everything above full scale: it gets the sound quieter
// left and right; whatever lies in the middle stays as loud as it is
export const balance = (p) => [1 - Math.max(0, p || 0), 1 + Math.min(0, p || 0)];
// MP3, AAC and Opus build every packet on the ones before it. Started right at the spot, an MP3 stays silent for up to 40 ms and an
// M4A comes up to 23 ms early. So a little more is read in front of it and cut off again. The start lies on whole hundredths of a
// second, where 44.1 and 48 kHz share a sample: pieces read one by one fit together like the file read as a whole.
// If the sound of a file begins later than its picture, the gap is filled with silence. len = 0: up to the end
// first: cleaning() of the clip
export function soundCut(file, from = 0, len = 0, rate = SR, first = []) {
  const at = from > LEAD ? Math.floor((from - LEAD) * 100 + 1e-6) / 100 : 0, a = Math.round((from - at) * rate) + (first.length && first[0].startsWith('afftdn') ? LATE : 0);
  return { input: [...(at ? ['-ss', at.toFixed(2)] : []), ...(len ? ['-t', (from - at + len + 0.1).toFixed(6)] : []), '-i', file], filter: `aresample=${rate}:async=1:first_pts=0,${first.length ? 'aformat=sample_fmts=fltp:channel_layouts=stereo,' + first.join(',') + ',' : ''}atrim=start_sample=${a}${len ? `:end_sample=${a + Math.round(len * rate)}` : ''},asetpts=N/SR/TB` };
}
export function tempo(s) {
  const out = []; let r = s;
  while (r > 2) { out.push('atempo=2'); r /= 2; }
  while (r < 0.5) { out.push('atempo=0.5'); r /= 0.5; }
  out.push('atempo=' + r.toFixed(5));
  return out;
}
export const plainSound = (c) => !c.reverse && Math.abs(avgSpeed(c) - 1) <= 1e-3;
// what a clip sounds like between two places of its own time (0 … dur): speed and direction applied, stereo, exactly as long as ordered
export function clipSound(c, file, from = 0, len = c.dur) {
  const n = Math.round(len * SR), sp = avgSpeed(c), stereo = 'aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo', first = cleaning(c.audio);
  if (plainSound(c)) { const { input, filter } = soundCut(file, c.in + from, n / SR, SR, first); return { input, filters: [filter, stereo] }; }
  const a = c.reverse ? c.in + sourceLength(c) - (from + len) * sp : c.in + from * sp, { input, filter } = soundCut(file, Math.max(0, a), len * sp + (c.reverse ? 0 : 0.05), SR, first), f = [filter, stereo];
  if (c.reverse) f.push('areverse');
  if (Math.abs(sp - 1) > 1e-3) { if (c.audio?.pitchShift) f.push(`asetrate=${Math.round(SR * sp)}`, `aresample=${SR}`); else f.push(...tempo(sp)); }
  f.push('apad', `atrim=end_sample=${n}`, 'asetpts=N/SR/TB');
  return { input, filters: f };
}
