// Drawing: markers, flight paths, the flight list and the details box.
import { $, el } from './dom.js';
import { S, COLORS } from './settings.js';
import { st, watchMode, routes, tags, wasGroundAtApt, trails } from './state.js';
import { map } from './map.js';
import { gcLine } from './geo.js';
import { csOf, onGround, vsOf, trackOf, kindOf } from './aircraft.js';
import { classify, passes, routeFits } from './traffic.js';
import { setFix, placeOf } from './motion.js';
import { planeIcon } from './icons.js';
import { alertRow, findFlight } from './alerts.js';
import { fmtAlt, timing, routeText } from './format.js';

const trailLine = L.polyline([], { color: COLORS.sel, weight: 2, opacity: .8 }).addTo(map);
const pathLayer = L.layerGroup().addTo(map);
let aptMarker = null, rangeRing = null;
export const ringBounds = () => rangeRing.getBounds();

const markers = new Map();      // hex -> L.marker

// For followed airline flights: solid line = path actually flown, dotted = projected
// direct route still to fly.
function drawPaths(shown) {
  pathLayer.clearLayers();
  const ends = new Map();
  for (const ac of shown) {
    const w = ac._w;
    if (!w || (S.selPaths && ac.hex !== st.selected)) continue;
    const sel = ac.hex === st.selected, color = sel ? COLORS.sel : COLORS[w.dir] || COLORS.other;
    const here = [ac.lat, ac.lon];
    const trail = (w.trail || []).concat([here]);
    const dash = { color, weight: 2, opacity: sel ? .7 : .55, dashArray: '1 7', lineCap: 'round', interactive: false };
    pathLayer.addLayer(L.polyline(trail, { color, weight: sel ? 3 : 1.5, opacity: sel ? 1 : .75, interactive: false }));
    if (w.phase !== 'arrived') pathLayer.addLayer(L.polyline(gcLine(here, [w.dest.lat, w.dest.lon]), dash));
    for (const a of [w.orig, w.dest]) if (!st.apt || a.icao !== st.apt.icao) ends.set(a.icao, a);
  }
  for (const a of ends.values()) {
    pathLayer.addLayer(L.circleMarker([a.lat, a.lon], { radius: 4, color: '#cfd8e3', weight: 1.5, fillOpacity: .3, interactive: false })
      .bindTooltip(a.iata || a.icao, { permanent: true, direction: 'top', offset: [0, -4], className: 'cslabel' }));
  }
}

// glide the markers between updates
setInterval(() => {
  if (document.hidden) return;
  const now = Date.now();
  for (const m of markers.values()) if (m._drFix) m.setLatLng(placeOf(m, now));
}, 200);

function colorFor(ac) {
  if (ac.hex === st.selected) return COLORS.sel;
  const c = ac._c;
  if (c) return c.dir === 'in' ? COLORS.in : c.dir === 'out' ? COLORS.out : COLORS.gnd;
  return onGround(ac) ? COLORS.gnd : COLORS.other;
}

const MODE_LABEL = { all: 'All traffic', both: 'In + Out', in: 'Inbound', out: 'Outbound' };
export function renderSummary() {
  const collapsed = $('side').classList.contains('collapsed');
  const parts = [st.apt ? st.apt.icao : 'No airport', MODE_LABEL[st.apt ? S.mode : 'all']];
  if (watchMode()) parts.push('airlines');
  if (S.search) parts.push(`"${S.search}"`);
  if (S.hideGround) parts.push('no ground');
  if (S.selPaths) parts.push('one path');
  if (S.altMin !== '' || S.altMax !== '') parts.push('altitude');
  $('filterSummary').textContent = collapsed ? parts.join(' · ') : 'Hide filters';
}

