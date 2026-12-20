// Favourites (star) for effects and transitions + "Selbst gemacht" (custom) presets. Everything lives in the settings
// (like the folder favourites), so it survives restarts, updates and is the same in every project.
import { store } from '../core/project.js';
import { el, uid, bus, deepClone } from '../core/util.js';
import { L, N } from '../core/i18n.js';
import { settings, setSetting } from '../core/settings.js';
import { registerCommands, run } from '../core/commands.js';
import { toast, promptBox, confirmBox } from './dialogs.js';
import { EFFECTS, defaultParams } from '../render/effects.js';
import { TRANSITIONS } from '../render/transitions.js';

const KEY = { fx: 'fxFavorites', tr: 'trFavorites' };
export const favList = (kind) => (settings[KEY[kind]] || []).filter((id) => (kind === 'fx' ? EFFECTS[id] || customById(id) : TRANSITIONS[id] || customById(id)));
export const isFav = (kind, id) => (settings[KEY[kind]] || []).includes(id);
export function toggleFav(kind, id, on = !isFav(kind, id)) {
  const l = (settings[KEY[kind]] || []).filter((x) => x !== id); if (on) l.push(id);
  setSetting(KEY[kind], l); bus.emit('favs', kind); return on;
}
export function moveFav(kind, id, beforeId) {
  const l = (settings[KEY[kind]] || []).filter((x) => x !== id); const i = beforeId ? l.indexOf(beforeId) : -1;
  if (i < 0) l.push(id); else l.splice(i, 0, id); setSetting(KEY[kind], l); bus.emit('favs', kind);
}
export const favMenuItems = (kind, id) => [isFav(kind, id) ? { label: '☆ ' + L('Aus Favoriten entfernen', 'Remove from favourites'), action: () => toggleFav(kind, id, false) } : { label: '★ ' + L('Zu Favoriten', 'Add to favourites'), action: () => toggleFav(kind, id, true) }];

// star button in the corner of a library tile
export function starOn(tile, kind, id) {
  const s = el('button', { class: 'fav-star' + (isFav(kind, id) ? ' on' : ''), title: L('Favorit', 'Favourite') }, isFav(kind, id) ? '★' : '☆');
  s.addEventListener('mousedown', (e) => e.stopPropagation());
  s.addEventListener('click', (e) => { e.stopPropagation(); const on = toggleFav(kind, id); s.textContent = on ? '★' : '☆'; s.classList.toggle('on', on); });
  tile.style.position = 'relative'; tile.appendChild(s); return s;
}

