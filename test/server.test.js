// Tests for the server's flight tracking and data-source handling. Nothing goes online:
// fetch is replaced with a stand-in.
const test = require('node:test');
const assert = require('node:assert/strict');
process.env.DATA_DIR = require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'flight-radar-test-'));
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

// ---------- sending only what's new ----------
test('a page keeps complete flight paths while being sent only the new points', async () => {
  const { pathKeeper } = await import('../public/js/paths.js');
  const { flightsSince } = require('../server.js');
  const route = { cs: 'PATH1', pts: [A, B, C] }, w = { icao: 'KGEG', flights: new Map() };
  const see = (ac, t) => w.flights.set('PATH1', updateFlight(w, ac, route, t));
  const keeper = pathKeeper(), sizes = [];
  const load = (icao = 'KGEG') => {
    const since = +new URL(keeper.url(icao), 'http://x').searchParams.get('since');
    // the newest number any point has is what the server reports as seq
    const st = flightState.get('PATH1'), j = JSON.parse(JSON.stringify({ flights: flightsSince(w, since), seq: Math.max(st.rebuilt, ...st.seqs) }));
    sizes.push((j.flights[0].trail || j.flights[0].add).length);
    keeper.fill(icao, j);
    return j.flights[0].trail;
  };
  const actual = () => flightState.get('PATH1').trail;
  for (let i = 0; i <= 20; i++) { see(flying(between(A, B, .02 * i + .1)), T0 + i * MIN); assert.deepEqual(load(), actual()); }
  assert.deepEqual(sizes, Array(21).fill(1));
  assert.deepEqual(load(), actual()); assert.equal(sizes.at(-1), 0);      // nothing new
  load('KSEA'); assert.equal(sizes.at(-1), 21);                           // other airport: starts over
  load('KGEG');
  for (let i = 0; i < 850; i++) see(flying({ lat: 47.5 + (i % 2) * .05, lon: -120 + i * .001 }), T0 + 21 * MIN + i * 1000);
  assert.ok(actual().length < 800); assert.deepEqual(load(), actual());   // old part was thinned out
  see(ground(B), T0 + 60 * MIN); see(ground(B), T0 + 76 * MIN); see(flying(between(B, C, .1)), T0 + 77 * MIN);
  assert.ok(actual().length < 5); assert.deepEqual(load(), actual());     // next leg: new path
});

test('a page that missed points asks for the whole path again', async () => {
  const { pathKeeper } = await import('../public/js/paths.js');
  const k = pathKeeper();
  k.url('KGEG');
  k.fill('KGEG', { seq: 50, flights: [{ cs: 'X', trail: [[1, 1]] }] });
  assert.match(k.url('KGEG'), /since=50$/);
  k.fill('KGEG', { seq: 60, flights: [{ cs: 'X', add: [[4, 4]], points: 4 }] });
  assert.match(k.url('KGEG'), /since=0$/);
});

test('unviewed airports are checked every 30 s, viewed ones every time', () => {
  const { pollDue } = require('../server.js');
  const polls = viewed => { const w = { viewed, polled: 0 }; let c = 0; for (let t = T0; t < T0 + 10 * MIN; t += 5000) if (pollDue(w, t)) { w.polled = t; c++; } return c; };
  assert.equal(polls(0), 20);
  assert.equal(polls(T0 + 10 * MIN), 120);
});

test('flight status: a landing nobody saw is reported as likely, a lost signal is not', () => {
  const { flightStatus } = require('../server.js');
  const status = (...sightings) => {
    const route = { cs: `ST${++n}`, pts: [A, B] }, w = { icao: 'KGEG', flights: new Map(), byCs: new Map([[`ST${n}`, route]]) };
    let t; for (const [ac, at] of sightings) { updateFlight(w, ac, route, at); t = at; }
    return after => flightStatus(w, route.cs, t + after * MIN); // not in w.flights: it has vanished
  };
  const low = status([flying(between(A, B, .9)), T0], [flying(between(A, B, .99), { alt_baro: 3200 }), T0 + 4 * MIN]);
  assert.equal(low(1), null);                                   // only just lost
  assert.equal(low(2).phase, 'arrived'); assert.equal(low(2).likely, true); assert.equal(low(2).landed, T0 + 4 * MIN);
  assert.equal(low(200), null);                                 // too long ago to say
  const near = status([flying(between(A, B, .9), { alt_baro: 9000 }), T0]); // lost about 19 nm out
  assert.equal(near(3), null); assert.equal(near(20).likely, true);
  assert.equal(status([flying(between(A, B, .5)), T0])(60), null); // lost mid-route
});

