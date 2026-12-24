// Export / rendering: frame-exact offline render with the same GPU compositor as the preview,
// FFmpeg encoding (H.264/H.265/AV1/ProRes/VP9/GIF, hardware AMF/NVENC/QSV), full audio mix.
import { store, clipEnd, sourceTime, sourceLength, speedAt, audibleClips } from '../core/project.js';
import { SR, clipSound, balance, repeats, HALL, ECHO } from '../core/sound.js';
import { el, $, tc, deepClone, fmtBytes, clamp, bus, fileUrl } from '../core/util.js';
import { L } from '../core/i18n.js';
import { settings, setSetting, paths } from '../core/settings.js';
import { Compositor, neededClips } from '../render/compositor.js';
import { FFMPEG, detectEncoders, makeReversed } from '../core/ffmpeg.js';
import { FrameReader, pictureInfo, readPlan, fromRgb, LABEL } from '../core/framereader.js';
import { PictureOut, breathe } from '../render/yuv.js';
import { evalParam, isKf } from '../core/keyframes.js';
import { modal, toast } from './dialogs.js';
import { audioFxChain, bakedSound } from './audiofx.js';
import { registerCommands, run } from '../core/commands.js';
import { engine } from '../playback/engine.js';
const { spawn } = require('child_process');
const { ipcRenderer } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');

export const EXPORT_PRESETS = [
  { id: 'yt4k60', name: 'YouTube 4K 60fps', h: 2160, fps: 60, codec: 'h264', fmt: 'mp4', q: 18 },
  { id: 'yt4k', name: 'YouTube 4K', h: 2160, fps: 0, codec: 'h264', fmt: 'mp4', q: 18 },
  { id: 'yt1080', name: 'YouTube 1080p', h: 1080, fps: 0, codec: 'h264', fmt: 'mp4', q: 19 },
  { id: 'tiktok', name: 'TikTok / Reels / Shorts (1080×1920)', h: 1920, w: 1080, fps: 0, codec: 'h264', fmt: 'mp4', q: 19 },
  { id: 'insta', name: 'Instagram 1080', h: 1080, fps: 30, codec: 'h264', fmt: 'mp4', q: 20 },
  { id: 'hevc4k', name: 'H.265 / HEVC 4K (klein)', h: 2160, fps: 0, codec: 'h265', fmt: 'mp4', q: 22 },
  { id: 'av1', name: 'AV1 (modern, sehr klein)', h: 0, fps: 0, codec: 'av1', fmt: 'mp4', q: 30 },
  { id: 'prores', name: 'ProRes 422 HQ (Master)', h: 0, fps: 0, codec: 'prores', fmt: 'mov', q: 0 },
  { id: 'webm', name: 'WebM VP9', h: 1080, fps: 0, codec: 'vp9', fmt: 'webm', q: 30 },
  { id: 'gif', name: 'GIF (animiert)', h: 480, fps: 15, codec: 'gif', fmt: 'gif', q: 0 },
  { id: 'master8k', name: '8K Master', h: 4320, fps: 0, codec: 'h265', fmt: 'mp4', q: 20 },
];
const RES = [['0', L('Arbeitsgröße', 'Working size')], ['720', '720p'], ['1080', '1080p Full HD'], ['1440', '1440p QHD'], ['2160', '2160p 4K UHD'], ['4320', '4320p 8K'], ['custom', L('Eigene', 'Custom')]];

let job = null;
export const isExporting = () => !!job;

