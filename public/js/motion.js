// Smooth movement between updates.
import { rad } from './geo.js';
import { onGround, trackOf } from './aircraft.js';

// Between real position reports each plane is moved along its last known track and speed
// (following its turn, if it was turning). When a new report arrives the plane eases onto
// it over a moment instead of jumping.
export const EASE_MS = 1500, MAX_GUESS_S = 45;
export function fixTime(ac, now = Date.now()) {
  const at = ac._w ? ac._w.t : ac._rx || now;
  return at - (ac.seen_pos ?? 0) * 1000;
}
export function setFix(m, ac, now = Date.now()) {
  const f = m._drFix;
  if (f && f.lat === ac.lat && f.lon === ac.lon) return; // nothing new
  const before = f ? placeOf(m, now) : null;
  m._drFix = { lat: ac.lat, lon: ac.lon, t: fixTime(ac, now), gs: ac.gs || 0, trk: trackOf(ac), gnd: onGround(ac),
             rate: Math.max(-3, Math.min(3, ac.track_rate || 0)) };
  m._drEase = null;
  if (before) {
    const p = guess(m._drFix, now);
    const dlat = before[0] - p[0], dlon = before[1] - p[1];
    if (Math.abs(dlat) < 0.5 && Math.abs(dlon) < 0.5) m._drEase = { dlat, dlon, t: now }; // big gaps just jump
  }
}
export function guess(f, now) {
  // taxiing planes turn and slow down often, so they are carried forward for only a few
  // seconds and at a bit under their last speed, to avoid overshooting
  let dt = Math.min(f.gnd ? 5 : MAX_GUESS_S, Math.max(0, (now - f.t) / 1000));
  if (f.gs < (f.gnd ? 3 : 30) || !dt) return [f.lat, f.lon]; // parked or barely moving: leave it where it is
  const gs = f.gnd ? f.gs * 0.7 : f.gs;
  let lat = f.lat, lon = f.lon, trk = f.trk;
  const step = 1, turnFor = 20; // follow a turn for at most 20 s
  for (let s = 0; s < dt; s += step) {
    const h = Math.min(step, dt - s), nm = gs * h / 3600, k = rad(trk);
    lat += nm / 60 * Math.cos(k);
    lon += nm / 60 * Math.sin(k) / Math.cos(rad(lat));
    if (s < turnFor) trk += f.rate * h;
  }
  return [lat, lon];
}
export function placeOf(m, now) {
  const p = guess(m._drFix, now), o = m._drEase;
  if (!o) return p;
  const k = 1 - (now - o.t) / EASE_MS;
  if (k <= 0) { m._drEase = null; return p; }
  return [p[0] + o.dlat * k, p[1] + o.dlon * k];
}
