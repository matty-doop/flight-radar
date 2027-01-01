// Which planes are arriving or departing, and which pass the filters.
import { distNm, bearing, angDiff } from './geo.js';
import { csOf, onGround, altOf, vsOf, trackOf } from './aircraft.js';

// False if a plane in mid-flight is nowhere near its published route, or clearly not flying towards
// anywhere on it, which means the route is out of date. Same rules as fitsRoute in server.js.
export function routeFits(ac, r) {
  const p = r.airports || [];
  if (onGround(ac) || ac.track == null || ac.lat == null || p.length < 2 || p.some(a => a.lat == null)) return true;
  const d = a => distNm(ac.lat, ac.lon, a.lat, a.lon);
  return p.slice(1).some((to, i) => {
    const leg = distNm(p[i].lat, p[i].lon, to.lat, to.lon), a = d(p[i]), b = d(to);
    return a + b - leg <= Math.max(150, 0.3 * leg) &&
      (a <= 60 || b <= 60 || leg >= 3000 || angDiff(ac.track, bearing(ac.lat, ac.lon, to.lat, to.lon)) <= 80);
  });
}

// Direction relative to the selected airport.
// Returns {dir:'in'|'out'|'gnd', sure:bool} or null. "sure" = from the published route.
export function classify(ac, { apt, routes, tags, wasGroundAtApt }, now = Date.now()) {
  if (!apt || ac.lat == null) return null;
  const d = distNm(ac.lat, ac.lon, apt.lat, apt.lon);
  ac._d = d;
  if (ac._w) return { dir: ac._w.dir, sure: true };
  const gnd = onGround(ac);
  if (gnd && d < 2.5) { wasGroundAtApt.set(ac.hex, now); return { dir: 'gnd', sure: true }; }

  const r = routes.get(csOf(ac));
  if (r && r.codes && routeFits(ac, r)) {
    const i = r.codes.indexOf(apt.icao);
    if (i >= 0) {
      const isDest = i > 0, isOrig = i < r.codes.length - 1;
      if (isDest && !isOrig) return { dir: 'in', sure: true };
      if (isOrig && !isDest) return { dir: 'out', sure: true };
      return { dir: vsOf(ac) < 0 ? 'in' : 'out', sure: true }; // multi-leg through this airport
    }
  }

  // Heuristic for flights with no published route (GA, charters, etc.)
  if (!gnd && d < 25) {
    const agl = (altOf(ac) ?? 99999) - apt.elev, vs = vsOf(ac), trk = trackOf(ac);
    const toApt = bearing(ac.lat, ac.lon, apt.lat, apt.lon);
    const justLeft = now - (wasGroundAtApt.get(ac.hex) || 0) < 20 * 60e3;
    let dir = null;
    if (justLeft) dir = 'out';
    else if (agl < 1500 + d * 450 && vs < -150 && angDiff(trk, toApt) < 45) dir = 'in';
    else if (d < 12 && agl < 1000 + d * 700 && vs > 250 && angDiff(trk, toApt) > 110) dir = 'out';
    if (dir) tags.set(ac.hex, { dir, t: now });
  }
  const tag = tags.get(ac.hex);
  if (tag && now - tag.t < 30 * 60e3) return { dir: tag.dir, sure: false };
  return null;
}

// Does the plane get through the filters S?
export function passes(ac, S, apt) {
  if (ac.lat == null) return false;
  const c = ac._c;
  if (apt && S.mode !== 'all') {
    if (!c) return false;
    if (S.mode === 'in' && c.dir === 'out') return false;
    if (S.mode === 'out' && c.dir === 'in') return false;
  }
  if (S.hideGround && onGround(ac)) return false;
  const alt = altOf(ac);
  if (S.altMin !== '' && !(alt >= +S.altMin)) return false;
  if (S.altMax !== '' && !(alt <= +S.altMax)) return false;
  if (S.search) {
    const hay = `${csOf(ac)} ${ac.r || ''} ${ac.t || ''} ${ac.desc || ''} ${ac.hex}`.toUpperCase();
    if (!S.search.toUpperCase().split(/\s+/).every(w => hay.includes(w))) return false;
  }
  return true;
}
