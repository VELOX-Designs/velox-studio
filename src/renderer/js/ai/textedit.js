// Text-based editing: whisper.cpp transcribes the clip word by word (real word timestamps). Click words to cut
// them out; fillers ("äh", "ähm", "hm" …) and long pauses can be marked automatically. Cuts are ripple deletes
// on the clip's own tracks, so the rest moves up.
import { store, clipEnd, sourceLength, rippleDeleteRange } from '../core/project.js';
import { el, clamp } from '../core/util.js';
import { L } from '../core/i18n.js';
import { settings } from '../core/settings.js';
import { registerCommands } from '../core/commands.js';
import { run as ff, cacheDir, cacheKey } from '../core/ffmpeg.js';
import { modal, toast, progressModal } from '../ui/dialogs.js';
import { ensureModels, modelPath } from './neural.js';
import { ensureWhisperModel } from './tools.js';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const FILLERS = /^(äh+m*|ähm+|öh+m*|hm+|mhm+|em+|ehm+|uh+m*|um+|erm+|ah+|na ja|also)$/i;

function cli() { const d = modelPath('whispercpp'); const f = ['whisper-cli.exe', 'main.exe'].map((n) => path.join(d, n)).find((x) => fs.existsSync(x)); if (!f) throw new Error('whisper.cpp fehlt'); return f; }

// words with source times (seconds, absolute in the media file)
export async function transcribeWords(file, start, len, lang = 'de', onProgress) {
  if (!(await ensureModels(['whispercpp']))) return null;
  const model = await ensureWhisperModel(); if (!model) return null;
  const key = `${cacheKey(file)}_${start.toFixed(2)}_${len.toFixed(2)}_${lang}`;
  const dir = cacheDir('words'); const json = path.join(dir, key + '.json');
  if (fs.existsSync(json)) return JSON.parse(fs.readFileSync(json, 'utf8'));
  const wav = path.join(dir, key + '.wav');
  await ff(['-ss', String(start), '-t', String(len), '-i', file, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wav]);
  const base = path.join(dir, key + '_raw');
  await new Promise((res, rej) => {
    const p = spawn(cli(), ['-m', model, '-f', wav, '-l', lang, '-ml', '1', '-sow', '-oj', '-of', base, '-pp', '-t', String(Math.max(2, Math.min(8, (navigator.hardwareConcurrency || 4) - 1)))], { windowsHide: true });
    let err = ''; p.stderr.on('data', (d) => { err += d; const m = /progress\s*=\s*(\d+)%/.exec(String(d)); if (m) onProgress?.(+m[1] / 100); if (err.length > 8000) err = err.slice(-4000); });
    p.on('error', rej); p.on('close', (c) => (c === 0 ? res() : rej(new Error('whisper.cpp: ' + err.slice(-300)))));
  });
  const raw = JSON.parse(fs.readFileSync(base + '.json', 'utf8'));
  const words = [];
  for (const s of raw.transcription || []) {
    const t = String(s.text || '').trim(); if (!t || /^\[.*\]$|^\(.*\)$/.test(t)) continue;
    const a = start + s.offsets.from / 1000, b = start + s.offsets.to / 1000;
    if (words.length && !/^[\s]/.test(s.text) && /^[^\wäöüÄÖÜß]/.test(t)) { words[words.length - 1].w += t; words[words.length - 1].b = b; continue; } // punctuation sticks to the word
    words.push({ w: t, a, b });
  }
  fs.writeFileSync(json, JSON.stringify(words)); try { fs.unlinkSync(wav); fs.unlinkSync(base + '.json'); } catch {}
  return words;
}

const tlOf = (c, s) => c.start + (c.reverse ? c.in + sourceLength(c) - s : s - c.in) / (c.speed || 1);
function speechClip() {
  const s = store.selectedClips(); const c = s.find((x) => x.type === 'video' && store.media(x.mediaId)?.hasAudio) || s.find((x) => x.type === 'audio') || s.find((x) => x.type === 'video');
  if (c) return c; const t = store.time;
  return store.p.clips.find((x) => (x.type === 'video' || x.type === 'audio') && x.start <= t && clipEnd(x) > t && store.media(x.mediaId)?.hasAudio !== false) || null;
}