// ------------------------------------------------------------------ custom presets ("Selbst gemacht")
export const customPresets = (kind) => (settings.customPresets || []).filter((p) => !kind || p.kind === kind);
export function customById(id) { return (settings.customPresets || []).find((p) => p.id === id); }
function savePresets(l) { setSetting('customPresets', l); bus.emit('favs', 'custom'); }
export async function saveFxPreset(clip, fxIds = null) {
  const list = (clip?.effects || []).filter((f) => !f.fromFilter && (!fxIds || fxIds.includes(f.id)));
  if (!list.length) throw new Error(L('Keine Effekte auf diesem Clip', 'No effects on this clip'));
  const name = await promptBox(L('Name für dein Preset', 'Name for your preset'), list.length === 1 ? N(EFFECTS[list[0].type]?.name) + ' ' + L('(eigen)', '(custom)') : (clip.name || 'Stack'));
  if (!name) return null;
  const p = { id: uid('cp'), kind: 'fx', name, effects: list.map((f) => ({ type: f.type, params: deepClone(f.params), data: f.data ? deepClone(f.data) : undefined })) };
  savePresets([...(settings.customPresets || []), p]); toast(L('Gespeichert unter „Selbst gemacht“', 'Saved under "Custom"'), 'ok'); return p;
}
export async function saveTrPreset(tr) {
  if (!tr) throw new Error(L('Übergang auswählen', 'Select a transition'));
  const name = await promptBox(L('Name für dein Übergangs-Preset', 'Name for your transition preset'), N(TRANSITIONS[tr.type]?.name) + ' ' + L('(eigen)', '(custom)'));
  if (!name) return null;
  const p = { id: uid('cp'), kind: 'tr', name, type: tr.type, params: deepClone(tr.params || {}), dur: tr.dur, ...(tr.post != null ? { post: tr.post } : {}) };
  savePresets([...(settings.customPresets || []), p]); toast(L('Gespeichert unter „Selbst gemacht“', 'Saved under "Custom"'), 'ok'); return p;
}
export function applyCustom(p, { clipIds, a, b, edge } = {}) {
  if (p.kind === 'fx') {
    const ids = clipIds || store.selectedClips().map((c) => c.id); if (!ids.length) throw new Error(L('Clip auswählen', 'Select a clip'));
    store.edit(L('Preset: ', 'Preset: ') + p.name, () => { for (const id of ids) { const c = store.clip(id); if (!c) continue; for (const f of p.effects) c.effects.push({ id: uid('fx'), type: f.type, enabled: true, params: { ...defaultParams(f.type), ...deepClone(f.params) }, ...(f.data ? { data: deepClone(f.data) } : {}) }); } });
    return;
  }
  if (edge) { run('setClipTransition', { edge, type: p.type, dur: p.dur, clipIds }); store.edit('Preset', () => { for (const id of clipIds || store.selectedClips().map((c) => c.id)) { const c = store.clip(id); for (const k of edge === 'both' ? ['tIn', 'tOut'] : [edge === 'in' ? 'tIn' : 'tOut']) if (c?.[k]) c[k].params = { ...c[k].params, ...deepClone(p.params) }; } }); return; }
  run('addTransition', { type: p.type, a, b, dur: TRANSITIONS[p.type]?.wipp ? undefined : p.dur, preview: true });
  store.edit(L('Preset: ', 'Preset: ') + p.name, () => { const tr = store.p.transitions.find((t) => t.id === store.selTransition); if (tr) { tr.params = { ...tr.params, ...deepClone(p.params) }; if (TRANSITIONS[p.type]?.wipp && p.dur) { tr.dur = p.dur; if (TRANSITIONS[p.type].wipp === 2) tr.post = p.post ?? p.dur; } } });
}
export function customMenuItems(p) {
  return [{ label: L('Umbenennen', 'Rename'), action: async () => { const n = await promptBox('Name', p.name); if (n) { savePresets((settings.customPresets || []).map((x) => (x.id === p.id ? { ...x, name: n } : x))); } } },
    { label: L('Löschen', 'Delete'), action: async () => { if (await confirmBox(L(`Preset „${p.name}“ löschen?`, `Delete preset "${p.name}"?`))) { savePresets((settings.customPresets || []).filter((x) => x.id !== p.id)); toggleFav(p.kind === 'fx' ? 'fx' : 'tr', p.id, false); } } }];
}

registerCommands([
  { id: 'toggleFavorite', name: { de: 'Favorit an/aus (API)', en: 'Toggle favourite (API)' }, cat: 'fx', hidden: true, args: '{ kind: "fx"|"tr", id, on? }', run: ({ kind, id, on }) => toggleFav(kind, id, on) },
  { id: 'saveFxPreset', name: { de: 'Effekte als eigenes Preset speichern…', en: 'Save effects as custom preset…' }, cat: 'fx', run: async ({ clipId } = {}) => saveFxPreset(store.clip(clipId) || store.primaryClip()) },
  { id: 'saveTrPreset', name: { de: 'Übergang als eigenes Preset speichern…', en: 'Save transition as custom preset…' }, cat: 'fx', run: async () => saveTrPreset(store.p.transitions.find((t) => t.id === store.selTransition)) },
  { id: 'applyCustomPreset', name: { de: 'Eigenes Preset anwenden (API)', en: 'Apply custom preset (API)' }, cat: 'fx', hidden: true, args: '{ id, clipIds?, a?, b?, edge? }', run: ({ id, ...o }) => { const p = customById(id); if (!p) throw new Error('Preset nicht gefunden'); return applyCustom(p, o); } },
  { id: 'listFavorites', name: { de: 'Favoriten (API)', en: 'Favourites (API)' }, cat: 'fx', hidden: true, run: () => ({ fx: favList('fx'), tr: favList('tr'), custom: settings.customPresets || [] }) },
]);
