// Beat-Cutter: analyse the song once, pick cut points (every beat / 2 / bar / half beats / kicks / dynamic),
// then set a beat grid (markers, snapping), cut the video at the beats, or fill the beats with the best moments
// of your clips (AI picks them). Everything stays normal clips afterwards.
import { store, clipEnd, sourceLength, splitAt, newClip, clearRange, dropBrokenTransitions } from '../core/project.js';
import { el, uid, clamp } from '../core/util.js';
import { L } from '../core/i18n.js';
import { registerCommands } from '../core/commands.js';
import { modal, toast, progressModal } from '../ui/dialogs.js';
import { detectBeats } from './tools.js';
import { freeVideoTrack } from '../core/media.js';

const BEAT = '#1ec8d4', DOWN = '#ff4d6d';
const cache = new Map(); // mediaId|in|len -> analysis

export const BEAT_MODES = {
  auto: { de: 'Dynamisch (schnell im Drop, ruhig in ruhigen Teilen)', en: 'Dynamic (fast in drops, calm in calm parts)' },
  beat: { de: 'Jeder Beat', en: 'Every beat' },
  beat2: { de: 'Jeder 2. Beat', en: 'Every 2nd beat' },
  bar: { de: 'Jeder Takt (4 Beats)', en: 'Every bar (4 beats)' },
  half: { de: 'Halbe Beats (doppelt so schnell)', en: 'Half beats (double speed)' },
  kick: { de: 'Nur starke Schläge (Kicks/Snares)', en: 'Strong hits only (kicks/snares)' },
};

function songClip(id) {
  if (id) return store.clip(id);
  const s = store.selectedClips().find((c) => c.type === 'audio'); if (s) return s;
  const auds = store.p.clips.filter((c) => c.type === 'audio' && store.media(c.mediaId)?.type === 'audio');
  return auds.sort((a, b) => b.dur - a.dur)[0] || store.p.clips.find((c) => c.type === 'audio') || null;
}

export async function analyseSong(c) {
  const m = store.media(c.mediaId); const len = sourceLength(c);
  const key = `${m.id}|${c.in.toFixed(3)}|${len.toFixed(3)}`;
  if (cache.has(key)) return mapToTimeline(cache.get(key), c);
  let r;
  const { cacheDir, cacheKey } = await import('../core/ffmpeg.js'); const drums = require('path').join(cacheDir('stems'), `${cacheKey(m.path)}_${c.in.toFixed(2)}_${len.toFixed(2)}`, 'drums.wav');
  if (require('fs').existsSync(drums)) { r = await detectBeats(drums, 0, len); const shift = (x) => x + c.in; r.beats = r.beats.map(shift); r.onsets = r.onsets.map(shift); } // cleaner beats from the drum stem
  else r = await detectBeats(m.path, c.in, len);
  cache.set(key, r);
  return mapToTimeline(r, c);
}
function mapToTimeline(r, c) {
  const sp = c.speed || 1; const tl = (s) => c.start + (s - c.in) / sp;
  const beats = []; const n = r.beats.length;
  const smax = Math.max(1e-6, ...r.strengths); const sorted = [...r.levels].sort((a, b) => a - b);
  const lo = sorted[Math.floor(n * 0.1)] || 0, hi = sorted[Math.floor(n * 0.95)] || 1;
  for (let i = 0; i < n; i++) {
    const t = tl(r.beats[i]); if (t < c.start - 0.01 || t > clipEnd(c) + 0.01) continue;
    beats.push({ t, s: r.strengths[i] / smax, lv: clamp((r.levels[i] - lo) / Math.max(1e-6, hi - lo), 0, 1), i });
  }
  // downbeat: the bar phase (0..3) with the strongest hits
  let best = 0, bp = 0; for (let ph = 0; ph < 4; ph++) { let s = 0; beats.forEach((b, k) => { if (k % 4 === ph) s += b.s; }); if (s > best) { best = s; bp = ph; } }
  beats.forEach((b, k) => { b.down = k % 4 === bp; b.k = k - bp; });
  const onsets = r.onsets.map(tl).filter((t) => t >= c.start && t <= clipEnd(c));
  return { bpm: r.bpm, beats, onsets, from: c.start, to: clipEnd(c) };
}

