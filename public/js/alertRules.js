// When a flight alert should go off, and what it says. No page needed.
import { fmtTime, fmtDur, code } from './format.js';

export const SOON_MIN = 20;
export const EVENTS = { takeoff: 'Takes off', soon: `${SOON_MIN} min out`, landed: 'Lands' };
const KEEP_MS = 24 * 3600e3; // an alert whose flight never shows up is dropped after a day

// Which alerts still make sense for a flight the server describes as `s`.
export function available(s, now = Date.now()) {
  if (s.phase === 'origin') return ['takeoff', 'soon', 'landed'];
  if (s.phase === 'air') return s.eta - now > SOON_MIN * 60e3 ? ['soon', 'landed'] : ['landed'];
  return [];
}

// alert: {cs, airport, orig, dest, want: [events], made}. s: the flight now, or null if not seen.
// An alert typed in by flight number has airport '' and follows that number wherever it goes.
// Returns {go: [{event, title, body}], want: [events still waiting]}, plus seen: true once the
// flight is on the leg asked for, and route: {orig, dest} if a typed one is on another route.
export function check(alert, s, now = Date.now()) {
  const expired = now - alert.made > KEEP_MS;
  if (!s) return { go: [], want: expired ? [] : alert.want };
  const from = code(alert.orig), to = code(alert.dest), trip = `${from} → ${to}`;
  const sameLeg = s.orig.icao === alert.orig.icao && s.dest.icao === alert.dest.icao;
  const byNumber = !alert.airport;
  if (byNumber) {
    const onRoute = !s.route || s.route.some((c, i) => c === alert.orig.icao && s.route[i + 1] === alert.dest.icao);
    if (!onRoute) return { want: alert.want, route: { orig: s.orig, dest: s.dest }, go: [{ event: 'rerouted',
      title: `${alert.cs} is flying ${code(s.orig)} → ${code(s.dest)} today`, body: `Not ${trip} as listed. Your alert now follows the new route` }] };
  }
  // left on a different route than the one shown when the alert was set
  if (s.elsewhere || (!byNumber && !sameLeg && s.phase === 'air' && s.orig.icao === alert.orig.icao))
    return { want: [], go: [{ event: 'rerouted', title: `${alert.cs} isn't flying ${trip} today`,
      body: `It looks like it's going ${code(s.orig)} → ${code(s.dest)}, so this alert has been removed` }] };
  // already on its next leg, so it must have landed
  // (a typed one may be for a later leg, so that only counts once it has been seen on its own)
  const movedOn = !sameLeg && s.orig.icao === alert.dest.icao && (!byNumber || !!alert.seen);
  if (!sameLeg && !movedOn) return { go: [], want: expired ? [] : alert.want };

  if (movedOn || s.phase === 'arrived') {
    if (!alert.want.includes('landed')) return { go: [], want: [] };
    const at = sameLeg && s.landed ? ` at ${fmtTime(s.landed)}` : '';
    return { want: [], go: [{ event: 'landed',
      title: s.likely ? `${alert.cs} has probably landed at ${to}` : `${alert.cs} has landed at ${to}`,
      body: s.likely ? `${trip} · last seen close to the airport${at}` : `${trip}${at ? ` · landed${at}` : ''}` }] };
  }
  const go = [], eta = s.eta ? `ETA ${fmtTime(s.eta)} (${fmtDur((s.eta - now) / 60e3)})` : '';
  if (s.phase === 'air') {
    if (alert.want.includes('takeoff')) go.push({ event: 'takeoff', title: `${alert.cs} has taken off from ${from}`,
      body: [trip, s.takeoff && `left ${s.takeoffEst ? 'about ' : ''}${fmtTime(s.takeoff)}`, eta].filter(Boolean).join(' · ') });
    if (alert.want.includes('soon') && s.eta && s.eta - now <= SOON_MIN * 60e3)
      go.push({ event: 'soon', title: `${alert.cs} arrives at ${to} in ${fmtDur((s.eta - now) / 60e3)}`, body: `${trip} · ${eta}` });
  }
  const done = go.map(g => g.event);
  return { go, want: alert.want.filter(e => !done.includes(e)), seen: true };
}
