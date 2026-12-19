/*
 * Carry a clicked point forward to the present through a topological reconstruction.
 *
 * A reader picks a place at some time in the past. Each 1 Myr step, the point is moved
 * by the stage rotation of the plate it sits on, then looked up on the next frame's
 * plate-id grid (python/petrify/tracer.py). Staying on the same plate is the common case.
 * Arriving on a different plate is either a transfer (the plates move alike there, or
 * the boundary itself jumped) or the point being carried into a convergent boundary.
 * The test is pygplates' own DefaultDeactivatePoints rule: the velocity jump between
 * the two plates exceeds 0.7 cm/yr AND the point is within (10 km/Myr + that jump) of
 * the new plate's edge. pygplates drops the point there. Here it is kept, as an event.
 * If the two plates meet along a subduction zone at that time, the point was subducted
 * or accreted, and from then on it is carried on the upper plate: that is where
 * material scraped off at the trench, an accreted seamount say, would have gone. If
 * not (a ridge jump, a captured plate), the rule fired on a reorganisation and the
 * point simply carries on.
 *
 * Deforming networks are not followed (the grid is rigid plates only), so this agrees
 * with pygplates' TopologicalModel outside networks and not inside them.
 */

import { DEG, lonLatToVec3, vec3ToLonLat } from './sphere.js';
import { quatConjugate, quatMultiply, quatToMat3, mat3Apply } from './rotations.js';
import { robinsonInverse } from './robinson.js';
import { tracePolyline } from './polyline.js';

const EARTH_RADIUS_KM = 6371.0;

/** The current pick, kept across Explorer remounts (a reconstruction-model switch). */
export const tracerState = { armed: false, pick: null };

async function fetchGunzip(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  const raw = new Uint8Array(await res.arrayBuffer());
  // A server may already have decoded it (Content-Encoding: gzip); trust the magic number.
  if (!(raw.length > 2 && raw[0] === 0x1f && raw[1] === 0x8b)) return raw.buffer;
  const stream = new Blob([raw]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Response(stream).arrayBuffer();
}

function rotate(q, v) {
  return mat3Apply(quatToMat3(q, new Float64Array(9)), v, [0, 0, 0]);
}

function angle(a, b) {
  const c = a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const s = Math.hypot(a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0]);
  return Math.atan2(s, c);
}

/** The point at angular distance `theta` from `p` towards azimuth `az` (radians). */
function offset(p, theta, az) {
  const [lon, lat] = vec3ToLonLat(p);
  const la = lat * DEG;
  const lo = lon * DEG;
  const la2 = Math.asin(Math.sin(la) * Math.cos(theta)
    + Math.cos(la) * Math.sin(theta) * Math.cos(az));
  const lo2 = lo + Math.atan2(Math.sin(az) * Math.sin(theta) * Math.cos(la),
    Math.cos(theta) - Math.sin(la) * Math.sin(la2));
  return lonLatToVec3(lo2 / DEG, la2 / DEG);
}

export class TopologyTracer {
  constructor(manifest, base, rotations) {
    this.m = manifest;
    this.base = base;
    this.times = manifest.times;
    this.t0 = this.times[0];
    this.nt = this.times.length;
    this.res = manifest.resolution;
    this.plateIds = manifest.plate_ids;
    this.index = new Map(this.plateIds.map((p, i) => [p, i]));
    this.rot = rotations;
    this.grids = new Map();
    this.cellKm = this.res * DEG * EARTH_RADIUS_KM;
  }

  static async load(url) {
    const manifest = await (await fetch(url)).json();
    const base = url.replace(/[^/]*$/, '');
    const rotations = new Float32Array(await fetchGunzip(base + manifest.rotations));
    return new TopologyTracer(manifest, base, rotations);
  }

  get timeRange() { return [this.times[0], this.times[this.nt - 1]]; }