// tempo octave fix: detectors sometimes lock onto double or half tempo → ×½ keeps the stronger half, ×2 adds the off-beats
export function withTempo(an, tempo = 1) {
  if (tempo === 1 || !an.beats.length) return an;
  let beats;
  if (tempo < 1) { const sum = (ph) => an.beats.reduce((a, b, i) => a + (i % 2 === ph ? b.s : 0), 0); const ph = sum(0) >= sum(1) ? 0 : 1; beats = an.beats.filter((_, i) => i % 2 === ph).map((b) => ({ ...b })); }
  else { beats = []; an.beats.forEach((b, i) => { beats.push({ ...b }); const nb = an.beats[i + 1]; if (nb) beats.push({ t: (b.t + nb.t) / 2, s: b.s * 0.5, lv: (b.lv + nb.lv) / 2 }); }); }
  let best = 0, bp = 0; for (let ph = 0; ph < 4; ph++) { let s = 0; beats.forEach((b, k) => { if (k % 4 === ph) s += b.s; }); if (s > best) { best = s; bp = ph; } }
  beats.forEach((b, k) => { b.down = k % 4 === bp; b.k = k - bp; });
  return { ...an, beats, bpm: Math.round(an.bpm * tempo * 10) / 10 };
}
export function pickCuts(an0, { mode = 'auto', offset = 0, minLen = 0.25, kick = 0.55, from, to, tempo = 1 } = {}) {
  const an = withTempo(an0, tempo); const B = an.beats; let out = [];
  const even = (b, n) => ((b.k % n) + n) % n === 0;
  if (mode === 'beat') out = B.map((b) => b.t);
  else if (mode === 'beat2') out = B.filter((b) => even(b, 2)).map((b) => b.t);
  else if (mode === 'bar') out = B.filter((b) => b.down).map((b) => b.t);
  else if (mode === 'half') B.forEach((b, i) => { out.push(b.t); if (B[i + 1]) out.push((b.t + B[i + 1].t) / 2); });
  else if (mode === 'kick') out = B.filter((b) => b.s >= kick).map((b) => b.t);
  else { // dynamic
    B.forEach((b) => { if (b.lv > 0.72 || (b.lv > 0.4 && even(b, 2)) || b.down) out.push(b.t); });
    for (const o of an.onsets) if (!out.some((t) => Math.abs(t - o) < 0.12)) { const b = B.find((x) => Math.abs(x.t - o) < 0.3); if (b && b.lv > 0.6) out.push(o); } // big hits / drops
  }
  const a = from ?? an.from, z = to ?? an.to;
  out = out.map((t) => t + offset).filter((t) => t > a + 0.02 && t < z - 0.02).sort((x, y) => x - y);
  const res = []; for (const t of out) if (!res.length || t - res[res.length - 1] >= minLen) res.push(t);
  const fps = store.fps; return [...new Set(res.map((t) => Math.round(t * fps) / fps))];
}

// song structure: energy per bar → drops (big rise), breaks (big fall), other section changes
export function findSections(an0, tempo = 1) {
  const an = withTempo(an0, tempo); const B = an.beats; const bars = [];
  for (let i = 0; i < B.length; i++) if (B[i].down) { const grp = B.slice(i, i + 4); bars.push({ t: B[i].t, e: grp.reduce((a, b) => a + b.lv, 0) / grp.length }); }
  // change score at every bar line: mean of the next 2 bars minus mean of the previous 2; keep local maxima only
  const mean = (a, z) => { const g = bars.slice(Math.max(0, a), Math.max(0, z)); return g.length ? g.reduce((x, y) => x + y.e, 0) / g.length : 0; };
  const D = bars.map((_, i) => (i < 2 || i > bars.length - 1 ? 0 : mean(i, i + 2) - mean(i - 2, i)));
  const out = []; let last = -99;
  for (let i = 2; i < bars.length; i++) {
    const d = D[i]; if (Math.abs(d) < 0.2) continue;
    if (Math.abs(D[i - 1] || 0) > Math.abs(d) || Math.abs(D[i + 1] || 0) > Math.abs(d)) continue; // not the peak of this change
    if (i - last < 4) continue;
    const nxt = mean(i, i + 2);
    const kind = d > 0.25 && nxt > 0.6 ? 'drop' : d < -0.25 && nxt < 0.45 ? 'break' : 'part';
    out.push({ t: bars[i].t, kind, d }); last = i;
  }
  return out;
}
const SECTION = { drop: ['DROP', '#ffd400'], break: ['BREAK', '#a78bfa'], part: ['TEIL', '#8a92a4'] };