// cut ranges (timeline seconds) out of the clip and its linked clips, ripple
export function cutRanges(c, ranges, pad = 0.03) {
  const segs = ranges.map(([a, b]) => [Math.max(c.start, a - pad), Math.min(clipEnd(c), b + pad)]).filter(([a, b]) => b - a > 0.02).sort((x, y) => x[0] - y[0]);
  const merged = []; for (const r of segs) { const l = merged[merged.length - 1]; if (l && r[0] <= l[1] + 0.05) l[1] = Math.max(l[1], r[1]); else merged.push([...r]); }
  const trackIds = new Set([c.trackId, ...store.linked(c).map((l) => l.trackId)]); const fps = store.fps; const fr = (t) => Math.round(t * fps) / fps;
  store.edit(L('Text-Schnitt', 'Text cut'), (p) => { for (const [a, b] of [...merged].reverse()) rippleDeleteRange(p, fr(a), fr(b), trackIds); });
  return merged.reduce((s, [a, b]) => s + b - a, 0);
}

async function textEditDialog() {
  const c = speechClip(); if (!c) { toast(L('Clip mit Sprache auswählen', 'Select a clip with speech'), 'err'); return; }
  const m = store.media(c.mediaId); const len = sourceLength(c); const s0 = c.reverse ? c.in : c.in;
  const pm = progressModal(L('Schreibe mit, was gesagt wird (lokal)…', 'Transcribing (local)…'));
  let words; try { words = await transcribeWords(m.path, s0, len, settings.lang === 'en' ? 'en' : 'de', (p) => pm.set(p)); } catch (e) { toast(e.message, 'err', 8000); return; } finally { pm.close(); }
  if (!words?.length) { toast(L('Keine Sprache erkannt', 'No speech detected'), 'err'); return; }
  // tokens: words and pauses between them
  const toks = []; let prev = s0;
  for (const w of words) { if (w.a - prev > 0.45) toks.push({ pause: true, a: prev, b: w.a }); toks.push({ ...w, filler: FILLERS.test(w.w.replace(/[.,!?;:]/g, '')) }); prev = w.b; }
  if (s0 + len - prev > 0.45) toks.push({ pause: true, a: prev, b: s0 + len });
  const cut = new Set(); let lastClick = -1;
  const box = el('div', { style: { maxHeight: '420px', overflow: 'auto', lineHeight: '2.1', fontSize: '16px', padding: '10px 12px', background: 'var(--bg0)', borderRadius: '8px', userSelect: 'none' } });
  const info = el('div', { class: 'muted', style: { fontSize: '12px', margin: '6px 0' } });
  const draw = () => {
    box.innerHTML = '';
    toks.forEach((t, i) => {
      const on = cut.has(i);
      const sp = el('span', { title: `${(tlOf(c, t.a)).toFixed(2)} s`, style: { cursor: 'pointer', padding: '2px 3px', margin: '0 1px', borderRadius: '4px', textDecoration: on ? 'line-through' : 'none', opacity: on ? 0.45 : 1, background: on ? 'rgba(255,77,109,.25)' : t.pause ? 'rgba(138,146,164,.18)' : t.filler ? 'rgba(255,212,0,.22)' : 'transparent', color: t.pause ? 'var(--muted, #8a92a4)' : 'inherit', fontSize: t.pause ? '12px' : 'inherit' } },
        t.pause ? `⏸ ${(t.b - t.a).toFixed(1)}s` : t.w);
      sp.onmousedown = (e) => { e.preventDefault(); if (e.shiftKey && lastClick >= 0) { const [a, b] = [Math.min(lastClick, i), Math.max(lastClick, i)]; const add = !cut.has(i); for (let k = a; k <= b; k++) add ? cut.add(k) : cut.delete(k); } else (cut.has(i) ? cut.delete(i) : cut.add(i)); lastClick = i; draw(); };
      sp.ondblclick = () => { store.setTime(tlOf(c, t.a)); };
      box.appendChild(sp); box.appendChild(document.createTextNode(' '));
    });
    const sec = [...cut].reduce((s, i) => s + (toks[i].b - toks[i].a), 0);
    info.textContent = L(`${words.length} Wörter · ${cut.size} markiert (${sec.toFixed(1)} s werden rausgeschnitten) · Klick = markieren, Shift+Klick = Bereich, Doppelklick = Playhead hin`, `${words.length} words · ${cut.size} marked (${sec.toFixed(1)} s) · click = mark, shift+click = range, double-click = jump`);
  };
  draw();
  const markAll = (fn) => { toks.forEach((t, i) => { if (fn(t)) cut.add(i); }); draw(); };
  const ok = await new Promise((res) => modal({ title: '📝 ' + L('Text-Schnitt', 'Text-based editing'), width: 820, body: el('div', {},
    el('p', { class: 'muted', style: { marginTop: 0 } }, L('Lösche Wörter im Text – der Clip wird genau dort geschnitten und rückt nach. Gelb = Füllwort, grau = Pause.', 'Delete words in the text – the clip is cut exactly there and closes the gap. Yellow = filler, grey = pause.') + ' · ' + (c.name || '')),
    el('div', { class: 'row', style: { flexWrap: 'wrap', margin: '0 0 8px' } },
      el('button', { class: 'btn small', onclick: () => markAll((t) => t.filler) }, '🟡 ' + L('Alle Füllwörter markieren', 'Mark all fillers')),
      el('button', { class: 'btn small', onclick: () => markAll((t) => t.pause && t.b - t.a > 0.7) }, '⏸ ' + L('Pausen > 0,7 s markieren', 'Mark pauses > 0.7 s')),
      el('button', { class: 'btn small', onclick: () => { cut.clear(); draw(); } }, L('Alles zurücksetzen', 'Reset'))),
    box, info),
    buttons: [{ label: L('Abbrechen', 'Cancel'), value: false }, { label: L('Markiertes rausschneiden', 'Cut marked parts'), cls: 'primary', value: true }], onClose: res }));
  if (!ok || !cut.size) return;
  // pauses are shortened to a natural 0.25 s instead of removed completely
  const ranges = [...cut].sort((a, b) => a - b).map((i) => toks[i]).map((t) => (t.pause ? [tlOf(c, t.a + 0.12), tlOf(c, t.b - 0.12)] : [tlOf(c, t.a), tlOf(c, t.b)]).sort((x, y) => x - y));
  const sec = cutRanges(c, ranges);
  toast(L(`${sec.toFixed(1)} s rausgeschnitten`, `${sec.toFixed(1)} s removed`), 'ok', 5000);
}

registerCommands([
  { id: 'textEditDialog', name: { de: 'Text-Schnitt (Wörter löschen = schneiden)…', en: 'Text-based editing…' }, cat: 'ai', key: 'Ctrl+Alt+E', run: () => textEditDialog() },
  { id: 'transcribeWords', name: { de: 'Wörter mit Zeiten (API)', en: 'Words with timestamps (API)' }, cat: 'ai', hidden: true, args: '{ clipId?, lang? }', run: async ({ clipId, lang = 'de' } = {}) => { const c = (clipId && store.clip(clipId)) || speechClip(); const m = store.media(c.mediaId); const w = await transcribeWords(m.path, c.in, sourceLength(c), lang); return (w || []).map((x) => ({ w: x.w, a: +tlOf(c, x.a).toFixed(3), b: +tlOf(c, x.b).toFixed(3) })); } },
  { id: 'textCut', name: { de: 'Text-Schnitt anwenden (API)', en: 'Apply text cut (API)' }, cat: 'ai', hidden: true, args: '{ clipId?, ranges: [[a,b],…] (timeline s) }', run: ({ clipId, ranges = [] } = {}) => { const c = (clipId && store.clip(clipId)) || speechClip(); return cutRanges(c, ranges); } },
]);
