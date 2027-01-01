// Flight alerts: the flight number box, the tick boxes in the details box, the list of waiting alerts, and the
// notifications. Checked on their own timer, so they keep working when the window is
// minimised or another airport is on screen - but only while the app or page is open.
import { $, el } from './dom.js';
import { code, fmtTime } from './format.js';
import { EVENTS, available, check } from './alertRules.js';

const KEY = 'fr-alerts', CHECK_MS = 15e3;
const load = () => { try { const a = JSON.parse(localStorage.getItem(KEY)); return Array.isArray(a) ? a : []; } catch { return []; } };
let alerts = load();
function save() {
  alerts = alerts.filter(a => a.want.length);
  try { localStorage.setItem(KEY, JSON.stringify(alerts)); } catch {}
  renderAlerts(); renderFound();
}
const sameFlight = (a, w) => a.cs === w.cs && a.orig.icao === w.orig.icao && a.dest.icao === w.dest.icao;

function setWanted(w, airport, event, on) {
  let a = alerts.find(x => sameFlight(x, w));
  if (!a) {
    const brief = p => ({ icao: p.icao, iata: p.iata });
    alerts.push(a = { cs: w.cs, airport, orig: brief(w.orig), dest: brief(w.dest), want: [], made: Date.now() });
  }
  a.want = Object.keys(EVENTS).filter(e => e === event ? on : a.want.includes(e));
  save();
}

// The "Alert me" row for a followed flight, or null when nothing is left to wait for.
export function alertRow(w, airport) {
  const can = available(w);
  if (!can.length) return null;
  const row = el('div', 'alertrow'); const a = alerts.find(x => sameFlight(x, w));
  row.append(el('span', 'muted', 'Alert me:'));
  for (const e of can) {
    const label = el('label', 'chk'), box = el('input');
    box.type = 'checkbox'; box.checked = !!a && a.want.includes(e);
    box.onchange = () => { if (box.checked) askPermission(); setWanted(w, airport, e, box.checked); };
    label.append(box, EVENTS[e]);
    row.append(label);
  }
  return row;
}

function askPermission() {
  try { if (window.Notification && Notification.permission === 'default') Notification.requestPermission().then(renderAlerts, () => {}); } catch {}
}

export function renderAlerts() {
  const box = $('alerts');
  box.hidden = !alerts.length;
  if (!alerts.length) return;
  box.replaceChildren(...alerts.map(a => {
    const row = el('div', 'alert');
    const text = el('span', '', `🔔 ${a.cs} ${code(a.orig)} → ${code(a.dest)}: ${a.want.map(e => EVENTS[e].toLowerCase()).join(', ')}`);
    if (a.stray) text.append(el('div', 'muted', "Flying now, but not on this route, so it can't be timed"));
    row.append(text);
    const x = el('button', '', '×'); x.title = `Remove the alert for ${a.cs}`; x.setAttribute('aria-label', x.title);
    x.onclick = () => { a.want = []; save(); };
    row.append(x);
    return row;
  }));
  if (window.Notification && Notification.permission === 'denied')
    box.append(el('div', 'muted', 'Notifications are blocked for this page, so alerts will only show inside it.'));
}

// ---------- setting an alert by flight number ----------
let found = null, asking = 0; // found: {text} or {flights}
function liveText(s) {
  if (!s) return 'not seen in the air yet';
  if (s.phase === 'origin') return `at ${code(s.orig)} now`;
  if (s.phase === 'arrived') return `${s.likely ? 'probably ' : ''}landed${s.landed ? ' ' + fmtTime(s.landed) : ''}`;
  return s.eta ? `in the air, ETA ${fmtTime(s.eta)}` : 'in the air';
}
const asFlight = (f, leg) => ({ cs: f.cs, phase: 'origin', ...leg.live, orig: leg.orig, dest: leg.dest });

