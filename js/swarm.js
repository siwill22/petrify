/*
 * A swarm: many anonymous points riding the plates along piecewise paths.
 *
 * Written by python/petrify/swarm.py. Each SEGMENT of a point's path rides one plate over
 * a window of time, [to, from] Ma, and is drawn at R(plate, T) . home, where `home` is
 * where that segment would be at the present day on its plate. A seafloor point born at a
 * ridge and carried to a trench is one segment if it never changes plate, several if it
 * does; nothing is stored per time step, which is what keeps a few hundred thousand
 * points down to a few megabytes.
 *
 * Drawing is deliberately plain: each live segment is a small square in its class's
 * colour, or in a ramp over its age (birth - T) when the class says so; once the reader
 * makes the dots big enough to read one by one (3 px and up) they are drawn round. A
 * class may be `hollow` (an outlined dot) and may name a `fallback` class: when the
 * reader turns the class off, its points are drawn as the fallback rather than
 * vanishing, so a highlight can be switched off without leaving holes in the field.
 *
 * What the reader can change at run time: a size multiplier (`scale`), an outline
 * colour for every filled dot (`outline`), the age ramp (setRamp), and, when the payload
 * carries thinning levels, the density (setDensity) -- a point with level L is kept down
 * to a density of 2^-L, so a reader can trade a dense field for fewer, larger dots.
 *
 * pick()/highlight() make a swarm hoverable through hover.js, like a points layer: the
 * screen positions drawn last are what a pick searches, so a pick sees exactly the dots
 * on screen. When the payload names a source per point, info() carries it.
 *
 * Onsets: a source in the manifest may carry a `key` (a hotspot's name, say), and
 * setOnsets() gives each key an onset in Ma. A point born before its source's onset is
 * drawn as its class's fallback if it has one (plume-influenced seafloor reverts to
 * plain seafloor) and is not drawn at all otherwise (a hotspot's products from before
 * it started erupting). The payload holds every point that COULD exist; the reader
 * decides which do.
 */

import { quatSlerp, quatToMat3 } from './rotations.js';
import { hexToRgb } from './colour.js';

const DEG = Math.PI / 180;
const ROUND_FROM_PX = 3;