  async grid(time) {
    if (!this.grids.has(time)) {
      const frame = this.m.frames.find((f) => f.time === time);
      if (!frame) return null;
      this.grids.set(time, fetchGunzip(this.base + frame.file)
        .then((buf) => new Uint16Array(buf)));
    }
    return this.grids.get(time);
  }

  /** Plate id under unit vector v on a loaded grid, or 0 where there is no plate. */
  plateAt(grid, v) {
    const [lon, lat] = vec3ToLonLat(v);
    const { nlon, nlat } = this.m;
    let col = Math.floor((lon + 180) / this.res) % nlon;
    if (col < 0) col += nlon;
    const row = Math.min(nlat - 1, Math.max(0, Math.floor((lat + 90) / this.res)));
    const k = grid[row * nlon + col];
    return k === 0 ? 0 : this.plateIds[k - 1];
  }

  quat(plate, time) {
    const i = this.index.get(plate);
    const j = time - this.t0;
    const o = (i * this.nt + j) * 4;
    return [this.rot[o], this.rot[o + 1], this.rot[o + 2], this.rot[o + 3]];
  }

  /** Do plates a and b meet along a subduction zone at `time`? */
  subducts(a, b, time) {
    const pairs = this.m.subduction_pairs?.[String(time)];
    if (!pairs) return false;
    if (!this._pairs) this._pairs = new Map();
    if (!this._pairs.has(time)) {
      this._pairs.set(time, new Set(pairs.map(([x, y]) => `${x}|${y}`)));
    }
    const set = this._pairs.get(time);
    return set.has(`${Math.min(a, b)}|${Math.max(a, b)}`);
  }

  /** Stage rotation of `plate` from time `a` to time `b`: R_b * R_a^-1. */
  stage(plate, a, b) {
    return quatMultiply(this.quat(plate, b), quatConjugate(this.quat(plate, a)));
  }

  /**
   * Distance (km) from v to the nearest cell not on `plate`, searched out to `maxKm`;
   * Infinity if none is that close. Rings of samples at about half-cell spacing.
   */
  distanceToEdge(grid, v, plate, maxKm) {
    // Half a cell, but never so coarse that the search radius is skipped entirely.
    const step = Math.max(5, Math.min(this.cellKm * 0.5, maxKm / 3));
    for (let r = step; r <= maxKm + 1e-9; r += step) {
      const n = Math.max(12, Math.ceil(2 * Math.PI * r / step));
      for (let k = 0; k < n; k++) {
        const q = offset(v, r / EARTH_RADIUS_KM, (2 * Math.PI * k) / n);
        const p = this.plateAt(grid, q);
        if (p !== 0 && p !== plate) return r;
      }
    }
    return Infinity;
  }

