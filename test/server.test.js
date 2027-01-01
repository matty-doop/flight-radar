// Tests for the server's flight tracking and data-source handling. Nothing goes online:
// fetch is replaced with a stand-in.
const test = require('node:test');
const assert = require('node:assert/strict');
const { LIVE, liveFetch, updateFlight, flightState, server } = require('../server.js');
const near = (a, b, tol) => assert.ok(Math.abs(a - b) <= tol, `${a} is not within ${tol} of ${b}`);

const A = { icao: 'KSEA', iata: 'SEA', lat: 47.449, lon: -122.309, elev: 433 };
const B = { icao: 'KGEG', iata: 'GEG', lat: 47.6199, lon: -117.5338, elev: 2376 };
const C = { icao: 'KBOI', iata: 'BOI', lat: 43.5644, lon: -116.2228, elev: 2871 };
const MIN = 60e3, T0 = 1_800_000_000_000;
const between = (p, q, f) => ({ lat: p.lat + (q.lat - p.lat) * f, lon: p.lon + (q.lon - p.lon) * f });
const ground = p => ({ hex: 'a', lat: p.lat, lon: p.lon, alt_baro: 'ground', gs: 0 });
const flying = (p, o = {}) => ({ hex: 'a', lat: p.lat, lon: p.lon, alt_baro: 30000, gs: 420, track: 90, ...o });
let n = 0;
const flight = (...pts) => { const route = { cs: `TST${++n}`, pts }; return (ac, t, icao = 'KGEG') => updateFlight({ icao }, ac, route, t); };

test('gate to gate: takeoff and landing are timed', () => {
  const see = flight(A, B);
  assert.equal(see(ground(A), T0).phase, 'origin');
  let f = see(flying(between(A, B, .05), { alt_baro: 5000 }), T0 + MIN);
  assert.equal(f.phase, 'air'); assert.equal(f.takeoff, T0 + MIN); assert.equal(f.takeoffEst, false); assert.equal(f.dir, 'in');
  f = see(ground(B), T0 + 45 * MIN);
  assert.equal(f.phase, 'arrived'); assert.equal(f.landed, T0 + 45 * MIN);
});

test('first seen in the air: takeoff is an estimate, ETA is sensible', () => {
  const f = flight(A, B)(flying(between(A, B, .5)), T0);
  assert.equal(f.takeoffEst, true); assert.ok(f.takeoff < T0);
  near((f.eta - T0) / MIN, 97 / 420 * 60 + 3, 2);
});

test('out-and-back: the leg matches the way it is heading', () => {
  const mid = between(A, B, .5);
  assert.equal(flight(A, B, A)(flying(mid, { track: 85 }), T0).dir, 'in');
  assert.equal(flight(A, B, A)(flying(mid, { track: 265 }), T0).dir, 'out');
});

test('turnaround: after 15 minutes on the ground it becomes the next departure', () => {
  const see = flight(A, B, C);
  see(flying(between(A, B, .9)), T0);
  assert.equal(see(ground(B), T0 + 10 * MIN).phase, 'arrived');
  assert.equal(see(ground(B), T0 + 20 * MIN).phase, 'arrived');
  const f = see(ground(B), T0 + 26 * MIN);
  assert.equal(f.phase, 'origin'); assert.equal(f.dest.icao, 'KBOI'); assert.equal(f.dir, 'out');
});

test('landing missed (no ground coverage): flying away again starts the next leg', () => {
  const see = flight(A, B, C);
  see(flying(between(A, B, .9)), T0);
  see(flying(between(A, B, .99), { alt_baro: 3000 }), T0 + 4 * MIN);
  const f = see(flying(between(B, C, .2), { track: 170, alt_baro: 15000 }), T0 + 60 * MIN);
  assert.equal(f.orig.icao, 'KGEG'); assert.equal(f.dest.icao, 'KBOI'); assert.equal(f.takeoffEst, true);
});

test('far off the published route is ignored', () => {
  assert.equal(flight(A, B)(flying({ lat: 30, lon: -90 }), T0), null);
  assert.equal(flight(A, B)(ground({ lat: 30, lon: -90 }), T0), null);
});

test('a flight number reused hours later starts fresh', () => {
  const see = flight(A, B);
  see(ground(B), T0);
  assert.equal(see(ground(A), T0 + 10 * 60 * MIN).phase, 'origin');
});

// ---------- data sources ----------
const reply = (status, body = { ac: [] }, headers = {}) => new Response(JSON.stringify(body), { status, headers });
async function withFetch(handler, fn) {
  const real = globalThis.fetch, calls = [];
  for (const s of LIVE) Object.assign(s, { gap: 0, nextAt: 0, blockedUntil: 0, backoff: 0 });
  globalThis.fetch = async url => { const h = new URL(url).host; calls.push(h); return handler(h); };
  try { await fn(calls); } finally { globalThis.fetch = real; }
}
const [fi, lol] = LIVE;

test('uses adsb.fi, and only adsb.fi, when it works', () => withFetch(() => reply(200), async calls => {
  assert.equal((await liveFetch('callsign', 'ASA1')).source, 'adsb.fi');
  assert.deepEqual(calls, ['opendata.adsb.fi']);
}));

test('too many requests: switches to the backup and rests the source, longer each time', () =>
  withFetch(h => h.includes('adsb.fi') ? reply(429) : reply(200), async calls => {
    assert.equal((await liveFetch('point', 1, 2, 3)).source, 'adsb.lol');
    near((fi.blockedUntil - Date.now()) / 1000, 10, 1);
    await liveFetch('point', 1, 2, 3);
    assert.equal(calls.filter(h => h.includes('adsb.fi')).length, 1); // left alone while resting
    fi.blockedUntil = 0;
    await liveFetch('point', 1, 2, 3);
    near((fi.blockedUntil - Date.now()) / 1000, 20, 1);
  }));

test('honours the wait a source asks for', () =>
  withFetch(h => h.includes('adsb.fi') ? reply(429, {}, { 'retry-after': '300' }) : reply(200), async () => {
    await liveFetch('point', 1, 2, 3);
    near((fi.blockedUntil - Date.now()) / 1000, 300, 1);
  }));

test('a server hiccup is retried after about 3 seconds', () =>
  withFetch(h => h.includes('adsb.fi') ? reply(500) : reply(200), async () => {
    await liveFetch('point', 1, 2, 3);
    near((fi.blockedUntil - Date.now()) / 1000, 3, 1);
  }));

test('says so when both sources are resting', () => withFetch(() => reply(200), async calls => {
  fi.blockedUntil = lol.blockedUntil = Date.now() + 60e3;
  await assert.rejects(liveFetch('point', 1, 2, 3), /both live data sources are resting/);
  assert.equal(calls.length, 0);
}));

// ---------- web server ----------
test('serves the page and its modules, and nothing outside public/', async () => {
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const js = await fetch(`${base}/js/geo.js`);
    assert.equal(js.status, 200); assert.match(js.headers.get('content-type'), /javascript/);
    assert.match((await fetch(base)).headers.get('content-security-policy'), /script-src 'self'/);
    assert.notEqual((await fetch(`${base}/..%2fserver.js`)).status, 200);
    assert.equal((await fetch(`${base}/api/aircraft?lat=999&lon=0`)).status, 400);
  } finally { server.closeAllConnections(); server.close(); }
});
