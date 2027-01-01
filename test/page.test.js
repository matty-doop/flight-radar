// Tests for the page's logic (public/js). Run with: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const load = f => import(`../public/js/${f}.js`);
const near = (a, b, tol) => assert.ok(Math.abs(a - b) <= tol, `${a} is not within ${tol} of ${b}`);

const KGEG = { icao: 'KGEG', iata: 'GEG', lat: 47.6199, lon: -117.5338, elev: 2376 };
const KSEA = { icao: 'KSEA', iata: 'SEA', lat: 47.449, lon: -122.309, elev: 433 };

test('distance, bearing and angle difference', async () => {
  const { distNm, bearing, angDiff, gcLine } = await load('geo');
  near(distNm(KGEG.lat, KGEG.lon, KSEA.lat, KSEA.lon), 194, 2);
  near(bearing(47, -117, 48, -117), 0, 0.01);
  near(bearing(0, 0, 0, 1), 90, 0.01);
  assert.equal(angDiff(350, 10), 20);
  assert.equal(angDiff(10, 350), 20);
  assert.equal(angDiff(0, 180), 180);
  const line = gcLine([KGEG.lat, KGEG.lon], [KSEA.lat, KSEA.lon]);
  near(line[0][0], KGEG.lat, 1e-6); near(line.at(-1)[1], KSEA.lon, 1e-6);
});

test('plane kind from type code', async () => {
  const { kindOf } = await load('aircraft');
  const expected = {
    heavy: ['B77W', 'B789', 'B748', 'A333', 'A359', 'A388', 'MD11', 'C17'],
    jet: ['B738', 'B39M', 'A320', 'A21N', 'A19N', 'B752', 'BCS3', 'MD90', 'MD83'],
    regional: ['CRJ9', 'E75L', 'E190', 'E145', 'BCS1', 'J328'],
    propliner: ['DH8D', 'AT76', 'SF34'],
    prop: ['PC12', 'C208', 'BE20', 'B350', 'TBM9', 'C130'],
    biz: ['GLF5', 'GLEX', 'GL7T', 'C56X', 'CL60', 'LJ45', 'PC24', 'H25B', 'E55P', 'C25B'],
    light: ['C172', 'C182', 'P28A', 'SR22', 'DA40', 'BE36', 'GLID'],
    heli: ['R44', 'EC35', 'H60', 'B407', 'AS50', 'S76'],
  };
  const wrong = [];
  for (const [kind, types] of Object.entries(expected))
    for (const t of types) if (kindOf({ t }) !== kind) wrong.push(`${t}: ${kindOf({ t })}, should be ${kind}`);
  assert.deepEqual(wrong, []);
});

test('plane kind falls back to the broadcast category', async () => {
  const { kindOf } = await load('aircraft');
  assert.equal(kindOf({ category: 'A7' }), 'heli');
  assert.equal(kindOf({ category: 'A5' }), 'heavy');
  assert.equal(kindOf({ category: 'A1' }), 'light');
  assert.equal(kindOf({}), 'jet');
});

test('airliner types are recognised, others are not', async () => {
  const { AIRLINER } = await load('aircraft');
  for (const t of ['A19N', 'A20N', 'A21N', 'B738', 'B38M', 'E75L', 'CRJ7', 'BCS3', 'DH8D', 'AT76', 'A359']) assert.ok(AIRLINER.test(t), t);
  for (const t of ['C172', 'GLF5', 'PC12', 'B407', 'BE36', '']) assert.ok(!AIRLINER.test(t), t);
});

const ctx = (over = {}) => ({ apt: KGEG, routes: new Map(), tags: new Map(), wasGroundAtApt: new Map(), ...over });
const T0 = 1_800_000_000_000;

