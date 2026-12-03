// Online library of free music and sound effects (Openverse: Jamendo, Freesound, ccMixter … – no account needed).
// Search, preview, one click → downloaded into Documents\VELOX Studio\Musik and imported; the licence/credit line
// is stored with the media so "Credits kopieren" can list everything a video uses.
import { store } from '../core/project.js';
import { el } from '../core/util.js';
import { L } from '../core/i18n.js';
import { registerCommands } from '../core/commands.js';
import { importFiles, placeMedia, freeAudioTrack } from '../core/media.js';
import { toast } from '../ui/dialogs.js';
import { veloxDir } from '../ui/home.js';
const fs = require('fs');
const path = require('path');

const API = 'https://api.openverse.org/v1/audio/';
let player = null; let playingId = null;

export async function searchAudio({ q = '', category = 'music', commercial = true, page = 1, minSec = 0, maxSec = 0 } = {}) {
  const u = new URL(API);
  u.searchParams.set('q', q || (category === 'music' ? 'cinematic' : 'whoosh'));
  u.searchParams.set('page_size', '20'); u.searchParams.set('page', String(page));
  u.searchParams.set('source', category === 'sound_effect' ? 'freesound' : 'jamendo,ccmixter'); // Openverse leaves 'category' empty for most tracks
  if (commercial) u.searchParams.set('license_type', 'commercial');
  if (minSec || maxSec) u.searchParams.set('length', maxSec && maxSec <= 30 ? 'shortest' : maxSec <= 120 ? 'short' : 'medium');
  const r = await fetch(u, { headers: { Accept: 'application/json' } });
  if (!r.ok) throw new Error(L('Suche fehlgeschlagen (', 'Search failed (') + r.status + ')');
  const j = await r.json();
  return (j.results || []).filter((x) => x.url).map((x) => ({ id: x.id, title: x.title || 'Audio', creator: x.creator || '', dur: (x.duration || 0) / 1000, url: x.url, filetype: x.filetype || 'mp3', license: `${(x.license || '').toUpperCase()} ${x.license_version || ''}`.trim(), licenseUrl: x.license_url, page: x.foreign_landing_url, source: x.source, credit: x.attribution || `"${x.title}" by ${x.creator} (${x.license} ${x.license_version}) – ${x.foreign_landing_url}` }));
}

