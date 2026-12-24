// App paths, persistent user settings, user presets.
const { ipcRenderer } = require('electron');
const fs = require('fs');
const path = require('path');
import { bus, deepClone } from './util.js';

export const paths = {};
export async function initPaths() {
  Object.assign(paths, await ipcRenderer.invoke('app:paths'));
  for (const sub of ['', 'autosave', 'cache', 'plugins', 'presets', 'library', 'models', 'projects']) {
    fs.mkdirSync(path.join(paths.userData, sub), { recursive: true });
  }
  // Documents can be blocked (Windows "controlled folder access", OneDrive offline …) → fall back to other places
  const SUBS = ['', 'Projekte', 'Exporte', 'Aufnahmen', 'KI-Ergebnisse', 'Vorlagen', 'Standbilder', 'Sicherungen', 'Fotos'];
  for (const base of [paths.documents, paths.videos, paths.home, paths.userData].filter(Boolean)) {
    try { const v = path.join(base, 'VELOX Studio'); for (const sub of SUBS) fs.mkdirSync(path.join(v, sub), { recursive: true }); fs.writeFileSync(path.join(v, '.write-test'), '1'); fs.unlinkSync(path.join(v, '.write-test')); paths.velox = v; break; }
    catch (e) { console.warn('VELOX folder not writable:', base, e.message); }
  }
  if (!paths.velox) paths.velox = path.join(paths.userData, 'VELOX Studio');
  paths.projects = path.join(paths.velox, 'Projekte');
}

const DEFAULTS = {
  lang: 'de',
  mode: 'pro', // simple | pro | expert
  workspace: 'edit',
  autosaveSec: 60,
  previewQuality: 'auto', // full | half | quarter | auto
  autoProxy: true,
  proxyHeight: 720,
  proxyAboveHeight: 1440,
  snapping: true,
  magnet: true,
  rippleDefault: false,
  defaultStillDur: 5,
  defaultTransitionDur: 0.5,
  previewTransitions: true,
  songFollow: true,
  wippVersion: 2, // Wipp-Ruck for new cuts: 1 = wipp (first frames of B), 2 = wipp2 (A dips 5.3 %, B 2.26 %, mirrored)
  showWaveforms: true,
  showFilmstrip: true,
  recent: [],
  shortcuts: {},
  layout: {},
  hwAccel: 'auto',
  exportDir: '',
  whisperModel: '',
  songFolder: '', // for "Song tauschen"
  clipFolders: [], // where moved clips were found or tidied to, newest first (core/findmedia.js)
  archiveFolder: '', // target of "Edit fertig"
  clipWatch: true, // new exports of the Rockstar Editor come in by themselves (core/clipwatch.js)
  clipWatchVoice: true, // the result is spoken while another program is in front
  watchFolders: [], // empty = the known export folders
  feedbackLead: 0.35, // s, the remark sits this long before the key press
  feedbackPause: false,
  libraryFolders: [],
  accent: '#1ec8d4',
};

// written beside the target and renamed: a crash or a full disk never leaves half a file behind
export function writeFileSafe(f, data) {
  const tmp = f + '.tmp'; fs.writeFileSync(tmp, data);
  try { fs.renameSync(tmp, f); } catch { fs.writeFileSync(f, data); try { fs.unlinkSync(tmp); } catch {} } // target locked for a moment (virus scanner …)
}
// JSON with a last good copy (.bak). A damaged file is kept as .defekt instead of being overwritten without a word.
function readJsonSafe(f) {
  const read = (x) => { const j = JSON.parse(fs.readFileSync(x, 'utf8').replace(/^\uFEFF/, '')); if (!j || typeof j !== 'object') throw new Error('leer'); return j; };
  try { const j = read(f); try { fs.copyFileSync(f, f + '.bak'); } catch {} return j; } catch (e) {
    if (fs.existsSync(f)) { console.warn('damaged file:', f, e.message); try { fs.copyFileSync(f, f + '.defekt'); } catch {} }
    try { return read(f + '.bak'); } catch { return null; }
  }
}

export const settings = deepClone(DEFAULTS);
let file = '';
export function loadSettings() {
  file = path.join(paths.userData, 'settings.json');
  Object.assign(settings, readJsonSafe(file) || {});
  if (!settings.exportDir || settings.exportDir === paths.desktop) settings.exportDir = path.join(paths.velox, 'Exporte');
}
let saveT = null;
function flushSettings() { if (!saveT) return; clearTimeout(saveT); saveT = null; try { writeFileSafe(file, JSON.stringify(settings, null, 2)); } catch (e) { console.error(e); } }
export function saveSettings() { clearTimeout(saveT); saveT = setTimeout(flushSettings, 200); }
window.addEventListener('beforeunload', flushSettings); // changes made right before closing
export function setSetting(k, v) { settings[k] = v; saveSettings(); bus.emit('settings', k, v); }

export function addRecent(p) {
  settings.recent = [p, ...settings.recent.filter((x) => x !== p)].slice(0, 12);
  saveSettings();
}

// ------------------------------------------------------------------ user presets
// kinds: effects, color, text, transition, velocity, template
let presetsFile = '';
export let userPresets = { effects: [], color: [], text: [], transition: [], velocity: [], template: [] };
export function loadPresets() {
  presetsFile = path.join(paths.userData, 'presets', 'user-presets.json');
  Object.assign(userPresets, readJsonSafe(presetsFile) || {});
}
export function savePreset(kind, preset) {
  (userPresets[kind] ||= []).push(preset);
  writeFileSafe(presetsFile, JSON.stringify(userPresets, null, 2));
  bus.emit('presets');
}
export function deletePreset(kind, id) {
  userPresets[kind] = (userPresets[kind] || []).filter((p) => p.id !== id);
  writeFileSafe(presetsFile, JSON.stringify(userPresets, null, 2));
  bus.emit('presets');
}
