// Turning values into the text shown in the list and details.
import { routeFits } from './traffic.js';
import { csOf, onGround, altOf } from './aircraft.js';

export const fmtTime = t => new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
export const fmtDur = m => m >= 60 ? `${Math.floor(m / 60)}h ${String(Math.round(m % 60)).padStart(2, '0')}m` : `${Math.max(0, Math.round(m))} min`;
export const code = a => a.iata || a.icao;
// Where the flight is in its trip: waiting at origin, en route (takeoff + ETA), or landed.
export function timing(ac, now = Date.now()) {
  const w = ac._w;
  if (!w) return '';
  if (w.phase === 'origin') return `${ac.gs > 4 ? "Taxiing" : "On the ground"} at ${code(w.orig)} · flight time about ${fmtDur(w.estMin)}`;
  if (w.phase === 'arrived') return `Landed at ${code(w.dest)}${w.landed ? ' ' + fmtTime(w.landed) : ''}`;
  const left = w.takeoff ? `Left ${code(w.orig)} ${w.takeoffEst ? '~' : ''}${fmtTime(w.takeoff)} · ` : '';
  if (w.off) return `${left}heading away from ${code(w.dest)}: diverting, or on a different route today`;
  return `${left}ETA ${code(w.dest)} ${fmtTime(w.eta)} (${fmtDur((w.eta - now) / 60e3)})`;
}

export function routeText(ac, routes) {
  if (ac._w) return `${code(ac._w.orig)} → ${code(ac._w.dest)}`;
  const r = routes.get(csOf(ac));
  if (!r || !routeFits(ac, r)) return '';
  return r.airports.length ? r.airports.map(a => a.iata || a.icao).join(' → ') : r.codes.join(' → ');
}
export const fmtAlt = ac => onGround(ac) ? 'ground' : altOf(ac) != null ? `${altOf(ac).toLocaleString()} ft` : '—';