export function openExportDialog() {
  const P = store.p;
  const S = P.settings;
  const st = { preset: 'custom', res: S.width * S.height > 2.5e6 ? '0' : '1080', w: S.width, h: S.height, fps: S.fps, fmt: 'mp4', codec: 'h264', enc: 'auto', mode: 'crf', q: 18, kbps: 40000, audio: 'aac', abr: 320, range: P.inPoint != null || P.outPoint != null ? 'inout' : 'all', ten: false, name: (P.name || 'Export').replace(/[\\/:*?"<>|]/g, '_'), dir: settings.exportDir, openAfter: true, preview: true };
  const f = (label, input, cls = '') => [el('label', { class: cls }, label), input];
  const sel = (opts, val, on) => { const s = el('select', {}, ...opts.map(([v, n]) => el('option', { value: v }, n))); s.value = val; s.onchange = () => { on(s.value); refresh(); }; return s; };
  const num = (val, on, attrs = {}) => { const i = el('input', { type: 'number', value: val, ...attrs }); i.oninput = () => { on(+i.value); refresh(false); }; i.addEventListener('keydown', (e) => e.stopPropagation()); return i; };
  const presetSel = sel([['custom', L('— Eigene Einstellungen —', '— Custom —')], ...EXPORT_PRESETS.map((p) => [p.id, p.name])], st.preset, (v) => applyPreset(v));
  const resSel = sel(RES, st.res, (v) => { st.res = v; if (v !== 'custom') setRes(v); });
  const wIn = num(st.w, (v) => (st.w = v), { step: 2 }), hIn = num(st.h, (v) => (st.h = v), { step: 2 });
  if (st.res !== '0') setRes(st.res);
  const fpsSel = sel([23.976, 24, 25, 29.97, 30, 48, 50, 59.94, 60, 120].map((x) => [x, x + ' fps']), st.fps, (v) => (st.fps = +v));
  const fmtSel = sel([['mp4', 'MP4'], ['mov', 'MOV'], ['mkv', 'MKV'], ['webm', 'WebM'], ['gif', 'GIF']], st.fmt, (v) => { st.fmt = v; if (v === 'webm') st.codec = 'vp9'; if (v === 'gif') st.codec = 'gif'; if (v === 'mp4' && ['vp9', 'gif', 'prores'].includes(st.codec)) st.codec = 'h264'; codecSel.value = st.codec; });
  const codecSel = sel([['h264', 'H.264 / AVC'], ['h265', 'H.265 / HEVC'], ['av1', 'AV1'], ['prores', 'Apple ProRes 422 HQ'], ['vp9', 'VP9'], ['gif', 'GIF']], st.codec, (v) => { st.codec = v; if (v === 'prores') st.fmt = 'mov'; if (v === 'vp9' && st.fmt !== 'mkv') st.fmt = 'webm'; if (v === 'gif') st.fmt = 'gif'; if (['h264', 'h265', 'av1'].includes(v) && ['webm', 'gif'].includes(st.fmt)) st.fmt = 'mp4'; fmtSel.value = st.fmt; });
  const encSel = el('select', {}, el('option', { value: 'auto' }, L('Automatisch (GPU wenn möglich)', 'Automatic (GPU if possible)')), el('option', { value: 'cpu' }, L('Prozessor (langsam, kleinere Datei)', 'Processor (slow, smaller file)')));
  encSel.onchange = () => { st.enc = encSel.value; refresh(); };
  let found = null; detectEncoders().then((enc) => { found = enc; for (const [k, ok] of Object.entries(enc)) if (ok) encSel.appendChild(el('option', { value: k }, k + ' (GPU)')); encSel.value = st.enc; refresh(); });
  const modeSel = sel([['crf', L('Qualität (konstant)', 'Quality (constant)')], ['cbr', L('Bitrate (kbit/s)', 'Bitrate (kbps)')]], st.mode, (v) => (st.mode = v));
  const qIn = num(st.q, (v) => (st.q = v), { min: 0, max: 51 }), kbIn = num(st.kbps, (v) => (st.kbps = v), { min: 500, max: 400000, step: 500 });
  const audioSel = sel([['aac', 'AAC'], ['opus', 'Opus'], ['pcm', 'PCM (WAV, unkomprimiert)'], ['none', L('Kein Audio', 'No audio')]], st.audio, (v) => (st.audio = v));
  const abrSel = sel([[128, '128 kbit/s'], [192, '192 kbit/s'], [256, '256 kbit/s'], [320, '320 kbit/s']], st.abr, (v) => (st.abr = +v));
  const rangeSel = sel([['all', L('Gesamte Timeline', 'Whole timeline')], ['inout', L('In/Out-Bereich', 'In/out range')]], st.range, (v) => (st.range = v));
  const tenCb = el('input', { type: 'checkbox' }); tenCb.onchange = () => { st.ten = tenCb.checked; };
  const nameIn = el('input', { type: 'text', value: st.name, style: { width: '100%' } }); nameIn.oninput = () => { st.name = nameIn.value; refresh(false); }; nameIn.addEventListener('keydown', (e) => e.stopPropagation());
  const dirBtn = el('button', { class: 'btn small', onclick: async () => { const r = await ipcRenderer.invoke('dialog:open', { properties: ['openDirectory'], defaultPath: st.dir }); if (!r.canceled) { st.dir = r.filePaths[0]; setSetting('exportDir', st.dir); refresh(); } } }, '…');
  const dirLbl = el('span', { class: 'muted', style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 } });
  const openCb = el('input', { type: 'checkbox', checked: true }); openCb.onchange = () => (st.openAfter = openCb.checked);
  const summary = el('div', { class: 'muted', style: { marginTop: '10px', lineHeight: '1.6' } });
  const deskCb = el('input', { type: 'checkbox', checked: settings.copyToDesktop !== false }); deskCb.onchange = () => setSetting('copyToDesktop', deskCb.checked);
  const kitSel = el('select', {}, el('option', { value: '' }, L('— kein —', '— none —')));
  import('./extras.js').then((x) => { for (const k of x.brandKits()) kitSel.appendChild(el('option', { value: k.id }, k.name)); kitSel.value = settings.lastKit || ''; });
  kitSel.onchange = () => setSetting('lastKit', kitSel.value);
  const pv = el('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(4,1fr)', gap: '6px', marginTop: '10px' } });
  function setRes(v) {
    // value = short side (720p … 8K); long side follows the project aspect (vertical 8K = 4320×7680)
    const h = +v; if (!h) { st.w = S.width; st.h = S.height; }
    else if (S.height > S.width) { st.w = h; st.h = Math.round((h * S.height) / S.width / 2) * 2; }
    else { st.h = h; st.w = Math.round((h * S.width) / S.height / 2) * 2; }
    wIn.value = st.w; hIn.value = st.h;
    if (Math.max(st.w, st.h) > 4096 && st.codec === 'h264') { st.codec = 'h265'; if (st.fmt !== 'mp4' && st.fmt !== 'mov' && st.fmt !== 'mkv') st.fmt = 'mp4'; try { codecSel.value = 'h265'; fmtSel.value = st.fmt; } catch {} toast(L('8K/6K: auf H.265 umgestellt – die Grafikkarte kann H.264 nur bis 4K, H.265 geht bis 8K und ist viel schneller', 'Switched to H.265 for >4K (GPU H.264 only up to 4K)'), '', 7000); }
  }
  function applyPreset(id) {
    st.preset = id; const p = EXPORT_PRESETS.find((x) => x.id === id); if (!p) return;
    if (p.w) { st.w = p.w; st.h = p.h; st.res = 'custom'; } else if (p.h) { st.res = String(p.h); setRes(p.h); } else { st.res = '0'; setRes(0); }
    if (p.fps) st.fps = p.fps; else st.fps = S.fps;
    st.codec = p.codec; st.fmt = p.fmt; if (p.q) st.q = p.q;
    resSel.value = st.res; wIn.value = st.w; hIn.value = st.h; fpsSel.value = st.fps; codecSel.value = st.codec; fmtSel.value = st.fmt; qIn.value = st.q;
  }
  function range() { return st.range === 'inout' ? [P.inPoint ?? 0, P.outPoint ?? store.duration()] : [0, store.duration()]; }
  function refresh(previews = true) {
    const [a, b] = range();
    const dur = Math.max(0, b - a);
    const frames = Math.round(dur * st.fps);
    const hw = found && ['h264', 'h265', 'av1'].includes(st.codec) ? videoArgs(st, found).hw : null; // the card writes about twice as much for the same number, in a sixth of the time
    const estMbps = st.mode === 'cbr' ? st.kbps / 1000 : st.codec === 'prores' ? (st.w * st.h * st.fps * 2.4) / 1e6 : (st.w * st.h * st.fps) / 1e6 * ({ h264: hw ? 0.12 : 0.07, h265: hw ? 0.11 : 0.05, av1: hw ? 0.2 : 0.1, vp9: 0.07, gif: 0.5 }[st.codec] || 0.1) * Math.pow(0.89, st.q - 18);
    dirLbl.textContent = st.dir;
    summary.innerHTML = '';
    summary.append(el('div', {}, `${st.w}×${st.h} · ${st.fps} fps · ${st.codec.toUpperCase()} · ${st.fmt.toUpperCase()} · ${tc(dur, st.fps)} (${frames} Frames)`),
      el('div', {}, L('Geschätzte Größe: ', 'Estimated size: ') + fmtBytes((estMbps * 1e6 / 8) * dur + (st.audio === 'none' ? 0 : st.abr * 125 * dur))),
      ...(found ? [el('div', {}, hw ? L('Rechnet auf der Grafikkarte', 'Runs on the graphics card') + ` (${hw})` : L('Rechnet auf dem Prozessor, das dauert deutlich länger', 'Runs on the processor, which takes much longer'))] : []),
      el('div', {}, L('Datei: ', 'File: ') + path.join(st.dir, `${st.name}.${st.fmt}`)));
    if (previews) renderPreviewThumbs();
  }
  let pvTimer = null;
  function renderPreviewThumbs() {
    clearTimeout(pvTimer);
    pvTimer = setTimeout(() => {
      pv.innerHTML = '';
      const [a, b] = range();
      const cv = el('canvas', { width: 320, height: Math.round((320 * st.h) / st.w) });
      for (let i = 0; i < 4; i++) {
        const t = a + ((b - a) * (i + 0.5)) / 4;
        const img = el('canvas', { width: 160, height: Math.round((160 * st.h) / st.w), style: { width: '100%', borderRadius: '6px', background: '#000', cursor: 'pointer' }, title: tc(t, st.fps), onclick: () => engine.seek(t) });
        pv.appendChild(img);
        engine.seek(t);
      }
      // render via main preview for speed (it already has decoders); after seeks settle, copy canvas
      const ts = [0, 1, 2, 3].map((i) => a + ((b - a) * (i + 0.5)) / 4);
      let k = 0;
      const step = () => {
        if (k >= ts.length) { engine.seek(ts[0]); return; }
        engine.seek(ts[k]);
        setTimeout(() => { const c = pv.children[k]; if (c) c.getContext('2d').drawImage($('#preview-canvas'), 0, 0, c.width, c.height); k++; step(); }, 450);
      };
      step();
    }, 300);
  }
  const checkBox = el('div'); let check = null, dlg = null; import('./editcheck.js').then((e) => { check = e.exportCheckRow(() => dlg.close(null)); if (check.box) checkBox.appendChild(check.box); });
  const body = el('div', { style: { width: '640px' } }, checkBox,
    el('div', { class: 'form' },
      ...f(L('Vorlage', 'Preset'), presetSel),
      ...f(L('Auflösung', 'Resolution'), el('div', { class: 'row', style: { margin: 0 } }, resSel, wIn, '×', hIn)),
      ...f('Framerate', fpsSel),
      ...f(L('Format', 'Container'), fmtSel),
      ...f('Codec', codecSel),
      ...f(L('Encoder', 'Encoder'), encSel),
      ...f(L('Ratensteuerung', 'Rate control'), el('div', { class: 'row', style: { margin: 0 } }, modeSel, el('span', { class: 'muted' }, 'CRF/QP'), qIn, el('span', { class: 'muted' }, 'kbit/s'), kbIn)),
      ...f(L('10-Bit (HEVC/AV1)', '10-bit (HEVC/AV1)'), tenCb, 'adv'),
      ...f('Audio', el('div', { class: 'row', style: { margin: 0 } }, audioSel, abrSel)),
      ...f(L('Bereich', 'Range'), rangeSel),
      ...f(L('Dateiname', 'File name'), nameIn),
      ...f(L('Ordner', 'Folder'), el('div', { class: 'row', style: { margin: 0, flexWrap: 'nowrap', minWidth: 0 } }, dirLbl, dirBtn)),
      ...f(L('Danach öffnen', 'Open when done'), openCb),
      ...f(L('Kopie auf Desktop', 'Copy to desktop'), deskCb),
      ...f(L('Branding-Kit', 'Branding kit'), kitSel)),
    el('div', { style: { marginTop: '12px', fontWeight: 600 } }, L('Vorschau', 'Preview')), pv, summary);
  refresh();
  dlg = modal({ title: L('Video exportieren', 'Export video'), body, width: 700, onClose: () => check?.stop(), buttons: [
    { label: L('Einzelbild (PNG)', 'Still (PNG)'), onClick: () => { exportStill(); return false; } },
    { label: L('Zur Warteschlange', 'Add to queue'), onClick: async () => { const x = await import('./extras.js'); x.addToQueue({ label: st.name, kitId: kitSel.value || null, opts: { ...st, range: range(), openAfter: false } }); } },
    { label: L('Abbrechen', 'Cancel'), value: null },
    { label: L('Rendern', 'Render'), cls: 'primary', onClick: async () => { let project = null; if (kitSel.value) { const x = await import('./extras.js'); const kit = x.brandKits().find((k) => k.id === kitSel.value); if (kit) { await x.ensureKitMedia(kit); project = x.applyBranding(store.p, kit); } } const r2 = range(); startExport({ ...st, project, range: project ? [0, project.clips.reduce((m, c) => Math.max(m, clipEnd(c)), 0)] : r2 }); } },
  ] });
}

