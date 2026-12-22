// Feedback key: hold it while watching and talk ("too dark", "cut comes late"). A marker sits on the spot at once, Whisper
// writes the sentence into it afterwards. A short tap opens a line to type instead. The list shows every remark with its
// shot; the API reads them (feedbackList, /state) and ticks them off (feedbackDone).
import { store, clipEnd, sourceTime, postEditHooks, pictureTrack } from '../core/project.js';
import { el, $, bus, uid, clamp, fileUrl, sleep } from '../core/util.js';
import { L } from '../core/i18n.js';
import { paths, settings, setSetting } from '../core/settings.js';
import { registerCommands, keyOf, run } from '../core/commands.js';
import { shotStill } from '../core/media.js';
import { stateParts } from '../core/api.js';
import { engine } from '../playback/engine.js';
import { whisperModel, ensureWhisperModel, transcribe } from '../ai/tools.js';
import { stamp } from './editcheck.js';
import { sidePanel } from './sidepanel.js';
import { toast, confirmBox } from './dialogs.js';
const fs = require('fs');
const path = require('path');

const COLOR = '#ff5fa2', TAP = 260, MAX = 90, WARM = 60; // ms for a tap, longest remark (s), microphone stays ready (s)
const KEEP = 0.004; // quieter than this = nothing was said
const frame = (t) => Math.round(t * store.fps) / store.fps, r4 = (v) => Math.round(v * 1e4) / 1e4;

// ------------------------------------------------------------------ a remark belongs to a shot and moves with it
const shotAt = (p, t) => { const v = pictureTrack(p); return v ? p.clips.find((c) => c.trackId === v.id && t >= c.start - 1e-3 && t < clipEnd(c) - 1e-3) : null; };
function clipTimeOf(c, s) { // clip time that shows source second s, null = not in this clip
  if (c.type !== 'video' || c.freeze) return null;
  const a = sourceTime(c, 0), b = sourceTime(c, c.dur), up = b >= a; if (s < Math.min(a, b) - 0.02 || s > Math.max(a, b) + 0.02) return null;
  let lo = 0, hi = c.dur; for (let i = 0; i < 28; i++) { const m = (lo + hi) / 2; if ((sourceTime(c, m) < s) === up) lo = m; else hi = m; } return (lo + hi) / 2;
}
function attach(p, m) { const c = shotAt(p, m.t); m.clipId = c?.id || null; delete m.src; delete m.lt; if (c) { m.lt = r4(m.t - c.start); if (c.type === 'video' && !c.freeze) m.src = r4(sourceTime(c, m.t - c.start)); } }
function follow(p, m) {
  if (m.clipId === undefined || m.clipId === null) { attach(p, m); return; }
  const c = p.clips.find((x) => x.id === m.clipId); if (!c) return; // shot deleted: the remark stays where it was
  let at = m.src == null ? null : clipTimeOf(c, m.src), on = c;
  if (at == null && m.src != null) for (const x of p.clips) { // shot was cut in two: the other piece shows the spot
    if (x === c || x.mediaId !== c.mediaId || x.trackId !== c.trackId) continue; const y = clipTimeOf(x, m.src); if (y != null && Math.abs(x.start + y - m.t) < 0.5) { on = x; at = y; m.clipId = x.id; break; }
  }
  const t = r4(on.start + (at ?? clamp(m.lt || 0, 0, Math.max(0, on.dur - 1 / p.settings.fps)))); if (Math.abs(t - m.t) > 2e-4) m.t = t;
}
postEditHooks.push((p) => { for (const m of p.markers) if (m.feedback) follow(p, m); });

