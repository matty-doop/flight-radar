// Local flight tracker server. No dependencies, no API keys.
// Live positions: adsb.fi (fallback adsb.lol) - community ADS-B feeds, free and open.
// Routes/airports: adsb.lol's public copy of the VRS standing-data set, with adsbdb.com as a
// second opinion for flights that aren't flying their published route.
const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const crypto = require('crypto');

const PORT = process.env.PORT || 8642;
// Set APP_PASSWORD on the host to require a password (any username) to open the page.
const PASSWORD = process.env.APP_PASSWORD || '';
// Only accept connections from other machines on the cloud host (Render sets RENDER) or
// when a password has been set. On your own PC it answers this computer only.
const HOST = process.env.HOST || (process.env.RENDER || PASSWORD ? '0.0.0.0' : '127.0.0.1');
function authorized(req) {
  if (!PASSWORD) return true;
  const m = /^Basic (.+)$/.exec(req.headers.authorization || '');
  if (!m) return false;
  const given = Buffer.from(m[1], 'base64').toString('utf8').split(':').slice(1).join(':');
  const a = crypto.createHash('sha256').update(given).digest(), b = crypto.createHash('sha256').update(PASSWORD).digest();
  return crypto.timingSafeEqual(a, b);
}
const VERSION = require('./package.json').version;
const PUBLIC = path.join(__dirname, 'public');
// Where downloaded lookup files are kept. The packaged desktop app points this at a writable per-user folder.
const DATA_DIR = process.env.DATA_DIR || __dirname;
const CACHE_FILE = path.join(DATA_DIR, 'routes-cache.json');
const STANDING = 'https://vrs-standing-data.adsb.lol';
const UA = { 'User-Agent': 'local-flight-tracker/1.0' };

const DAY = 86400e3;
const ROUTE_TTL = 7 * DAY;   // known routes
const MISS_TTL = 1 * DAY;    // callsigns with no known route

// ---------- route cache (memory + disk) ----------
let routeCache = {};
try { routeCache = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')); } catch {}
let saveTimer = null;
function saveCacheSoon() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    fs.writeFile(CACHE_FILE, JSON.stringify(routeCache), () => {});
  }, 5000);
}

// Weather radar: RainViewer (worldwide, free, no key) and the US National Weather Service
// composite via Iowa State's Mesonet. Only the newest frame time is looked up here; the
// browser loads the map tiles directly. Cached for 2 minutes.
let radarCache = { t: 0, data: null };
async function getRadar() {
  if (radarCache.data && Date.now() - radarCache.t < 120e3) return radarCache.data;
  const [rv, nws] = await Promise.allSettled([
    getJson('https://api.rainviewer.com/public/weather-maps.json'),
    getJson('https://mesonet.agron.iastate.edu/data/gis/images/4326/USCOMP/n0q_0.json'),
  ]);
  const data = {};
  if (rv.status === 'fulfilled') {
    const j = rv.value, past = (j.radar && j.radar.past) || [], last = past[past.length - 1];
    if (last && /^\/v2\/radar\/\w+$/.test(last.path) && /^https:\/\/[\w.-]+\.rainviewer\.com$/.test(j.host))
      data.world = { host: j.host, path: last.path, time: last.time };
  }
  if (nws.status === 'fulfilled') {
    const t = Date.parse(nws.value.meta && nws.value.meta.valid);
    data.us = { time: isFinite(t) ? Math.round(t / 1000) : Math.round(Date.now() / 1000) };
  } else data.us = { time: 0 };
  if (!data.world && !data.us.time && nws.status !== 'fulfilled') throw new Error('no radar frames');
  radarCache = { t: Date.now(), data };
  return data;
}

async function getJson(url, timeoutMs = 12000) {
  const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(timeoutMs) });
  if (res.status === 404) return null;
  if (!res.ok) {
    const err = new Error(`${res.status} from ${new URL(url).host}`);
    err.status = res.status; err.headers = res.headers;
    throw err;
  }
  return res.json();
}

// ---------- live data sources ----------
// adsb.fi asks for no more than one request a second. adsb.lol now allows only 500 requests
// a day without a key, so it is the backup. A source that says "too many requests" is left
// alone until it says it will accept requests again.
const LIVE = [
  { name: 'adsb.fi', gap: 1100, nextAt: 0, blockedUntil: 0, backoff: 0, lastError: null,
    point: (lat, lon, d) => `https://opendata.adsb.fi/api/v2/lat/${lat}/lon/${lon}/dist/${d}`,
    callsign: list => `https://opendata.adsb.fi/api/v2/callsign/${list}` },
  { name: 'adsb.lol', gap: 1100, nextAt: 0, blockedUntil: 0, backoff: 0, lastError: null,
    point: (lat, lon, d) => `https://api.adsb.lol/v2/point/${lat}/${lon}/${d}`,
    callsign: list => `https://api.adsb.lol/v2/callsign/${list}` },
];
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function liveFetch(kind, ...args) {
  let lastErr = null;
  for (const src of LIVE) {
    if (Date.now() < src.blockedUntil) continue;
    const wait = Math.max(0, src.nextAt - Date.now());
    src.nextAt = Math.max(src.nextAt, Date.now()) + src.gap;
    if (wait > 8000) continue; // too busy right now; try the other source
    if (wait) await sleep(wait);
    try {
      const j = await getJson(src[kind](...args));
      src.backoff = 0;
      return { source: src.name, j: j || {} };
    } catch (e) {
      lastErr = e;
      src.lastError = { at: new Date().toISOString(), msg: String(e.message || e) };
      if (e.status === 429) {
        // rest it for as long as it asks; if it doesn't say, start short and double each time
        const h = e.headers;
        src.backoff = Math.min(Math.max(src.backoff * 2, 10), 120);
        const secs = Number(h && (h.get('retry-after') || h.get('x-ratelimit-reset'))) || src.backoff;
        src.blockedUntil = Date.now() + Math.min(secs, 86400) * 1000;
        console.log(`${src.name} says too many requests; resting it for ${Math.round(Math.min(secs, 86400))} s`);
      } else {
        src.blockedUntil = Date.now() + 3e3; // a hiccup (timeout, server error): try again shortly
      }
    }
  }
  if (!lastErr) throw new Error('both live data sources are resting after too many requests; retrying shortly');
  throw lastErr;
}