export function render() {
  renderSummary();
  for (const ac of st.aircraft) ac._c = classify(ac, { apt: st.apt, routes, tags, wasGroundAtApt });
  const shown = st.aircraft.filter(ac => passes(ac, S, st.apt));
  const labels = shown.length <= 40;

  // markers
  const live = new Set();
  for (const ac of shown) {
    live.add(ac.hex);
    const kind = kindOf(ac);
    const key = `${colorFor(ac)}|${Math.round(trackOf(ac) / 5) * 5}|${ac.hex === st.selected}|${kind}`;
    let m = markers.get(ac.hex);
    if (!m) {
      m = L.marker([ac.lat, ac.lon], { icon: planeIcon(colorFor(ac), trackOf(ac), false, kind), keyboard: false }).addTo(map);
      setFix(m, ac); m.setLatLng(placeOf(m, Date.now()));
      m.on('click', () => select(ac.hex));
      m._key = key;
      markers.set(ac.hex, m);
    } else {
      setFix(m, ac); m.setLatLng(placeOf(m, Date.now()));
      if (m._key !== key) { m.setIcon(planeIcon(colorFor(ac), Math.round(trackOf(ac) / 5) * 5, ac.hex === st.selected, kind)); m._key = key; }
    }
    const label = csOf(ac) || ac.r || ac.hex;
    const dir = ac._c ? ac._c.dir : '';
    if (m._label !== label || m._perm !== labels || m._dir !== dir) {
      m.unbindTooltip();
      m.bindTooltip(label, { permanent: labels, direction: 'right', offset: [10, 0], className: `cslabel ${dir}` });
      m._label = label; m._perm = labels; m._dir = dir;
    }
    m.setZIndexOffset(ac.hex === st.selected ? 1000 : 0);
  }
  for (const [hex, m] of markers) if (!live.has(hex)) { m.remove(); markers.delete(hex); }

  // trail
  trailLine.setLatLngs(st.selected && live.has(st.selected) && !st.aircraft.find(a => a.hex === st.selected)?._w ? trails.get(st.selected) || [] : []);
  drawPaths(shown);

  // list
  shown.sort((a, b) => st.apt ? a._d - b._d : csOf(a).localeCompare(csOf(b)));
  const list = $('list');
  list.replaceChildren(...shown.slice(0, 250).map(ac => {
    const li = el('li', ac.hex === st.selected ? 'sel' : '');
    li.append(el('span', 'cs', csOf(ac) || ac.r || ac.hex.toUpperCase()));
    const c = ac._c;
    if (c) li.append(el('span', `badge ${c.dir}${c.sure ? '' : ' guess'}`,
      c.dir === 'gnd' ? 'on field' : (c.dir === 'in' ? 'inbound' : 'outbound') + (c.sure ? '' : ' ?')));
    else li.append(el('span'));
    const sub = el('div', 'sub');
    sub.append(el('span', '', [ac.t, ac.r, routeText(ac, routes)].filter(Boolean).join(' · ') || '—'));
    sub.append(el('span', '', `${fmtAlt(ac)}${st.apt ? ` · ${ac._d.toFixed(0)} nm` : ''}`));
    li.append(sub);
    if (ac._w) li.append(el('div', 'sub when', timing(ac)));
    li.onclick = () => select(ac.hex, true);
    return li;
  }));

  const n = { in: 0, out: 0, gnd: 0 };
  for (const ac of st.aircraft) if (ac._c) n[ac._c.dir]++;
  $('count').textContent = st.watchInfo
    ? `${shown.length} live now · following ${st.watchInfo.tracked} airline flight numbers for ${st.apt.icao}, anywhere${st.watchInfo.history === "unavailable" ? " · earlier flight paths unavailable" : ""}`
    : `${shown.length} shown of ${st.nearbyCount} within ${S.range} nm` +
      (st.followedCount ? ` + ${st.followedCount} followed airline flight${st.followedCount > 1 ? 's' : ''}` : '') +
      (st.apt ? ` · ${st.apt.icao}: ${n.in} in, ${n.out} out, ${n.gnd} on field` : '');
  if (rangeRing) rangeRing.setStyle({ opacity: st.watchInfo ? 0 : .35 });
  if (st.watchInfo && !st.aircraft.length) list.append(el('li', 'muted', st.watchInfo.tracked
    ? "None of this airport's airline flights are on the move right now."
    : 'No airline routes are published for this airport. Untick "Airline flights only" to see nearby traffic.'));
  renderDetail();
}