async function fetchGunzip(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  const raw = new Uint8Array(await res.arrayBuffer());
  if (!(raw.length > 2 && raw[0] === 0x1f && raw[1] === 0x8b)) return raw.buffer;
  const stream = new Blob([raw]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Response(stream).arrayBuffer();
}

/**
 * Split the segments file into its typed columns (see swarm.py for the layout):
 * the fixed seven, then the optional ones the manifest lists under `columns`.
 */
export function parseSegments(buffer, count, columns = []) {
  let o = 0;
  const take = (Type, n) => {
    const out = new Type(buffer.slice(o, o + n * Type.BYTES_PER_ELEMENT));
    o += n * Type.BYTES_PER_ELEMENT;
    return out;
  };
  const out = {
    lon: take(Int16Array, count),
    lat: take(Int16Array, count),
    plate: take(Uint16Array, count),
    from: take(Int16Array, count),
    to: take(Int16Array, count),
    birth: take(Int16Array, count),
    cls: take(Uint8Array, count),
  };
  for (const name of columns) {
    if (name === 'source') out.source = take(Uint16Array, count);
    else if (name === 'level') out.level = take(Uint8Array, count);
    else throw new Error(`unknown swarm column '${name}'`);
  }
  return out;
}

function rampColour(stops, f) {
  const x = Math.max(0, Math.min(1, f)) * (stops.length - 1);
  const i = Math.min(stops.length - 2, Math.floor(x));
  const t = x - i;
  const a = stops[i];
  const b = stops[i + 1];
  // hexToRgb gives channels in 0..1.
  const c = [0, 1, 2].map((k) => Math.round((a[k] + (b[k] - a[k]) * t) * 255));
  return `rgb(${c[0]},${c[1]},${c[2]})`;
}

export class SwarmLayer {
  /**
   * @param manifest  manifest.json
   * @param segments  parseSegments() output
   * @param quats     Float32Array [plate, time, xyzw]
   * @param options   { classes: [{ key, label, colour, colourBy, hollow, fallback, size,
   *                    hover }], ramp: { stops: ['#..', ...], min, max }, size }
   */
  constructor(manifest, segments, quats, options = {}) {
    this.m = manifest;
    this.s = segments;
    this.count = manifest.count;
    this.times = manifest.times;
    this.t0 = this.times[0];
    this.nt = this.times.length;
    this.nPlates = manifest.plate_ids.length;
    this.quats = quats;
    this.options = options;
    this.sources = manifest.sources ?? null;
    this.visible = true;

    // Reader settings.
    this.scale = 1;
    this.outline = null;
    this.minLevel = 0;
    this.hl = null;

    // Class specs in the manifest's class order; a class the recipe does not style is
    // drawn grey rather than dropped.
    const byKey = new Map((options.classes ?? []).map((c) => [c.key, c]));
    this.classes = manifest.classes.map((key) => ({
      key, label: key, colour: '#9aa6b4', ...(byKey.get(key) ?? {}),
    }));
    this.classOn = this.classes.map((c) => c.on !== false);
    this.fallbackOf = this.classes.map((c) => (c.fallback == null ? -1
      : this.classes.findIndex((x) => x.key === c.fallback)));
    this.limit = null;

    // Home positions as unit vectors, once.
    const n = this.count;
    this.home = new Float32Array(n * 3);
    const lonScale = manifest.lonScale;
    const latScale = manifest.latScale;
    for (let i = 0; i < n; i++) {
      const lo = (segments.lon[i] / lonScale) * DEG;
      const la = (segments.lat[i] / latScale) * DEG;
      const c = Math.cos(la);
      this.home[i * 3] = c * Math.cos(lo);
      this.home[i * 3 + 1] = c * Math.sin(lo);
      this.home[i * 3 + 2] = Math.sin(la);
    }

    this.nBins = 32;
    this.setRamp(options.ramp ?? { stops: ['#ffffff', '#000000'], min: 0, max: 200 });

    this.mats = new Float64Array(this.nPlates * 9);
    this.live = new Int32Array(n);
    this.liveCls = new Uint8Array(n);
    this.nLive = 0;
    this.xyz = new Float32Array(n * 3);
    this.time = null;

    // Where each drawn dot landed on screen last frame, for pick().
    this.screenXY = new Float32Array(n * 2);
    this.screenIdx = new Int32Array(n);
    this.screenCls = new Uint8Array(n);
    this.nScreen = 0;
    this.pickRadius = 4;
  }

  static async load(url, options) {
    const manifest = await (await fetch(url)).json();
    const base = url.replace(/[^/]*$/, '');
    const [segBuf, rotBuf] = await Promise.all([
      fetchGunzip(base + manifest.segments), fetchGunzip(base + manifest.rotations)]);
    return new SwarmLayer(manifest,
      parseSegments(segBuf, manifest.count, manifest.columns ?? []),
      new Float32Array(rotBuf), options);
  }

  get timeRange() { return [this.times[0], this.times[this.nt - 1]]; }

  /** True when the payload carries thinning levels, so density can be changed. */
  get thinnable() { return !!this.s.level; }

  /** Age ramp, quantised: one fillStyle per bin rather than one per point. */
  setRamp(ramp) {
    this.ramp = { ...this.ramp, ...ramp, rgb: ramp.stops.map(hexToRgb) };
    this.binColour = [];
    for (let b = 0; b < this.nBins; b++) {
      this.binColour.push(rampColour(this.ramp.rgb, (b + 0.5) / this.nBins));
    }
  }

  /**
   * Onsets for keyed sources: `onsetOf(key)` gives Ma, null for a source that never
   * erupts, or undefined to leave that source unlimited.
   */
  setOnsets(onsetOf) {
    if (!this.sources || !this.s.source) return;
    this.limit = Float64Array.from(this.sources, (src) => {
      if (src.key == null) return Infinity;
      const o = onsetOf(src.key);
      if (o === undefined) return Infinity;
      return o === null ? -Infinity : o;
    });
    if (this.time != null) this.setTime(this.time);
  }

  /** Keep only points thinned to at most 2^-level of the full density. */
  setDensity(level) {
    this.minLevel = level;
    if (this.time != null) this.setTime(this.time);
  }

  setTime(time) {
    this.time = time;
    const last = this.times[this.nt - 1];
    const t = Math.max(this.t0, Math.min(last, time));
    let j = Math.floor(t - this.t0);
    if (j >= this.nt - 1) j = this.nt - 2;
    const f = t - this.t0 - j;
    const q = [0, 0, 0, 1];
    const a = [0, 0, 0, 1];
    const b = [0, 0, 0, 1];
    const Q = this.quats;
    const m = new Float64Array(9);
    for (let p = 0; p < this.nPlates; p++) {
      const oa = (p * this.nt + j) * 4;
      const ob = oa + 4;
      a[0] = Q[oa]; a[1] = Q[oa + 1]; a[2] = Q[oa + 2]; a[3] = Q[oa + 3];
      b[0] = Q[ob]; b[1] = Q[ob + 1]; b[2] = Q[ob + 2]; b[3] = Q[ob + 3];
      quatSlerp(a, b, f, q);
      quatToMat3(q, m);
      this.mats.set(m, p * 9);
    }

    // A segment is live when T lies in its window. Rounding T to the nearest Myr for the
    // window test keeps a point from flickering between two segments mid-step.
    const tw = Math.round(time);
    const { plate, from, to, level, cls, birth, source } = this.s;
    const minLevel = level ? this.minLevel : 0;
    const limit = source ? this.limit : null;
    const H = this.home;
    const M = this.mats;
    let k = 0;
    for (let i = 0; i < this.count; i++) {
      if (tw > from[i] || tw < to[i]) continue;
      if (minLevel && level[i] < minLevel) continue;
      let c = cls[i];
      if (limit && birth[i] > limit[source[i]]) {
        c = this.fallbackOf[c];
        if (c < 0) continue;
      }
      this.liveCls[k] = c;
      const o = plate[i] * 9;
      const x = H[i * 3], y = H[i * 3 + 1], z = H[i * 3 + 2];
      this.xyz[k * 3] = M[o] * x + M[o + 1] * y + M[o + 2] * z;
      this.xyz[k * 3 + 1] = M[o + 3] * x + M[o + 4] * y + M[o + 5] * z;
      this.xyz[k * 3 + 2] = M[o + 6] * x + M[o + 7] * y + M[o + 8] * z;
      this.live[k++] = i;
    }
    this.nLive = k;
    return this;
  }

  /** The class index a segment is drawn as right now, or -1 if hidden. */
  _drawnClass(c) {
    if (this.classOn[c]) return c;
    const fb = this.classes[c].fallback;
    if (fb == null) return -1;
    const j = this.classes.findIndex((x) => x.key === fb);
    return j >= 0 && this.classOn[j] ? j : -1;
  }

  /** How many live points of each class (for legend counts). */
  liveCounts() {
    const counts = new Array(this.classes.length).fill(0);
    for (let k = 0; k < this.nLive; k++) counts[this.liveCls[k]]++;
    return counts;
  }

  _size(c) {
    return (this.classes[c].size ?? this.options.size ?? 1.6) * this.scale;
  }

  draw(ctx, projector) {
    this.nScreen = 0;
    if (!this.visible || this.time == null) return;
    const nc = this.classes.length;
    const drawn = this.classes.map((_, c) => this._drawnClass(c));
    // Buckets: per class, either one list (fixed colour) or one per ramp bin.
    const buckets = this.classes.map((cl) =>
      (cl.colourBy === 'age' ? Array.from({ length: this.nBins }, () => []) : [[]]));
    const { min, max } = this.ramp;
    const span = max - min || 1;
    const v = [0, 0, 0];
    const tNow = this.time;
    let hlAt = null;
    let ns = 0;
    for (let k = 0; k < this.nLive; k++) {
      const i = this.live[k];
      const c = drawn[this.liveCls[k]];
      if (c < 0) continue;
      v[0] = this.xyz[k * 3]; v[1] = this.xyz[k * 3 + 1]; v[2] = this.xyz[k * 3 + 2];
      const p = projector.project(v);
      if (!p) continue;
      let bucket;
      if (this.classes[c].colourBy === 'age') {
        const age = this.s.birth[i] - tNow;
        let bin = Math.floor(((age - min) / span) * this.nBins);
        bin = Math.max(0, Math.min(this.nBins - 1, bin));
        bucket = buckets[c][bin];
      } else {
        bucket = buckets[c][0];
      }
      bucket.push(p[0], p[1]);
      this.screenXY[ns * 2] = p[0];
      this.screenXY[ns * 2 + 1] = p[1];
      this.screenCls[ns] = c;
      this.screenIdx[ns++] = i;
      if (i === this.hl) hlAt = [p[0], p[1], c];
    }
    this.nScreen = ns;

    ctx.save();
    let biggest = 0;
    for (let c = 0; c < nc; c++) {
      const cl = this.classes[c];
      const s = this._size(c);
      biggest = Math.max(biggest, s);
      const h = s / 2;
      const round = s >= ROUND_FROM_PX;
      const lists = buckets[c];
      for (let b = 0; b < lists.length; b++) {
        const xy = lists[b];
        if (!xy.length) continue;
        const colour = cl.colourBy === 'age' ? this.binColour[b] : cl.colour;
        ctx.beginPath();
        for (let k = 0; k < xy.length; k += 2) {
          if (round) {
            ctx.moveTo(xy[k] + h, xy[k + 1]);
            ctx.arc(xy[k], xy[k + 1], h, 0, 2 * Math.PI);
          } else {
            ctx.rect(xy[k] - h, xy[k + 1] - h, s, s);
          }
        }
        if (cl.hollow) {
          ctx.strokeStyle = colour;
          ctx.lineWidth = 1;
          ctx.stroke();
        } else {
          ctx.fillStyle = colour;
          ctx.fill();
          if (this.outline) {
            ctx.strokeStyle = this.outline;
            ctx.lineWidth = s >= 5 ? 1 : 0.7;
            ctx.stroke();
          }
        }
      }
    }
    this.pickRadius = Math.max(4, biggest / 2 + 2);

    if (hlAt) {
      const r = this._size(hlAt[2]) / 2 + 3;
      ctx.beginPath();
      ctx.arc(hlAt[0], hlAt[1], r, 0, 2 * Math.PI);
      ctx.lineWidth = 3;
      ctx.strokeStyle = 'rgba(0,0,0,0.75)';
      ctx.stroke();
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = '#ffffff';
      ctx.stroke();
    }
    ctx.restore();
  }

  /** What hover shows about segment i, drawn as class c. */
  info(i, c = this.s.cls[i]) {
    const cl = this.classes[c];
    const birth = this.s.birth[i];
    const src = this.s.source && this.sources ? this.sources[this.s.source[i]] : null;
    return {
      label: cl.hover ?? cl.label ?? cl.key,
      birth,
      age: this.time == null ? null : birth - this.time,
      source: src?.name ?? null,
      detail: src?.detail ?? null,
    };
  }

  /** The drawn dot nearest (x, y) within the pick radius, as hover.js wants it. */
  pick(x, y) {
    if (!this.visible) return null;
    let best = -1;
    let bestD = this.pickRadius * this.pickRadius;
    const XY = this.screenXY;
    for (let k = 0; k < this.nScreen; k++) {
      const dx = XY[k * 2] - x;
      const dy = XY[k * 2 + 1] - y;
      const d = dx * dx + dy * dy;
      if (d <= bestD) { bestD = d; best = k; }
    }
    if (best < 0) return null;
    const i = this.screenIdx[best];
    return { index: i, point: this.info(i, this.screenCls[best]), x: XY[best * 2],
      y: XY[best * 2 + 1] };
  }

  /** Ring segment i (null: none). True when that changes what is drawn. */
  highlight(i) {
    if (i === this.hl) return false;
    this.hl = i;
    return true;
  }
}