  /**
   * Trace from (lon, lat) at `time` to the youngest time in the series.
   * Returns { start, path: [{ time, v, plate, accreted }], events, end } or
   * { start, error } when the point is on no plate.
   */
  async trace(lon, lat, time) {
    const [tYoung, tOld] = this.timeRange;
    const t0 = Math.max(tYoung, Math.min(tOld, Math.round(time)));
    const need = [];
    for (let t = t0; t >= tYoung; t--) need.push(this.grid(t));
    const grids = new Map();
    (await Promise.all(need)).forEach((g, k) => grids.set(t0 - k, g));

    let v = lonLatToVec3(lon, lat);
    let plate = this.plateAt(grids.get(t0), v);
    const start = { time: t0, lon, lat, plate };
    if (!plate) return { start, error: 'no rigid plate here at this time' };

    const vMax = this.m.deactivate.velocity_delta_km_myr;
    const dBase = this.m.deactivate.distance_to_boundary_km_myr;
    const path = [{ time: t0, v, plate, accreted: false }];
    const events = [];
    let accreted = false;
    const lower = new Set();             // plates an accreted site came off

    for (let t = t0; t > tYoung; t--) {
      const next = rotate(this.stage(plate, t, t - 1), v);
      const other = this.plateAt(grids.get(t - 1), next);
      if (other && other !== plate && !lower.has(other)) {
        // Where v would be had it ridden the other plate over the same step.
        const alt = rotate(this.stage(other, t, t - 1), v);
        const dv = angle(next, alt) * EARTH_RADIUS_KM;       // km per Myr
        const reach = dBase + dv;
        const edge = dv > vMax
          ? this.distanceToEdge(grids.get(t - 1), next, other, reach) : Infinity;
        const [elon, elat] = vec3ToLonLat(next);
        const e = { time: t - 1, from: plate, to: other, rate: dv / 10, lon: elon, lat: elat };
        if (dv > vMax && edge <= reach) {
          // pygplates would stop tracking the point here. At a trench, the point was
          // subducted or accreted to the upper plate; anywhere else the boundary was
          // reorganised (a ridge jump, a plate captured) and the point carries on.
          if (this.subducts(plate, other, t - 1) || this.subducts(plate, other, t)) {
            events.push({ kind: 'consumed', ...e });
            accreted = true;
            lower.add(plate);
          } else {
            events.push({ kind: 'reorganised', ...e });
          }
        } else {
          events.push({ kind: 'transfer', ...e });
        }
        plate = other;
      }
      // An accreted site that the grid puts back on the plate it came off is at the
      // trench, inside the cell resolution: it stays on the upper plate.
      v = next;
      path.push({ time: t - 1, v, plate, accreted });
    }
    const [elon, elat] = vec3ToLonLat(v);
    return { start, path, events, end: { time: tYoung, lon: elon, lat: elat, plate } };
  }
}

/**
 * Screen (CSS px, relative to the globe element) -> [lon, lat], or null off the globe.
 * The inverse of RasterGlobe.project for the orthographic and Robinson views.
 */
export function screenToLonLat(globe, x, y) {
  if (globe.projection === 'robinson') {
    const r = globe._robinsonR;
    const hit = robinsonInverse((x - globe.cx) / r, -(y - globe.cy) / r);
    if (!hit) return null;
    let lon = hit.lon + (globe.state.lon ?? 0);
    lon = ((lon + 540) % 360) - 180;
    return [lon, hit.lat];
  }
  if (globe.projection !== 'orthographic') return null;
  const u = (x - globe.cx) / globe.radius;
  const w = -(y - globe.cy) / globe.radius;
  const rr = u * u + w * w;
  if (rr > 1) return null;
  const d = Math.sqrt(1 - rr);
  const m = globe._view;
  // Camera = M * world with M orthonormal, so world = M^T * camera.
  const v = [m[0] * u + m[3] * w + m[6] * d,
    m[1] * u + m[4] * w + m[7] * d,
    m[2] * u + m[5] * w + m[8] * d];
  return vec3ToLonLat(v);
}

function slerp(a, b, f) {
  const om = angle(a, b);
  if (om < 1e-12) return a.slice();
  const s = Math.sin(om);
  const ka = Math.sin((1 - f) * om) / s;
  const kb = Math.sin(f * om) / s;
  const out = [ka * a[0] + kb * b[0], ka * a[1] + kb * b[1], ka * a[2] + kb * b[2]];
  const n = Math.hypot(out[0], out[1], out[2]);
  return [out[0] / n, out[1] / n, out[2] / n];
}

/** Position on a traced path at a (fractional) time, or null outside it. */
export function positionAt(result, time) {
  const path = result?.path;
  if (!path?.length) return null;
  const t0 = path[0].time;
  const tEnd = path[path.length - 1].time;
  if (time > t0 || time < tEnd) return null;
  const k = t0 - time;
  const i = Math.min(path.length - 2, Math.floor(k));
  if (i < 0) return path[0].v;
  return slerp(path[i].v, path[i + 1].v, k - i);
}

/**
 * A drawable overlay for one trace: the path through the mantle frame, solid where the
 * point has already travelled by the current time and faint ahead of it; a ring where
 * it started, the moving point itself, and a cross wherever it reached a convergent
 * boundary.
 */