function renderFound() {
  const box = $('found');
  box.hidden = !found;
  if (!found) return;
  const x = el('button', 'close', '×'); x.title = 'Close'; x.onclick = () => { found = null; renderFound(); };
  const body = el('div');
  if (found.text) body.append(el('div', 'muted', found.text));
  else {
    const n = found.flights.reduce((t, f) => t + f.legs.length, 0);
    body.append(el('div', 'muted', found.added ? 'Alert set. Untick any you don’t want:' : n > 1 ? 'Which one? Tick what you want to hear about:' : ''));
    for (const f of found.flights) for (const leg of f.legs) {
      const d = el('div', 'option');
      d.append(el('strong', '', `${f.cs} ${code(leg.orig)} → ${code(leg.dest)}`), el('span', 'muted', ` · ${f.stray && !leg.live ? 'flying now, but not on this route' : liveText(leg.live)}`));
      if (f.partner) d.append(el('div', 'muted', 'Flown by a partner airline under its own callsign'));
      if (f.other && leg === f.legs[0]) d.append(el('div', 'muted', `Another source says ${f.other.map(code).join(' → ')}. The alert follows the flight number either way.`));
      const row = alertRow(asFlight(f, leg), '');
      if (row) d.append(row);
      body.append(d);
    }
    if (found.unchecked) body.append(el('div', 'muted', 'Live data isn’t answering just now, so this may not show where the flight is.'));
    if (found.flights.some(f => f.legs.some(l => !l.live))) body.append(el('div', 'muted', 'Alerts wait up to 24 hours, while the app is open.'));
  }
  box.replaceChildren(body, x);
}

export async function findFlight(text) {
  text = text.trim();
  if (!text) return;
  askPermission(); // browsers only allow asking straight after a click
  const mine = ++asking;
  found = { text: `Looking up ${text.toUpperCase()}…` }; renderFound();
  let j = null;
  try { const r = await fetch('/api/find?flight=' + encodeURIComponent(text)); if (r.ok) j = await r.json(); } catch {}
  if (mine !== asking) return;
  if (!j) found = { text: 'The lookup failed. Check your connection and try again.' };
  else if (j.bad) found = { text: 'Type an airline flight number, such as DL1979 or UA5327.' };
  else if (!j.flights.length) found = { text: `No route is known for ${text.toUpperCase()}. Check the number, or try the airline shown on the ticket as “operated by”.` };
  else {
    found = j;
    // only one thing it can be: set it straight away
    const [f] = j.flights, leg = f.legs[0], can = available(asFlight(f, leg));
    if (j.flights.length === 1 && f.legs.length === 1 && can.length) {
      found.added = true;
      $('alertFlight').value = '';
      for (const e of can) setWanted(asFlight(f, leg), '', e, true);
      checkAlerts();
    }
  }
  renderFound();
}
$('alertForm').onsubmit = e => { e.preventDefault(); findFlight($('alertFlight').value); };

function notify({ event, title, body }, a) {
  // on the page: stays until dismissed, so it is still there when you come back. Each flight
  // keeps only its latest one.
  const key = `${a.cs}-${a.made}`;
  for (const old of [...$('toasts').children]) if (old.dataset.flight === key) old.remove();
  const t = el('div', 'toast'); t.setAttribute('role', 'alert'); t.dataset.flight = key;
  const x = el('button', '', '×'); x.title = 'Dismiss'; x.onclick = () => t.remove();
  t.append(el('strong', '', title), x, el('div', 'muted', body));
  $('toasts').append(t);
  // from the system, for when the window isn't in view (phones don't allow this from a page)
  try {
    if (window.Notification && Notification.permission === 'granted') {
      const n = new Notification(title, { body, tag: `${key}-${event}` }); // the tag stops two open tabs doubling up
      n.onclick = () => { window.focus(); n.close(); };
    }
  } catch {}
}

let checking = false;
export async function checkAlerts() {
  if (checking || !alerts.length) return;
  checking = true;
  try {
    for (const airport of new Set(alerts.map(a => a.airport))) {
      const mine = alerts.filter(a => a.airport === airport);
      const res = await fetch(`/api/status?airport=${airport}&cs=${[...new Set(mine.map(a => a.cs))].join(',')}`).catch(() => null);
      if (!res || !res.ok) continue;
      const j = await res.json().catch(() => null);
      if (!j) continue;
      for (const a of mine) {
        if (!alerts.includes(a)) continue; // removed while loading
        const r = check(a, j.flights[a.cs] || null, j.now);
        a.want = r.want;
        if (r.seen) a.seen = true;
        if (r.route) for (const k of ['orig', 'dest']) a[k] = { icao: r.route[k].icao, iata: r.route[k].iata };
        a.stray = (j.stray || []).includes(a.cs) || undefined;
        for (const g of r.go) notify(g, a);
      }
      save();
    }
  } finally { checking = false; }
}

addEventListener('storage', e => { if (e.key === KEY) { alerts = load(); renderAlerts(); } }); // changed in another tab
renderAlerts();
checkAlerts();
setInterval(checkAlerts, CHECK_MS);
