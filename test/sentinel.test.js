import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Tracker, iou, speed } from '../src/tracker.js';
import { evaluate, pointInPolygon, DEFAULT_CONFIG } from '../src/rules.js';
import { AlertManager } from '../src/alerts.js';
import { simulate, SIM_ZONES, SCENARIO_SECONDS } from '../src/simulator.js';

const B = (x, y, w, h) => ({ x, y, w, h });
const D = (label, box) => ({ label, score: 0.9, box });

// ── tracker ──
test('iou', () => {
  assert.equal(iou(B(0, 0, 1, 1), B(0, 0, 1, 1)), 1);
  assert.equal(iou(B(0, 0, 1, 1), B(2, 2, 1, 1)), 0);
});

test('tracker keeps IDs across frames and separates labels', () => {
  const tr = new Tracker();
  const a = tr.update([D('person', B(0.1, 0.1, 0.1, 0.3)), D('suitcase', B(0.1, 0.1, 0.1, 0.3))], 0);
  const b = tr.update([D('person', B(0.12, 0.1, 0.1, 0.3)), D('suitcase', B(0.1, 0.1, 0.1, 0.3))], 100);
  assert.deepEqual(a.map((x) => x.id).sort(), b.map((x) => x.id).sort());
  assert.equal(new Set(b.map((x) => x.id)).size, 2);
});

test('tracker creates new IDs for non-overlapping objects and expires stale tracks', () => {
  const tr = new Tracker({ maxAgeMs: 500 });
  tr.update([D('person', B(0, 0, 0.1, 0.2))], 0);
  tr.update([D('person', B(0.8, 0.8, 0.1, 0.2))], 100);
  assert.equal(tr.tracks.size, 2);
  tr.update([], 1000);
  assert.equal(tr.tracks.size, 0);
});

test('tracker matches greedily by best IoU (no ID swaps for crossing neighbours)', () => {
  const tr = new Tracker();
  const [p1, p2] = tr.update([D('person', B(0.1, 0, 0.1, 0.3)), D('person', B(0.25, 0, 0.1, 0.3))], 0);
  const next = tr.update([D('person', B(0.26, 0, 0.1, 0.3)), D('person', B(0.11, 0, 0.1, 0.3))], 100);
  const at = (x) => next.find((t) => Math.abs(t.box.x - x) < 1e-9).id;
  assert.equal(at(0.11), p1.id);
  assert.equal(at(0.26), p2.id);
});

test('speed is ~0 for still objects and positive for movers', () => {
  const tr = new Tracker();
  for (let i = 0; i <= 10; i++) tr.update([D('suitcase', B(0.5, 0.5, 0.05, 0.05)), D('person', B(0.05 * i, 0.2, 0.1, 0.3))], i * 100);
  const [bag, walker] = [...tr.tracks.values()].sort((a) => (a.label === 'suitcase' ? -1 : 1));
  assert.ok(speed(bag) < 0.001);
  assert.ok(speed(walker) > 0.3);
});

// ── rules ──
test('pointInPolygon', () => {
  const sq = [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }];
  assert.equal(pointInPolygon({ x: 0.5, y: 0.5 }, sq), true);
  assert.equal(pointInPolygon({ x: 1.5, y: 0.5 }, sq), false);
});

const zone = (kind) => ({ id: 'z', name: 'Z', kind, polygon: [{ x: 0, y: 0 }, { x: 0.5, y: 0 }, { x: 0.5, y: 1 }, { x: 0, y: 1 }] });

test('intrusion fires when a person\'s feet are inside a restricted zone', () => {
  const tr = new Tracker();
  const st = {};
  assert.deepEqual(evaluate(tr.update([D('person', B(0.6, 0.1, 0.1, 0.3))], 0), [zone('restricted')], 0, st), []);
  const ev = evaluate(tr.update([D('person', B(0.3, 0.1, 0.1, 0.3))], 100), [zone('restricted')], 100, st);
  assert.equal(ev[0].rule, 'intrusion');
});

test('loitering only after the dwell threshold', () => {
  const tr = new Tracker(), st = {};
  let ev;
  for (let t = 0; t <= 9000; t += 500) ev = evaluate(tr.update([D('person', B(0.2, 0.1, 0.1, 0.3))], t), [zone('watch')], t, st);
  assert.equal(ev[0].rule, 'loitering');
  const tr2 = new Tracker(), st2 = {};
  for (let t = 0; t <= 3000; t += 500) ev = evaluate(tr2.update([D('person', B(0.2, 0.1, 0.1, 0.3))], t), [zone('watch')], t, st2);
  assert.deepEqual(ev, []);
});

