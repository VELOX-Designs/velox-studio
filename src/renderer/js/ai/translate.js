// Translate subtitles / captions locally (opus-mt, CPU). Word-timed captions get new word timings spread over the
// clip, so the animation styles keep working. Either replace the text or add the translation on a new track.
import { store, newClip, clipEnd } from '../core/project.js';
import { el, uid, deepClone } from '../core/util.js';
import { L } from '../core/i18n.js';
import { registerCommands } from '../core/commands.js';
import { cacheDir } from '../core/ffmpeg.js';
import { freeVideoTrack } from '../core/media.js';
import { modal, toast, progressModal } from '../ui/dialogs.js';
import { ensureModels, runWorker, modelPath } from './neural.js';
const fs = require('fs');
const path = require('path');

const PAIRS = { 'de-en': 'opus_de_en', 'en-de': 'opus_en_de' };
export async function translateTexts(texts, from = 'de', to = 'en', onProgress) {
  const id = PAIRS[`${from}-${to}`]; if (!id) throw new Error(L('Diese Sprachrichtung gibt es noch nicht (Deutsch ↔ Englisch)', 'Only German ↔ English for now'));
  if (!(await ensureModels(['ort', id]))) return null;
  const out = path.join(cacheDir('tmp'), `tr_${uid('t')}.json`);
  await runWorker({ task: 'translate', model: modelPath(id), texts, output: out }, onProgress);
  const r = JSON.parse(fs.readFileSync(out, 'utf8')); try { fs.unlinkSync(out); } catch {}
  return r;
}
const syl = (w) => Math.max(1, (w.toLowerCase().match(/[aeiouyäöü]+/g) || []).length) + 0.35;
function spreadWords(text, dur) { const ws = text.split(/\s+/).filter(Boolean); const wt = ws.map(syl); const sum = wt.reduce((a, b) => a + b, 0) || 1; let t = 0; return ws.map((w, i) => { const d = (wt[i] / sum) * dur; const r = [+t.toFixed(3), +(t + d).toFixed(3)]; t += d; return r; }); }

export async function translateCaptions({ from = 'de', to = 'en', mode = 'replace', clipIds } = {}) {
  const clips = (clipIds?.length ? clipIds.map((i) => store.clip(i)) : store.p.clips.filter((c) => c.type === 'text' && c.caption)).filter((c) => c && c.type === 'text' && String(c.text?.content || '').trim());
  const list = clips.length ? clips : store.selectedClips().filter((c) => c.type === 'text');
  if (!list.length) throw new Error(L('Keine Untertitel gefunden – erst „Automatische Untertitel“ oder Textclips auswählen', 'No captions found'));
  // translate whole sentences (short caption chunks have no context), then hand the words back to the chunks
  const sorted = [...list].sort((a, b) => a.start - b.start); const groups = []; let g = [];
  sorted.forEach((c, i) => { g.push(c); const nx = sorted[i + 1]; const txt = c.text.content.trim(); if (!nx || /[.!?…]$/.test(txt) || nx.start - clipEnd(c) > 0.8 || nx.trackId !== c.trackId || g.length >= 8) { groups.push(g); g = []; } });
  const pm = progressModal(L('Übersetze (lokal)…', 'Translating (local)…'));
  let tr; try { tr = await translateTexts(groups.map((gr) => gr.map((c) => c.text.content.replace(/\n/g, ' ').trim()).join(' ')), from, to, (p, t) => pm.set(p, t)); } finally { pm.close(); }
  if (!tr) return;
  const byId = new Map();
  groups.forEach((gr, gi) => {
    const words = String(tr[gi] || '').split(/\s+/).filter(Boolean); const counts = gr.map((c) => c.text.content.split(/\s+/).filter(Boolean).length);
    const tot = counts.reduce((a, b) => a + b, 0) || 1; let k = 0;
    gr.forEach((c, j) => {
      const left = gr.length - j - 1;
      let n = j === gr.length - 1 ? words.length - k : Math.max(1, Math.round((counts[j] / tot) * words.length));
      n = Math.max(1, Math.min(n, words.length - k - left));
      byId.set(c.id, words.slice(k, k + n).join(' ') || c.text.content); k += n;
    });
  });
  const res = list.map((c) => byId.get(c.id));
  store.edit(L('Untertitel übersetzen', 'Translate captions'), (p) => {
    let tr = null; if (mode === 'add') { const a = Math.min(...list.map((c) => c.start)), b = Math.max(...list.map(clipEnd)); tr = freeVideoTrack(p, a, b, 1); }
    list.forEach((c, i) => {
      const txt = res[i] || c.text.content;
      if (mode === 'add') {
        const nc = newClip({ ...deepClone(c), id: uid('clp'), trackId: tr.id, name: '🌐 ' + txt.slice(0, 26) });
        nc.text.content = txt; if (nc.text.words) nc.text.words = spreadWords(txt, c.dur);
        if (typeof nc.transform.y === 'number') nc.transform.y += (c.text.size || 80) * 1.25; // below the original
        p.clips.push(nc);
      } else { const o = p.clips.find((x) => x.id === c.id); o.text.content = txt; if (o.text.words) o.text.words = spreadWords(txt, o.dur); o.name = (o.caption ? '💬 ' : '') + txt.slice(0, 26); }
    });
  });
  toast(L(`${list.length} Untertitel übersetzt`, `${list.length} captions translated`), 'ok');
  return res;
}

