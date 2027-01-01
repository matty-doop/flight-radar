// The map itself: base map, place names and the button that hides the side panel.
import { S, persist } from './settings.js';

export const map = L.map('map', { zoomControl: true }).setView([47.6199, -117.5338], 8);
// Base map. "Normal" is OpenStreetMap (darkened), whose place names are baked into the
// pictures. "Faint" and "Off" use Esri's dark gray map, which keeps the names on a
// separate layer that can be dimmed or left out.
export const OSM_ATTR = '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';
export const AC_ATTR = ' | aircraft: adsb.fi, adsb.lol';
export const ESRI = 'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/';
export const baseMaps = {
  osm: L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 18, className: 'tiles', attribution: OSM_ATTR + AC_ATTR }),
  dark: L.tileLayer(ESRI + 'World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}', {
    maxZoom: 18, maxNativeZoom: 16,
    attribution: 'Tiles &copy; <a href="https://www.esri.com">Esri</a> &mdash; Esri, HERE, Garmin, ' + OSM_ATTR + AC_ATTR }),
};
export const labelLayer = L.tileLayer(ESRI + 'World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}', {
  maxZoom: 18, maxNativeZoom: 16, opacity: .45 });
export function setLabels(v) {
  S.labels = v; persist();
  const base = v === 'normal' ? baseMaps.osm : baseMaps.dark;
  for (const l of Object.values(baseMaps)) if (l !== base && map.hasLayer(l)) map.removeLayer(l);
  if (!map.hasLayer(base)) base.addTo(map);
  if (v === 'faint') labelLayer.addTo(map); else labelLayer.remove();
}
setLabels(['normal', 'faint', 'off'].includes(S.labels) ? S.labels : 'normal');

// button on the map that hides or shows the side panel
export const SideToggle = L.Control.extend({
  options: { position: 'topleft' },
  onAdd() {
    const b = L.DomUtil.create('a', 'leaflet-bar sidebtn');
    b.href = '#'; b.setAttribute('role', 'button');
    L.DomEvent.disableClickPropagation(b);
    L.DomEvent.on(b, 'click', e => { L.DomEvent.preventDefault(e); setSide(!S.sideHidden); });
    this._b = b;
    return b;
  },
});
export const sideToggle = new SideToggle();
map.addControl(sideToggle);
sideToggle.getContainer().parentNode.prepend(sideToggle.getContainer()); // above the zoom buttons
export function setSide(hidden) {
  S.sideHidden = hidden; persist();
  document.body.classList.toggle('noside', hidden);
  const b = sideToggle._b;
  b.textContent = hidden ? '☰' : '«';
  b.title = hidden ? 'Show panel' : 'Hide panel';
  b.setAttribute('aria-label', b.title);
  map.invalidateSize();
}
setSide(!!S.sideHidden);
