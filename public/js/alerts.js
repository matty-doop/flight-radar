// Flight alerts: the tick boxes in the details box, the list of waiting alerts, and the
// notifications. Checked on their own timer, so they keep working when the window is
// minimised or another airport is on screen - but only while the app or page is open.
import { $, el } from './dom.js';
import { code } from './format.js';
import { EVENTS, available, check } from './alertRules.js';

const KEY = 'fr-alerts', CHECK_MS = 15e3;
const load = () => { try { const a = JSON.parse(localStorage.getItem(KEY)); return Array.isArray(a) ? a : []; } catch { return []; } };
let alerts = load();
function save() {
  alerts = alerts.filter(a => a.want.length);
  try { localStorage.setItem(KEY, JSON.stringify(alerts)); } catch {}
  renderAlerts();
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
  const row = el('div', 'alertrow'), a = alerts.find(x => sameFlight(x, w));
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
    row.append(el('span', '', `🔔 ${a.cs} ${code(a.orig)} → ${code(a.dest)}: ${a.want.map(e => EVENTS[e].toLowerCase()).join(', ')}`));
    const x = el('button', '', '×'); x.title = `Remove the alert for ${a.cs}`; x.setAttribute('aria-label', x.title);
    x.onclick = () => { a.want = []; save(); };
    row.append(x);
    return row;
  }));
  if (window.Notification && Notification.permission === 'denied')
    box.append(el('div', 'muted', 'Notifications are blocked for this page, so alerts will only show inside it.'));
}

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
