// Entry point: choosing an airport and connecting the controls. The rest is in js/.
import { $ } from './js/dom.js';
import { S, persist, POLL_MS } from './js/settings.js';
import { st, watchMode, tags, wasGroundAtApt } from './js/state.js';
import { map, setLabels } from './js/map.js';
import './js/radar.js';
import { render, renderSummary, drawAirport, ringBounds } from './js/draw.js';
import { poll, refresh } from './js/data.js';

let lookup = 0;
async function setAirport(code, fit) {
  const mine = ++lookup;
  code = (code || '').trim().toUpperCase();
  tags.clear(); wasGroundAtApt.clear();
  if (!code) {
    st.apt = null; S.airport = ''; $('aptName').textContent = 'No airport — showing traffic around the map centre';
  } else {
    try {
      const res = await fetch('/api/airport/' + encodeURIComponent(code));
      const found = res.ok ? await res.json() : null;
      if (mine !== lookup) return; // another airport was chosen meanwhile
      if (res.status === 404) throw new Error(`Couldn't find airport "${code}" — try the 4-letter ICAO code`);
      if (!res.ok) throw new Error('Airport lookup failed — check your connection and press Go again');
      st.apt = found;
      S.airport = st.apt.icao;
      $('aptName').textContent = `${st.apt.name}${st.apt.iata ? ` (${st.apt.iata})` : ''} — ${st.apt.location || ''}`;
    } catch (e) {
      if (mine !== lookup) return;
      $('aptName').textContent = e.message;
      return;
    }
  }
  $('airport').value = S.airport;
  persist(); drawAirport(); syncMode();
  st.needFit = watchMode();
  if (st.apt && fit) map.fitBounds(ringBounds(), { animate: !st.needFit });
  st.aircraft = []; st.watchInfo = null; render(); refresh();
}

function syncMode() {
  for (const b of $('mode').children) {
    b.classList.toggle('on', b.dataset.mode === (st.apt ? S.mode : 'all'));
    b.disabled = !st.apt && b.dataset.mode !== 'all';
  }
  $('airlines').disabled = !st.apt || S.mode === 'all';
  $('range').disabled = watchMode();
}

// ---------- wiring ----------
$('range').value = S.range; $('search').value = S.search; $('hideGround').checked = S.hideGround; $('selPaths').checked = S.selPaths; $('labels').value = S.labels;
$('altMin').value = S.altMin; $('altMax').value = S.altMax;
$('go').onclick = () => setAirport($('airport').value, true);
$('airport').onkeydown = e => { if (e.key === 'Enter') setAirport($('airport').value, true); };
const switchSource = () => { const was = !!st.watchInfo; persist(); syncMode(); if (was !== watchMode()) { st.aircraft = []; st.watchInfo = null; st.needFit = watchMode(); refresh(); } render(); };
$('mode').onclick = e => { const m = e.target.dataset.mode; if (m) { S.mode = m; switchSource(); } };
$('airlines').checked = S.airlines;
$('airlines').onchange = e => { S.airlines = e.target.checked; switchSource(); };
$('search').oninput = e => { S.search = e.target.value.trim(); persist(); render(); };
$('hideGround').onchange = e => { S.hideGround = e.target.checked; persist(); render(); };
$('labels').onchange = e => setLabels(e.target.value);
$('selPaths').onchange = e => { S.selPaths = e.target.checked; persist(); render(); };
$('altMin').oninput = e => { S.altMin = e.target.value; persist(); render(); };
$('altMax').oninput = e => { S.altMax = e.target.value; persist(); render(); };
$('range').onchange = e => { S.range = +e.target.value; persist(); drawAirport(); if (st.apt) map.fitBounds(ringBounds()); refresh(); };
map.on('moveend', () => { if (!st.apt) refresh(); });
document.addEventListener('visibilitychange', () => { if (!document.hidden) poll(); });

// filter panel starts collapsed on phones; the choice is remembered after that
if (S.collapsed == null) S.collapsed = matchMedia('(max-width: 760px)').matches;
function setCollapsed(c) {
  S.collapsed = c; persist();
  $('side').classList.toggle('collapsed', c);
  $('toggleFilters').setAttribute('aria-expanded', String(!c));
  renderSummary();
}
$('toggleFilters').onclick = () => setCollapsed(!S.collapsed);
setCollapsed(S.collapsed);

setAirport(S.airport, true);
setInterval(poll, POLL_MS);

fetch('/api/version').then(r => r.json()).then(j => { $('version').textContent = 'v' + j.version; }, () => {});