// ------------------------------------------------------------------ actions
function setBeatMarkers(p, an0, cuts, tempo = 1, sections = true) {
  const an = withTempo(an0, tempo);
  p.markers = p.markers.filter((m) => !m.beat && !m.section);
  if (sections) for (const x of findSections(an0, tempo)) p.markers.push({ id: uid('mk'), t: Math.round(x.t * store.fps) / store.fps, name: SECTION[x.kind][0], color: SECTION[x.kind][1], section: x.kind });
  const fps = store.fps; const downs = new Set(an.beats.filter((b) => b.down).map((b) => Math.round(b.t * fps)));
  for (const t of cuts) p.markers.push({ id: uid('mk'), t, name: '', color: downs.has(Math.round(t * fps)) ? DOWN : BEAT, beat: true });
}
function cutVideo(p, cuts) {
  const ids = new Set(p.clips.filter((c) => c.type === 'video' || (c.type === 'audio' && store.media(c.mediaId)?.type === 'video')).map((c) => c.id));
  let n = 0;
  for (const t of [...cuts].sort((a, b) => b - a)) { const r = splitAt(p, t, ids); r.forEach((x) => ids.add(x.id)); n += r.length ? 1 : 0; }
  return n;
}
async function fillWithClips(cuts, an, { mediaIds, from, to, replace = true, keepAudio = false, onStatus }) {
  const media = (mediaIds?.length ? mediaIds : store.p.media.filter((m) => m.type === 'video' || m.type === 'image').map((m) => m.id)).map((id) => store.media(id)).filter((m) => m && (m.type === 'video' || m.type === 'image'));
  if (!media.length) throw new Error(L('Keine Videos/Bilder in den Medien – erst importieren', 'No videos/images in the media – import first'));
  const a = from ?? an.from, z = to ?? an.to; const pts = [a, ...cuts.filter((t) => t > a && t < z), z];
  const slots = []; for (let i = 0; i < pts.length - 1; i++) if (pts[i + 1] - pts[i] > 0.04) slots.push({ dur: pts[i + 1] - pts[i], t: pts[i] });
  const { smartAssign } = await import('../templates/templates.js');
  const assign = slots.map(() => null);
  await smartAssign({ slots: slots.map((s) => ({ dur: s.dur })) }, assign, media, onStatus);
  // smartAssign fills clip by clip – interleave the sources so shots alternate (A B A B …)
  if (media.length > 1) {
    const groups = new Map(); for (const x of assign) if (x) (groups.get(x.mediaId) || groups.set(x.mediaId, []).get(x.mediaId)).push(x);
    const lists = [...groups.values()]; const mixed = []; let gi = 0;
    while (mixed.length < assign.filter(Boolean).length) { const g = lists[gi++ % lists.length]; if (g.length) mixed.push(g.shift()); }
    mixed.forEach((x, i) => { const m = store.media(x.mediaId); assign[i] = { ...x, in: m?.type === 'video' ? Math.max(0, Math.min(x.in, (m.duration || 0) - slots[i].dur - 0.05)) : 0 }; });
  }
  store.edit(L('Beat-Cut: Clips einsetzen', 'Beat cut: fill clips'), (p) => {
    let vt = p.tracks.find((t) => t.kind === 'video' && !t.locked);
    if (replace) clearRange(p, vt.id, a, z); else vt = freeVideoTrack(p, a, z, 0);
    const at = !keepAudio ? null : p.tracks.find((t) => t.kind === 'audio' && !t.locked && !p.clips.some((c) => c.trackId === t.id && c.start < z && clipEnd(c) > a));
    slots.forEach((s, i) => {
      const as = assign[i] || { mediaId: media[i % media.length].id, in: 0 }; const m = store.media(as.mediaId);
      const fps = p.settings.fps; const t = Math.round(s.t * fps) / fps, d = Math.max(1 / fps, Math.round(s.dur * fps) / fps);
      const linkId = keepAudio && at && m.hasAudio ? uid('lnk') : null;
      p.clips.push(newClip({ trackId: vt.id, type: m.type, mediaId: m.id, name: m.name, start: t, dur: d, in: Math.max(0, as.in || 0), linkId }));
      if (linkId) p.clips.push(newClip({ trackId: at.id, type: 'audio', mediaId: m.id, name: m.name, start: t, dur: d, in: Math.max(0, as.in || 0), linkId }));
    });
    dropBrokenTransitions?.(p);
  });
  return slots.length;
}