test('direction from the published route', async () => {
  const { classify } = await load('traffic');
  const ac = { hex: 'a', flight: 'ASA1  ', lat: 47.5, lon: -120, alt_baro: 30000 };
  const go = (codes, extra) => classify({ ...ac, ...extra }, ctx({ routes: new Map([['ASA1', { codes }]]) }), T0);
  assert.deepEqual(go(['KSEA', 'KGEG']), { dir: 'in', sure: true });
  assert.deepEqual(go(['KGEG', 'KSEA']), { dir: 'out', sure: true });
  assert.equal(go(['KSEA', 'KGEG', 'KBOI'], { baro_rate: -900 }).dir, 'in');
  assert.equal(go(['KSEA', 'KGEG', 'KBOI'], { baro_rate: 900 }).dir, 'out');
  assert.equal(go(['KSEA', 'KBOI']), null);
});

test('direction guessed for planes with no route', async () => {
  const { classify } = await load('traffic');
  const south = { hex: 'b', lat: KGEG.lat - 8 / 60, lon: KGEG.lon, alt_baro: 4500 }; // 8 nm south
  assert.deepEqual(classify({ ...south, track: 0, baro_rate: -700 }, ctx(), T0), { dir: 'in', sure: false });
  assert.deepEqual(classify({ ...south, track: 180, baro_rate: 900 }, ctx(), T0), { dir: 'out', sure: false });
  assert.equal(classify({ ...south, track: 90, baro_rate: 0 }, ctx(), T0), null); // just passing
  assert.equal(classify({ ...south, track: 0, baro_rate: -700, alt_baro: 35000 }, ctx(), T0), null);
});

test('a plane seen on the field, then flying, counts as outbound for a while', async () => {
  const { classify } = await load('traffic');
  const c = ctx(), at = { hex: 'c', lat: KGEG.lat, lon: KGEG.lon };
  assert.equal(classify({ ...at, alt_baro: 'ground' }, c, T0).dir, 'gnd');
  const up = { hex: 'c', lat: KGEG.lat + 0.1, lon: KGEG.lon, alt_baro: 4000, track: 90 };
  assert.equal(classify(up, c, T0 + 5 * 60e3).dir, 'out');
  const far = { ...up, lat: KGEG.lat + 2 };
  assert.equal(classify(far, c, T0 + 20 * 60e3).dir, 'out');  // remembered
  assert.equal(classify(far, c, T0 + 60 * 60e3), null);       // forgotten
});

test('filters', async () => {
  const { passes } = await load('traffic');
  const S = { mode: 'both', hideGround: false, altMin: '', altMax: '', search: '' };
  const ac = { hex: 'abc123', flight: 'SWA12', r: 'N1SW', t: 'B738', lat: 1, lon: 1, alt_baro: 9000, _c: { dir: 'in' } };
  const ok = (s, a) => passes({ ...ac, ...a }, { ...S, ...s }, KGEG);
  assert.ok(ok({}));
  assert.ok(ok({ mode: 'in' })); assert.ok(!ok({ mode: 'out' }));
  assert.ok(!ok({}, { _c: null })); assert.ok(ok({ mode: 'all' }, { _c: null }));
  assert.ok(ok({ altMin: '8000', altMax: '10000' })); assert.ok(!ok({ altMin: '9500' })); assert.ok(!ok({ altMax: '5000' }));
  assert.ok(!ok({ hideGround: true }, { alt_baro: 'ground' }));
  assert.ok(ok({ search: 'swa b738' })); assert.ok(!ok({ search: 'swa a320' }));
});

test('gliding: speed, turns and limits', async () => {
  const { guess } = await load('motion');
  const f = { lat: 47, lon: -117, t: T0, gs: 360, trk: 0, gnd: false, rate: 0 };
  const nm = p => (p[0] - 47) * 60;
  near(nm(guess(f, T0 + 10e3)), 1, 0.001);                 // 360 kt = 1 nm in 10 s
  near(nm(guess(f, T0 + 600e3)), 4.5, 0.001);              // stops after 45 s
  assert.deepEqual(guess(f, T0 - 5000), [47, -117]);       // never backwards
  assert.ok(guess({ ...f, rate: 3 }, T0 + 20e3)[1] > -117); // right turn goes east
  const g = { ...f, gs: 20, gnd: true };
  near(nm(guess(g, T0 + 60e3)), 20 * 0.7 * 5 / 3600, 1e-6); // taxiing: 70% speed, 5 s at most
  assert.deepEqual(guess({ ...g, gs: 2 }, T0 + 5e3), [47, -117]); // parked
});