// ------------------------------------------------------------------ encoder args
function videoArgs(o, enc) {
  const q = o.q, br = o.kbps + 'k';
  const cbr = o.mode === 'cbr';
  const big = Math.max(o.w || 0, o.h || 0);
  let hw = o.enc === 'cpu' ? null : pickHw(o.codec, enc, o.enc);
  if (hw && ((hw.startsWith('h264') && big > 4096) || big > 8192)) hw = null; // beyond the hardware limit -> software encoder
  const pf = o.ten && (o.codec === 'h265' || o.codec === 'av1') ? 'yuv420p10le' : 'yuv420p';
  if (o.codec === 'gif') return { vf: `fps=${o.fps},split[s0][s1];[s0]palettegen=stats_mode=diff[p];[s1][p]paletteuse=dither=sierra2_4a`, args: [] , gif: true };
  if (o.codec === 'prores') return { pf: 'yuv422p10le', args: ['-c:v', 'prores_ks', '-profile:v', '3', '-vendor', 'apl0'] };
  if (o.codec === 'vp9') return { pf: 'yuv420p', args: ['-c:v', 'libvpx-vp9', ...(cbr ? ['-b:v', br] : ['-crf', String(q), '-b:v', '0']), '-row-mt', '1', '-deadline', 'good', '-cpu-used', '3'] };
  if (hw) {
    const tag = hw.startsWith('hevc') ? ['-tag:v', 'hvc1'] : [], k = hw.startsWith('av1') ? 2 : 1; // hvc1: Apple devices play nothing else. AV1 counts up to 255: twice the number looks as good as the processor's
    if (hw.endsWith('_amf')) return { pf: pf === 'yuv420p10le' ? 'p010le' : 'nv12', hw, args: ['-c:v', hw, '-quality', 'quality', ...(cbr ? ['-rc', 'cbr', '-b:v', br] : ['-rc', 'cqp', '-qp_i', String(q * k), '-qp_p', String((q + 2) * k), ...(k === 1 ? ['-qp_b', String(q + 4)] : [])]), ...tag] };
    if (hw.endsWith('_nvenc')) return { pf, hw, args: ['-c:v', hw, '-preset', 'p6', '-tune', 'hq', ...(cbr ? ['-b:v', br] : ['-rc', 'vbr', '-cq', String(q), '-b:v', '0']), ...tag] };
    if (hw.endsWith('_qsv')) return { pf: 'nv12', hw, args: ['-c:v', hw, '-preset', 'slow', ...(cbr ? ['-b:v', br] : ['-global_quality', String(q)]), ...tag] };
  }
  if (o.codec === 'h265') return { pf, args: ['-c:v', 'libx265', '-preset', big > 4096 ? 'faster' : 'medium', ...(cbr ? ['-b:v', br] : ['-crf', String(q)]), '-tag:v', 'hvc1'] };
  if (o.codec === 'av1') return { pf, args: ['-c:v', 'libsvtav1', '-preset', '7', ...(cbr ? ['-b:v', br] : ['-crf', String(q)])] };
  return { pf, args: ['-c:v', 'libx264', '-preset', big > 4096 ? 'faster' : 'medium', ...(cbr ? ['-b:v', br, '-maxrate', br, '-bufsize', o.kbps * 2 + 'k'] : ['-crf', String(q)]), '-profile:v', 'high'] };
}
function pickHw(codec, enc, want) { // the wanted encoder if this PC has it and it fits the codec, otherwise the one that does
  const m = { h264: ['h264_nvenc', 'h264_amf', 'h264_qsv'], h265: ['hevc_nvenc', 'hevc_amf', 'hevc_qsv'], av1: ['av1_nvenc', 'av1_amf', 'av1_qsv'] }[codec] || [];
  return m.find((e) => e === want && enc?.[e]) || m.find((e) => enc?.[e]) || null;
}

