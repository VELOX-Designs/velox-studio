// Image assets of the "Selbst gemacht" tools (cutouts, clean plates). Kept as PNG files, decoded once, uploaded per
// compositor. Preview: async load + redraw when ready. Export: preloadCutImages(P) is awaited before every frame batch.
import { bus } from '../core/util.js';
const cache = new Map(); // file -> { img, ready, p }

function load(file) {
  let e = cache.get(file);
  if (!e) {
    const img = new Image(); img.decoding = 'async';
    e = { img, ready: false };
    e.p = new Promise((res) => { img.onload = () => { e.ready = true; res(img); bus.emit('time'); }; img.onerror = () => { console.warn('cut image missing', file); res(null); }; });
    img.src = 'file:///' + file.replace(/\\/g, '/') + '?v=' + (cutVersion.get(file) || 0);
    cache.set(file, e);
  }
  return e;
}
const cutVersion = new Map();
export function invalidateCutImage(file) { cutVersion.set(file, (cutVersion.get(file) || 0) + 1); cache.delete(file); }
export function cutImage(file) { if (!file) return null; const e = load(file); return e.ready ? e.img : null; }
// texture for the compositor (null while decoding)
export function cutTexture(comp, file) {
  const img = cutImage(file); if (!img) return null;
  return comp.sourceTexture('cut_' + file + '#' + (cutVersion.get(file) || 0), img, img.naturalWidth, img.naturalHeight, file + (cutVersion.get(file) || 0));
}
// every asset file referenced by the project (transition params .cut/.plate, effect data .cut)
export function cutFiles(P) {
  const out = new Set();
  for (const tr of P.transitions || []) for (const k of ['cut', 'plate']) if (tr.params?.[k]) out.add(tr.params[k]);
  for (const c of P.clips || []) for (const fx of c.effects || []) if (fx.data?.cut) out.add(fx.data.cut);
  for (const s of P.sequences || []) if (s && s !== P && s.clips) for (const f of cutFiles(s)) out.add(f);
  return [...out];
}
export async function preloadCutImages(P) { await Promise.all(cutFiles(P).map((f) => load(f).p)); }