test('gliding: eases onto a new position, jumps if far off', async () => {
  const { setFix, placeOf } = await load('motion');
  const ac = { lat: 47, lon: -117, _rx: T0, gs: 360, track: 0, alt_baro: 9000 };
  const m = {};
  setFix(m, ac, T0);
  const t1 = T0 + 5000, before = placeOf(m, t1);
  setFix(m, { ...ac, lat: 47.01, _rx: t1 }, t1);
  const after = placeOf(m, t1);
  near(after[0], before[0], 1e-9); near(after[1], before[1], 1e-9); // no visible jump
  near(placeOf(m, t1 + 1500)[0], 47.01 + 360 * 1.5 / 3600 / 60, 1e-6); // settled
  setFix(m, { ...ac, lat: 49, _rx: t1 + 2000 }, t1 + 2000);
  assert.equal(placeOf(m, t1 + 2000)[0], 49);
});

test('trip text', async () => {
  const { timing, fmtDur, routeText } = await load('format');
  assert.equal(fmtDur(125), '2h 05m'); assert.equal(fmtDur(5), '5 min'); assert.equal(fmtDur(-3), '0 min');
  const w = { orig: KSEA, dest: KGEG, estMin: 41 };
  assert.match(timing({ gs: 12, _w: { ...w, phase: 'origin' } }), /^Taxiing at SEA/);
  assert.match(timing({ gs: 0, _w: { ...w, phase: 'origin' } }), /^On the ground at SEA/);
  assert.match(timing({ _w: { ...w, phase: 'air', takeoff: T0, takeoffEst: true, eta: T0 + 30 * 60e3 } }, T0), /^Left SEA ~.*ETA GEG .*\(30 min\)$/);
  assert.equal(routeText({ _w: w }, new Map()), 'SEA → GEG');
});

// ---------- alerts ----------
const MIN = 60e3;
const alertFor = (...want) => ({ cs: 'ASA1', airport: 'KGEG', orig: KSEA, dest: KGEG, want, made: T0 });
const air = (etaMin, o = {}) => ({ phase: 'air', orig: KSEA, dest: KGEG, takeoff: T0, eta: T0 + etaMin * MIN, ...o });

test('alerts go off once each, in order, through a whole flight', async () => {
  const { check } = await load('alertRules');
  let a = alertFor('takeoff', 'soon', 'landed'); const log = [];
  for (const s of [{ phase: 'origin', orig: KSEA, dest: KGEG }, null, air(45), air(45), air(21), air(20), air(8), null,
    { phase: 'arrived', orig: KSEA, dest: KGEG, landed: T0 }, { phase: 'arrived', orig: KSEA, dest: KGEG, landed: T0 }]) {
    const r = check(a, s, T0); a = { ...a, want: r.want }; log.push(r.go.map(g => g.event).join());
  }
  assert.deepEqual(log, ['', '', 'takeoff', '', '', 'soon', '', '', 'landed', '']);
});

test('alert wording', async () => {
  const { check } = await load('alertRules');
  const title = (a, s) => check(a, s, T0).go[0].title;
  assert.equal(title(alertFor('takeoff'), air(45)), 'ASA1 has taken off from SEA');
  assert.equal(title(alertFor('soon'), air(18)), 'ASA1 arrives at GEG in 18 min');
  assert.equal(title(alertFor('landed'), { phase: 'arrived', orig: KSEA, dest: KGEG, landed: T0 }), 'ASA1 has landed at GEG');
  assert.equal(title(alertFor('landed'), { phase: 'arrived', likely: true, orig: KSEA, dest: KGEG, landed: T0 }), 'ASA1 has probably landed at GEG');
});