export async function beatCut({ clipId, sections = true, mode = 'auto', tempo = 1, offset = 0, minLen = 0.25, kick = 0.55, markers = true, cut = false, fill = false, mediaIds, replace = true, keepAudio = false, useInOut = true } = {}) {
  const c = songClip(clipId); if (!c) throw new Error(L('Keine Musik in der Timeline – Song auf eine Audiospur ziehen', 'No music on the timeline – drag a song onto an audio track'));
  const an = await analyseSong(c);
  const P = store.p; const from = useInOut && P.inPoint != null ? Math.max(an.from, P.inPoint) : an.from, to = useInOut && P.outPoint != null ? Math.min(an.to, P.outPoint) : an.to;
  const cuts = pickCuts(an, { mode, offset, minLen, kick, from, to, tempo });
  let filled = 0, splits = 0;
  if (fill) { const pm = progressModal(L('KI sucht die besten Stellen…', 'AI picks the best moments…')); try { filled = await fillWithClips(cuts, an, { mediaIds, from, to, replace, keepAudio, onStatus: (s) => pm.set(0.5, s) }); } finally { pm.close(); } }
  store.edit(L('Beat-Cut', 'Beat cut'), (p) => { if (markers) setBeatMarkers(p, an, cuts, tempo, sections); if (cut && !fill) splits = cutVideo(p, cuts); });
  toast(L(`${withTempo(an, tempo).bpm} BPM · ${cuts.length} Beat-Schnitte`, `${an.bpm} BPM · ${cuts.length} beat cuts`) + (fill ? L(` · ${filled} Clips eingesetzt`, ` · ${filled} clips placed`) : cut ? L(` · Video an ${splits} Stellen geschnitten`, ` · video cut at ${splits} points`) : L(' · Marker gesetzt (Clips rasten daran ein)', ' · markers set (clips snap to them)')), 'ok', 6000);
  return { bpm: withTempo(an, tempo).bpm, cuts, filled, splits, sections: sections ? findSections(an, tempo).map((x) => ({ t: +x.t.toFixed(2), kind: x.kind })) : [] };
}