export const remarks = (p = store.p) => p.markers.filter((m) => m.feedback).sort((a, b) => a.t - b.t);
const byId = (id) => store.p.markers.find((m) => m.id === id);
function shotOfRemark(m) { const v = pictureTrack(), cs = v ? store.clipsOn(v.id) : []; let i = m.clipId ? cs.findIndex((c) => c.id === m.clipId) : -1; const gone = !!m.clipId && i < 0 && !store.clip(m.clipId); if (i < 0 && !gone) i = cs.findIndex((c) => m.t >= c.start - 1e-3 && m.t < clipEnd(c) - 1e-3); return { cs, i, c: cs[i] || null, gone }; }
export function add(t, text, extra = {}) {
  const m = { id: uid('fb'), t: frame(Math.max(0, t)), name: text || '', color: COLOR, feedback: true, said: new Date().toISOString(), ...extra };
  store.edit('Feedback', (p) => { attach(p, m); p.markers.push(m); }); return m;
}
const change = (id, data, label = 'Feedback') => store.edit(label, (p) => { const m = p.markers.find((x) => x.id === id); if (m) Object.assign(m, data); });
const drop = (id) => store.edit(L('Feedback löschen', 'Delete feedback'), (p) => { p.markers = p.markers.filter((x) => x.id !== id); });
function moveTo(m, dir) { const { cs, i } = shotOfRemark(m), c = cs[i + dir]; if (!c) return; change(m.id, { t: frame(c.start + c.dur / 2), clipId: null }, L('Feedback verschieben', 'Move feedback')); engine.seek(byId(m.id).t); }

// The text arrives later: it goes into the marker without an undo step of its own, and again after undo/redo.
const late = new Map();
function fill() { let hit = false; for (const m of store.p.markers) { const d = m.wait && late.get(m.id); if (d) { Object.assign(m, d); delete m.wait; hit = true; } } if (hit) { store.dirty = true; bus.emit('changed', 'live'); } return hit; }
bus.on('changed', (why) => { if (why !== 'live') { fill(); paint(); badge(); } });
bus.on('project:loaded', () => setTimeout(() => { for (const m of store.p.markers) if (m.feedback && m.wait && !late.has(m.id) && !queue.some((q) => q.id === m.id) && rec?.id !== m.id) { if (m.file && fs.existsSync(m.file)) enqueue(m.id, m.file, 1); else late.set(m.id, {}); } fill(); paint(); badge(); }, 1500));

// ------------------------------------------------------------------ holding the key
let mic = null, micOff = 0, rec = null;
async function openMic() { clearTimeout(micOff); if (!mic?.active) mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } }); return mic; } // raw: the echo filter needs seconds to settle and swallows words meanwhile
function restMic() { clearTimeout(micOff); micOff = setTimeout(() => { if (rec) return; mic?.getTracks().forEach((t) => t.stop()); mic = null; }, WARM * 1000); } // stays ready for the next remark, else the first word is lost
const stage = () => document.fullscreenElement || document.body;

