// The click-to-trace stepper on a two-plate toy world: plate 1 west of 0 deg moving east
// at 1 deg/Myr into plate 2 (fixed). Checks the pygplates-style stop test and its
// classification by whether the two plates meet at a subduction zone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TopologyTracer } from '../js/tracer.js';
import { quatFromPoleAngle } from '../js/rotations.js';

function world(subductionPairs) {
  const res = 10, nlon = 36, nlat = 18, times = [0, 1, 2, 3];
  const grid = new Uint16Array(nlon * nlat);
  for (let r = 0; r < nlat; r++) for (let c = 0; c < nlon; c++) {
    grid[r * nlon + c] = c < 18 ? 1 : 2;              // index 1 = plate 101, 2 = plate 202
  }
  const rot = new Float32Array(2 * times.length * 4);
  times.forEach((t, j) => {
    // plate 101: position at t is the present position rotated west by t deg
    rot.set(quatFromPoleAngle(0, 90, -t), (0 * times.length + j) * 4);
    rot.set([0, 0, 0, 1], (1 * times.length + j) * 4);
  });
  const manifest = {
    resolution: res, nlon, nlat, times, plate_ids: [101, 202], frames: [],
    subduction_pairs: subductionPairs,
    deactivate: { velocity_delta_km_myr: 7, distance_to_boundary_km_myr: 10 },
  };
  const tr = new TopologyTracer(manifest, '', rot);
  tr.grid = async () => grid;
  return tr;
}

test('a point carried into a plate it meets at a trench is consumed, then rides it', async () => {
  const tr = world({ 0: [[101, 202]], 1: [[101, 202]], 2: [[101, 202]], 3: [[101, 202]] });
  const r = await tr.trace(-1.5, 0, 3);
  const c = r.events.find((e) => e.kind === 'consumed');
  assert.ok(c, 'consumed');
  assert.equal(c.from, 101);
  assert.equal(c.to, 202);
  assert.equal(c.time, 1);
  assert.ok(Math.abs(c.rate - 11.1) < 0.2, `rate ${c.rate}`);   // 1 deg/Myr = 11.1 cm/yr
  assert.equal(r.end.plate, 202);
  assert.ok(Math.abs(r.end.lon - 0.5) < 1e-6);                 // held on plate 202 after
});

test('the same crossing without a subduction zone is a reorganisation', async () => {
  const tr = world({});
  const r = await tr.trace(-1.5, 0, 3);
  assert.equal(r.events[0].kind, 'reorganised');
  assert.ok(!r.events.some((e) => e.kind === 'consumed'));
});

test('a point that stays on its plate just rides it', async () => {
  const tr = world({});
  const r = await tr.trace(-30, 10, 3);
  assert.equal(r.events.length, 0);
  assert.ok(Math.abs(r.end.lon - -27) < 1e-6);
  assert.ok(Math.abs(r.end.lat - 10) < 1e-6);
});