test('alerts: next leg means it landed, other trips are ignored, old ones expire', async () => {
  const { check, available } = await load('alertRules');
  const KBOI = { icao: 'KBOI', iata: 'BOI' };
  assert.deepEqual(check(alertFor('landed'), air(60, { orig: KGEG, dest: KBOI }), T0).go.map(g => g.event), ['landed']);
  assert.deepEqual(check(alertFor('takeoff', 'landed'), air(60, { orig: KBOI, dest: KSEA }), T0), { go: [], want: ['takeoff', 'landed'] });
  assert.deepEqual(check(alertFor('takeoff'), null, T0 + 23 * 60 * MIN).want, ['takeoff']);
  assert.deepEqual(check(alertFor('takeoff'), null, T0 + 25 * 60 * MIN).want, []);
  assert.deepEqual(available({ phase: 'origin' }, T0), ['takeoff', 'soon', 'landed']);
  assert.deepEqual(available(air(50), T0), ['soon', 'landed']);
  assert.deepEqual(available(air(10), T0), ['landed']);
  assert.deepEqual(available({ phase: 'arrived' }, T0), []);
});

test('an out-of-date published route is not used or shown', async () => {
  const { classify, routeFits } = await load('traffic'), { routeText, timing } = await load('format');
  const ORD = { icao: 'KORD', iata: 'ORD', lat: 41.978, lon: -87.904 }, SLC = { icao: 'KSLC', iata: 'SLC', lat: 40.788, lon: -111.978 };
  const r = { codes: ['KORD', 'KSLC'], airports: [ORD, SLC] }, routes = new Map([['DAL1979', r]]);
  const ac = { hex: 'd', flight: 'DAL1979', lat: 40.5017, lon: -90.4168, track: 143, alt_baro: 37000 };
  assert.equal(routeFits(ac, r), false); assert.equal(routeFits({ ...ac, track: 275 }, r), true);
  assert.equal(routeText(ac, routes), ''); assert.equal(routeText({ ...ac, track: 275 }, routes), 'ORD → SLC');
  assert.equal(classify(ac, ctx({ apt: { ...ORD, elev: 680 }, routes }), T0), null);
  assert.match(timing({ _w: { orig: ORD, dest: SLC, phase: 'air', takeoff: T0, off: true } }), /heading away from SLC/);
});

test('alerts: says so when the flight turns out to be going somewhere else', async () => {
  const { check } = await load('alertRules');
  const r = check(alertFor('soon', 'landed'), air(60, { dest: { icao: 'MYNN', iata: 'NAS' } }), T0);
  assert.deepEqual(r.want, []); assert.equal(r.go[0].title, "ASA1 isn't flying SEA → GEG today"); assert.match(r.go[0].body, /SEA → NAS/);
});

test('a route the plane is nowhere near does not fit, even flying the right way (UAL503)', async () => {
  const { routeFits } = await load('traffic');
  const r = { airports: [{ icao: 'KRDU', lat: 35.878, lon: -78.787 }, { icao: 'KEWR', lat: 40.693, lon: -74.169 }] };
  assert.equal(routeFits({ lat: 41.2, lon: -88.6, track: 90, alt_baro: 17275 }, r), false);
  assert.equal(routeFits({ lat: 38.3, lon: -76.6, track: 40, alt_baro: 30000 }, r), true);
});

test('alerts by number: follow the flight onto another route, and can be for a later leg', async () => {
  const { check } = await load('alertRules');
  const KBOI = { icao: 'KBOI', iata: 'BOI' }, typed = (o, ...want) => ({ ...alertFor(...want), airport: '', ...o });
  const r = check(typed({}, 'soon', 'landed'), air(60, { orig: KBOI, route: ['KBOI', 'KGEG'] }), T0);
  assert.equal(r.route.orig.icao, 'KBOI'); assert.deepEqual(r.want, ['soon', 'landed']); assert.equal(r.go[0].event, 'rerouted');
  // out and back GEG-SEA-GEG, asked about the way back: the way out doesn't count as landed
  const route = ['KGEG', 'KSEA', 'KGEG'], out = air(30, { orig: KGEG, dest: KSEA, route });
  assert.deepEqual(check(typed({}, 'takeoff', 'landed'), out, T0), { go: [], want: ['takeoff', 'landed'] });
  const back = check(typed({}, 'takeoff', 'landed'), air(40, { route }), T0);
  assert.equal(back.seen, true); assert.deepEqual(back.go.map(g => g.event), ['takeoff']);
});