export class TraceOverlay {
  constructor({ colour = '#ffffff', accretedColour = '#ff6b4a', halo = 'rgba(0,0,0,0.6)' } = {}) {
    this.colour = colour;
    this.accretedColour = accretedColour;
    this.halo = halo;
    this.result = null;
    this.time = 0;
  }

  setTime(t) { this.time = t; }

  draw(ctx, projector) {
    const r = this.result;
    if (!r?.path) {
      if (r?.start) this._ring(ctx, projector, lonLatToVec3(r.start.lon, r.start.lat), 6);
      return;
    }
    if (!this._xyz || this._xyzFor !== r) {
      this._xyz = new Float64Array(r.path.length * 3);
      r.path.forEach((p, i) => this._xyz.set(p.v, i * 3));
      this._xyzFor = r;
    }
    const run = (from, to, colour, width, dash) => {
      if (to <= from) return;
      ctx.save();
      ctx.beginPath();
      tracePolyline(ctx, (v) => projector.project(v), this._xyz, from, to - from + 1,
        { seam: projector.seamSplit ?? null });
      ctx.setLineDash(dash);
      ctx.lineJoin = 'round';
      ctx.strokeStyle = this.halo;
      ctx.lineWidth = width + 2;
      ctx.stroke();
      ctx.strokeStyle = colour;
      ctx.lineWidth = width;
      ctx.stroke();
      ctx.restore();
    };

    const t0 = r.path[0].time;
    const k = Math.max(0, Math.min(r.path.length - 1, Math.ceil(t0 - this.time)));
    // Ahead of the clock: faint and dashed. Behind it: solid, coloured by state.
    run(0, r.path.length - 1, 'rgba(255,255,255,0.45)', 1.2, [3, 3]);
    let i = 0;
    while (i < k) {
      let j = i;
      while (j < k && r.path[j + 1].accreted === r.path[i + 1].accreted) j++;
      run(i, j, r.path[i + 1].accreted ? this.accretedColour : this.colour, 2.2, []);
      i = j;
    }

    this._ring(ctx, projector, r.path[0].v, 6);
    for (const e of r.events) {
      if (e.kind !== 'consumed' || this.time > e.time + 1e-6) continue;
      this._cross(ctx, projector, lonLatToVec3(e.lon, e.lat), 6);
    }
    const here = positionAt(r, Math.min(this.time, t0));
    if (here && this.time <= t0) this._dot(ctx, projector, here,
      r.path[k]?.accreted ? this.accretedColour : this.colour);
  }

  _ring(ctx, projector, v, rad) {
    const p = projector.project(v);
    if (!p) return;
    ctx.save();
    ctx.beginPath();
    ctx.arc(p[0], p[1], rad, 0, 2 * Math.PI);
    ctx.lineWidth = 3.5;
    ctx.strokeStyle = this.halo;
    ctx.stroke();
    ctx.lineWidth = 1.8;
    ctx.strokeStyle = this.colour;
    ctx.stroke();
    ctx.restore();
  }

  _dot(ctx, projector, v, colour) {
    const p = projector.project(v);
    if (!p) return;
    ctx.save();
    ctx.beginPath();
    ctx.arc(p[0], p[1], 4.5, 0, 2 * Math.PI);
    ctx.fillStyle = colour;
    ctx.fill();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = this.halo;
    ctx.stroke();
    ctx.restore();
  }

  _cross(ctx, projector, v, rad) {
    const p = projector.project(v);
    if (!p) return;
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(p[0] - rad, p[1] - rad); ctx.lineTo(p[0] + rad, p[1] + rad);
    ctx.moveTo(p[0] - rad, p[1] + rad); ctx.lineTo(p[0] + rad, p[1] - rad);
    ctx.lineWidth = 4.5;
    ctx.strokeStyle = this.halo;
    ctx.stroke();
    ctx.lineWidth = 2.2;
    ctx.strokeStyle = this.accretedColour;
    ctx.stroke();
    ctx.restore();
  }
}
