// Song stems: split a song (or any audio) into vocals / drums / bass / other (+ instrumental) with HT-Demucs,
// locally on the GPU. The stems land on their own audio tracks, exactly aligned with the original clip.
import { store, sourceLength, newClip } from '../core/project.js';
import { el, uid, deepClone } from '../core/util.js';
import { L } from '../core/i18n.js';
import { registerCommands } from '../core/commands.js';
import { cacheDir, cacheKey } from '../core/ffmpeg.js';
import { importFiles, freeAudioTrack } from '../core/media.js';
import { modal, toast, progressModal } from '../ui/dialogs.js';
import { ensureModels, runWorker, modelPath } from './neural.js';
const fs = require('fs');
const path = require('path');

export const STEMS = [
  ['vocals', { de: 'Gesang', en: 'Vocals' }], ['drums', { de: 'Drums', en: 'Drums' }], ['bass', { de: 'Bass', en: 'Bass' }],
  ['other', { de: 'Rest (Melodie, Synths …)', en: 'Other (melody, synths …)' }], ['instrumental', { de: 'Instrumental (alles ohne Gesang)', en: 'Instrumental (all but vocals)' }],
];

function audioClip(id) {
  if (id) return store.clip(id);
  const s = store.selectedClips().find((c) => c.type === 'audio'); if (s) return s;
  const a = store.p.clips.filter((c) => c.type === 'audio').sort((x, y) => y.dur - x.dur);
  return a.find((c) => store.media(c.mediaId)?.type === 'audio') || a[0] || null;
}
// separate the clip's source range once (cached), returns folder with drums/bass/other/vocals/instrumental.wav
export async function separate(c, { onProgress, signal } = {}) {
  const m = store.media(c.mediaId); const len = sourceLength(c);
  const dir = path.join(cacheDir('stems'), `${cacheKey(m.path)}_${c.in.toFixed(2)}_${len.toFixed(2)}`);
  if (['drums', 'bass', 'other', 'vocals', 'instrumental'].every((n) => fs.existsSync(path.join(dir, n + '.wav')))) return dir;
  if (!(await ensureModels(['ort', 'htdemucs']))) return null;
  await runWorker({ task: 'stems', input: m.path, start: c.in, duration: len, output: dir, models: { demucs: modelPath('htdemucs') } }, onProgress, signal);
  return dir;
}

export async function splitStems({ clipId, stems = ['vocals', 'drums', 'bass', 'other'], muteOriginal = true } = {}) {
  const c = audioClip(clipId); if (!c) throw new Error(L('Keinen Song in der Timeline gefunden – Musik auf eine Audiospur ziehen', 'No song on the timeline – drag music onto an audio track'));
  const pm = progressModal(L('KI zerlegt den Song…', 'AI splits the song…')); const ac = new AbortController(); pm.onCancel(() => ac.abort());
  let dir;
  try { dir = await separate(c, { onProgress: (p, t) => pm.set(p, t), signal: ac.signal }); }
  catch (e) { if (ac.signal.aborted) return; throw e; } finally { pm.close(); }
  if (!dir) return;
  const base = (c.name || 'Song').replace(/\.[a-z0-9]+$/i, '').slice(0, 40);
  const files = stems.map((s) => path.join(dir, s + '.wav'));
  const media = await importFiles(files);
  const names = Object.fromEntries(STEMS.map(([k, v]) => [k, L(v.de, v.en)]));
  const created = [];
  store.edit(L('Song-Stems', 'Song stems'), (p) => {
    media.forEach((m, i) => {
      m.name = `${names[stems[i]]} – ${base}`;
      const tr = freeAudioTrack(p, c.start, c.start + c.dur);
      tr.name = names[stems[i]];
      const nc = newClip({ ...deepClone(c), id: uid('clp'), trackId: tr.id, mediaId: m.id, name: m.name, in: 0, linkId: null, muted: false });
      p.clips.push(nc); created.push(nc.id);
    });
    if (muteOriginal) { const o = p.clips.find((x) => x.id === c.id); if (o) o.muted = true; }
    store.select(created);
  });
  toast(L(`Song zerlegt: ${stems.length} Spuren (Original stummgeschaltet)`, `Song split into ${stems.length} tracks`), 'ok', 6000);
  return { clipIds: created, folder: dir };
}

async function stemsDialog() {
  const c = audioClip(); if (!c) { toast(L('Keinen Song in der Timeline gefunden – Musik auf eine Audiospur ziehen', 'No song on the timeline – drag music onto an audio track'), 'err', 6000); return; }
  const pick = new Set(['vocals', 'drums', 'bass', 'other']); let mute = true;
  const box = el('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px', margin: '8px 0' } },
    ...STEMS.map(([k, v]) => { const cb = el('input', { type: 'checkbox', checked: pick.has(k) }); cb.onchange = () => (cb.checked ? pick.add(k) : pick.delete(k)); return el('label', { class: 'row', style: { gap: '8px', alignItems: 'center', margin: 0, cursor: 'pointer' } }, cb, L(v.de, v.en)); }));
  const ok = await new Promise((res) => modal({ title: '🎚 ' + L('Song zerlegen (Stems)', 'Split song (stems)'), width: 480, body: el('div', { style: { lineHeight: '1.6' } },
    el('p', { class: 'muted', style: { marginTop: 0 } }, L('Die KI trennt den Song in seine Spuren – komplett lokal auf deiner Grafikkarte. Jede Spur kommt auf eine eigene Audiospur, genau synchron.', 'The AI separates the song into its parts – locally on your GPU. Each part gets its own audio track, perfectly in sync.') + ' · ' + (c.name || '')),
    box,
    el('label', { class: 'row', style: { gap: '8px', alignItems: 'center', margin: 0 } }, (() => { const cb = el('input', { type: 'checkbox', checked: true }); cb.onchange = () => (mute = cb.checked); return cb; })(), L('Original stummschalten', 'Mute the original')),
    el('p', { class: 'muted', style: { fontSize: '11px' } }, L('Tipp: Drums für den Beat-Cutter, Gesang raus vor dem Drop, Instrumental für Sprache darüber.', 'Tip: drums for the beat cutter, drop the vocals before the drop, instrumental under voice-over.'))),
    buttons: [{ label: L('Abbrechen', 'Cancel'), value: false }, { label: L('Zerlegen', 'Split'), cls: 'primary', value: true }], onClose: res }));
  if (!ok || !pick.size) return;
  return splitStems({ clipId: c.id, stems: STEMS.map(([k]) => k).filter((k) => pick.has(k)), muteOriginal: mute });
}

registerCommands([
  { id: 'aiStemsDialog', name: { de: 'Song zerlegen (Gesang, Drums, Bass …)', en: 'Split song (vocals, drums, bass …)' }, cat: 'ai', key: 'Ctrl+Alt+D', run: () => stemsDialog() },
  { id: 'aiStems', name: { de: 'Song zerlegen (API)', en: 'Split song (API)' }, cat: 'ai', hidden: true, args: '{ clipId?, stems?: ["vocals","drums","bass","other","instrumental"], muteOriginal? }', run: (a = {}) => splitStems(a) },
]);