export async function talk(ev) {
  if (ev?.repeat) return null;
  if (rec) { if (!rec.code) finish(); return null; } // started without a key (menu, API): the second call stops
  if (!store.p.clips.length || $('#home') || $('.fb-write')) return null;
  const code = ev?.type === 'keydown' ? ev.code : null, playing = engine.playing;
  const me = (rec = { code, playing, at: Math.max(0, store.time - (playing ? (settings.feedbackLead ?? 0.35) * Math.max(0, engine.rate || 1) : 0)), t0: performance.now(), chunks: [], peak: 0, id: null, over: false });
  me.bar = el('i'); me.say = el('span', {}, L('Moment…', 'Wait…')); me.badge = el('div', { class: 'fb-badge' }, el('b', {}, stamp(me.at)), me.say, el('div', { class: 'fb-level' }, me.bar)); stage().appendChild(me.badge); engine.duck(true);
  if (code) me.hold = setTimeout(() => place(me), TAP); else place(me);
  me.limit = setTimeout(() => { if (rec === me) finish(); }, MAX * 1000);
  try {
    const s = await openMic(); if (me.over) { restMic(); return me.id; }
    me.mr = new MediaRecorder(s, { mimeType: 'audio/webm;codecs=opus', audioBitsPerSecond: 96000 });
    me.mr.ondataavailable = (e) => e.data.size && me.chunks?.push(e.data); me.mr.onstop = () => save(me); me.mr.start(); me.badge.classList.add('on'); me.say.textContent = L('Ich höre zu', 'Listening');
    const ac = engine.audioCtx(), src = ac.createMediaStreamSource(s), an = ac.createAnalyser(); an.fftSize = 1024; src.connect(an); const buf = new Float32Array(1024);
    me.meter = setInterval(() => { an.getFloatTimeDomainData(buf); let p = 0; for (const v of buf) p = Math.max(p, Math.abs(v)); me.peak = Math.max(me.peak, p); me.bar.style.width = Math.min(100, Math.round(Math.sqrt(p) * 120)) + '%'; }, 40); me.unhook = () => { clearInterval(me.meter); src.disconnect(); };
  } catch (e) { me.err = e; me.say.textContent = L('Kein Mikrofon: loslassen und schreiben', 'No microphone: let go and type'); }
  return me.id;
}
function place(me) { if (me.id || me.over) return; me.id = add(me.at, '', { wait: true }).id; if (settings.feedbackPause && me.playing) { engine.pause(); me.paused = true; } }
function finish() {
  const me = rec; if (!me) return; rec = null; me.over = true; clearTimeout(me.hold); clearTimeout(me.limit); const running = me.mr?.state === 'recording';
  setTimeout(() => { me.badge.remove(); engine.duck(false); me.unhook?.(); if (running && me.mr.state === 'recording') me.mr.stop(); restMic(); }, running && me.id ? 220 : 0); // the last syllable still belongs to it
  if (me.paused) engine.play();
  if (!me.id) { me.chunks = null; write(me.at); return; } // short tap: write instead
  if (!running) { if (me.err) toast(L('Kein Mikrofon-Zugriff: ', 'No microphone access: ') + me.err.message, 'err'); late.set(me.id, {}); fill(); write(me.at, me.id); } // no microphone (yet)
}
async function save(me) {
  if (!me.chunks) return;
  try {
    const dir = path.join(paths.velox, 'Aufnahmen', 'Feedback'); fs.mkdirSync(dir, { recursive: true }); const file = path.join(dir, `Feedback_${new Date().toISOString().replace(/[:.]/g, '-')}.webm`);
    fs.writeFileSync(file, Buffer.from(await new Blob(me.chunks).arrayBuffer())); const m = byId(me.id); if (m) { m.file = file; store.dirty = true; } enqueue(me.id, file, me.peak);
  } catch (e) { console.error(e); late.set(me.id, {}); fill(); toast(e.message, 'err'); }
}
window.addEventListener('keyup', (e) => { if (rec?.code && e.code === rec.code) { e.preventDefault(); finish(); } }, true);
window.addEventListener('blur', () => { if (rec?.code) finish(); });

function write(t, id) { // one line to type, over the picture
  $('.fb-write')?.remove(); const again = engine.playing; engine.pause(); engine.seek(frame(t));
  const inp = el('input', { type: 'text', placeholder: L('Was passt hier nicht? Enter speichert, Esc bricht ab', 'What is wrong here? Enter saves, Esc cancels') }), box = el('div', { class: 'fb-write' }, el('b', {}, stamp(t)), inp); let done = false;
  const end = (keep) => { if (done) return; done = true; const v = inp.value.trim(); box.remove(); if (keep && v) { if (id) change(id, { name: v }); else add(t, v); } else if (id && byId(id) && !byId(id).name && !byId(id).file) drop(id); if (again) engine.play(); };
  inp.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter') end(true); if (e.key === 'Escape') { e.preventDefault(); end(false); } }); inp.addEventListener('blur', () => end(true)); stage().appendChild(box); setTimeout(() => inp.focus(), 0);
}

// ------------------------------------------------------------------ speech → text, one after the other, never while the edit is playing
const queue = []; let working = false, asked = false;
function enqueue(id, file, peak) { queue.push({ id, file, peak }); work(); }
const NOTHING = /^(amen|vielen dank( fürs (zuschauen|zuhören))?|danke( fürs zuschauen| schön)?|untertitel.*|copyright.*|www\..*|bis zum nächsten mal|tschüss|you|thank you( for watching)?|thanks for watching|\[.*\]|\(.*\)|♪.*|musik)?[\s.!…]*$/i; // what Whisper makes up out of silence
export const tidy = (s) => { const t = s.replace(/\s+/g, ' ').replace(/\b(VIP|Vip|Wip|WIP|Whip|Wiep|Wieb|Wipe)(s?)\b/g, 'Wipp$2').replace(/\b(Fly|Flei|Flein)[ -]?[Ii]n(s?)\b/g, 'Fly-in$2').trim(); return NOTHING.test(t) ? '' : t; }; // words of the trade it does not know
async function work() {
  if (working) return; working = true;
  try {
    while (queue.length) {
      for (let i = 0; (rec || engine.playing) && i < 160; i++) await sleep(250); // up to 40 s
      if (!whisperModel()) { if (asked) break; asked = true; if (!(await ensureWhisperModel())) break; }
      const j = queue.shift(); let text = '', err = null;
      try { if (j.peak >= KEEP) text = tidy((await transcribe(j.file, 0, MAX + 5, settings.lang === 'en' ? 'en' : 'de', null, null, 'highpass=f=90,dynaudnorm=f=200:g=9:p=0.9,')).map((s) => s.text).join(' ')); } catch (e) { err = e; console.error(e); }
      late.set(j.id, text ? { name: text } : {}); if (!byId(j.id)) continue; fill(); const m = byId(j.id); if (!m) continue;
      if (text) toast(`🎙 ${stamp(m.t)}  ${text}`, 'ok', 5000); else toast(`🎙 ${stamp(m.t)}  ` + (err ? err.message : j.peak < KEEP ? L('Nichts gehört. Mikrofon in Windows als Standard eingestellt?', 'Heard nothing. Is the microphone the default one in Windows?') : L('Nicht verstanden, bitte im Feedback nachtragen', 'Not understood, please add the text in the list')), 'err', 6000);
      paint();
    }
  } finally { working = false; paint(); }
}