// ---------- published route out of date ----------
const ORD = { icao: 'KORD', iata: 'ORD', lat: 41.978, lon: -87.904, elev: 680 }, SLC = { icao: 'KSLC', iata: 'SLC', lat: 40.788, lon: -111.978, elev: 4227 };
test('a plane near the route but flying elsewhere is not taken for it (DAL1979)', () => {
  const see = flight(ORD, SLC), spot = { lat: 40.5017, lon: -90.4168 };
  assert.equal(see(flying(spot, { track: 143, alt_baro: 37000, gs: 553 }), T0, 'KSLC'), null);
  assert.equal(see(flying(spot, { track: 275 }), T0 + MIN, 'KSLC').dir, 'in'); // right way: accepted
});

test('turning away later: dropped if never seen leaving, flagged if it was, ignored if brief', () => {
  const turnBack = see => { let f; for (let i = 0; i <= 5; i++) f = see(flying(between(ORD, SLC, .5 - i * .01), { track: 90 }), T0 + (60 + i) * MIN, 'KSLC'); return f; };
  const guessed = flight(ORD, SLC);
  guessed(flying(between(ORD, SLC, .5), { track: 270 }), T0 + 59 * MIN, 'KSLC');
  assert.equal(turnBack(guessed), null);
  const seen = flight(ORD, SLC);
  seen(ground(ORD), T0, 'KSLC'); seen(flying(between(ORD, SLC, .03), { track: 270 }), T0 + MIN, 'KSLC');
  for (let i = 1; i < 6; i++) seen(flying(between(ORD, SLC, i * .1), { track: 270 }), T0 + i * 10 * MIN, 'KSLC');
  const f = turnBack(seen);
  assert.equal(f.off, true); assert.equal(f.eta, null);
  const back = seen(flying(between(ORD, SLC, .46), { track: 270 }), T0 + 66 * MIN, 'KSLC');
  assert.ok(!back.off); assert.ok(back.eta);
});

// ---------- second route source ----------
test('wrong published route: uses the second source if its route fits', async () => {
  const { pollWatcher, flightStatus, SECOND } = require('../server.js');
  SECOND.gap = 0;
  const BOS = { icao: 'KBOS', iata: 'BOS', lat: 42.364, lon: -71.005, elev: 20 };
  const db = (icao, lat, lon) => ({ icao_code: icao, iata_code: icao.slice(1), name: icao, municipality: icao, latitude: lat, longitude: lon, elevation: 0 });
  const ordNassau = { origin: db('KORD', 41.978, -87.904), destination: db('MYNN', 25.039, -77.466) };
  const answers = { RA1: ordNassau, RB1: ordNassau, RC1: { origin: db('KSEA', 47.4, -122.3), destination: db('KORD', 41.978, -87.904) }, RD1: null };
  const watch = (apt, cs) => { const e = { cs, pts: [ORD, BOS] }; return { icao: apt.icao, apt, list: [e], byCs: new Map([[cs, e]]), flights: new Map(), alerts: new Set(), cursor: 0 }; };
  let plane, asked = [];
  const settle = () => new Promise(r => setTimeout(r, 30));
  const real = globalThis.fetch;
  for (const s of LIVE) Object.assign(s, { gap: 0, nextAt: 0, blockedUntil: 0 });
  globalThis.fetch = async u => {
    if (u.includes('adsbdb')) { const cs = u.split('/').pop(); asked.push(cs); return answers[cs] ? reply(200, { response: { flightroute: answers[cs] } }) : reply(404, {}); }
    return u.includes('opensky') ? reply(500) : reply(200, { ac: u.includes(plane.flight) ? [plane] : [] });
  };
  try {
    const poll = async (w, cs, p, o) => { plane = { ...flying(p, o), flight: cs }; await pollWatcher(w); await settle(); return w.flights.get(cs); };
    const south = { lat: 37.9, lon: -85.3 }, heading = { track: 150 }; // Chicago to Nassau, listed as Chicago to Boston

    const chicago = watch(ORD, 'RA1');
    assert.equal(await poll(chicago, 'RA1', south, heading), undefined);      // not on the listed route
    const f = await poll(chicago, 'RA1', south, heading);                     // corrected
    assert.equal(f.dest.icao, 'MYNN'); assert.equal(f.dir, 'out'); assert.equal(f.second, true);

    // at a busy airport, it is asked for again at once, not when the scan next comes round
    const busy = watch(ORD, 'RF1'); answers.RF1 = ordNassau;
    for (let i = 0; i < 3000; i++) { const e = { cs: 'ZZ' + i, pts: [ORD, BOS] }; busy.list.push(e); busy.byCs.set(e.cs, e); }
    await poll(busy, 'RF1', south, heading);
    assert.equal((await poll(busy, 'RF1', south, heading)).dest.icao, 'MYNN');

    const boston = watch(BOS, 'RB1');                                         // never was going to Boston
    await poll(boston, 'RB1', south, heading); assert.equal(await poll(boston, 'RB1', south, heading), undefined);
    assert.equal(flightStatus(boston, 'RB1', Date.now()).dest.icao, 'MYNN');

    for (const cs of ['RC1', 'RD1']) {                                        // answer doesn't fit / no answer
      const w = watch(ORD, cs);
      for (let i = 0; i < 4; i++) assert.equal(await poll(w, cs, south, heading), undefined);
    }
    const good = watch(ORD, 'RE1');                                           // listed route is fine: don't ask
    assert.equal((await poll(good, 'RE1', between(ORD, BOS, .5), { track: 90 })).dest.icao, 'KBOS');
    assert.deepEqual(asked, ['RA1', 'RF1', 'RB1', 'RC1', 'RD1']);                    // each asked once
  } finally { globalThis.fetch = real; }
});