// ------------------------------------------------------------------ audio graph
function volumeExpr(clip) {
  const v = clip.volume;
  if (!isKf(v)) return null;
  // same curve as the preview: eased parts become short straight pieces. Clip-local time (t after asetpts starts at 0 for the clip)
  const k = v.kf, seg = []; // [t0, t1, v0, v1]
  for (let i = 0; i < k.length - 1; i++) {
    const a = k[i], b = k[i + 1], e = a.e || 'linear', n = e === 'linear' ? 1 : 8;
    if (e === 'hold') { seg.push([a.t, b.t, a.v, a.v]); continue; }
    for (let j = 0; j < n; j++) { const t0 = a.t + (b.t - a.t) * j / n, t1 = a.t + (b.t - a.t) * (j + 1) / n; seg.push([t0, t1, evalParam(v, t0 + 1e-7), evalParam(v, t1 - 1e-7)]); }
  }
  const last = k[k.length - 1], num = (q) => +q.toFixed(5);
  if (!seg.length) return String(num(last.v));
  const line = ([t0, t1, a, b]) => (Math.abs(b - a) < 1e-6 ? String(num(a)) : `${num(a)}+(${num(b - a)})*(t-${num(t0)})/${Math.max(1e-4, num(t1 - t0))}`);
  const tree = (i, j) => { if (i === j) return line(seg[i]); const m = (i + j) >> 1; return `if(lt(t,${num(seg[m][1])}),${tree(i, m)},${tree(m + 1, j)})`; }; // balanced: hundreds of points stay a shallow formula
  return `if(lt(t,${num(k[0].t)}),${num(k[0].v)},if(gte(t,${num(last.t)}),${num(last.v)},${tree(0, seg.length - 1)}))`;
}
export function buildAudioGraph(P, rangeStart, rangeEnd, inputOffset) {
  const tracks = P.tracks.filter((t) => t.kind === 'audio');
  const anySolo = tracks.some((t) => t.solo);
  const trackOf = (c) => c._track || tracks.find((t) => t.id === c.trackId); // sound inside nested clips brings its own track settings
  const clips = audibleClips(P).filter((c) => {
    const tr = trackOf(c);
    if (c.muted || c.off || c.freeze || !tr || tr.muted || (anySolo && (c._track || !tr.solo))) return false;
    const m = P.media.find((x) => x.id === c.mediaId); if (!m || !fs.existsSync(m.path)) return false; // a missing file must not stop the whole export
    return c.start < rangeEnd && clipEnd(c) > rangeStart;
  });
  const inputs = []; const chains = []; const labels = [];
  const voiceRanges = clips.filter((c) => c.audio?.voice).map((c) => [c.start, clipEnd(c)]);
  clips.forEach((c, i) => {
    const m = P.media.find((x) => x.id === c.mediaId); if (!m) return;
    const tr = trackOf(c);
    const s0 = Math.round(Math.max(0, c.start) * SR), baked = bakedSound(c, m), { input, filters: f } = clipSound(c, baked || m.path, 0, (Math.round(clipEnd(c) * SR) - s0) / SR); // counted in samples: the halves of a song that was cut join without a seam
    inputs.push(...input);
    const idx = inputOffset + inputs.filter((x) => x === '-i').length - 1;
    const A = c.audio || {};
    if (!baked) f.push(...audioFxChain(A));
    const eq = (o) => { if (o?.eqLow) f.push(`bass=g=${o.eqLow}:f=200:t=s:w=1`); if (o?.eqMid) f.push(`equalizer=f=1500:t=q:w=0.8:g=${o.eqMid}`); if (o?.eqHigh) f.push(`treble=g=${o.eqHigh}:f=6000:t=s:w=1`); }, pan = (p) => { if (p) f.push(`pan=stereo|c0=${balance(p)[0].toFixed(4)}*c0|c1=${balance(p)[1].toFixed(4)}*c1`); };
    eq(A); // from here on the same as the nodes of the preview (engine.js, getAudio)
    if (A.reverb > 0) f.push(repeats(HALL, A.reverb));
    if (A.echo > 0) f.push(repeats(ECHO, A.echo));
    const ve = volumeExpr(c);
    const gain = (tr?.volume ?? 1) * Math.pow(10, (A.gainDb || 0) / 20);
    if (ve) f.push('asetnsamples=n=256:p=0', `volume='${ve}':eval=frame`); // the gain changes once per block: WAV files arrive in 85 ms blocks (audible steps, late), 5 ms is smooth
    const constVol = (isKf(c.volume) ? 1 : c.volume) * gain;
    if (Math.abs(constVol - 1) > 1e-3) f.push(`volume=${constVol.toFixed(4)}`);
    pan(A.pan);
    eq(tr); pan(+tr?.pan);
    if (c.fadeIn > 0) f.push(`afade=t=in:st=0:d=${c.fadeIn.toFixed(3)}`);
    if (c.fadeOut > 0) f.push(`afade=t=out:st=${Math.max(0, c.dur - c.fadeOut).toFixed(3)}:d=${c.fadeOut.toFixed(3)}`);
    f.push(`adelay=${s0}S:all=1`);
    // adelay keeps the source timestamps; amix syncs by pts → re-stamp so every clip sits at its timeline position
    f.push('asetpts=N/SR/TB');
    if (A.duck) {
      const rs = voiceRanges.filter(([a, b]) => b > c.start && a < clipEnd(c));
      if (rs.length) f.push(`volume=0.25:enable='${rs.map(([a, b]) => `between(t,${a.toFixed(3)},${b.toFixed(3)})`).join('+')}'`);
    }
    chains.push(`[${idx}:a]${f.join(',')}[a${i}]`);
    labels.push(`[a${i}]`);
  });
  const total = (rangeEnd - rangeStart).toFixed(4);
  if (!labels.length) return { inputs: ['-f', 'lavfi', '-t', total, '-i', 'anullsrc=r=48000:cl=stereo'], graph: `[${inputOffset}:a]atrim=0:${total},asetpts=PTS-STARTPTS[aout]` };
  const mix = labels.length > 1 ? `${labels.join('')}amix=inputs=${labels.length}:normalize=0:duration=longest:dropout_transition=0,` : `${labels[0]}`;
  const tail = `apad,atrim=start_sample=${Math.round(rangeStart * SR)}:end_sample=${Math.round(rangeEnd * SR)},asetpts=PTS-STARTPTS,alimiter=limit=0.98:latency=1[aout]`; // the limiter looks 5 ms ahead and would hand everything on that much later
  return { inputs, graph: chains.join(';') + ';' + (labels.length > 1 ? mix + tail : `${labels[0]}${tail}`) };
}

