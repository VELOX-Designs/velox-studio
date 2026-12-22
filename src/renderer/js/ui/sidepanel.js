// One place for the lists beside the preview (Edit-Check, feedback): lies over the inspector, or floats when that is too narrow.
// Opening one closes the other.
import { el, $ } from '../core/util.js';

let cur = null;
export function sidePanel(cls, onClose) {
  cur?.close();
  const root = el('div', { class: 'ec-panel ' + (cls || '') }), side = $('#panel-right'), free = side && side.offsetWidth > 200;
  if (!free) root.classList.add('ec-float');
  (free ? side : document.body).appendChild(root);
  const me = { root, close() { if (cur !== me) return; cur = null; root.remove(); onClose?.(); } };
  return (cur = me);
}