// ------------------------------------------------------------------ dialog with live preview
async function beatCutDialog() {
  let c = songClip(); if (!c) { toast(L('Keine Musik in der Timeline – erst einen Song auf eine Audiospur ziehen', 'No music on the timeline – drag a song onto an audio track first'), 'err', 6000); return; }
  const songs = store.p.clips.filter((x) => x.type === 'audio');
  const pm = progressModal(L('Analysiere Beats…', 'Analysing beats…')); let an;
  try { an = await analyseSong(c); } finally { pm.close(); }
  const st = { mode: 'auto', tempo: an.bpm > 150 ? 0.5 : 1, offset: 0, minLen: 0.25, kick: 0.55, action: store.p.media.some((m) => m.type === 'video' || m.type === 'image') ? 'fill' : 'markers', sections: true, replace: true, keepAudio: false, useInOut: store.p.inPoint != null || store.p.outPoint != null };
  const vids = store.p.media.filter((m) => m.type === 'video' || m.type === 'image');
  const pick = new Set(vids.map((m) => m.id));
  const cv = el('canvas', { width: 600, height: 90, style: { width: '100%', height: '90px', background: '#0d1015', borderRadius: '8px', display: 'block' } });
  const info = el('div', { class: 'muted', style: { fontSize: '12px', margin: '4px 0 10px' } });
  const draw = () => {
    const P = store.p; const from = st.useInOut && P.inPoint != null ? Math.max(an.from, P.inPoint) : an.from, to = st.useInOut && P.outPoint != null ? Math.min(an.to, P.outPoint) : an.to;
    const cuts = pickCuts(an, { ...st, from, to }); const g = cv.getContext('2d'); const W = cv.width, H = cv.height; g.clearRect(0, 0, W, H);
    const x = (t) => ((t - an.from) / Math.max(0.01, an.to - an.from)) * W;
    for (const b of withTempo(an, st.tempo).beats) { const h = 8 + b.lv * (H - 24); g.fillStyle = b.down ? 'rgba(255,77,109,.55)' : 'rgba(30,200,212,.35)'; g.fillRect(x(b.t) - 1, H - h, 2, h); }
    g.fillStyle = 'rgba(0,0,0,.55)'; if (from > an.from) g.fillRect(0, 0, x(from), H); if (to < an.to) g.fillRect(x(to), 0, W - x(to), H);
    g.fillStyle = '#ffffff'; for (const t of cuts) g.fillRect(Math.round(x(t)), 0, 1, H - 4);
    const secs = st.sections ? findSections(an, st.tempo) : []; g.font = 'bold 10px Bahnschrift, Arial';
    for (const sc of secs) { const [nm, col] = SECTION[sc.kind]; g.fillStyle = col; g.fillRect(Math.round(x(sc.t)) - 1, 0, 3, H); g.fillText(nm, Math.round(x(sc.t)) + 4, 11); }
    const avg = cuts.length ? (to - from) / (cuts.length + 1) : 0;
    info.textContent = `${withTempo(an, st.tempo).bpm} BPM · ${cuts.length} ${L('Schnitte', 'cuts')} · Ø ${avg.toFixed(2)} s ${L('pro Shot', 'per shot')} · ${L('weiß = Schnitt, rot = Taktanfang', 'white = cut, red = bar start')}`;
  };
  const sel = (opts, key, onCh) => { const s = el('select', {}, ...opts.map(([v, n]) => el('option', { value: v }, n))); s.value = String(st[key]); s.onchange = () => { st[key] = isNaN(+s.value) ? s.value : +s.value; onCh?.(); draw(); }; return s; };
  const range = (key, min, max, step, fmt) => { const v = el('span', { class: 'muted', style: { minWidth: '52px', textAlign: 'right' } }, fmt(st[key])); const r = el('input', { type: 'range', min, max, step, value: st[key], style: { flex: 1 } }); r.oninput = () => { st[key] = +r.value; v.textContent = fmt(st[key]); draw(); }; return el('div', { class: 'row', style: { margin: 0, alignItems: 'center', gap: '8px' } }, r, v); };
  const songSel = el('select', {}, ...songs.map((x) => el('option', { value: x.id }, (x.name || 'Audio').slice(0, 50))));
  songSel.value = c.id; songSel.onchange = async () => { c = store.clip(songSel.value); const p2 = progressModal(L('Analysiere Beats…', 'Analysing beats…')); try { an = await analyseSong(c); } finally { p2.close(); } draw(); };
  const kickRow = el('div', { style: { display: st.mode === 'kick' ? '' : 'none' } }, range('kick', 0.1, 0.95, 0.05, (v) => Math.round(v * 100) + ' %'));
  const kickLbl = el('label', { style: { display: st.mode === 'kick' ? '' : 'none' } }, L('Empfindlichkeit', 'Sensitivity'));
  const mediaList = el('div', { style: { maxHeight: '110px', overflow: 'auto', background: 'var(--bg0)', borderRadius: '6px', padding: '4px' } },
    ...vids.map((m) => { const cb = el('input', { type: 'checkbox', checked: true }); cb.onchange = () => (cb.checked ? pick.add(m.id) : pick.delete(m.id)); return el('label', { style: { display: 'flex', gap: '6px', padding: '2px 4px' } }, cb, m.name); }));
  const fillBox = el('div', {}, el('div', { class: 'muted', style: { fontSize: '11px', margin: '6px 0 4px' } }, L('Clips, aus denen die KI die besten Stellen nimmt:', 'Clips the AI picks the best moments from:')), vids.length ? mediaList : el('div', { class: 'muted' }, L('Noch keine Videos importiert', 'No videos imported yet')),
    el('label', { class: 'row', style: { gap: '6px', alignItems: 'center', margin: '6px 0 0' } }, (() => { const cb = el('input', { type: 'checkbox', checked: st.replace }); cb.onchange = () => (st.replace = cb.checked); return cb; })(), L('Bestehendes Video auf V1 im Bereich ersetzen', 'Replace existing video on V1 in the range')),
    el('label', { class: 'row', style: { gap: '6px', alignItems: 'center', margin: '4px 0 0' } }, (() => { const cb = el('input', { type: 'checkbox', checked: st.keepAudio }); cb.onchange = () => (st.keepAudio = cb.checked); return cb; })(), L('Originalton der Clips behalten', 'Keep the clips’ original audio')));
  const actions = [['fill', '🎬 ' + L('Clips automatisch auf die Beats setzen', 'Fill the beats with clips automatically')], ['cut', '✂ ' + L('Vorhandenes Video an den Beats schneiden', 'Cut the existing video at the beats')], ['markers', '📍 ' + L('Nur Beat-Raster setzen (selbst schneiden, Clips rasten ein)', 'Beat grid only (cut yourself, clips snap)')]];
  const actBox = el('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } });
  const drawAct = () => { actBox.innerHTML = ''; for (const [k, n] of actions) actBox.appendChild(el('label', { class: 'row', style: { gap: '6px', alignItems: 'center', margin: 0, cursor: 'pointer' } }, (() => { const r = el('input', { type: 'radio', name: 'bcact', checked: st.action === k }); r.onchange = () => { st.action = k; fillBox.style.display = k === 'fill' ? '' : 'none'; }; return r; })(), n)); };
  drawAct(); fillBox.style.display = st.action === 'fill' ? '' : 'none';
  draw();
  const ok = await new Promise((res) => modal({ title: '🥁 Beat-Cutter', width: 660, body: el('div', {},
    el('p', { class: 'muted', style: { marginTop: 0 } }, L('VELOX findet jeden Beat im Song und schneidet darauf. Danach ist alles ganz normal bearbeitbar – die Beat-Marker bleiben als Raster, an dem Clips einrasten.', 'VELOX finds every beat in the song and cuts on it. Everything stays editable – the beat markers stay as a grid clips snap to.')),
    cv, info,
    el('div', { class: 'form' },
      el('label', {}, L('Song', 'Song')), songSel,
      el('label', {}, 'Tempo'), sel([[0.5, L('×½ (halbes Tempo)', '×½ (half tempo)')], [1, L('×1 (erkannt)', '×1 (detected)')], [2, L('×2 (doppeltes Tempo)', '×2 (double tempo)')]], 'tempo'),
      el('label', {}, L('Schneiden', 'Cut')), sel(Object.entries(BEAT_MODES).map(([k, v]) => [k, L(v.de, v.en)]), 'mode', () => { kickRow.style.display = kickLbl.style.display = st.mode === 'kick' ? '' : 'none'; }),
      kickLbl, kickRow,
      el('label', {}, L('Kürzester Shot', 'Shortest shot')), range('minLen', 0.1, 2, 0.05, (v) => v.toFixed(2) + ' s'),
      el('label', {}, L('Verschieben', 'Offset')), range('offset', -0.2, 0.2, 0.01, (v) => (v > 0 ? '+' : '') + Math.round(v * 1000) + ' ms'),
      el('label', {}, L('Song-Teile', 'Song parts')), el('label', { class: 'row', style: { gap: '6px', alignItems: 'center', margin: 0 } }, (() => { const cb = el('input', { type: 'checkbox', checked: true }); cb.onchange = () => { st.sections = cb.checked; draw(); }; return cb; })(), L('Drop, Break und Abschnitte erkennen und markieren', 'Detect and mark drops, breaks and sections')),
      el('label', {}, L('Bereich', 'Range')), el('label', { class: 'row', style: { gap: '6px', alignItems: 'center', margin: 0 } }, (() => { const cb = el('input', { type: 'checkbox', checked: st.useInOut, disabled: store.p.inPoint == null && store.p.outPoint == null }); cb.onchange = () => { st.useInOut = cb.checked; draw(); }; return cb; })(), L('Nur zwischen In- und Out-Punkt', 'Only between in and out point'))),
    el('h4', { style: { margin: '12px 0 6px' } }, L('Was soll passieren?', 'What should happen?')), actBox, fillBox),
    buttons: [{ label: L('Abbrechen', 'Cancel'), value: false }, { label: L('Beat-Cut starten', 'Start beat cut'), cls: 'primary', value: true }], onClose: res }));
  if (!ok) return;
  return beatCut({ clipId: c.id, sections: st.sections, mode: st.mode, tempo: st.tempo, offset: st.offset, minLen: st.minLen, kick: st.kick, markers: true, cut: st.action === 'cut', fill: st.action === 'fill', mediaIds: [...pick], replace: st.replace, keepAudio: st.keepAudio, useInOut: st.useInOut });
}

registerCommands([
  { id: 'beatCutDialog', name: { de: 'Beat-Cutter…', en: 'Beat cutter…' }, cat: 'ai', key: 'Ctrl+B', run: () => beatCutDialog() },
  { id: 'beatCut', name: { de: 'Beat-Cut (API)', en: 'Beat cut (API)' }, cat: 'ai', hidden: true, args: '{ clipId?, mode?: "auto"|"beat"|"beat2"|"bar"|"half"|"kick", tempo?: 0.5|1|2, offset?, minLen?, kick?, markers?, cut?, fill?, mediaIds?, replace?, keepAudio?, useInOut? }', run: (a = {}) => beatCut(a) },
  { id: 'clearBeatMarkers', name: { de: 'Beat-Raster entfernen', en: 'Remove beat grid' }, cat: 'timeline', run: () => { const n = store.p.markers.filter((m) => m.beat).length; store.edit(L('Beat-Raster entfernen', 'Remove beat grid'), (p) => { p.markers = p.markers.filter((m) => !m.beat && !m.section); }); toast(L(`${n} Beat-Marker entfernt`, `${n} beat markers removed`)); } },
]);

// ------------------------------------------------------------------ Auto-Zoom: punch-ins, pulses, drop hits and shakes on the beat
import { evalParam, isKf } from '../core/keyframes.js';
export const ZOOM_STYLES = {
  punch: { de: 'Punch-in (Zoom-Stoß auf jeden Schnitt-Beat)', en: 'Punch-in (zoom hit on each beat)' },
  pulse: { de: 'Puls (sanftes Atmen auf jedem Beat)', en: 'Pulse (gentle breathing on every beat)' },
  drop: { de: 'Drop-Hit (großer Zoom + Wackler nur auf Drops)', en: 'Drop hit (big zoom + shake on drops only)' },
  shake: { de: 'Shake (Kamera wackelt auf Kicks)', en: 'Shake (camera shake on kicks)' },
  slow: { de: 'Langsamer Zoom pro Clip (Ken Burns)', en: 'Slow zoom per clip (Ken Burns)' },
};
export async function autoZoom({ clipIds, style = 'punch', strength = 1, mode = 'beat', tempo = 1, songId } = {}) {
  const song = songClip(songId);
  const vids = (clipIds?.length ? clipIds.map((id) => store.clip(id)) : store.p.clips).filter((c) => c && (c.type === 'video' || c.type === 'image'));
  if (!vids.length) throw new Error(L('Keine Video-Clips gefunden', 'No video clips found'));
  let hits = [];
  if (style !== 'slow') {
    if (!song) throw new Error(L('Keine Musik in der Timeline – Song auf eine Audiospur ziehen', 'No music on the timeline'));
    const an = await analyseSong(song);
    if (style === 'drop') hits = findSections(an, tempo).filter((s) => s.kind === 'drop').map((s) => ({ t: s.t, k: 1.6 }));
    else if (style === 'shake') hits = withTempo(an, tempo).beats.filter((b) => b.s > 0.55).map((b) => ({ t: b.t, k: b.s }));
    else hits = pickCuts(an, { mode: style === 'pulse' ? 'beat' : mode, tempo, minLen: 0.18 }).map((t) => ({ t, k: 1 }));
  }
  const S = strength; let n = 0;
  store.edit(L('Auto-Zoom', 'Auto zoom'), () => {
    for (const c of vids) {
      const T = c.transform; const base = isKf(T.scale) ? evalParam(T.scale, 0) : T.scale ?? 1;
      const bx = isKf(T.x) ? evalParam(T.x, 0) : T.x || 0, by = isKf(T.y) ? evalParam(T.y, 0) : T.y || 0;
      const kfS = [{ t: 0, v: base, e: 'linear' }], kfX = [], kfY = [];
      if (style === 'slow') { T.scale = { kf: [{ t: 0, v: base, e: 'linear' }, { t: c.dur, v: +(base * (1 + 0.1 * S)).toFixed(4), e: 'linear' }] }; n++; continue; }
      const local = hits.map((h) => ({ ...h, lt: h.t - c.start })).filter((h) => h.lt >= 0 && h.lt < c.dur - 0.05);
      if (!local.length) continue;
      const P = store.p.settings, amp = Math.min(P.width, P.height) * 0.012 * S;
      for (const h of local) {
        const lt = +h.lt.toFixed(3);
        if (style === 'punch') { kfS.push({ t: Math.max(0, lt - 0.001), v: base, e: 'linear' }, { t: lt, v: +(base * (1 + 0.12 * S)).toFixed(4), e: 'easeOut' }, { t: lt + 0.28, v: base, e: 'linear' }); }
        else if (style === 'pulse') { kfS.push({ t: lt, v: +(base * (1 + 0.045 * S)).toFixed(4), e: 'easeOut' }, { t: lt + 0.22, v: base, e: 'linear' }); }
        else if (style === 'drop') {
          kfS.push({ t: Math.max(0, lt - 0.001), v: base, e: 'linear' }, { t: lt, v: +(base * (1 + 0.25 * S)).toFixed(4), e: 'easeOut' }, { t: lt + 0.6, v: base, e: 'linear' });
          for (let k = 0; k < 8; k++) { const tt = +(lt + k * 0.045).toFixed(3), d = (1 - k / 8) * amp * 2.2; kfX.push({ t: tt, v: Math.round(bx + (k % 2 ? -d : d)), e: 'linear' }); kfY.push({ t: tt, v: Math.round(by + (k % 3 === 1 ? d : -d) * 0.6), e: 'linear' }); }
          kfX.push({ t: +(lt + 0.4).toFixed(3), v: bx, e: 'linear' }); kfY.push({ t: +(lt + 0.4).toFixed(3), v: by, e: 'linear' });
        } else if (style === 'shake') {
          for (let k = 0; k < 5; k++) { const tt = +(lt + k * 0.035).toFixed(3), d = (1 - k / 5) * amp * h.k; kfX.push({ t: tt, v: Math.round(bx + (k % 2 ? -d : d)), e: 'linear' }); kfY.push({ t: tt, v: Math.round(by + (k % 2 ? d : -d) * 0.5), e: 'linear' }); }
          kfX.push({ t: +(lt + 0.2).toFixed(3), v: bx, e: 'linear' }); kfY.push({ t: +(lt + 0.2).toFixed(3), v: by, e: 'linear' });
          kfS.push({ t: lt, v: +(base * 1.03).toFixed(4), e: 'linear' }); // tiny scale so edges never show
        }
      }
      const clean = (a) => { a.sort((x, y) => x.t - y.t); const o = []; for (const k of a) { if (k.t < 0 || k.t > c.dur) continue; if (o.length && Math.abs(o[o.length - 1].t - k.t) < 1e-4) o[o.length - 1] = k; else o.push(k); } return o; };
      if (style === 'shake') { T.scale = base * 1.03; } else T.scale = { kf: clean(kfS) };
      if (kfX.length) { T.x = { kf: clean([{ t: 0, v: bx, e: 'linear' }, ...kfX]) }; T.y = { kf: clean([{ t: 0, v: by, e: 'linear' }, ...kfY]) }; }
      n++;
    }
  });
  toast(L(`Auto-Zoom auf ${n} Clips (${hits.length || '–'} Treffer)`, `Auto zoom on ${n} clips`), n ? 'ok' : 'err');
  return { clips: n, hits: hits.length };
}
async function autoZoomDialog() {
  const sel = store.selectedClips().filter((c) => c.type === 'video' || c.type === 'image');
  const st = { style: 'punch', strength: 1, mode: 'beat2', tempo: 1, all: !sel.length };
  const chips = el('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } });
  const drawChips = () => { chips.innerHTML = ''; for (const [k, v] of Object.entries(ZOOM_STYLES)) chips.appendChild(el('label', { class: 'row', style: { gap: '6px', alignItems: 'center', margin: 0, cursor: 'pointer' } }, (() => { const r = el('input', { type: 'radio', name: 'zst', checked: st.style === k }); r.onchange = () => (st.style = k); return r; })(), L(v.de, v.en))); };
  drawChips();
  const sv = el('span', { class: 'muted' }, '100 %'); const sr = el('input', { type: 'range', min: 0.3, max: 2.5, step: 0.05, value: 1, style: { flex: 1 } }); sr.oninput = () => { st.strength = +sr.value; sv.textContent = Math.round(st.strength * 100) + ' %'; };
  const ms = el('select', {}, ...Object.entries(BEAT_MODES).map(([k, v]) => el('option', { value: k }, L(v.de, v.en)))); ms.value = st.mode; ms.onchange = () => (st.mode = ms.value);
  const ts = el('select', {}, el('option', { value: 0.5 }, '×½'), el('option', { value: 1 }, '×1'), el('option', { value: 2 }, '×2')); ts.value = '1'; ts.onchange = () => (st.tempo = +ts.value);
  const ok = await new Promise((res) => modal({ title: '🔍 ' + L('Auto-Zoom auf den Beat', 'Auto zoom on the beat'), width: 520, body: el('div', {},
    el('p', { class: 'muted', style: { marginTop: 0 } }, L('Setzt Zoom- und Wackel-Keyframes genau auf die Beats und Drops des Songs. Danach im Inspector frei änderbar.', 'Sets zoom and shake keyframes exactly on the beats and drops. Editable afterwards in the inspector.')),
    chips,
    el('div', { class: 'form', style: { marginTop: '10px' } },
      el('label', {}, L('Stärke', 'Strength')), el('div', { class: 'row', style: { margin: 0, alignItems: 'center', gap: '8px' } }, sr, sv),
      el('label', {}, L('Punch-in auf', 'Punch-in on')), ms, el('label', {}, 'Tempo'), ts,
      el('label', {}, L('Clips', 'Clips')), el('label', { class: 'row', style: { gap: '6px', alignItems: 'center', margin: 0 } }, (() => { const cb = el('input', { type: 'checkbox', checked: st.all, disabled: !sel.length }); cb.onchange = () => (st.all = cb.checked); return cb; })(), sel.length ? L(`Alle Clips (sonst nur ${sel.length} ausgewählte)`, `All clips (otherwise ${sel.length} selected)`) : L('Alle Videoclips', 'All video clips')))),
    buttons: [{ label: L('Abbrechen', 'Cancel'), value: false }, { label: L('Anwenden', 'Apply'), cls: 'primary', value: true }], onClose: res }));
  if (!ok) return;
  return autoZoom({ clipIds: st.all ? null : sel.map((c) => c.id), style: st.style, strength: st.strength, mode: st.mode, tempo: st.tempo });
}
registerCommands([
  { id: 'autoZoomDialog', name: { de: 'Auto-Zoom auf den Beat…', en: 'Auto zoom on the beat…' }, cat: 'ai', key: 'Ctrl+Alt+B', run: () => autoZoomDialog() },
  { id: 'autoZoom', name: { de: 'Auto-Zoom (API)', en: 'Auto zoom (API)' }, cat: 'ai', hidden: true, args: '{ clipIds?, style?: "punch"|"pulse"|"drop"|"shake"|"slow", strength?, mode?, tempo? }', run: (a = {}) => autoZoom(a) },
]);