const slimAirport = a => a && ({
  icao: a.icao, iata: a.iata, name: a.name, location: a.location,
  lat: a.lat, lon: a.lon, elev: a.alt_feet || 0,
});

async function lookupRoute(cs) {
  const hit = routeCache[cs];
  if (hit && Date.now() - hit.t < (hit.r ? ROUTE_TTL : MISS_TTL)) return hit.r;
  let r = null;
  try {
    const j = await getJson(`${STANDING}/routes/${cs.slice(0, 2)}/${cs}.json`);
    if (j && j.airport_codes) {
      r = { codes: j.airport_codes.split('-'), airports: (j._airports || []).map(slimAirport) };
    }
  } catch {
    return hit ? hit.r : undefined; // network trouble: don't cache, retry later
  }
  routeCache[cs] = { t: Date.now(), r };
  saveCacheSoon();
  return r;
}

// The second route source, asked only when the published route is missing or doesn't fit the plane.
// Answers are kept for a day under "2:callsign", in the same file as the others. One request at a
// time with a pause between, and a rest after any trouble. undefined = couldn't ask just now.
const SECOND = { gap: 300, line: Promise.resolve(), restUntil: 0 };
const secondAirport = a => ({ icao: a.icao_code, iata: a.iata_code, name: a.name, location: a.municipality, lat: a.latitude, lon: a.longitude, elev: a.elevation || 0 });
function lookupSecondRoute(cs) {
  const key = '2:' + cs, fresh = () => { const h = routeCache[key]; return h && Date.now() - h.t < DAY ? h : null; };
  if (fresh()) return Promise.resolve(fresh().r);
  const turn = SECOND.line.then(async () => {
    if (fresh()) return fresh().r;
    if (Date.now() < SECOND.restUntil) return undefined;
    try {
      const j = await getJson('https://api.adsbdb.com/v0/callsign/' + cs, 8000);
      const f = j && j.response && j.response.flightroute;
      const airports = f && f.origin && f.destination ? [f.origin, f.midpoint, f.destination].filter(Boolean).map(secondAirport) : [];
      const r = airports.length > 1 && airports.every(a => a.icao && isFinite(a.lat) && isFinite(a.lon))
        ? { codes: airports.map(a => a.icao), airports, second: true } : null;
      routeCache[key] = { t: Date.now(), r };
      saveCacheSoon();
      await sleep(SECOND.gap);
      return r;
    } catch { SECOND.restUntil = Date.now() + 60e3; return undefined; }
  });
  SECOND.line = turn;
  return turn;
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) { const n = i++; out[n] = await fn(items[n]); }
  }));
  return out;
}

// ---------- live aircraft ----------
// Only the fields the page uses; the feeds send about twice as many.
const AC_FIELDS = ['hex', 'flight', 'r', 't', 'desc', 'ownOp', 'category', 'lat', 'lon', 'alt_baro', 'alt_geom', 'gs',
  'track', 'true_heading', 'mag_heading', 'track_rate', 'baro_rate', 'geom_rate', 'seen_pos', 'squawk'];
function slimAircraft(ac) {
  const out = {};
  for (const k of AC_FIELDS) if (ac[k] !== undefined) out[k] = ac[k];
  return out;
}
const acCache = new Map(); // key -> {t, body}
async function getAircraft(lat, lon, dist) {
  const key = `${lat.toFixed(2)},${lon.toFixed(2)},${dist}`;
  const hit = acCache.get(key);
  if (hit && Date.now() - hit.t < 2500) return hit.body;
  const { source, j } = await liveFetch('point', lat, lon, dist);
  const body = { source, now: j.now, ac: (j.aircraft || j.ac || []).map(slimAircraft) };
  acCache.set(key, { t: Date.now(), body });
  if (acCache.size > 50) acCache.delete(acCache.keys().next().value);
  return body;
}

// ---------- airports (OurAirports public-domain list, downloaded once) ----------
const AIRPORTS_FILE = path.join(DATA_DIR, 'airports.csv');
const AIRPORTS_URL = 'https://davidmegginson.github.io/ourairports-data/airports.csv';
let airportsPromise = null;
function parseCsvLine(line) {
  const out = []; let cur = '', q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) { if (ch === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += ch; }
    else if (ch === '"') q = true;
    else if (ch === ',') { out.push(cur); cur = ''; }
    else cur += ch;
  }
  out.push(cur);
  return out;
}
function loadAirports() {
  return airportsPromise ||= (async () => {
    let text;
    try {
      const st = fs.statSync(AIRPORTS_FILE);
      if (Date.now() - st.mtimeMs > 90 * DAY) throw new Error('stale');
      text = fs.readFileSync(AIRPORTS_FILE, 'utf8');
    } catch {
      try {
        const res = await fetch(AIRPORTS_URL, { headers: UA, signal: AbortSignal.timeout(60000) });
        if (!res.ok) throw new Error(`airport list download failed (${res.status})`);
        text = await res.text();
        fs.writeFile(AIRPORTS_FILE, text, () => {}); // cache is optional (cloud disks may be read-only)
      } catch (e) {
        if (!fs.existsSync(AIRPORTS_FILE)) throw e;
        text = fs.readFileSync(AIRPORTS_FILE, 'utf8'); // stale copy beats none
      }
    }
    const lines = text.split(/\r?\n/);
    const H = parseCsvLine(lines[0]), col = n => H.indexOf(n);
    const [iId, iType, iName, iLat, iLon, iEl, iCity, iIcao, iIata, iGps, iLocal] =
      ['ident', 'type', 'name', 'latitude_deg', 'longitude_deg', 'elevation_ft', 'municipality', 'icao_code', 'iata_code', 'gps_code', 'local_code'].map(col);
    const m = new Map();
    for (let i = 1; i < lines.length; i++) {
      if (!lines[i]) continue;
      const f = parseCsvLine(lines[i]);
      if (f[iType] === 'closed' || !isFinite(+f[iLat])) continue;
      const a = { icao: f[iIcao] || f[iGps] || f[iId], iata: f[iIata], name: f[iName], location: f[iCity], lat: +f[iLat], lon: +f[iLon], elev: +f[iEl] || 0 };
      // ICAO-style codes win; IATA / local codes only fill gaps
      for (const k of [f[iIcao], f[iGps], f[iId]]) if (k) m.set(k.toUpperCase(), a);
      for (const k of [f[iIata], f[iLocal]]) if (k && !m.has(k.toUpperCase())) m.set(k.toUpperCase(), a);
    }
    return m;
  })().catch(e => { airportsPromise = null; throw e; });
}

