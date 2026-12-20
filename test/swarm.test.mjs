import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SwarmLayer, parseSegments } from '../js/swarm.js';

// Two plates, times 0..2. Plate 0 never moves; plate 1 is rotated 90 deg about z at
// every time after the present (a stand-in for a real rotation table).
function quats() {
  const q = new Float32Array(2 * 3 * 4);
  const s = Math.SQRT1_2;
  for (let t = 0; t < 3; t++) {
    q.set([0, 0, 0, 1], (0 * 3 + t) * 4);
    q.set(t === 0 ? [0, 0, 0, 1] : [0, 0, s, s], (1 * 3 + t) * 4);
  }
  return q;
}

function layer() {
  const manifest = { count: 3, times: [0, 1, 2], plate_ids: [0, 7],
    classes: ['sea', 'hot'], lonScale: 32767 / 180, latScale: 32767 / 90 };
  // Segment 0: on plate 0 from 2 Ma to 1 Ma. Segment 1: the same point on plate 7
  // (index 1) from 0 Ma. Segment 2: a 'hot' point on plate 7, 2..0 Ma.
  const segments = {
    lon: Int16Array.from([0, 0, 0]),
    lat: Int16Array.from([0, 0, 0]),
    plate: Uint16Array.from([0, 1, 1]),
    from: Int16Array.from([2, 0, 2]),
    to: Int16Array.from([1, 0, 0]),
    birth: Int16Array.from([2, 2, 2]),
    cls: Uint8Array.from([0, 0, 1]),
  };
  return new SwarmLayer(manifest, segments, quats(), {
    classes: [{ key: 'sea', colourBy: 'age' }, { key: 'hot', colour: '#ff0000', fallback: 'sea' }],
    ramp: { stops: ['#000000', '#ffffff'], min: 0, max: 2 },
  });
}

test('a segment is live only inside its [to, from] window', () => {
  const L = layer();
  L.setTime(2);
  assert.equal(L.nLive, 2);
  assert.deepEqual(L.liveCounts(), [1, 1]);
  L.setTime(0);
  assert.equal(L.nLive, 2);
  assert.deepEqual(Array.from(L.live.slice(0, 2)), [1, 2]);
});

test('positions are the plate rotation of home', () => {
  const L = layer();
  L.setTime(1);
  // Segment 2 rides plate 7, rotated 90 deg about z: (1,0,0) -> (0,1,0).
  const k = Array.from(L.live.slice(0, L.nLive)).indexOf(2);
  assert.ok(Math.abs(L.xyz[k * 3] - 0) < 1e-6);
  assert.ok(Math.abs(L.xyz[k * 3 + 1] - 1) < 1e-6);
});

test('a class switched off falls back to its fallback class', () => {
  const L = layer();
  L.classOn[1] = false;
  assert.equal(L._drawnClass(1), 0);
  L.classOn[0] = false;
  assert.equal(L._drawnClass(1), -1);
});

test('optional columns: source and level follow the fixed seven', () => {
  const n = 2;
  const bytes = n * (2 + 2 + 2 + 2 + 2 + 2 + 1 + 2 + 1);
  const buf = new ArrayBuffer(bytes);
  const u8 = new Uint8Array(buf);
  // source column starts after 6 int16 columns and 1 uint8 column.
  const o = n * 12 + n;
  new DataView(buf).setUint16(o, 7, true);
  new DataView(buf).setUint16(o + 2, 9, true);
  u8[o + 4] = 3;
  u8[o + 5] = 255;
  const s = parseSegments(buf, n, ['source', 'level']);
  assert.deepEqual(Array.from(s.source), [7, 9]);
  assert.deepEqual(Array.from(s.level), [3, 255]);
});

test('density keeps points whose level reaches it', () => {
  const L = layer();
  L.s.level = Uint8Array.from([0, 0, 2]);
  L.setTime(2);
  assert.equal(L.nLive, 2);
  L.setDensity(1);
  assert.equal(L.nLive, 1);
  assert.equal(L.live[0], 2);
});

test('pick finds the nearest drawn dot and names its source', () => {
  const L = layer();
  L.sources = [{ name: 'Iceland', detail: 'a hotspot' }];
  L.s.source = Uint16Array.from([0, 0, 0]);
  L.setTime(2);
  const ctx = { save() {}, restore() {}, beginPath() {}, rect() {}, arc() {}, moveTo() {},
    fill() {}, stroke() {} };
  const projector = { project: (v) => [100 + v[0] * 10, 100 + v[1] * 10] };
  L.draw(ctx, projector);
  const hit = L.pick(110, 100);
  assert.ok(hit);
  assert.equal(hit.point.source, 'Iceland');
  assert.equal(hit.point.age, 0);
  assert.equal(L.pick(300, 300), null);
});

test('onsets hide a keyed source before its onset, or demote it to its fallback', () => {
  const L = layer();
  // Segments 0/1 come from an unkeyed source; segment 2 ('hot', fallback 'sea') from
  // the keyed one.
  L.sources = [{ name: 'none' }, { name: 'Iceland', key: 'Iceland' }];
  L.s.source = Uint16Array.from([0, 0, 1]);
  L.setTime(2);
  L.setOnsets((k) => (k === 'Iceland' ? 1 : undefined));
  assert.deepEqual(L.liveCounts(), [2, 0]);      // born 2 Ma, onset 1 Ma: demoted
  L.setOnsets(() => 5);
  assert.deepEqual(L.liveCounts(), [1, 1]);
  L.classes[1].fallback = null;
  L.fallbackOf[1] = -1;
  L.setOnsets(() => null);                       // never erupts, no fallback: hidden
  assert.equal(L.nLive, 1);
});