// ------------------------------------------------------------------ export provider
export class ExportProvider {
  // comp: the compositor that draws the pictures (a texture goes when its reader is through)
  constructor(P, W, H, { proxy = false, comp = null } = {}) { this.P = P; this.W = W; this.H = H; this.useProxy = proxy; this.comp = comp; this.readers = new Map(); this.frames = new Map(); this.images = new Map(); this.reversed = new Map(); this.pace = {}; this.files = new Map(); this.info = new Map(); this.steps = null; this.runs = []; this.calls = 0; this.gaps = new Set(); }
  async prepareReverse() {
    for (const c of this.P.clips.filter((c) => c.type === 'video' && c.reverse)) {
      const m = this.P.media.find((x) => x.id === c.mediaId);
      const start = Math.max(0, c.in - 0.5), len = Math.min(m.duration - start, sourceLength(c) + 1);
      const file = await makeReversed(m, start, len, { full: true });
      this.reversed.set(c.id, { file, start, len });
    }
  }
  decodeSize(c, m) {
    const fit = Math.min(this.W / m.width, this.H / m.height);
    let maxS = 1;
    const s = c.transform.scale; if (isKf(s)) maxS = Math.max(...s.kf.map((k) => k.v)); else maxS = s;
    const k = Math.min(1, fit * Math.max(1, maxS * 1.15));
    return [Math.max(2, Math.round((m.width * k) / 2) * 2), Math.max(2, Math.round((m.height * k) / 2) * 2)];
  }
  fileOf(m) { let f = this.files.get(m.id); if (!f) this.files.set(m.id, f = this.useProxy && m.proxyPath && fs.existsSync(m.proxyPath) ? m.proxyPath : m.path); return f; }
  // the picture a clip shows at its time lt: file, picture rate F and number n (the one the preview stands on: the last that has begun)
  shot(clip, lt) {
    const m = this.P.media.find((x) => x.id === clip.mediaId); if (!m) return null;
    let file = this.fileOf(m), st = sourceTime(clip, lt); const rv = this.reversed.get(clip.id), F = Math.min(120, m.fps || 30), end = Math.min(m.duration, (!rv && this.info.get(file)?.dur) || Infinity);
    if (rv) { file = rv.file; st = clamp(rv.start + rv.len - st, 0, rv.len - 0.001); }
    return { m, file, F, n: Math.floor(clamp(st, 0, Math.max(0, end - 0.5 / F)) * F + 0.05) };
  }
  async _image(m) { if (this.images.has(m.id)) return; const im = new Image(); await new Promise((r) => { im.onload = r; im.onerror = () => { this.gaps.add(path.basename(m.path)); r(); }; im.src = fileUrl(m.path); }); this.images.set(m.id, im); } // not decode(): that waits for a visible window, an export would stand still while VELOX is minimised
  async _know(file) { let i = this.info.get(file); if (!i) this.info.set(file, i = await pictureInfo(file)); return i; }
  _show(clip, n, img) { this.frames.set(clip.id, img); this.frames.set(clip.id + '@' + n, img); }
  // The export looks through its whole range first: which picture of which file is needed when. What follows each other in a
  // file is read in one go, and the next files are opened before their turn.
  async plan(rs, fps, total) {
    const ids = new Set(); for (const s of [this.P, ...(this.P.sequences || [])]) for (const c of s?.clips || []) if (c.type === 'video') ids.add(c.mediaId);
    const files = [...ids].map((id) => this.P.media.find((m) => m.id === id)).filter(Boolean).map((m) => this.fileOf(m)); for (const r of this.reversed.values()) files.push(r.file);
    await Promise.all([0, 1, 2, 3].map(async () => { while (files.length) await this._know(files.pop()); }));
    const lanes = new Map(), uses = [], steps = new Array(total); let t0 = performance.now();
    for (let f = 0; f < total; f++) {
      const step = steps[f] = [];
      for (const { clip, lt } of neededClips(this.P, rs + f / fps)) {
        if (clip.type !== 'video') { const m = this.P.media.find((x) => x.id === clip.mediaId); if (m) step.push({ clip, m }); continue; }
        const s = this.shot(clip, lt); if (!s) continue; const { n, F } = s, all = (lanes.get(clip.id) || []).filter((x) => x.to >= f - fps); // the same clip can show twice at once (nested sequences)
        let u = all.find((x) => x.to === f && x.last === n) || all.filter((x) => x.to < f && n >= x.last && n - x.last <= 4 * F).sort((a, b) => b.last - a.last)[0];
        if (!u) { const [w, h] = this.decodeSize(clip, s.m); u = { file: s.file, F, w, h, from: f, parts: [[n, n]] }; uses.push(u); all.push(u); }
        else { const p = u.parts[u.parts.length - 1]; if (n === p[1] + 1) p[1] = n; else if (n > p[1]) u.parts.push([n, n]); }
        u.to = f; u.last = n; lanes.set(clip.id, all); step.push({ clip, u, n });
      }
      if (performance.now() - t0 > 12) { await breathe(); t0 = performance.now(); }
    }
    const runs = readPlan(uses); for (const r of runs) {
      const i = r.info = await this._know(r.file), one = r.w * r.h * (i.yuv ? 1.5 : 4);
      r.room = i.yuv ? 6 : clamp(Math.floor(os.totalmem() / 32 / one), 6, 48); // pictures with transparency come slowly: more of them wait in store
      r.mem = 2.5e8 + i.size * 1.5 * (i.alpha ? 16 : 36) + one * (r.room + 2); // FFmpeg keeps some three dozen pictures
    }
    this.steps = steps; this.runs = runs; return this;
  }
  // The way to the first picture is what costs: a recording has to be decoded from its keyframe on. Card and processor each take
  // one such search at a time, the most urgent first. Two on the same device would only slow each other down.
  _open(r) { const soft = r.info.hw && this._works(true) && !this._works(false); r.reader = new FrameReader(r.file, { width: r.w, height: r.h, fps: r.F, parts: r.parts, info: r.info, room: r.room, soft, pace: this.pace, onIdle: () => this._ahead() }); }
  _works(hw) { return this.runs.some((r) => r.reader && !r.done && r.reader.hw === hw && r.reader.working); }
  _ahead() {
    if (this.closed) return; const live = this.runs.filter((r) => r.reader && !r.done), room = Math.min(6e9, os.totalmem() / 10); let mem = live.reduce((s, r) => s + r.mem, 0), n = live.filter((r) => r.from > this.f).length;
    for (const hw of [true, false]) {
      if (this._works(hw)) continue; const r = this.runs.find((x) => !x.reader && (!hw || x.info.hw)), go = r && n <= 5 && (!n || mem + r.mem <= room);
      const slow = hw && live.find((x) => x.reader.late(go ? 4 : 1)); if (slow) { slow.reader.toCard(); continue; } // the processor is far too slow, or the card has nothing better to do
      if (!go) continue;
      this._open(r); mem += r.mem; n++;
    }
  }
  // the picture the export stands still for: while the processor searches, see now and then whether the card should take over
  async _get(r, n) {
    const t = r.info.hw && !r.reader.hw && r.reader.working && !r.reader.run.got ? setInterval(() => this._ahead(), 300) : 0;
    try { return await r.reader.get(n); } finally { clearInterval(t); }
  }
  _end(r) { r.kill(); this.comp?.dropTexture('evid_' + r.id); }
  // t: time on the timeline; f: number of the picture in a planned range
  async prepare(t, f = -1) {
    if (!this._cuts) { this._cuts = true; await (await import('../render/cutimg.js')).preloadCutImages(this.P); }
    this.frames.clear(); this.f = f; const step = this.steps?.[f], call = ++this.calls;
    if (step) {
      for (const r of this.runs) if (r.reader && !r.done && r.to < f) { r.done = true; this._end(r.reader); }
      for (const x of step) if (x.u && !x.u.run.reader) this._open(x.u.run); // both sides of a transition at once
      this._ahead();
      for (const { clip, m, u, n } of step) if (!u) await this._image(m); else if (await this._get(u.run, n)) this._show(clip, n, u.run.reader.img); else this.gaps.add(path.basename(u.file)); // no picture to be had: the export says so in the end
      return;
    }
    for (const { clip, lt } of neededClips(this.P, t)) {
      if (clip.type === 'image') { const m = this.P.media.find((x) => x.id === clip.mediaId); if (m) await this._image(m); continue; }
      const a = this.shot(clip, lt); if (!a) continue; const info = await this._know(a.file), s = this.shot(clip, lt), all = this.readers.get(clip.id) || []; this.readers.set(clip.id, all);
      let r = all.filter((x) => x.call !== call).sort((a, b) => Math.abs(s.n - a.no) - Math.abs(s.n - b.no))[0];
      if (!r) { const [width, height] = this.decodeSize(clip, s.m); r = new FrameReader(s.file, { width, height, fps: s.F, parts: [[s.n, Infinity]], info }); all.push(r); }
      r.used = t; r.call = call; if (await r.get(s.n)) this._show(clip, s.n, r.img);
    }
    // close readers nobody has asked for in the last half second
    for (const [id, all] of this.readers) { const stay = all.filter((r) => Math.abs(t - r.used) <= 0.5 || this._end(r)); if (stay.length) this.readers.set(id, stay); else this.readers.delete(id); }
  }
  source(clip, lt) {
    const m = this.P.media.find((x) => x.id === clip.mediaId); if (!m) return null;
    if (clip.type === 'image') { const im = this.images.get(m.id); return im ? { key: 'eimg_' + m.id, img: im, w: im.naturalWidth, h: im.naturalHeight, version: m.id } : null; }
    const s = lt == null ? null : this.shot(clip, lt), f = (s && this.frames.get(clip.id + '@' + s.n)) || this.frames.get(clip.id); if (!f) return null;
    return { key: 'evid_' + f.idx.split('.')[0], img: f, w: m.width, h: m.height, version: f.idx };
  }
  close() { this.closed = true; for (const all of this.readers.values()) all.forEach((r) => this._end(r)); this.readers.clear(); for (const r of this.runs) if (r.reader && !r.done) { r.done = true; this._end(r.reader); } }
}