// ---------- airline flights for an airport, worldwide, with takeoff times ----------
// The full callsign->route list tells us every airline callsign that serves an airport.
// We look those callsigns up wherever they are in the world and remember when each
// one leaves the ground, so the page can show takeoff time and an ETA.
const ROUTES_FILE = path.join(DATA_DIR, 'routes.csv.gz');
const WATCH_FILE = path.join(DATA_DIR, 'watch.json');
const R_NM = 3440.065, rad = d => d * Math.PI / 180, deg = r => r * 180 / Math.PI;
function distNm(a, b) {
  const x = Math.sin(rad(b.lat - a.lat) / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lon - a.lon) / 2) ** 2;
  return 2 * R_NM * Math.asin(Math.sqrt(x));
}
function bearing(a, b) {
  const y = Math.sin(rad(b.lon - a.lon)) * Math.cos(rad(b.lat));
  const x = Math.cos(rad(a.lat)) * Math.sin(rad(b.lat)) - Math.sin(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.cos(rad(b.lon - a.lon));
  return (deg(Math.atan2(y, x)) + 360) % 360;
}
const angDiff = (a, b) => Math.abs(((a - b + 540) % 360) - 180);

let routesTextPromise = null;
function loadRoutesText() {
  return routesTextPromise ||= (async () => {
    let buf;
    try {
      if (Date.now() - fs.statSync(ROUTES_FILE).mtimeMs > 7 * DAY) throw new Error('stale');
      buf = fs.readFileSync(ROUTES_FILE);
    } catch {
      try {
        const res = await fetch(`${STANDING}/routes.csv.gz`, { headers: UA, signal: AbortSignal.timeout(90000) });
        if (!res.ok) throw new Error(`route list download failed (${res.status})`);
        buf = Buffer.from(await res.arrayBuffer());
        fs.writeFile(ROUTES_FILE, buf, () => {});
      } catch (e) {
        if (!fs.existsSync(ROUTES_FILE)) throw e;
        buf = fs.readFileSync(ROUTES_FILE);
      }
    }
    return zlib.gunzipSync(buf).toString('utf8');
  })().catch(e => { routesTextPromise = null; throw e; });
}

const watchers = new Map();    // icao -> watcher
const flightState = new Map(); // callsign -> {leg, phase, takeoff, takeoffEst, landed, seen}
// Each poll asks for up to CHUNK flight numbers in one request: first every flight already being
// followed (so positions stay fresh), then the next slice of the rest, to spot new departures.
const MAX_WATCHERS = 3, CHUNK = 250, WATCH_MS = 5000;
// An airport nobody has looked at for a minute is checked less often, so the one on screen gets
// the requests. 30 s is still often enough to keep following flights and catch takeoffs.
const IDLE_AFTER = 60e3, IDLE_MS = 30e3;
const isIdle = (w, now) => now - (w.viewed || 0) > IDLE_AFTER;
const pollDue = (w, now) => !isIdle(w, now) || now - (w.polled || 0) > IDLE_MS - WATCH_MS / 2;

const opening = new Map(); // icao -> promise, so two requests at once don't start it twice
function ensureWatcher(icao) {
  const w = watchers.get(icao);
  if (w) { watchers.delete(icao); watchers.set(icao, w); return w; } // most recent last
  if (!opening.has(icao)) opening.set(icao, openWatcher(icao).finally(() => opening.delete(icao)));
  return opening.get(icao);
}
// Airports with alerts waiting are kept even when others are opened, up to a limit.
const hasAlerts = (w, now = Date.now()) => now - (w.alertAt || 0) < 3 * 60e3;
function dropOldWatchers() {
  for (const [icao, w] of [...watchers].slice(0, -1)) {
    if (watchers.size <= MAX_WATCHERS) return;
    if (!hasAlerts(w) || watchers.size > MAX_WATCHERS * 2) watchers.delete(icao);
  }
}

async function openWatcher(icao) {
  const [airports, text] = await Promise.all([loadAirports(), loadRoutesText()]);
  const apt = airports.get(icao);
  if (!apt) return null;
  const list = [];
  for (const line of text.split('\n')) {
    if (!line.includes(icao)) continue;
    const f = line.trim().split(',');
    const codes = (f[4] || '').split('-');
    if (!codes.includes(icao)) continue;
    const pts = codes.map(c => airports.get(c));
    if (pts.length < 2 || pts.some(p => !p)) continue;
    list.push({ cs: f[0], pts });
  }
  // flights the published list doesn't have here, but the second source did in the last day
  const listed = new Set(list.map(r => r.cs));
  for (const [k, { t, r }] of Object.entries(routeCache))
    if (k.startsWith('2:') && r && r.codes.includes(icao) && Date.now() - t < DAY && !listed.has(k.slice(2))) list.push({ cs: k.slice(2), pts: r.airports, second: true });
  const w = { icao, apt, list, byCs: new Map(list.map(r => [r.cs, r])), cursor: 0, flights: new Map(), alerts: new Set(), source: null, error: null };
  watchers.set(icao, w);
  dropOldWatchers();
  fs.writeFile(WATCH_FILE, JSON.stringify([...watchers.keys()]), () => {});
  await pollWatcher(w);
  return w;
}

// Flights found to be on another route than the published one: callsign -> {pts, seen}.
const corrected = new Map();
function routeFor(w, cs, now) {
  const c = corrected.get(cs);
  if (c && now - c.seen < 6 * 3600e3) return c;
  corrected.delete(cs);
  return w.byCs.get(cs);
}
// Is the plane somewhere along one of the route's legs, flying the right way?
const fitsRoute = (ac, pts) => pts.slice(1).some((to, i) => !offRoute(ac, ac.track, pts[i], to) &&
  distNm(ac, pts[i]) + distNm(ac, to) - distNm(pts[i], to) <= Math.max(150, 0.3 * distNm(pts[i], to)));

// The plane isn't flying the route we have for it: see if the second source knows better.
async function trySecondRoute(cs, ac, tried) {
  if (ac.track == null) return;
  const r = await lookupSecondRoute(cs);
  if (!r || r.codes.join() === tried.map(p => p.icao).join() || !fitsRoute(ac, r.airports)) return;
  const pts = r.airports, s = flightState.get(cs);
  corrected.set(cs, { cs, pts, second: true, seen: Date.now() });
  // keep a takeoff we saw, if it was from an airport on the new route
  const leg = s && s.phase === 'air' && !s.takeoffEst ? pts.findIndex((p, i) => i < pts.length - 1 && p.icao === tried[s.leg].icao) : -1;
  if (leg >= 0) Object.assign(s, { leg, trailLeg: leg, off: false, offAt: null, nearDest: false });
  else flightState.delete(cs);
  // other airports being watched should follow it too
  for (const w of watchers.values()) if (r.codes.includes(w.icao) && !w.byCs.has(cs)) { const e = { cs, pts, second: true }; w.byCs.set(cs, e); w.list.push(e); }
}

// ---------- flights typed in by number ----------
// Followed on their own, whichever airport is on screen, for as long as a page keeps asking.
const typed = { icao: '', any: true, list: [], byCs: new Map(), cursor: 0, flights: new Map(), alerts: new Set(), asked: new Map(), stray: new Map() };
function dropOldTyped(now) {
  for (const [cs, t] of typed.asked) if (now - t > 3 * 60e3) { typed.asked.delete(cs); typed.byCs.delete(cs); typed.flights.delete(cs); typed.stray.delete(cs); }
  typed.list = [...typed.byCs.values()];
}
async function publishedRoute(cs) {
  const [airports, text] = await Promise.all([loadAirports(), loadRoutesText()]);
  const at = text.indexOf(`\n${cs},`);
  if (at < 0) return null;
  const pts = (text.slice(at + 1, text.indexOf('\n', at + 1) >>> 0).trim().split(',')[4] || '').split('-').map(c => airports.get(c));
  return pts.length > 1 && pts.every(Boolean) ? { cs, pts } : null;
}
// Starts following these callsigns, if a route is known for them, and looks for the new ones at once.
async function followTyped(list) {
  let added = false;
  for (const cs of list) {
    if (!typed.byCs.has(cs)) {
      let route = await publishedRoute(cs);
      if (!route) { const r = await lookupSecondRoute(cs); route = r && { cs, pts: r.airports, second: true }; }
      if (!route) continue;
      typed.byCs.set(cs, route); added = true;
    }
    typed.asked.set(cs, Date.now());
  }
  dropOldTyped(Date.now());
  if (added) await pollWatcher(typed);
}
// In the air, but not on any route we know for it.
const isStray = (cs, now, atLeast) => { const s = typed.stray.get(cs); return !!s && now - s.last < 90e3 && s.last - s.since >= atLeast; };

// Tickets say DL1979; the plane says DAL1979. Small airlines not listed here are looked up.
const AIRLINES = { DL: 'DAL', UA: 'UAL', AA: 'AAL', WN: 'SWA', B6: 'JBU', AS: 'ASA', NK: 'NKS', F9: 'FFT', G4: 'AAY', HA: 'HAL', SY: 'SCX', MX: 'MXY', XP: 'CXP',
  OO: 'SKW', YX: 'RPA', MQ: 'ENY', OH: 'JIA', PT: 'PDT', '9E': 'EDV', G7: 'GJS', YV: 'ASH', C5: 'UCA', QX: 'QXE', AC: 'ACA', WS: 'WJA', PD: 'POE',
  BA: 'BAW', VS: 'VIR', LH: 'DLH', AF: 'AFR', KL: 'KLM', FR: 'RYR', U2: 'EZY', EI: 'EIN', IB: 'IBE', TK: 'THY', EK: 'UAE', QR: 'QTR', FX: 'FDX', '5X': 'UPS',
  DELTA: 'DAL', UNITED: 'UAL', AMERICAN: 'AAL', SOUTHWEST: 'SWA', JETBLUE: 'JBU', ALASKA: 'ASA', SPIRIT: 'NKS', FRONTIER: 'FFT', ALLEGIANT: 'AAY', SKYWEST: 'SKW' };
// Smaller airlines that fly under the big ones' flight numbers, using their own callsign.
const PARTNERS = { UAL: ['SKW', 'RPA', 'GJS', 'ASH', 'UCA'], DAL: ['EDV', 'SKW', 'RPA'], AAL: ['ENY', 'JIA', 'PDT', 'RPA', 'SKW'], ASA: ['QXE', 'SKW'], ACA: ['JZA'] };
// "dl 1979" -> {airline: 'DL', num: '1979'}, or null if it isn't an airline flight number.
function parseFlight(text) {
  const t = String(text).toUpperCase().replace(/[^A-Z0-9]/g, '');
  const name = /^([A-Z]{4,})0*(\d{1,4})$/.exec(t);
  if (name) return AIRLINES[name[1]] ? { airline: name[1], num: name[2] } : null;
  if (/^N\d/.test(t)) return null; // a US tail number
  const m = /^([A-Z]{3}|[A-Z][A-Z0-9]|\d[A-Z])0*([1-9]\d{0,3}[A-Z]{0,2})$/.exec(t);
  return m && { airline: m[1], num: m[2] };
}
const airlineCodes = new Map();
async function airlineIcao(code) {
  if (AIRLINES[code]) return AIRLINES[code];
  if (code.length === 3) return code;
  if (!airlineCodes.has(code)) {
    const j = await getJson('https://api.adsbdb.com/v0/airline/' + code, 8000);
    const a = j && Array.isArray(j.response) && j.response.find(x => /^[A-Z]{3}$/.test(x.icao));
    airlineCodes.set(code, a ? a.icao : null);
  }
  return airlineCodes.get(code);
}
// Everything a typed flight number could mean: one entry per callsign, with the legs still ahead.
async function findFlight(text) {
  const p = parseFlight(text);
  if (!p) return { bad: true, flights: [] };
  const airline = await airlineIcao(p.airline);
  if (!airline) return { flights: [] };
  const main = airline + p.num, all = [main];
  for (const x of PARTNERS[airline] || []) if (await publishedRoute(x + p.num)) all.push(x + p.num);
  await followTyped(all);
  if (all.some(cs => isStray(cs, Date.now(), 0))) { // give a wrong route the chance to be corrected
    for (const cs of all) if (isStray(cs, Date.now(), 0)) await lookupSecondRoute(cs);
    await pollWatcher(typed);
  }
  const now = Date.now(), brief = a => ({ icao: a.icao, iata: a.iata, location: a.location }), flights = [];
  for (const cs of all) {
    const route = routeFor(typed, cs, now);
    if (!route) continue;
    const live = flightStatus(typed, cs, now);
    let legs = route.pts.slice(1).map((d, i) => ({ orig: brief(route.pts[i]), dest: brief(d) }));
    if (live) {
      const i = legs.findIndex(l => l.orig.icao === live.orig.icao && l.dest.icao === live.dest.icao);
      legs = legs.slice(Math.max(0, i)); legs[0].live = live;
    }
    // not seen yet: say so if the two sources disagree about where it goes
    let other = null;
    if (!live && !route.second && cs === main) {
      const r = await lookupSecondRoute(cs);
      if (r && !r.codes.slice(1).every((c, i) => route.pts.some((q, k) => q.icao === r.codes[i] && route.pts[k + 1]?.icao === c))) other = r.airports.map(brief);
    }
    flights.push({ cs, partner: cs !== main || undefined, legs, other, stray: isStray(cs, now, 0) });
  }
  flights.sort((a, b) => !!b.legs[0].live - !!a.legs[0].live); // flying now first
  return { flights, now, unchecked: !!typed.error };
}

async function pollWatcher(w) {
  if (!w.list.length) return;
  w.polled = Date.now();
  // flights with alerts first, so they are never the ones left out at a very busy airport
  const keys = hasAlerts(w) ? new Set([...w.alerts, ...w.flights.keys()]) : w.flights.keys();
  // flights just corrected to a route through here next, rather than when the scan comes round again
  const fixed = [...corrected.values()].filter(c => Date.now() - c.seen < 120e3 && w.byCs.has(c.cs) && c.pts.some(p => p.icao === w.icao)).map(c => c.cs);
  const active = [...new Set([...fixed, ...keys])].slice(0, CHUNK - 20).map(cs => w.byCs.get(cs)).filter(Boolean);
  const want = new Set(active.map(r => r.cs));
  const chunk = active.slice();
  for (let n = 0; n < w.list.length && chunk.length < CHUNK; n++) {
    if (w.cursor >= w.list.length) w.cursor = 0;
    const r = w.list[w.cursor++];
    if (!want.has(r.cs)) { want.add(r.cs); chunk.push(r); }
  }
  w.scanEvery = Math.ceil(w.list.length / Math.max(20, CHUNK - active.length)) * WATCH_MS;
  try {
    const { source, j } = await liveFetch('callsign', chunk.map(r => r.cs).join(','));
    w.error = null; w.source = source;
    const now = Date.now();
    for (const ac of j.ac || j.aircraft || []) {
      const cs = (ac.flight || '').trim(), route = w.byCs.has(cs) && routeFor(w, cs, now);
      if (!route || ac.lat == null || (ac.seen_pos ?? 0) > 90) continue;
      if (!w.any && !route.pts.some(p => p.icao === w.icao)) { w.flights.delete(cs); continue; } // really on a route elsewhere
      const f = updateFlight(w, ac, route, now);
      if (f) w.flights.set(cs, f); else w.flights.delete(cs);
      if (w.any) {
        const s = w.stray.get(cs);
        if (f || ac.alt_baro === 'ground') w.stray.delete(cs); else w.stray.set(cs, { since: s && now - s.last < 120e3 ? s.since : now, last: now });
      }
      const c = corrected.get(cs);
      if (c && f && !f.off) c.seen = now;
      else if (c && !f) corrected.delete(cs); // no longer fits either: go back to the published one
      if ((!f || f.off) && ac.alt_baro !== 'ground' && !c) trySecondRoute(cs, ac, route.pts);
      if (f && f.phase === 'air' && !w.any) fetchHistory(ac.hex, cs, route);
    }
    const maxAge = 90e3; // followed flights are re-checked every poll, so 90 s unseen means gone
    for (const [cs, f] of w.flights) if (now - f.t > maxAge) w.flights.delete(cs);
  } catch (e) { w.error = String(e.message || e); }
}

// The path already flown before we started watching, from OpenSky's free track lookup.
// It also gives the real takeoff time. Anonymous use is limited to roughly 100 lookups
// a day, so each flight is looked up once (and again only after a long gap).
const history = { status: 'untried', day: '', used: 0 };
async function fetchHistory(hex, cs, route) {
  const st = flightState.get(cs), now = Date.now();
  if (!st || (st.histTried && now - st.histTried < 45 * 60e3)) return;
  const day = new Date().toISOString().slice(0, 10);
  if (history.day !== day) { history.day = day; history.used = 0; }
  if (history.used >= 80) return;
  st.histTried = now; history.used++;
  try {
    const j = await getJson(`https://opensky-network.org/api/tracks/all?icao24=${hex}&time=0`, 15000);
    history.status = 'ok';
    if (!j || !Array.isArray(j.path) || (j.callsign || '').trim() !== cs) return;
    if (flightState.get(cs) !== st || st.phase !== 'air') return;
    // entries are [unix time, lat, lon, altitude m, track, on ground]
    const flown = j.path.filter(p => p[1] != null && p[2] != null);
    const firstAir = flown.findIndex(p => !p[5]);
    if (firstAir < 0) return;
    const pathPts = flown.slice(firstAir).filter(p => p[0] * 1000 < (st.trailStart || now));
    if (pathPts.length < 2) return;
    const step = Math.ceil(pathPts.length / 400);
    const hist = pathPts.filter((_, i) => i % step === 0).map(p => [p[1], p[2]]);
    setTrail(st, hist.concat(st.trail || []));
    // if the track really starts at the origin airport, its first airborne moment is the takeoff
    const o = route.pts[st.leg], t0 = pathPts[0];
    if (o && distNm({ lat: t0[1], lon: t0[2] }, o) < 12 && now - t0[0] * 1000 < 20 * 3600e3) {
      st.takeoff = t0[0] * 1000; st.takeoffEst = false;
    }
  } catch (e) {
    if (history.status !== 'ok') history.status = 'unavailable';
  }
}

// Path points are numbered in the order they were recorded, so a page that already has a path
// can be sent just the newer points. The numbers start from the clock so they keep rising when
// the server restarts. st.rebuilt marks the last time a path changed other than at its end.
let pathSeq = Date.now() * 1000;
function setTrail(st, trail) { st.trail = trail; st.seqs = trail.map(() => 0); st.rebuilt = ++pathSeq; }
function addPoint(st, p) { st.trail.push(p); st.seqs.push(++pathSeq); }
// The flights to send to a page that has everything up to number `since` (0 = nothing yet).
function flightsSince(w, since) {
  const out = [];
  for (const [cs, f] of w.flights) {
    if (!f.dir) continue;
    const st = flightState.get(cs);
    if (!st || !(since >= st.rebuilt)) { out.push({ cs, ...f, trail: st ? st.trail : f.trail }); continue; }
    const { trail, ...rest } = f;
    let i = st.trail.length;
    while (i > 0 && st.seqs[i - 1] > since) i--;
    out.push({ cs, ...rest, add: st.trail.slice(i), points: st.trail.length });
  }
  return out;
}

// Where a flight is now, for alerts. Small airports often have no ground coverage, so a flight
// that disappears low and close to its destination, or near it and past its ETA, is reported as
// arrived with likely: true. Null if it can't be seen and there is no reason to think it landed.
function flightStatus(w, cs, now) {
  const f = w.flights.get(cs), st = flightState.get(cs), r = routeFor(w, cs, now);
  const along = w.any && r ? { route: r.pts.map(p => p.icao) } : {};
  // turned out to be going somewhere else: say where
  if (!w.any && r && r.second && !r.pts.some(p => p.icao === w.icao)) return { phase: 'air', orig: r.pts[0], dest: r.pts[r.pts.length - 1], elsewhere: true, eta: null };
  if (f) return { phase: f.phase, orig: f.orig, dest: f.dest, eta: f.eta, takeoff: f.takeoff, takeoffEst: f.takeoffEst, landed: f.landed, ...along };
  if (!st || !r || st.phase !== 'air' || now - st.seen < 90e3 || now - st.seen > 3 * 3600e3) return null;
  if (!st.nearDest && !(st.lastDest < 30 && now > st.eta)) return null;
  return { phase: 'arrived', likely: true, orig: r.pts[st.leg], dest: r.pts[st.leg + 1], landed: st.seen, ...along };
}

// Airlines reuse flight numbers on new routes faster than the published list catches up. A plane
// well away from both ends of a leg yet not flying towards its destination is on some other route.
// (Not applied to very long flights, which can set off in surprising directions.)
function offRoute(pos, track, from, to) {
  return track != null && distNm(pos, from) > 60 && distNm(pos, to) > 60 && distNm(from, to) < 3000 &&
    angDiff(track, bearing(pos, to)) > 80;
}

function updateFlight(w, ac, route, now) {
  const cs = route.cs, pts = route.pts, pos = { lat: ac.lat, lon: ac.lon };
  let st = flightState.get(cs);
  if (st && now - st.seen > 3 * 3600e3) st = null; // callsigns are reused; old state is a different flight
  if (!st) st = { leg: -1, phase: null, takeoff: null, takeoffEst: false, landed: null, seen: 0 };
  const watched = st.seen && now - st.seen < 120e3; // were we already following it a moment ago?
  if (ac.alt_baro === 'ground') {
    const near = pts.map((p, i) => distNm(pos, p) < 4 ? i : -1).filter(i => i >= 0);
    if (!near.length) return null; // on the ground somewhere off-route
    if (st.phase === 'air' && near.includes(st.leg + 1)) { st.phase = 'arrived'; st.landed = now; }
    else if (st.phase === 'arrived' && near.includes(st.leg + 1)) {
      // turnaround on a multi-leg route: after a while on the ground it becomes the next departure
      if (now - (st.landed || st.seen) > 15 * 60e3 && st.leg + 1 < pts.length - 1) { st.leg++; st.phase = 'origin'; st.takeoff = st.landed = null; }
    } else if (!(st.phase === 'origin' && near.includes(st.leg))) {
      const dep = near.find(i => i < pts.length - 1);
      if (dep !== undefined) { st.leg = dep; st.phase = 'origin'; st.takeoff = st.landed = null; }
      else { st.leg = pts.length - 2; st.phase = 'arrived'; st.landed = null; }
    }
  } else if (st.phase === 'origin') {
    st.phase = 'air'; st.takeoff = now; st.takeoffEst = !watched;
  } else if (st.phase === 'arrived') {
    if (st.leg + 1 < pts.length - 1) { st.leg++; st.takeoff = now; st.takeoffEst = !watched; st.landed = null; }
    st.phase = 'air';
  } else if (st.phase === 'air' && st.leg + 1 < pts.length - 1 && (
    (st.nearDest && distNm(pos, pts[st.leg + 1]) > 12) ||
    // or: lost on the way in, then back after a long silence and farther away than before
    (now - st.seen > 12 * 60e3 && st.lastDest < 30 && distNm(pos, pts[st.leg + 1]) > st.lastDest + 3))) {
    // It got down low right by its destination and is now flying away again. We never saw it
    // on the ground (small airports often have no ground coverage), so the landing was missed
    // and this is the next leg of the route.
    const from = pts[st.leg + 1];
    st.leg++; st.landed = null; st.takeoffEst = true;
    st.takeoff = now - (distNm(pos, from) / Math.max(ac.gs || 0, 250) * 1.08 * 3600e3 + 2 * 60e3);
  } else if (st.phase !== 'air') {
    // first seen already airborne: pick the leg it best fits, estimate when it left
    const trk = ac.track ?? ac.true_heading ?? 0;
    const vs = ac.baro_rate ?? ac.geom_rate ?? 0;
    let best = 0, bestScore = Infinity, bestDetour = 0;
    for (let i = 0; i < pts.length - 1; i++) {
      const dO = distNm(pos, pts[i]), dD = distNm(pos, pts[i + 1]);
      const detour = dO + dD - distNm(pts[i], pts[i + 1]);
      let score = detour + angDiff(trk, bearing(pos, pts[i + 1])) / 180 * 60;
      // out-and-back routes: climbing near an airport means leaving it, descending means arriving
      if (dO < 60 && dO < dD && vs < -300) score += 100;
      if (dD < 60 && dD < dO && vs > 300) score += 100;
      if (score < bestScore) { bestScore = score; best = i; bestDetour = detour; }
    }
    // nowhere near the published route: the route list is wrong for today's flight
    if (bestDetour > Math.max(150, 0.3 * distNm(pts[best], pts[best + 1]))) return null;
    // or near it, but flying somewhere else
    if (offRoute(pos, ac.track, pts[best], pts[best + 1])) return null;
    st.leg = best; st.phase = 'air'; st.takeoffEst = true;
    st.takeoff = now - (distNm(pos, pts[best]) / Math.max(ac.gs || 0, 280) * 1.08 * 3600e3 + 4 * 60e3);
  }
  // Followed for a while but now steadily flying away from where the route goes. If we never saw it
  // leave its origin, the route is probably wrong: forget it. If we did, it may be diverting or
  // turning back, so keep it and say so.
  const toDest = distNm(pos, pts[st.leg + 1]);
  if (st.phase === 'air' && offRoute(pos, ac.track, pts[st.leg], pts[st.leg + 1])) {
    if (!st.offAt) { st.offAt = now; st.offDist = toDest; }
    if (now - st.offAt > 3 * 60e3 && toDest > st.offDist) {
      if (st.takeoffEst) { flightState.delete(cs); return null; }
      st.off = true;
    }
  } else { st.offAt = null; st.off = false; }
  st.seen = now;
  // remember the path flown on this leg so any device opening the page can draw it
  if (st.trailLeg !== st.leg) { setTrail(st, []); st.trailLeg = st.leg; st.trailStart = now; st.histTried = 0; st.nearDest = false; }
  // note when it is low and close to this leg's destination, i.e. about to land there
  const destPt = pts[st.leg + 1];
  if (st.phase === 'air' && typeof ac.alt_baro === 'number' && ac.alt_baro < destPt.elev + 3000 && distNm(pos, destPt) < 6) st.nearDest = true;
  st.lastDest = distNm(pos, destPt);
  const lastPt = st.trail[st.trail.length - 1];
  if (!lastPt || distNm(pos, { lat: lastPt[0], lon: lastPt[1] }) > 0.3) {
    addPoint(st, [+ac.lat.toFixed(4), +ac.lon.toFixed(4)]);
    if (st.trail.length > 800) setTrail(st, st.trail.filter((_, i) => i % 2 === 0 || i > 700)); // thin out the old part
  }
  flightState.set(cs, st);

  const o = pts[st.leg], d = pts[st.leg + 1];
  const legDist = distNm(o, d), remaining = distNm(pos, d);
  // still far out: assume at least cruise speed, so a slow climb-out doesn't inflate the ETA
  st.eta = st.phase === 'air' && !st.off ? now + remaining / Math.max(ac.gs || 0, remaining > 100 ? 380 : 200) * 3600e3 + 3 * 60e3 : null;
  const brief = a => ({ icao: a.icao, iata: a.iata, name: a.name, location: a.location, lat: a.lat, lon: a.lon });
  return {
    t: now, ac: slimAircraft(ac), orig: brief(o), dest: brief(d), trail: st.trail,
    dir: d.icao === w.icao ? 'in' : o.icao === w.icao ? 'out' : null,
    phase: st.phase, takeoff: st.takeoff, takeoffEst: st.takeoffEst, landed: st.landed,
    legDist, remaining, off: st.off || undefined, second: route.second,
    eta: st.eta,
    estMin: Math.round(legDist / 400 * 60 + 12),
  };
}

// ---------- http ----------
// The page may only run code that ships with the app, and only load map tiles from OpenStreetMap.
const CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https://tile.openstreetmap.org https://server.arcgisonline.com https://tilecache.rainviewer.com https://mesonet.agron.iastate.edu; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' };
// Sends text compressed when the browser accepts it (they all do).
function reply(res, code, headers, body) {
  const plain = () => { res.writeHead(code, headers); res.end(body); };
  if (body.length < 1000 || !/text|json|svg/.test(headers['Content-Type']) || !/\bgzip\b/.test(res.req.headers['accept-encoding'] || '')) return plain();
  zlib.gzip(body, (err, zipped) => {
    if (err) return plain();
    res.writeHead(code, { ...headers, 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' });
    res.end(zipped);
  });
}
function send(res, code, obj) {
  reply(res, code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, JSON.stringify(obj));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/healthz') { res.writeHead(200); return res.end('ok'); }
  if (!authorized(req)) {
    res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Flight Radar", charset="UTF-8"' });
    return res.end('Password required');
  }
  try {
    if (url.pathname === '/api/aircraft') {
      const lat = +url.searchParams.get('lat'), lon = +url.searchParams.get('lon');
      const dist = Math.min(250, Math.max(1, Math.round(+url.searchParams.get('dist') || 100)));
      if (!isFinite(lat) || !isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return send(res, 400, { error: 'bad lat/lon' });
      return send(res, 200, await getAircraft(lat, lon, dist));
    }
    if (url.pathname === '/api/routes') {
      const list = (url.searchParams.get('cs') || '').toUpperCase().split(',')
        .filter(c => /^[A-Z0-9]{3,8}$/.test(c)).slice(0, 60);
      const routes = await mapLimit(list, 6, url.searchParams.has('second') ? lookupSecondRoute : lookupRoute);
      const out = {};
      list.forEach((c, i) => { if (routes[i] !== undefined) out[c] = routes[i]; });
      return send(res, 200, out);
    }
    if (url.pathname === '/api/watch') {
      const code = (url.searchParams.get('airport') || '').toUpperCase();
      if (!/^[A-Z0-9]{3,4}$/.test(code)) return send(res, 400, { error: 'bad code' });
      const w = await ensureWatcher(code);
      if (!w) return send(res, 404, { error: 'unknown airport' });
      const wasIdle = isIdle(w, Date.now());
      w.viewed = Date.now();
      if (wasIdle && w.viewed - w.polled > WATCH_MS) await pollWatcher(w); // catch up before showing it
      const since = +url.searchParams.get('since') || 0;
      return send(res, 200, { now: Date.now(), seq: pathSeq, airport: w.icao, tracked: w.list.length, scanSecs: Math.round((w.scanEvery || 0) / 1000), source: w.source, error: w.error, history: history.status, flights: flightsSince(w, since) });
    }
    if (url.pathname === '/api/version') return send(res, 200, { version: VERSION });
    if (url.pathname === '/api/find') return send(res, 200, await findFlight((url.searchParams.get('flight') || '').slice(0, 20)));
    if (url.pathname === '/api/status' && !url.searchParams.get('airport')) { // alerts set by flight number
      const list = (url.searchParams.get('cs') || '').split(',').filter(c => /^[A-Z]{3}\d[A-Z0-9]{0,5}$/.test(c)).slice(0, 50);
      await followTyped(list);
      const now = Date.now();
      return send(res, 200, { now, flights: Object.fromEntries(list.map(c => [c, flightStatus(typed, c, now)])), stray: list.filter(c => isStray(c, now, 60e3)) });
    }
    if (url.pathname === '/api/status') {
      const code = (url.searchParams.get('airport') || '').toUpperCase();
      if (!/^[A-Z0-9]{3,4}$/.test(code)) return send(res, 400, { error: 'bad code' });
      const list = (url.searchParams.get('cs') || '').split(',').filter(c => /^[A-Z0-9]{2,8}$/.test(c)).slice(0, 50);
      const w = await ensureWatcher(code);
      if (!w) return send(res, 404, { error: 'unknown airport' });
      w.alertAt = Date.now(); w.alerts = new Set(list);
      return send(res, 200, { now: w.alertAt, flights: Object.fromEntries(list.map(c => [c, flightStatus(w, c, w.alertAt)])) });
    }
    if (url.pathname === '/api/radar') return send(res, 200, await getRadar());
    if (url.pathname.startsWith('/api/airport/')) {
      const code = url.pathname.split('/')[3].toUpperCase();
      if (!/^[A-Z0-9]{3,4}$/.test(code)) return send(res, 400, { error: 'bad code' });
      const a = (await loadAirports()).get(code);
      return a ? send(res, 200, a) : send(res, 404, { error: 'unknown airport' });
    }
    // static
    let p = path.normalize(path.join(PUBLIC, url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname)));
    if (!p.startsWith(PUBLIC + path.sep)) { res.writeHead(403); return res.end(); }
    fs.readFile(p, (err, data) => {
      if (err) { res.writeHead(404); return res.end('not found'); }
      reply(res, 200, { 'Content-Type': MIME[path.extname(p)] || 'application/octet-stream', 'Content-Security-Policy': CSP, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-cache' }, data);
    });
  } catch (e) {
    send(res, 502, { error: String(e.message || e) });
  }
});

function start() {
  let watchBusy = false;
  setInterval(async () => {
    if (watchBusy) return;
    watchBusy = true;
    try { dropOldTyped(Date.now()); for (const w of [...watchers.values(), typed]) if (pollDue(w, Date.now())) await pollWatcher(w); } finally { watchBusy = false; }
  }, WATCH_MS);
  // resume watching the airports from last time, so takeoffs are caught while the page is closed
  try {
    JSON.parse(fs.readFileSync(WATCH_FILE, 'utf8')).slice(-MAX_WATCHERS)
      .reduce((p, c) => p.then(() => ensureWatcher(c)).catch(() => {}), Promise.resolve());
  } catch {}
  server.listen(PORT, HOST, () => console.log(`Flight tracker running at http://localhost:${PORT}${PASSWORD ? ' (password protected)' : ''}`));
}

// "node server.js" starts it; the desktop app calls start() itself; tests only load it.
if (require.main === module) start();
module.exports = { start, server, LIVE, liveFetch, updateFlight, flightState, flightsSince, pollDue, flightStatus, pollWatcher, lookupSecondRoute, SECOND, parseFlight, findFlight, typed };