test('second source: a rest after trouble, and the answer is not remembered', async () => {
  const { lookupSecondRoute, SECOND } = require('../server.js');
  let calls = 0; const real = globalThis.fetch; globalThis.fetch = async () => { calls++; return reply(429); };
  try {
    SECOND.restUntil = 0;
    assert.equal(await lookupSecondRoute('RX1'), undefined); assert.equal(await lookupSecondRoute('RX2'), undefined);
    assert.equal(calls, 1);
    SECOND.restUntil = 0; globalThis.fetch = async () => reply(404);
    assert.equal(await lookupSecondRoute('RX1'), null);
  } finally { globalThis.fetch = real; SECOND.restUntil = 0; }
});

// ---------- alerts by flight number ----------
test('typed flight numbers are understood', () => {
  const { parseFlight } = require('../server.js');
  const p = t => { const r = parseFlight(t); return r && `${r.airline} ${r.num}`; };
  assert.equal(p('dl 1979'), 'DL 1979'); assert.equal(p('DL0123'), 'DL 123'); assert.equal(p('DAL1979'), 'DAL 1979');
  assert.equal(p('B6 1234'), 'B6 1234'); assert.equal(p('9E5021'), '9E 5021'); assert.equal(p('Delta 1979'), 'DELTA 1979');
  assert.equal(p('SKW385A'), 'SKW 385A'); assert.equal(p('KLC42U'), 'KLC 42U');
  for (const bad of ['N821DN', 'N12345', '1979', 'KUNV', '', 'DL', 'NONSENSE12']) assert.equal(p(bad), null, bad);
});

test('finding a typed flight: waits if unseen, shows it live, offers partner airlines and both legs', async t => {
  const fs = require('node:fs'), path = require('node:path');
  for (const f of ['airports.csv', 'routes.csv.gz']) { // real lists if this computer has them, else skip
    const src = path.join(__dirname, '..', f); if (!fs.existsSync(src)) return t.skip('no downloaded lists here');
    fs.copyFileSync(src, path.join(process.env.DATA_DIR, f));
  }
  const { findFlight, typed, SECOND } = require('../server.js');
  SECOND.gap = 0; SECOND.restUntil = 0;
  let planes = []; const real = globalThis.fetch;
  for (const s of LIVE) Object.assign(s, { gap: 0, nextAt: 0, blockedUntil: 0 });
  globalThis.fetch = async u => u.includes('adsbdb') ? reply(404, {}) : reply(200, { ac: planes.filter(p => u.includes(p.flight)) });
  try {
    const unseen = await findFlight('UA5327');
    const skw = unseen.flights.find(f => f.cs === 'SKW5327');
    assert.ok(skw); assert.ok(!skw.legs[0].live); assert.equal(skw.partner, true);
    assert.ok(typed.byCs.has('SKW5327'));
    assert.deepEqual((await findFlight('hello')).bad, true);
    const r = typed.byCs.get('SKW5327').pts; typed.byCs.clear();
    planes = [{ ...flying(between(r[0], r[1], .5), { track: 270 }), flight: 'SKW5327' }];
    const live = await findFlight('UA5327');
    assert.equal(live.flights[0].cs, 'SKW5327'); assert.equal(live.flights[0].legs[0].live.phase, 'air');
  } finally { globalThis.fetch = real; }
});
