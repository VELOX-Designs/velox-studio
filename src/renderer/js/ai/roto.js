// AI rotoscoping ("Smart Cutout"): click the object on a still frame, SlimSAM finds it and follows it through the
// whole clip. The result is the cut-out object as its own layer (alpha video) above the original – so text,
// effects or a blurred background can go behind it.
import { store, sourceTime, sourceLength, newClip, clipEnd } from '../core/project.js';
import { el, uid, clamp, deepClone, fileUrl } from '../core/util.js';
import { L } from '../core/i18n.js';
import { registerCommands } from '../core/commands.js';
import { run as ff, cacheDir, cacheKey } from '../core/ffmpeg.js';
import { importFiles, freeVideoTrack } from '../core/media.js';
import { modal, toast, progressModal } from '../ui/dialogs.js';
import { defaultParams } from '../render/effects.js';
import { ensureModels, runWorker, modelPath, pickClip } from './neural.js';
const fs = require('fs');
const path = require('path');

const MODELS = ['ort', 'slimsam'];
const samModels = () => ({ samEnc: path.join(modelPath('slimsam'), 'onnx', 'vision_encoder.onnx'), samDec: path.join(modelPath('slimsam'), 'onnx', 'prompt_encoder_mask_decoder.onnx') });

function srcRange(c) { const a = sourceTime(c, 0), b = sourceTime(c, c.dur); return [Math.min(a, b), Math.abs(b - a) || sourceLength(c)]; }

export async function rotoClip({ clipId, points, t, mode = 'layer', blurBg = false, onProgress, signal } = {}) {
  const c = store.clip(clipId); const m = store.media(c.mediaId);
  const [s0, len] = srcRange(c);
  const t0 = t ?? sourceTime(c, clamp(store.time - c.start, 0, c.dur));
  const out = path.join(cacheDir('roto'), `${cacheKey(m.path)}_${s0.toFixed(2)}_${len.toFixed(2)}_${uid('r')}.webm`);
  await runWorker({ task: 'roto', input: m.path, start: s0, duration: len, t0, points, output: out, fps: Math.min(60, m.fps || 30), models: samModels() }, onProgress, signal);
  const [nm] = await importFiles([out]); nm.name = L('Ausgeschnitten – ', 'Cutout – ') + m.name;
  let created;
  store.edit(L('KI-Ausschneiden', 'AI cutout'), (p) => {
    const orig = p.clips.find((x) => x.id === c.id);
    if (mode === 'replace') { orig.mediaId = nm.id; orig.in = 0; orig.name = nm.name; created = orig; return; }
    const vt = p.tracks.filter((x) => x.kind === 'video'); const idx = vt.findIndex((x) => x.id === orig.trackId);
    const tr = freeVideoTrack(p, orig.start, clipEnd(orig), idx + 1);
    created = newClip({ ...deepClone(orig), id: uid('clp'), trackId: tr.id, mediaId: nm.id, name: nm.name, in: 0, linkId: null, reverse: false, effects: deepClone(orig.effects.filter((f) => f.type !== 'gaussian')) });
    p.clips.push(created);
    if (blurBg && !orig.effects.some((f) => f.type === 'gaussian')) orig.effects.push({ id: uid('fx'), type: 'gaussian', enabled: true, params: { ...defaultParams('gaussian'), radius: 18 } });
  });
  store.select([created.id]);
  return created.id;
}