// ------------------------------------------------------------------ render job
// everything that shows or sounds in this project, nested sequences included
function mediaIn(P, clips = P.clips, ids = new Set(), seen = new Set()) {
  for (const c of clips) { if (c.off) continue; if (c.mediaId) ids.add(c.mediaId); const s = c.seqId && !seen.has(c.seqId) && (P.sequences || []).find((x) => x.id === c.seqId); if (s) { seen.add(c.seqId); mediaIn(P, s.clips, ids, seen); } }
  return ids;
}
export async function startExport(o, { silent = false } = {}) {
  if (job) { toast(L('Es läuft bereits ein Export', 'An export is already running'), 'err'); return null; }
  const W = Math.round(o.w / 2) * 2, H = Math.round(o.h / 2) * 2, fps = +o.fps;
  const [rs, re] = o.range || [0, store.duration()];
  if (!(re - rs > 0.01)) { toast(L('Timeline ist leer – nichts zu exportieren', 'Timeline is empty – nothing to export'), 'err'); throw new Error('empty timeline'); }
  const total = Math.max(1, Math.round((re - rs) * fps));
  const out = o.out || path.join(o.dir, `${o.name}.${o.fmt}`);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  // scale project to export resolution: compositor works in project units → scale = W / project width
  const abort = new AbortController();
  job = { abort, out, done: 0, total }; // taken at once: a second start while the encoders are tested must not run in parallel
  // a clip that was moved after opening the project: look for it now, a black hole in the finished edit would be noticed too late
  const lost = () => { const p = o.project || store.p, ids = mediaIn(p); return p.media.filter((m) => ids.has(m.id) && m.path && !fs.existsSync(m.path)).map((m) => path.basename(m.path)); };
  if (lost().length) await import('../core/findmedia.js').then((x) => x.healMedia({ quick: true })).catch((e) => console.warn('find clips', e));
  const holes = lost(), P = deepClone(o.project || store.p);
  if (holes.length) toast(L('Datei fehlt, diese Stellen werden schwarz: ', 'File is missing, these places stay black: ') + holes.slice(0, 3).join(', ') + (holes.length > 3 ? ' …' : ''), 'err', 12000, { label: L('Clips suchen', 'Find clips'), run: () => run('findClips') });
  // written beside the target and renamed when complete: a cancelled or failed render never destroys an older good export
  const part = path.join(path.dirname(out), `~${path.basename(out, path.extname(out))}.velox-teil${path.extname(out)}`);
  const canvas = document.createElement('canvas');
  let comp, prov, enc, v;
  try {
    comp = new Compositor(canvas, { preserve: false });
    comp.setSize(W, H);
    prov = new ExportProvider(P, W, H, { comp });
    // if aspect differs from project, the compositor still renders the project frame into WxH
    enc = await detectEncoders();
    v = videoArgs(o, enc);
  } catch (e) { job = null; throw e; }
  const ui = silent ? null : progressUI(out, () => abort.abort());
  let closed = null;
  bus.emit('export:start', job);
  try {
    if (P.clips.some((c) => c.reverse && c.type === 'video')) { ui?.set(0, L('Bereite Rückwärts-Clips vor…', 'Preparing reversed clips…')); await prov.prepareReverse(); }
    // 8 bit: the graphics card already hands over finished NV12 pictures. 10 bit, ProRes, GIF and odd widths get RGB, converted once and exactly.
    const pf = v.pf || 'yuv420p', nv12 = !v.gif && (pf === 'nv12' || pf === 'yuv420p') && W % 4 === 0;
    const args = ['-hide_banner', '-y', '-f', 'rawvideo', '-pix_fmt', nv12 ? 'nv12' : 'rgba', '-s', `${W}x${H}`, '-r', String(fps), '-i', 'pipe:0'];
    let filter = `[0:v]${v.gif ? 'vflip,' + v.vf : nv12 ? `${LABEL},format=${pf}` : 'vflip,' + fromRgb(pf)}[vout]`;
    const maps = ['-map', '[vout]'];
    if (o.audio !== 'none' && !v.gif) {
      const ag = buildAudioGraph(P, rs, re, 1);
      args.push(...ag.inputs);
      filter += ';' + ag.graph;
      maps.push('-map', '[aout]');
    }
    args.push('-filter_complex', filter, ...maps, ...v.args);
    if (!v.gif) {
      if (o.audio === 'aac') args.push('-c:a', 'aac', '-b:a', o.abr + 'k');
      else if (o.audio === 'opus' || o.fmt === 'webm') args.push('-c:a', 'libopus', '-b:a', o.abr + 'k');
      else if (o.audio === 'pcm') args.push('-c:a', 'pcm_s24le');
      if (o.fmt === 'mp4' || o.fmt === 'mov') args.push('-movflags', '+faststart');
      args.push('-r', String(fps), '-t', ((re - rs)).toFixed(4));
      args.push('-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709');
    }
    args.push(part);
    console.log('ffmpeg', args.join(' '));
    ui?.set(0, L('Sehe die Clips durch…', 'Looking through the clips…')); await prov.plan(rs, fps, total); if (abort.signal.aborted) throw new Error(L('Export abgebrochen', 'Export cancelled'));
    const proc = spawn(FFMPEG, args, { windowsHide: true }); if (!v.hw) try { os.setPriority(proc.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch {} // the PC stays usable meanwhile; the encoder on the card needs little of the processor
    let errLog = '';
    proc.stderr.on('data', (d) => { errLog += d.toString(); if (errLog.length > 60000) errLog = errLog.slice(-30000); });
    let exited = false; closed = new Promise((res) => { proc.on('close', (c) => { exited = true; res(c); }); proc.on('error', (e) => { errLog += '\nerror: ' + e.message; exited = true; res(-1); }); });
    const ffFail = () => new Error(L('FFmpeg hat abgebrochen: ', 'FFmpeg stopped: ') + (errLog.split('\n').filter((l) => /error|invalid|not supported|failed|exceed|unsupported/i.test(l)).slice(-3).join(' | ') || errLog.split('\n').slice(-4).join(' ')));
    proc.stdin.on('error', () => {});
    abort.signal.addEventListener('abort', () => { try { proc.kill('SIGKILL'); } catch {} });
    const t0 = performance.now();
    // Three things at once: FFmpeg finds the next pictures, the graphics card draws, FFmpeg encodes. A picture is fetched when the card is through with it.
    const pics = new PictureOut(comp, W, H, nv12), slots = [0, 1, 2].map(() => ({ buf: new Uint8Array(pics.bytes), busy: false })); let freed = null, sent = 0;
    const send = async () => {
      let slot; while (!(slot = slots.find((s) => !s.busy))) { if (exited) throw ffFail(); await Promise.race([new Promise((r) => { freed = r; }), closed]); }
      await pics.pull(slot.buf); if (exited) throw ffFail(); slot.busy = true; proc.stdin.write(Buffer.from(slot.buf.buffer), () => { slot.busy = false; freed?.(); });
      job.done = ++sent; if (sent % 4 && sent < total) return;
      const rfps = sent / ((performance.now() - t0) / 1000); ui?.set(sent / total, `Frame ${sent} / ${total} · ${rfps.toFixed(1)} fps · ${L('Rest', 'ETA')} ${Math.ceil((total - sent) / rfps)}s`); bus.emit('export:progress', sent / total);
    };
    for (let f = 0; f < total; f++) {
      if (abort.signal.aborted) throw new Error(L('Export abgebrochen', 'Export cancelled'));
      if (exited) throw ffFail();
      const t = rs + f / fps;
      await prov.prepare(t, f);
      const target = comp.renderFrame(P, t, prov, { toScreen: false });
      pics.push(target); if (ui && f % 24 === 0) { comp.show(target); ui.pic(canvas); }
      comp.free(target);
      if (pics.length > 2) await send(); else await breathe();
    }
    while (pics.length) await send();
    proc.stdin.end();
    const code = await closed;
    if (code !== 0) throw ffFail();
    const file = await putInPlace(part, out);
    const size = fs.statSync(file).size;
    ui?.done(L(`Fertig: ${path.basename(file)} (${fmtBytes(size)}) in ${((performance.now() - t0) / 1000).toFixed(1)}s`, `Done: ${path.basename(file)} (${fmtBytes(size)})`));
    const dark = [...new Set([...holes, ...prov.gaps])], names = dark.slice(0, 3).join(', ') + (dark.length > 3 ? ' …' : '');
    toast((dark.length ? L(`Export fertig, aber mit schwarzen Stellen (${names} fehlt oder ist kaputt): `, `Export done, but with black places (${names} missing or damaged): `) : L('Export fertig: ', 'Export done: ')) + file, dark.length ? 'err' : 'ok', silent ? 6000 : 12000, silent ? null : { label: L('Edit fertig…', 'Edit done…'), run: () => import('./tidy.js').then((x) => x.openTidy()) });
    bus.emit('export:done', file);
    if (settings.copyToDesktop !== false && !o.noDesktopCopy) { try { const desk = paths.desktop; if (path.resolve(path.dirname(file)).toLowerCase() !== path.resolve(desk).toLowerCase()) await fs.promises.copyFile(file, path.join(desk, path.basename(file))); } catch (e) { console.warn('desktop copy', e); toast(L('Kopie auf den Desktop ging nicht (Datei noch offen?)', 'Could not copy to the desktop (file still open?)'), 'err'); } }
    if (o.openAfter) ipcRenderer.invoke('shell:show', file);
    return file;
  } catch (e) {
    const cancelled = abort.signal.aborted; if (!cancelled) console.error(e);
    if (closed) { abort.abort(); await Promise.race([closed, new Promise((r) => setTimeout(r, 4000))]); } // stop FFmpeg, then remove its unfinished file
    try { fs.unlinkSync(part); } catch {}
    ui?.fail(e.message);
    if (!cancelled) toast(L('Export fehlgeschlagen: ', 'Export failed: ') + e.message, 'err', 9000);
    throw e;
  } finally {
    prov.close();
    const lose = comp.g.gl.getExtension('WEBGL_lose_context'); lose?.loseContext();
    job = null; bus.emit('export:end');
  }
}

// finished file → its real name; a target that is open in a player gets a number instead of losing the render
async function putInPlace(part, out) {
  const ext = path.extname(out), base = out.slice(0, out.length - ext.length);
  for (let i = 0; i < 4; i++) { try { fs.renameSync(part, out); return out; } catch { await new Promise((r) => setTimeout(r, 300)); } }
  for (let n = 2; n < 50; n++) { const alt = `${base} (${n})${ext}`; if (fs.existsSync(alt)) continue; fs.renameSync(part, alt); toast(L(`${path.basename(out)} ist noch geöffnet – gespeichert als ${path.basename(alt)}`, `${path.basename(out)} is in use – saved as ${path.basename(alt)}`), 'err', 8000); return alt; }
  return part;
}
function progressUI(out, onCancel) {
  const bar = el('i'); const txt = el('div', { class: 'muted', style: { marginTop: '8px' } }, L('Starte…', 'Starting…'));
  const thumb = el('canvas', { width: 480, height: 270, style: { width: '100%', background: '#000', borderRadius: '8px', marginBottom: '10px' } });
  let finished = false;
  const m = modal({ title: L('Rendern: ', 'Rendering: ') + path.basename(out), closable: false, width: 560,
    body: el('div', {}, thumb, el('div', { class: 'progress' }, bar), txt),
    buttons: [
      { label: L('Im Hintergrund', 'Run in background'), onClick: () => true },
      { label: L('Abbrechen', 'Cancel'), onClick: () => { if (!finished) onCancel(); return true; } },
    ] });
  return {
    set(p, t) { bar.style.width = (p * 100).toFixed(1) + '%'; txt.textContent = t; },
    pic(cv) { const h = Math.round(480 * cv.height / cv.width); if (thumb.height !== h) thumb.height = h; thumb.getContext('2d').drawImage(cv, 0, 0, thumb.width, thumb.height); },
    done(t) { finished = true; bar.style.width = '100%'; txt.textContent = t; setTimeout(() => m.close(), 1500); },
    fail(t) { finished = true; txt.textContent = '✕ ' + t; txt.style.color = 'var(--err)'; },
  };
}

// single frame export at project resolution
export async function exportStill(file) {
  const P = store.p.settings;
  if (!file) {
    const r = await ipcRenderer.invoke('dialog:save', { defaultPath: path.join(paths.velox, 'Standbilder', `Frame_${tc(store.time, P.fps).replace(/:/g, '-')}.png`), filters: [{ name: 'PNG', extensions: ['png'] }, { name: 'JPEG', extensions: ['jpg'] }] });
    if (r.canceled) return; file = r.filePath;
  }
  const canvas = document.createElement('canvas');
  const comp = new Compositor(canvas, { preserve: true });
  comp.setSize(P.width, P.height);
  const prov = new ExportProvider(deepClone(store.p), P.width, P.height);
  await prov.prepare(store.time);
  comp.renderFrame(prov.P, store.time, prov);
  prov.close();
  const type = file.toLowerCase().endsWith('.jpg') ? 'image/jpeg' : 'image/png';
  const blob = await new Promise((r) => canvas.toBlob(r, type, 0.95));
  fs.writeFileSync(file, Buffer.from(await blob.arrayBuffer()));
  comp.g.gl.getExtension('WEBGL_lose_context')?.loseContext();
  toast(L('Einzelbild gespeichert: ', 'Still saved: ') + file, 'ok');
  return file;
}

registerCommands([
  { id: 'export', name: { de: 'Video exportieren…', en: 'Export video…' }, cat: 'file', key: 'Ctrl+E', run: () => openExportDialog() },
  { id: 'exportStill', name: { de: 'Einzelbild exportieren', en: 'Export still frame' }, cat: 'file', key: 'Ctrl+Shift+E', run: ({ file } = {}) => exportStill(file) },
  { id: 'renderVideo', name: { de: 'Rendern (API, ohne Dialog)', en: 'Render (API, no dialog)' }, cat: 'file', hidden: true,
    args: '{ out, width?, height?, fps?, codec?, fmt?, q?, range?:[a,b], audio?, seqId?, kitId? (Branding-Kit id oder Name) }',
    run: (a = {}) => {
      const S = store.p.settings;
      const fmt = a.fmt || (a.out ? path.extname(a.out).slice(1) : 'mp4') || 'mp4';
      const o = { w: a.width || S.width, h: a.height || S.height, fps: a.fps || S.fps, fmt, codec: a.codec || (fmt === 'webm' ? 'vp9' : fmt === 'gif' ? 'gif' : 'h264'), enc: a.enc || 'auto', mode: a.kbps ? 'cbr' : 'crf', q: a.q ?? 18, kbps: a.kbps || 0, audio: a.audio || (fmt === 'webm' ? 'opus' : 'aac'), abr: 320, range: a.range || [0, store.duration()], out: a.out || path.join(settings.exportDir, (store.p.name || 'Export') + '.' + fmt), openAfter: false };
      return (async () => {
        let project = null;
        if (a.seqId && a.seqId !== store.p.activeSeq) { const { seqData } = await import('../core/sequences.js'); project = { ...store.p, ...deepClone(seqData(store.p, a.seqId)) }; }
        if (a.kitId) { const x = await import('./extras.js'); const kit = x.brandKits().find((k) => k.id === a.kitId || k.name === a.kitId); if (kit) { await x.ensureKitMedia(kit); project = x.applyBranding(project || store.p, kit); } }
        if (project) { o.project = project; if (!a.range) o.range = [0, project.clips.reduce((m, c) => Math.max(m, clipEnd(c)), 0)]; }
        return startExport(o, { silent: !!a.silent });
      })();
    } },
]);