export async function addOnlineAudio(item, { place = true } = {}) {
  const dir = veloxDir('Musik');
  const ext = /mp3|mp32/i.test(item.filetype) ? 'mp3' : /ogg/i.test(item.filetype) ? 'ogg' : /flac/i.test(item.filetype) ? 'flac' : /wav/i.test(item.filetype) ? 'wav' : 'mp3';
  const safe = (s) => String(s).replace(/[\\/:*?"<>|]+/g, '').replace(/\s+/g, ' ').trim().slice(0, 60);
  const file = path.join(dir, `${safe(item.title)} - ${safe(item.creator || item.source)}.${ext}`);
  if (!fs.existsSync(file)) { const { fetchTo } = await import('../core/setup.js'); await fetchTo(item.url, file + '.part'); fs.renameSync(file + '.part', file); }
  fs.writeFileSync(file + '.credit.txt', item.credit + '\n' + (item.licenseUrl || '') + '\n');
  const [m] = await importFiles([file]);
  store.edit(L('Musik hinzufügen', 'Add music'), (p) => { const mm = p.media.find((x) => x.id === m.id); if (mm) { mm.credit = item.credit; mm.license = item.license; } if (place) { const tr = freeAudioTrack(p, store.time, store.time + (m.duration || 5)); placeMedia(p, m, store.time, { audioTrackId: tr.id }); } });
  return m.id;
}

export function onlineSection() {
  const st = { q: '', category: 'music', commercial: true, page: 1 };
  const list = el('div', {});
  const q = el('input', { type: 'text', placeholder: L('Online suchen: z. B. epic, phonk, chill, whoosh …', 'Search online: e.g. epic, phonk, chill, whoosh …'), style: { flex: 1 } });
  q.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter') { st.q = q.value; st.page = 1; go(); } });
  const catBtn = (k, n) => { const b = el('span', { class: 'chip' + (st.category === k ? ' on' : ''), onclick: () => { st.category = k; st.page = 1; [...cats.children].forEach((x) => x.classList.remove('on')); b.classList.add('on'); go(); } }, n); return b; };
  const cats = el('div', { class: 'chips', style: { margin: '6px 0' } }, catBtn('music', '🎵 ' + L('Musik', 'Music')), catBtn('sound_effect', '💥 ' + L('Soundeffekte', 'Sound effects')));
  const com = el('label', { class: 'row', style: { gap: '6px', alignItems: 'center', margin: '0 0 6px', fontSize: '12px' } }, (() => { const cb = el('input', { type: 'checkbox', checked: true }); cb.onchange = () => { st.commercial = cb.checked; go(); }; return cb; })(), L('Nur frei nutzbar auch für Monetarisierung (kommerziell)', 'Only free for commercial use too'));
  const row = (it) => {
    const play = el('button', { class: 'icon-btn', title: L('Anhören', 'Preview') }, '▶');
    play.onclick = () => { player ||= new Audio(); if (playingId === it.id && !player.paused) { player.pause(); play.textContent = '▶'; return; } player.src = it.url; player.volume = 0.8; player.play().catch(() => toast(L('Vorschau nicht möglich', 'Preview not possible'), 'err')); playingId = it.id; document.querySelectorAll('.ol-play').forEach((b) => (b.textContent = '▶')); play.textContent = '⏸'; };
    play.classList.add('ol-play');
    const add = el('button', { class: 'btn small primary' }, '+');
    add.onclick = async () => { add.disabled = true; add.textContent = '…'; try { await addOnlineAudio(it); toast(L('Hinzugefügt: ', 'Added: ') + it.title + ' · ' + it.license, 'ok', 5000); add.textContent = '✓'; } catch (e) { toast(e.message, 'err'); add.textContent = '+'; add.disabled = false; } };
    const mm = Math.floor(it.dur / 60), ss = String(Math.round(it.dur % 60)).padStart(2, '0');
    return el('div', { class: 'row', style: { gap: '6px', alignItems: 'center', margin: '0 0 4px', padding: '4px 6px', background: 'var(--bg0)', borderRadius: '6px' } }, play,
      el('div', { style: { flex: 1, minWidth: 0 } }, el('div', { style: { whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', fontSize: '12px' } }, it.title), el('div', { class: 'muted', style: { fontSize: '10.5px', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' } }, `${it.creator} · ${mm}:${ss} · ${it.license} · ${it.source}`)), add);
  };
  let seq = 0;
  const go = async () => {
    const my = ++seq; list.innerHTML = ''; list.appendChild(el('div', { class: 'muted' }, L('Suche…', 'Searching…')));
    try {
      const items = await searchAudio(st); if (my !== seq) return; list.innerHTML = '';
      if (!items.length) list.appendChild(el('div', { class: 'muted' }, (st.commercial ? L('Nichts frei nutzbares gefunden – Haken „kommerziell“ weg für mehr Treffer, oder anderes Stichwort (englisch)', 'Nothing free for commercial use – untick the filter or try another keyword') : L('Nichts gefunden – anderes Stichwort probieren (englisch klappt am besten)', 'Nothing found – try another keyword'))));
      items.forEach((it) => list.appendChild(row(it)));
      if (items.length >= 20) list.appendChild(el('button', { class: 'btn small', onclick: () => { st.page++; go(); } }, L('Weitere Ergebnisse', 'More results')));
    } catch (e) { if (my === seq) { list.innerHTML = ''; list.appendChild(el('div', { class: 'muted' }, e.message + L(' – Internet?', ' – internet?'))); } }
  };
  const sec = el('div', { class: 'lib-section' },
    el('h4', {}, '🌐 ' + L('Musik & Sounds online (lizenzfrei)', 'Music & sounds online (royalty-free)')),
    el('div', { class: 'row', style: { gap: '6px', margin: 0 } }, q, el('button', { class: 'btn small', onclick: () => { st.q = q.value; st.page = 1; go(); } }, '🔍')),
    cats, com, list,
    el('div', { class: 'muted', style: { fontSize: '10.5px', marginTop: '4px' } }, L('Quelle: Openverse (Jamendo, Freesound, ccMixter …). Die Lizenz (meist CC BY) verlangt eine Nennung – „Credits kopieren“ im Audio-Menü erstellt sie für die Videobeschreibung.', 'Source: Openverse. Most licences (CC BY) need a credit – "Copy credits" in the Audio menu builds it.')));
  return { el: sec, search: go };
}

registerCommands([
  { id: 'searchOnlineAudio', name: { de: 'Online-Musik suchen (API)', en: 'Search online music (API)' }, cat: 'audio', hidden: true, args: '{ q, category?: "music"|"sound_effect", commercial? }', run: (a = {}) => searchAudio(a) },
  { id: 'addOnlineAudio', name: { de: 'Online-Musik hinzufügen (API)', en: 'Add online music (API)' }, cat: 'audio', hidden: true, args: '{ item (from searchOnlineAudio), place? }', run: ({ item, place = true } = {}) => addOnlineAudio(item, { place }) },
  { id: 'copyCredits', name: { de: 'Credits kopieren (für die Videobeschreibung)', en: 'Copy credits (for the video description)' }, cat: 'audio', run: () => {
    const used = new Set(store.p.clips.map((c) => c.mediaId)); const lines = store.p.media.filter((m) => used.has(m.id) && m.credit).map((m) => '♪ ' + m.credit);
    if (!lines.length) { toast(L('Keine Online-Musik im Projekt verwendet', 'No online music used in this project')); return ''; }
    const txt = lines.join('\n'); navigator.clipboard.writeText(txt).catch(() => {}); toast(L(`${lines.length} Credits kopiert – in die Videobeschreibung einfügen`, `${lines.length} credits copied`), 'ok', 6000); return txt;
  } },
]);