async function translateDialog() {
  const st = { dir: 'de-en', mode: 'replace' };
  const sel = el('select', {}, el('option', { value: 'de-en' }, 'Deutsch → Englisch'), el('option', { value: 'en-de' }, 'Englisch → Deutsch')); sel.onchange = () => (st.dir = sel.value);
  const m = el('select', {}, el('option', { value: 'replace' }, L('Text ersetzen', 'Replace text')), el('option', { value: 'add' }, L('Zusätzlich darunter (zweisprachig)', 'Add below (bilingual)'))); m.onchange = () => (st.mode = m.value);
  const ok = await new Promise((res) => modal({ title: '🌐 ' + L('Untertitel übersetzen', 'Translate captions'), width: 440, body: el('div', {},
    el('p', { class: 'muted', style: { marginTop: 0 } }, L('Übersetzt alle automatischen Untertitel (oder die ausgewählten Textclips) – komplett lokal, ohne Internet-Dienst. Die Wort-Animation bleibt erhalten.', 'Translates all auto captions (or the selected text clips) – fully local. Word animation is kept.')),
    el('div', { class: 'form' }, el('label', {}, L('Sprache', 'Language')), sel, el('label', {}, L('Ergebnis', 'Result')), m)),
    buttons: [{ label: L('Abbrechen', 'Cancel'), value: false }, { label: L('Übersetzen', 'Translate'), cls: 'primary', value: true }], onClose: res }));
  if (!ok) return;
  const [from, to] = st.dir.split('-');
  try { return await translateCaptions({ from, to, mode: st.mode }); } catch (e) { toast(e.message, 'err', 6000); }
}

registerCommands([
  { id: 'translateCaptionsDialog', name: { de: 'Untertitel übersetzen…', en: 'Translate captions…' }, cat: 'ai', run: () => translateDialog() },
  { id: 'translateCaptions', name: { de: 'Untertitel übersetzen (API)', en: 'Translate captions (API)' }, cat: 'ai', hidden: true, args: '{ from?: "de"|"en", to?: "en"|"de", mode?: "replace"|"add", clipIds? }', run: (a = {}) => translateCaptions(a) },
  { id: 'translateText', name: { de: 'Text übersetzen (API)', en: 'Translate text (API)' }, cat: 'ai', hidden: true, args: '{ texts: [], from?, to? }', run: ({ texts = [], from = 'de', to = 'en' } = {}) => translateTexts(texts, from, to) },
]);
