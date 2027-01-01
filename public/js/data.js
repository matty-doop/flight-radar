// Loading live positions and routes from the local server.
import { $ } from './dom.js';
import { S } from './settings.js';
import { st, watchMode, routes, routePending, secondAsked, trails } from './state.js';
import { map } from './map.js';
import { distNm } from './geo.js';
import { AIRLINER, csOf, onGround } from './aircraft.js';
import { render } from './draw.js';
import { routeFits } from './traffic.js';
import { pathKeeper } from './paths.js';

function queryCentre() {
  if (st.apt) return { lat: st.apt.lat, lon: st.apt.lon };
  const c = map.getCenter();
  return { lat: c.lat, lon: c.lng };
}

let polling = false, groundCache = null, round = 0;
const keeper = pathKeeper();

// Call when the airport, mode or range changes: drops any update still loading for the old
// choice, so it can't be shown against the new one, and loads the new one straight away.
export function refresh() { round++; polling = false; poll(); }

export async function poll() {
  if (polling || document.hidden) return;
  polling = true;
  const mine = ++round, stale = () => mine !== round;
  try {
    let aircraft, watchInfo = null, nearbyCount = 0, followedCount = 0; // shown only once complete
    const watching = watchMode(), c = queryCentre();
    const res = await fetch(watching ? keeper.url(st.apt.icao)
      : `/api/aircraft?lat=${c.lat.toFixed(4)}&lon=${c.lon.toFixed(4)}&dist=${S.range}`);
    const j = await res.json();
    if (stale()) return;
    if (!res.ok) throw new Error(j.error || res.status);
    if (watching) {
      if (j.error && !j.flights.length) throw new Error(j.error);
      keeper.fill(st.apt.icao, j);
      watchInfo = { tracked: j.tracked, history: j.history };
      aircraft = j.flights.map(f => Object.assign(f.ac, { _w: f }));
      j.source = j.source || 'adsb.fi';
      // Add airline planes on the ground at the airport that are not (yet) on a followed flight:
      // parked at the gate with no flight number set, or still showing the one they arrived on.
      if (!S.hideGround) {
        const icao = st.apt.icao;
        // refreshed every poll (5 s) so taxiing planes are shown moving along the taxiways
        if (!groundCache || groundCache.icao !== icao || Date.now() - groundCache.t > 4e3) {
          const g = await fetch(`/api/aircraft?lat=${st.apt.lat.toFixed(4)}&lon=${st.apt.lon.toFixed(4)}&dist=3`).then(r => r.ok ? r.json() : null).catch(() => null);
          if (stale()) return;
          groundCache = g ? { icao, t: Date.now(), g } : groundCache;
        }
        const g = groundCache && groundCache.icao === icao ? groundCache.g : null;
        if (g) {
          const hexes = new Set(aircraft.map(a => a.hex));
          for (const a of g.ac) {
            a._rx = groundCache.t;
            if (a.lat != null && onGround(a) && AIRLINER.test(a.t || '') && !hexes.has(a.hex) &&
                (a.seen_pos ?? 0) < 120 && distNm(a.lat, a.lon, st.apt.lat, st.apt.lon) < 2.5) aircraft.push(a);
          }
        }
      }
    } else {
      const rx = Date.now();
      aircraft = j.ac.filter(a => a.lat != null && (a.seen_pos ?? 0) < 60);
      for (const a of aircraft) a._rx = rx;
      nearbyCount = aircraft.length;
      // With an airport chosen, add its followed airline flights too, however far away they
      // are. Where a plane is in both lists, the followed copy wins (it has takeoff and ETA).
      if (st.apt) {
        const icao = st.apt.icao;
        const w = await fetch(keeper.url(icao)).then(r => r.ok ? r.json() : null).catch(() => null);
        if (stale()) return;
        if (w) keeper.fill(icao, w);
        if (w && w.flights.length) {
          const followed = w.flights.map(f => Object.assign(f.ac, { _w: f }));
          const hexes = new Set(followed.map(a => a.hex));
          aircraft = followed.concat(aircraft.filter(a => !hexes.has(a.hex)));
          followedCount = followed.length;
        }
      }
    }
    Object.assign(st, { aircraft, watchInfo, nearbyCount, followedCount });
    for (const ac of aircraft) {
      let t = trails.get(ac.hex);
      if (!t) trails.set(ac.hex, t = []);
      const last = t[t.length - 1];
      if (!last || last[0] !== ac.lat || last[1] !== ac.lon) { t.push([ac.lat, ac.lon]); if (t.length > 400) t.shift(); }
    }
    // say so when the sources are slow and the positions on screen are getting old
    const age = watching && j.flights.length ? Math.round((j.now - Math.max(...j.flights.map(f => f.t))) / 1000) : 0;
    const old = age >= 15;
    $('status').textContent = old ? `${j.source} · positions ${age} s old` : `${j.source} · ${new Date().toLocaleTimeString()}`;
    $('status').className = old ? 'err' : '';
    $('status').title = old && j.error ? j.error : 'Data status';
    render();
    if (st.needFit && st.aircraft.length) {
      st.needFit = false;
      map.fitBounds(L.latLngBounds(st.aircraft.flatMap(a => a._w ? [[a.lat, a.lon], [a._w.orig.lat, a._w.orig.lon], [a._w.dest.lat, a._w.dest.lon]] : [[a.lat, a.lon]])
        .concat([[st.apt.lat, st.apt.lon]])).pad(0.15), { maxZoom: 9, animate: false });
    }
    if (!watching) fetchRoutes();
  } catch (e) {
    if (stale()) return;
    $('status').textContent = 'data error: ' + e.message;
    $('status').className = 'err';
  } finally { if (!stale()) polling = false; }
}

async function fetchRoutes() {
  const want = [];
  for (const ac of st.aircraft) {
    const cs = csOf(ac);
    // airline-style callsigns only; tail numbers have no published route
    if (/^[A-Z]{3}\d[A-Z0-9]{0,4}$/.test(cs) && !routes.has(cs) && !routePending.has(cs)) want.push(cs);
    if (want.length >= 50) break;
  }
  await Promise.all([askRoutes(want, false), fetchSecondRoutes()]);
}

// Where the published route is missing or doesn't fit the plane, ask the second source, and use
// its answer only if that one does fit.
// Private-jet operators are left out: their callsigns mean a different trip every time.
const ON_DEMAND = /^(EJA|EJM|LXJ|XOJ|VJA|VJT|JRE|JTL|NJE|WUP)/;
async function fetchSecondRoutes() {
  const planes = new Map();
  for (const ac of st.aircraft) {
    const cs = csOf(ac);
    if (ac._w || ON_DEMAND.test(cs) || !routes.has(cs) || secondAsked.has(cs) || routePending.has(cs) || onGround(ac) || ac.track == null) continue;
    const r = routes.get(cs);
    if (!r || !routeFits(ac, r)) planes.set(cs, ac);
    if (planes.size >= 15) break;
  }
  await askRoutes([...planes.keys()], true, (cs, r) => r && routeFits(planes.get(cs), r));
}

async function askRoutes(want, second, ok = () => true) {
  if (!want.length) return;
  want.forEach(c => routePending.add(c));
  try {
    const j = await (await fetch(`/api/routes?cs=${want.join(',')}${second ? '&second=1' : ''}`)).json();
    for (const cs of want) if (cs in j) {
      if (second) secondAsked.add(cs);
      if (ok(cs, j[cs])) routes.set(cs, j[cs]);
    }
    render();
  } catch {} finally { want.forEach(c => routePending.delete(c)); }
}