// ------------------------------------------------------------------ the list
let side = null, show = 'open', edit = null; const audio = new Audio();
export function openFeedback() { if (side) { side.close(); return remarks().filter((m) => !m.done).length; } side = sidePanel('fb-panel', () => { side = null; audio.pause(); }); paint(); return remarks().filter((m) => !m.done).length; }
export function badge() { const b = $('#btn-feedback-top'); if (!b) return; const n = remarks().filter((m) => !m.done).length; b.classList.toggle('has', n > 0); b.querySelector('i').textContent = n || ''; }
function go(m) { store.select(m.clipId && store.clip(m.clipId) ? [m.clipId] : []); engine.pause(); engine.seek(m.t); import('./timeline.js').then((x) => x.showTime?.(m.t)); }
function paint() {
  if (!side) return; const root = side.root, all = remarks(), open = all.filter((m) => !m.done), key = keyOf('feedbackTalk') || '–', keep = root.querySelector('.ec-list')?.scrollTop || 0; if (edit && document.activeElement === edit) return;
  root.innerHTML = ''; const list = all.filter((m) => show === 'all' || !!m.done === (show === 'done'));
  root.append(el('div', { class: 'ec-head' }, el('b', {}, 'Feedback'), el('span', { class: 'ec-sum' }, L(`${open.length} offen`, `${open.length} open`)), el('button', { class: 'icon-btn', title: L('Schließen', 'Close'), onclick: () => side.close() }, '✕')));
  const hold = el('button', { class: 'btn small primary', title: L('Knopf halten oder Taste halten', 'Hold this button or the key') }, '🎙 ' + L('Halten und reden', 'Hold and talk')); hold.addEventListener('pointerdown', (e) => { if (e.button) return; e.preventDefault(); hold.setPointerCapture(e.pointerId); talk(); hold.addEventListener('pointerup', () => { if (rec && !rec.code) finish(); }, { once: true }); });
  root.append(el('div', { class: 'ec-bar' }, hold, el('button', { class: 'btn small', onclick: () => write(store.time) }, '✎ ' + L('Schreiben', 'Type'))));
  if (all.length) root.append(el('div', { class: 'ec-chips' }, ...[['open', L('Offen', 'Open'), open.length], ['done', L('Erledigt', 'Done'), all.length - open.length], ['all', L('Alle', 'All'), all.length]].map(([k, n, c]) => el('button', { class: 'ec-chip' + (show === k ? ' on' : ''), onclick: () => { show = k; paint(); } }, `${n} ${c}`))));
  if (queue.length && !working && !whisperModel()) root.append(el('div', { class: 'ec-row', style: { margin: '9px 12px 0' } }, el('span', { style: { flex: 1 } }, L('Sprachmodell fehlt, Text kommt danach', 'Speech model missing, text follows')), el('button', { class: 'btn small', onclick: () => { asked = false; work(); } }, L('Laden', 'Get it'))));
  const box = el('div', { class: 'ec-list' });
  if (!list.length) box.append(el('div', { class: 'ec-clean' }, el('b', {}, show === 'done' ? L('Noch nichts erledigt', 'Nothing done yet') : L('Kein offenes Feedback', 'No open feedback')), el('div', { class: 'muted', style: { textAlign: 'center', lineHeight: '1.6' } }, L(`Edit abspielen, Taste ${key} halten und reden.`, `Play the edit, hold ${key} and talk.`), el('br'), L(`Kurz antippen: schreiben statt reden.`, 'Tap it: type instead.'))));
  for (const m of list) {
    const { i, c, gone } = shotOfRemark(m), md = c && store.media(c.mediaId), pic = el('div', { class: 'fb-pic' }); if (md?.type === 'video' && !md.offline) shotStill(md, m.src != null && c.id === m.clipId ? m.src : sourceTime(c, clamp(m.t - c.start, 0, c.dur))).then((f) => { if (f) pic.style.backgroundImage = `url("${fileUrl(f)}")`; }, () => {});
    const text = el('div', { class: 'fb-text' + (m.name ? '' : ' muted'), title: L('Doppelklick: ändern', 'Double click: change') }, m.wait ? (rec?.id === m.id ? L('hört zu…', 'listening…') : L('wird geschrieben…', 'writing…')) : m.name || L('(nicht verstanden)', '(not understood)'));
    const alter = (e) => { e.stopPropagation(); const inp = (edit = el('textarea', { rows: 2, class: 'fb-edit' })); inp.value = m.name || ''; text.replaceWith(inp); inp.focus(); let over = false; const end = (ok) => { if (over) return; over = true; edit = null; const v = inp.value.trim(); if (ok && v !== (m.name || '')) change(m.id, { name: v, wait: undefined }); paint(); }; inp.addEventListener('keydown', (k) => { k.stopPropagation(); if (k.key === 'Enter' && !k.shiftKey) { k.preventDefault(); end(true); } if (k.key === 'Escape') end(false); }); inp.addEventListener('click', (k) => k.stopPropagation()); inp.addEventListener('blur', () => end(true)); };
    text.addEventListener('dblclick', alter); const b = (label, title, fn, off) => el('button', { class: 'fb-b', title, disabled: off || null, onclick: (e) => { e.stopPropagation(); fn(e); } }, label);
    box.append(el('div', { class: 'ec-item fb-item' + (m.done ? ' done' : ''), 'data-id': m.id, onclick: () => { box.querySelectorAll('.ec-item.on').forEach((x) => x.classList.remove('on')); go(m); box.querySelector(`[data-id="${m.id}"]`)?.classList.add('on'); } },
      pic, el('div', { class: 'ec-x' }, el('div', { class: 'fb-top' }, el('span', { class: 'ec-t' }, stamp(m.t)), el('small', {}, gone ? L('Shot gelöscht', 'Shot deleted') : c ? `Shot ${i + 1} · ${c.name || ''}` : '')), text, m.note ? el('small', { class: 'fb-note' }, '↳ ' + m.note) : null,
        el('div', { class: 'fb-tools' }, b('‹', L('Meint den Shot davor', 'Means the shot before'), () => moveTo(m, -1), i <= 0), b('›', L('Meint den Shot danach', 'Means the shot after'), () => moveTo(m, 1)), m.file ? b('▶', L('Aufnahme anhören', 'Play the recording'), () => { engine.pause(); audio.src = fileUrl(m.file); audio.play().catch((e) => toast(e.message, 'err')); }) : null, b('✎', L('Text ändern', 'Change the text'), alter), b('✕', L('Löschen', 'Delete'), () => drop(m.id)))),
      el('button', { class: 'fb-check' + (m.done ? ' on' : ''), title: m.done ? L('Wieder offen', 'Open again') : L('Erledigt', 'Done'), onclick: (e) => { e.stopPropagation(); change(m.id, { done: !m.done || undefined }, L('Feedback erledigt', 'Feedback done')); } }, '✓')));
  }
  const lead = el('select', { onchange: (e) => setSetting('feedbackLead', +e.target.value) }, ...[0, 0.2, 0.35, 0.5, 0.8].map((v) => el('option', { value: v, selected: Math.abs((settings.feedbackLead ?? 0.35) - v) < 1e-3 || null }, L(v.toFixed(2).replace('.', ',') + ' s', v.toFixed(2) + ' s'))));
  root.append(box, el('div', { class: 'ec-foot muted' }, el('label', { class: 'row', style: { gap: '6px' } }, el('input', { type: 'checkbox', checked: settings.feedbackPause || null, onchange: (e) => setSetting('feedbackPause', e.target.checked) }), L('Beim Reden anhalten', 'Pause while talking')), el('label', { class: 'row', style: { gap: '6px' }, title: L('Der Marker sitzt so viel vor dem Tastendruck, weil man erst sieht und dann drückt', 'The marker sits this long before the key press: you see first, then press') }, L('Reaktionszeit abziehen', 'Subtract reaction time'), lead),
    all.some((m) => m.done) ? el('button', { class: 'btn small', onclick: () => run('feedbackClear', { done: true }) }, L('Erledigte entfernen', 'Remove done ones')) : null));
  box.scrollTop = keep;
}