async function rotoDialog() {
  let c; try { c = pickClip(['video']); } catch (e) { toast(e.message, 'err'); return; }
  if (!(await ensureModels(MODELS))) return;
  const m = store.media(c.mediaId);
  const t0 = sourceTime(c, clamp(store.time - c.start, 0, c.dur));
  const still = path.join(cacheDir('roto'), `still_${uid('s')}.jpg`);
  await ff(['-ss', t0.toFixed(3), '-i', m.path, '-frames:v', '1', '-vf', 'scale=1280:-2', '-q:v', '3', still]);
  const pts = []; let mode = 'layer', blurBg = false, previewSeq = 0;
  const img = el('img', { src: fileUrl(still), style: { width: '100%', display: 'block', borderRadius: '8px', userSelect: 'none' }, draggable: 'false' });
  const maskImg = el('img', { style: { position: 'absolute', inset: 0, width: '100%', height: '100%', pointerEvents: 'none', display: 'none', borderRadius: '8px' } });
  const dots = el('div', { style: { position: 'absolute', inset: 0, pointerEvents: 'none' } });
  const stage = el('div', { style: { position: 'relative', cursor: 'crosshair' } }, img, maskImg, dots);
  const status = el('div', { class: 'muted', style: { fontSize: '12px', margin: '6px 0' } }, L('Klicke auf das Objekt (Auto, Person …). Rechtsklick = Bereich ausschließen.', 'Click the object (car, person …). Right-click = exclude area.'));
  const drawDots = () => { dots.innerHTML = ''; for (const p of pts) dots.appendChild(el('div', { style: { position: 'absolute', left: `calc(${p.x * 100}% - 7px)`, top: `calc(${p.y * 100}% - 7px)`, width: '14px', height: '14px', borderRadius: '50%', border: '2px solid #fff', background: p.label ? '#22c55e' : '#ff4d6d', boxShadow: '0 0 4px #000' } })); };
  const preview = async () => {
    if (!pts.length) return; const seq = ++previewSeq; status.textContent = L('KI erkennt das Objekt…', 'AI detects the object…');
    const out = path.join(cacheDir('roto'), `prev_${uid('p')}.png`);
    try { await runWorker({ task: 'roto', preview: true, input: m.path, start: t0, duration: 0.5, t0, points: pts, output: out, models: samModels() }); }
    catch (e) { status.textContent = e.message; return; }
    if (seq !== previewSeq) return;
    maskImg.src = fileUrl(out) + '?' + seq; maskImg.style.display = ''; status.textContent = L('Türkis = wird ausgeschnitten. Passt es nicht: weitere Punkte setzen.', 'Teal = will be cut out. Not right? Add more points.');
  };
  stage.addEventListener('mousedown', (e) => { e.preventDefault(); const r = img.getBoundingClientRect(); pts.push({ x: clamp((e.clientX - r.left) / r.width, 0, 1), y: clamp((e.clientY - r.top) / r.height, 0, 1), label: e.button === 2 ? 0 : 1 }); drawDots(); preview(); });
  stage.addEventListener('contextmenu', (e) => e.preventDefault());
  const radio = (k, label) => el('label', { class: 'row', style: { gap: '6px', alignItems: 'center', margin: 0, cursor: 'pointer' } }, (() => { const r = el('input', { type: 'radio', name: 'rotomode', checked: mode === k }); r.onchange = () => (mode = k); return r; })(), label);
  const ok = await new Promise((res) => modal({ title: '✂ ' + L('KI-Ausschneiden (Rotoskopie)', 'AI cutout (rotoscoping)'), width: 760, body: el('div', {},
    stage, status,
    el('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px', margin: '6px 0' } },
      radio('layer', L('Objekt als neue Ebene über dem Original (Text/Effekte dahinter möglich)', 'Object as a new layer above the original (text/effects can go behind)')),
      radio('replace', L('Original ersetzen (Hintergrund entfernen)', 'Replace the original (remove background)'))),
    el('label', { class: 'row', style: { gap: '6px', alignItems: 'center', margin: 0 } }, (() => { const cb = el('input', { type: 'checkbox' }); cb.onchange = () => (blurBg = cb.checked); return cb; })(), L('Hintergrund unscharf (nur bei neuer Ebene)', 'Blur the background (new layer only)')),
    el('div', { class: 'row', style: { marginTop: '6px' } }, el('button', { class: 'btn small', onclick: () => { pts.length = 0; drawDots(); maskImg.style.display = 'none'; } }, L('Punkte zurücksetzen', 'Reset points')))),
    buttons: [{ label: L('Abbrechen', 'Cancel'), value: false }, { label: L('Ausschneiden', 'Cut out'), cls: 'primary', value: true }], onClose: res }));
  if (!ok) return;
  if (!pts.length) { toast(L('Erst auf das Objekt klicken', 'Click the object first'), 'err'); return; }
  const pm = progressModal(L('KI schneidet das Objekt aus…', 'AI cuts out the object…')); const ac = new AbortController(); pm.onCancel(() => ac.abort());
  try { await rotoClip({ clipId: c.id, points: pts, t: t0, mode, blurBg, signal: ac.signal, onProgress: (p, t) => pm.set(p, t) }); toast(L('Objekt ausgeschnitten – es folgt dem Objekt durch den ganzen Clip', 'Object cut out and tracked through the clip'), 'ok', 6000); }
  catch (e) { if (!ac.signal.aborted) toast(e.message, 'err', 8000); } finally { pm.close(); }
}

registerCommands([
  { id: 'aiRotoDialog', name: { de: 'KI-Ausschneiden (Objekt per Klick)…', en: 'AI cutout (click the object)…' }, cat: 'ai', key: 'Ctrl+Alt+R', run: () => rotoDialog() },
  { id: 'aiRoto', name: { de: 'KI-Ausschneiden (API)', en: 'AI cutout (API)' }, cat: 'ai', hidden: true, args: '{ clipId, points: [{x,y,label}] (0..1 of the video frame), t? (source s), mode?: "layer"|"replace", blurBg? }', run: async (a = {}) => { if (!(await ensureModels(MODELS))) return; return rotoClip(a); } },
]);