test('fall requires upright → horizontal sustained for fallSeconds', () => {
  const tr = new Tracker({ iouThreshold: 0.05 }), st = {};
  evaluate(tr.update([D('person', B(0.4, 0.5, 0.1, 0.3))], 0), [], 0, st);
  let ev = evaluate(tr.update([D('person', B(0.35, 0.72, 0.25, 0.08))], 200), [], 200, st);
  assert.deepEqual(ev, []);                                    // not yet sustained
  ev = evaluate(tr.update([D('person', B(0.35, 0.72, 0.25, 0.08))], 1400), [], 1400, st);
  assert.equal(ev[0].rule, 'fall');
});

test('a person who was never upright (e.g. lying on a bench from the start) is not a fall', () => {
  const tr = new Tracker(), st = {};
  let ev;
  for (let t = 0; t <= 3000; t += 500) ev = evaluate(tr.update([D('person', B(0.35, 0.72, 0.25, 0.08))], t), [], t, st);
  assert.deepEqual(ev, []);
});

test('crowding threshold', () => {
  const tr = new Tracker();
  const dets = [0, 1, 2, 3, 4].map((k) => D('person', B(k * 0.2, 0.1, 0.1, 0.3)));
  assert.equal(evaluate(tr.update(dets, 0), [], 0, {})[0].rule, 'crowding');
  assert.deepEqual(evaluate(new Tracker().update(dets.slice(0, 4), 0), [], 0, {}), []);
});

test('unattended bag: still + nobody nearby for unattendedSeconds', () => {
  const tr = new Tracker(), st = {};
  let ev;
  for (let t = 0; t <= 11000; t += 500) ev = evaluate(tr.update([D('suitcase', B(0.5, 0.5, 0.05, 0.05))], t), [], t, st);
  assert.equal(ev[0].rule, 'unattended');
  // with an owner standing next to it, no alert
  const tr2 = new Tracker(), st2 = {};
  for (let t = 0; t <= 11000; t += 500) ev = evaluate(tr2.update([D('suitcase', B(0.5, 0.5, 0.05, 0.05)), D('person', B(0.5, 0.3, 0.1, 0.3))], t), [], t, st2);
  assert.deepEqual(ev, []);
});

// ── alerts ──
test('alert manager dedupes, applies cooldown and logs actions', () => {
  const am = new AlertManager({ cooldownMs: 10000 });
  const e = [{ rule: 'intrusion', severity: 'high', trackId: 1, zoneId: 'z', message: 'm' }];
  assert.equal(am.ingest(e, { camera: 'cam1', t: 0 }).length, 1);
  assert.equal(am.ingest(e, { camera: 'cam1', t: 100 }).length, 0);       // same incident
  assert.equal(am.alerts[0].count, 2);
  assert.equal(am.ingest(e, { camera: 'cam2', t: 100 }).length, 1);       // different camera
  am.act(1, 'dismiss', 200);
  assert.equal(am.ingest(e, { camera: 'cam1', t: 5000 }).length, 0);      // cooling down
  assert.equal(am.ingest(e, { camera: 'cam1', t: 20000 }).length, 1);     // cooldown over
  assert.deepEqual(am.log.map((l) => l.action).reverse(), ['created', 'created', 'dismiss', 'created']);
});

test('queue orders by severity then recency; unknown actions throw', () => {
  const am = new AlertManager();
  am.ingest([{ rule: 'crowding', severity: 'low', trackId: null, message: '' }], { camera: 'a', t: 1 });
  am.ingest([{ rule: 'fall', severity: 'critical', trackId: 2, message: '' }], { camera: 'a', t: 2 });
  am.ingest([{ rule: 'intrusion', severity: 'high', trackId: 3, message: '' }], { camera: 'a', t: 3 });
  assert.deepEqual(am.queue().map((a) => a.rule), ['fall', 'intrusion', 'crowding']);
  assert.throws(() => am.act(1, 'explode', 5));
  am.act(2, 'escalate', 6);
  assert.equal(am.stats().byStatus.escalated, 1);
  assert.ok(JSON.parse(am.exportJSON()).alerts.length === 3);
});

// ── end-to-end on the simulated camera ──
test('the simulated scenario triggers every rule exactly as scripted', () => {
  const tr = new Tracker(), st = {}, am = new AlertManager({ cooldownMs: 120000 });
  for (let t = 0; t < SCENARIO_SECONDS * 1000; t += 200) {
    am.ingest(evaluate(tr.update(simulate(t), t), SIM_ZONES, t, st, DEFAULT_CONFIG), { camera: 'sim', t });
  }
  const rules = new Set(am.alerts.map((a) => a.rule));
  for (const r of ['intrusion', 'loitering', 'fall', 'unattended', 'crowding']) assert.ok(rules.has(r), `missing ${r}`);
  const first = (r) => am.alerts.filter((a) => a.rule === r).at(-1).createdAt / 1000;
  assert.ok(first('intrusion') > 8 && first('intrusion') < 13);
  assert.ok(first('fall') > 28 && first('fall') < 31);
  assert.ok(first('crowding') >= 47);
});
