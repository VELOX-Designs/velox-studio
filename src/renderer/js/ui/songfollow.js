// "Song mitschieben": when the video is shortened at the FRONT (first clip trimmed, intro deleted with ripple …) and
// every shot slides left by the same amount, the song's entry point (clip.in) moves by that amount too – so all
// cuts stay on their beats. The song end is kept at the picture end with a fade-out.
import { postEditHooks, clipEnd } from '../core/project.js';
import { settings } from '../core/settings.js';
import { registerCommands } from '../core/commands.js';
import { L } from '../core/i18n.js';
import { toast } from './dialogs.js';
import { setSetting } from '../core/settings.js';

const EPS = 0.004;
const isSong = (p, c) => c.type === 'audio' && !c.linkId && p.media.find((m) => m.id === c.mediaId)?.type === 'audio';
const anchor = (c) => c.start - c.in / (c.speed || 1); // timeline position of the clip's source time 0

postEditHooks.push((p, before) => {
  if (settings.songFollow === false) return;
  const main = p.tracks.find((t) => t.kind === 'video'); if (!main) return;
  const now = p.clips.filter((c) => c.trackId === main.id && c.type !== 'audio');
  if (!now.length) return;
  const B = before(); const old = new Map(B.clips.filter((c) => c.trackId === main.id).map((c) => [c.id, c]));
  const common = now.filter((c) => old.has(c.id) && !c.ramp && !old.get(c.id).ramp);
  let shift = 0;
  if (common.length) {
    const sh = common.map((c) => anchor(c) - anchor(old.get(c.id)));
    const s0 = sh[0];
    if (s0 < -EPS && sh.every((x) => Math.abs(x - s0) < 1.5 / (p.settings.fps || 30))) shift = -s0; // every shot moved left by the same amount
  }
  const vEnd = Math.max(...p.clips.filter((c) => c.type !== 'audio').map(clipEnd));
  const oldEnd = Math.max(0, ...B.clips.filter((c) => c.type !== 'audio').map(clipEnd));
  for (const s of p.clips.filter((c) => isSong(p, c))) {
    const o = B.clips.find((x) => x.id === s.id); if (!o || Math.abs(o.start - s.start) > EPS || Math.abs(o.in - s.in) > EPS) continue; // user touched the song itself → leave it
    if (shift > 0 && s.start <= Math.min(...now.map((c) => c.start)) + EPS) {
      const m = p.media.find((x) => x.id === s.mediaId);
      const d = Math.min(shift * (s.speed || 1), Math.max(0, (m?.duration || 1e9) - s.in - 0.1));
      s.in += d; s.dur = Math.max(0.1, s.dur - d / (s.speed || 1));
    }
    // song ends with the picture (only if it used to run to / past the old picture end)
    if (vEnd < oldEnd - EPS && clipEnd(o) >= oldEnd - EPS && clipEnd(s) > vEnd + EPS && vEnd > s.start + 0.5) { s.dur = vEnd - s.start; s.fadeOut = Math.max(s.fadeOut || 0, Math.min(1.5, s.dur / 4)); }
  }
});

registerCommands([
  { id: 'toggleSongFollow', name: { de: 'Song mitschieben an/aus', en: 'Song follows front trims on/off' }, cat: 'audio', run: () => { const on = settings.songFollow === false; setSetting('songFollow', on); toast(on ? L('Song wird beim Kürzen vorne mitgeschoben – Schnitte bleiben auf dem Beat', 'Song follows front trims') : L('Song mitschieben aus', 'Song follow off')); return on; } },
]);