// ------------------------------------------------------------------ API
const sh = (c, i) => (c ? { nr: i + 1, clipId: c.id, clip: c.name, file: store.media(c.mediaId)?.path || null, from: r4(c.start), to: r4(clipEnd(c)), sourceFrom: c.type === 'video' ? r4(Math.min(sourceTime(c, 0), sourceTime(c, c.dur))) : null, sourceTo: c.type === 'video' ? r4(Math.max(sourceTime(c, 0), sourceTime(c, c.dur))) : null } : null);
export function listRemarks({ all = false } = {}) {
  return remarks().filter((m) => all || !m.done).map((m) => { const { cs, i, c, gone } = shotOfRemark(m); return { id: m.id, t: r4(m.t), at: stamp(m.t), text: m.name || '', status: m.done ? 'done' : m.wait ? 'text follows' : m.name ? 'open' : 'not understood', said: m.said, shot: sh(c, i), before: sh(cs[i - 1], i - 1), after: i >= 0 ? sh(cs[i + 1], i + 1) : null, ...(gone ? { shotDeleted: true } : {}), sourceTime: m.src ?? null, recording: m.file || null, note: m.note || '' }; });
}
stateParts.feedback = () => listRemarks();
registerCommands([
  { id: 'feedbackTalk', name: { de: 'Feedback: Taste halten und reden (antippen = schreiben)', en: 'Feedback: hold and talk (tap = type)' }, cat: 'tools', key: 'F', run: () => talk(window.event) },
  { id: 'openFeedback', name: { de: 'Feedback-Liste', en: 'Feedback list' }, cat: 'tools', key: 'Alt+F', run: () => openFeedback() },
  { id: 'feedbackList', name: { de: 'Feedback lesen (API)', en: 'Read feedback (API)' }, cat: 'tools', hidden: true, args: '{ all?: true }   (open remarks with their shot; all = also the ones done)', run: (a) => listRemarks(a) },
  { id: 'feedbackAdd', name: { de: 'Feedback eintragen (API)', en: 'Add feedback (API)' }, cat: 'tools', hidden: true, args: '{ text, t? }', run: ({ text, t } = {}) => { if (!text) throw new Error('text fehlt'); return add(t ?? store.time, String(text)).id; } },
  { id: 'feedbackDone', name: { de: 'Feedback abhaken (API)', en: 'Tick off feedback (API)' }, cat: 'tools', hidden: true, args: '{ id | ids, note?: "what was changed", open?: true }', run: ({ id, ids, note, open } = {}) => { const set = new Set([].concat(ids || id || [])); let n = 0; store.edit(L('Feedback erledigt', 'Feedback done'), (p) => { for (const m of p.markers) if (m.feedback && set.has(m.id)) { if (open) delete m.done; else m.done = true; if (note) m.note = String(note); n++; } }); return { changed: n, open: remarks().filter((m) => !m.done).length }; } },
  { id: 'feedbackClear', name: { de: 'Feedback entfernen', en: 'Remove feedback' }, cat: 'tools', args: '{ done?: true }   (done = only the ones ticked off)', run: async ({ done, ask = false } = {}) => { const n = remarks().filter((m) => !done || m.done).length; if (!n) return 0; if (ask && !(await confirmBox(L(`${n} Einträge entfernen?`, `Remove ${n} entries?`)))) return 0; store.edit(L('Feedback entfernen', 'Remove feedback'), (p) => { p.markers = p.markers.filter((m) => !m.feedback || (done && !m.done)); }); return n; } },
]);
