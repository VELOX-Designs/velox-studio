// Smooth slow motion as a clip setting (like Vegas "Optical Flow"): the clip keeps its speed, ramp and timing,
// but plays a version of its source with 2×/4×/8× the frames – either AI-interpolated (RIFE, GPU) or frame-blended
// (FFmpeg, fast). Switching back restores the original media.
import { store, sourceLength } from '../core/project.js';
import { L } from '../core/i18n.js';
import { registerCommands } from '../core/commands.js';
import { run as ff, cacheDir, cacheKey } from '../core/ffmpeg.js';
import { pictureInfo, toRgb, fromRgb } from '../core/framereader.js';
import { importFiles } from '../core/media.js';
import { toast, progressModal } from '../ui/dialogs.js';
import { ensureModels, modelPath } from './neural.js';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

// slowest speed the clip reaches (ramps included) → frames needed per source frame
export function neededFactor(c) {
  const minSp = c.ramp?.length >= 2 ? Math.min(...c.ramp.map((p) => p.v)) : c.speed || 1;
  const f = 1 / Math.max(0.05, minSp);
  return f <= 1.2 ? 1 : f <= 2.4 ? 2 : f <= 4.8 ? 4 : 8;
}

async function makeFlow(m, start, dur, factor, kind, pm, signal) {
  const fps = m.fps || 30;
  const out = path.join(cacheDir('flow'), `${cacheKey(m.path)}_${start.toFixed(2)}_${dur.toFixed(2)}_x${factor}_${kind}.mp4`);
  if (fs.existsSync(out)) return out;
  if (kind === 'blend') {
    await ff(['-ss', String(start), '-t', String(dur), '-i', m.path, '-an', '-vf', `framerate=fps=${fps * factor}:interp_start=0:interp_end=255:scene=8,format=yuv420p`, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '16', '-g', String(Math.round(fps * factor / 2)), out], { duration: dur, onProgress: (p) => pm.set(p * 0.98) , signal });
    return out;
  }
  // AI: RIFE ncnn-vulkan on extracted frames
  const work = out.replace(/\.mp4$/, ''); const inDir = work + '_in', outDir = work + '_out';
  for (const d of [inDir, outDir]) { fs.rmSync(d, { recursive: true, force: true }); fs.mkdirSync(d, { recursive: true }); }
  pm.set(0.02, L('Frames extrahieren…', 'Extracting frames…'));
  await ff(['-ss', String(start), '-t', String(dur), '-i', m.path, '-vf', 'scale=iw:ih' + toRgb(await pictureInfo(m.path)), '-fps_mode', 'passthrough', path.join(inDir, '%08d.png')], { signal });
  const n = fs.readdirSync(inDir).length;
  await new Promise((res, rej) => {
    const proc = spawn(path.join(modelPath('rife'), 'rife-ncnn-vulkan.exe'), ['-i', inDir, '-o', outDir, '-n', String(n * factor), '-m', 'rife-v4.6', '-f', '%08d.png'], { cwd: modelPath('rife'), windowsHide: true });
    signal?.addEventListener('abort', () => proc.kill());
    const iv = setInterval(() => { try { pm.set(0.08 + 0.82 * fs.readdirSync(outDir).length / (n * factor), L(`KI-Zwischenbilder ${fs.readdirSync(outDir).length}/${n * factor}`, `AI frames ${fs.readdirSync(outDir).length}/${n * factor}`)); } catch {} }, 700);
    let e = ''; proc.stderr.on('data', (d) => (e += d));
    proc.on('close', (code) => { clearInterval(iv); signal?.aborted ? rej(new Error(L('Abgebrochen', 'Cancelled'))) : code === 0 ? res() : rej(new Error('RIFE: ' + e.slice(-300))); });
  });
  pm.set(0.92, L('Video kodieren…', 'Encoding…'));
  await ff(['-framerate', String(fps * factor), '-i', path.join(outDir, '%08d.png'), '-vf', fromRgb(), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '15', '-g', String(Math.round(fps * factor / 2)), out], { signal });
  fs.rmSync(inDir, { recursive: true, force: true }); fs.rmSync(outDir, { recursive: true, force: true });
  return out;
}

export async function setFlow({ clipId, kind = 'ai', factor } = {}) {
  const c = store.clip(clipId) || store.selectedClips().find((x) => x.type === 'video'); if (!c || c.type !== 'video') throw new Error(L('Videoclip auswählen', 'Select a video clip'));
  if (kind === 'off') {
    if (!c.flow) return;
    store.edit(L('Zwischenbilder aus', 'Frame interpolation off'), () => { c.mediaId = c.flow.orig; c.in = c.flow.origIn; delete c.flow; });
    toast(L('Original-Bilder wieder aktiv', 'Original frames restored')); return;
  }
  const orig = c.flow ? store.media(c.flow.orig) : store.media(c.mediaId); const origIn = c.flow ? c.flow.origIn : c.in;
  factor = factor || neededFactor(c);
  if (factor <= 1) { toast(L('Clip ist nicht langsamer als normal – Zwischenbilder unnötig', 'Clip is not slowed down – no frames needed')); return; }
  if (kind === 'ai' && !(await ensureModels(['rife']))) return;
  const len = sourceLength(c), start = Math.max(0, origIn - 0.05), dur = Math.min((orig.duration || len) - start, len + 0.15);
  const pm = progressModal(kind === 'ai' ? L(`KI-Zwischenbilder ×${factor} (Optical Flow)…`, `AI frames ×${factor}…`) : L(`Frame-Blending ×${factor}…`, `Frame blending ×${factor}…`));
  const ac = new AbortController(); pm.onCancel(() => ac.abort());
  let out; try { out = await makeFlow(orig, start, dur, factor, kind, pm, ac.signal); } catch (e) { if (!ac.signal.aborted) toast(e.message, 'err', 8000); return; } finally { pm.close(); }
  const [nm] = await importFiles([out]); nm.name = `${orig.name} · ${kind === 'ai' ? 'KI' : 'Blend'} ×${factor}`;
  store.edit(L('Zwischenbilder', 'Frame interpolation'), () => { c.flow = { orig: orig.id, origIn, kind, factor }; c.mediaId = nm.id; c.in = origIn - start; });
  toast(L(`Butterweiche Zeitlupe: ${kind === 'ai' ? 'KI' : 'Blending'} ×${factor} – Timing bleibt gleich`, `Smooth slow motion ×${factor}`), 'ok', 5000);
}

registerCommands([
  { id: 'setFlow', name: { de: 'Zwischenbilder für Zeitlupe (Optical Flow)', en: 'Frame interpolation for slow motion' }, cat: 'clip', args: '{ clipId?, kind?: "ai"|"blend"|"off", factor?: 2|4|8 }', run: (a = {}) => setFlow(a) },
]);