function renderDetail() {
  const box = $('detail');
  const ac = st.aircraft.find(a => a.hex === st.selected);
  if (!ac) { box.hidden = true; return; }
  box.hidden = false;
  const h = el('h2', '', csOf(ac) || ac.r || ac.hex.toUpperCase());
  const x = el('button', '', '×'); x.title = 'Deselect'; x.onclick = () => select(null);
  h.append(x);
  const r = ac._w ? { airports: [ac._w.orig, ac._w.dest], second: ac._w.second } : routes.get(csOf(ac));
  const routeLine = el('div', 'muted', r && r.airports.length
    ? r.airports.map(a => `${a.location || a.name} (${a.iata || a.icao})`).join(' → ')
    : 'No published route for this callsign');
  if (r && r.second) routeLine.append(el('div', '', 'Route from adsbdb; the main list had none or an old one'));
  if (r && !ac._w && !routeFits(ac, r)) routeLine.textContent = `Published route (${r.airports.map(a => a.iata || a.icao).join(' → ')}) is out of date: it's flying somewhere else`;
  if (ac._w) routeLine.append(el('div', 'when', timing(ac)));
  const dl = el('dl');
  const rows = [
    ['Type', ac.t || '—'], ['Reg', ac.r || '—'],
    ['Altitude', fmtAlt(ac)], ['Speed', ac.gs != null ? `${Math.round(ac.gs)} kt` : '—'],
    ['V/S', `${vsOf(ac) > 0 ? '+' : ''}${vsOf(ac)} fpm`], ['Track', `${Math.round(trackOf(ac))}°`],
    ['Squawk', ac.squawk || '—'], ['Hex', ac.hex.toUpperCase()],
  ];
  if (ac._w) rows.push(['To go', `${Math.round(ac._w.remaining)} nm`], ['Trip', `${Math.round(ac._w.legDist)} nm`]);
  for (const [k, v] of rows) dl.append(el('dt', '', k), el('dd', '', v));
  box.replaceChildren(h, routeLine, dl);
  const alertMe = ac._w && st.apt && alertRow(ac._w, st.apt.icao);
  if (alertMe) routeLine.after(alertMe);
  else if (!ac._w && /^[A-Z]{3}\d/.test(csOf(ac)) && !onGround(ac)) { // airline flight seen nearby, not one being followed
    const b = el('button', 'setalert', '🔔 Set an alert'); b.onclick = () => findFlight(csOf(ac));
    routeLine.after(b);
  }
  if (ac.desc || ac.ownOp) box.append(el('div', 'muted', [ac.desc, ac.ownOp].filter(Boolean).join(' · ')));
}

export function select(hex, pan) {
  st.selected = hex === st.selected ? null : hex;
  const ac = st.aircraft.find(a => a.hex === st.selected);
  if (ac && pan) map.panTo([ac.lat, ac.lon]);
  render();
}

export function drawAirport() {
  aptMarker?.remove(); rangeRing?.remove(); aptMarker = rangeRing = null;
  if (!st.apt) return;
  aptMarker = L.marker([st.apt.lat, st.apt.lon], {
    icon: L.divIcon({ className: '', html: '<div class="aptmark"></div>', iconSize: [14, 14], iconAnchor: [7, 7] }),
    interactive: false, zIndexOffset: -500,
  }).addTo(map);
  rangeRing = L.circle([st.apt.lat, st.apt.lon], { radius: S.range * 1852, color: '#ffe14d', weight: 1, opacity: .35, fill: false, interactive: false, dashArray: '4 6' }).addTo(map);
}
