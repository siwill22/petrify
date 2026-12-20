"""
Many points that ride the plates along piecewise paths, as compact binary files.

A `points` layer carries one JSON object per point and one plate per point, which is
right for a few thousand annotated samples and wrong for a few hundred thousand
anonymous ones that change plate on the way -- seafloor born at a ridge and carried to a
trench, say. A swarm stores each point's path as SEGMENTS: from `from` Ma (inclusive,
the older end) to `to` Ma (inclusive, the younger end) the point rides `plate`, and its
position at time T is

    R(plate, T) . home

where `home` is the position the segment would have at the present day on that plate
(R(plate, segment start)^T applied to where it was), so the browser needs only each
plate's rotation through time -- the same float32 quaternion table the click-to-trace
tool reads.

    <out>/manifest.json         counts, times, plate ids, class keys, file names
    <out>/rotations.bin.gz      float32 quaternions [plate, time, xyzw], anchor frame
    <out>/segments.bin.gz       struct-of-arrays, little-endian, in this order:
                                  lon   int16  x count   (degrees * 32767/180)
                                  lat   int16  x count   (degrees * 32767/90)
                                  plate uint16 x count   (index into plate_ids)
                                  from  int16  x count   (Ma, older end, inclusive)
                                  to    int16  x count   (Ma, younger end, inclusive)
                                  birth int16  x count   (Ma; age at T is birth - T)
                                  cls   uint8  x count   (index into classes)
                                then the optional columns the manifest lists under
                                `columns`, in that order:
                                  source uint16 x count  (index into manifest `sources`,
                                                          [{name, detail}], for hover)
                                  level  uint8  x count  (thinning level: the point is
                                                          kept down to a density of
                                                          2^-level; 255 = always)

About 13 bytes a segment before gzip; quantising home to int16 costs at most ~600 m.
Every segment of one point should carry the same source and level, so that a point
neither changes its label nor blinks out when it changes plate.
"""

import gzip
import json
import os

import numpy as np

LON_SCALE = 32767.0 / 180.0
LAT_SCALE = 32767.0 / 90.0


def write_swarm(out_dir, home_lon, home_lat, plate, t_from, t_to, birth, cls,
                classes, rotation_quats, plate_ids, times, meta=None,
                source=None, sources=None, level=None):
    """Write one swarm.

    home_lon, home_lat   (n,) present-day-equivalent position of each segment, degrees
    plate                (n,) plate id each segment rides
    t_from, t_to         (n,) visible window, Ma, from >= to
    birth                (n,) Ma the point was born (for age colouring)
    cls                  (n,) index into `classes` (list of keys)
    rotation_quats       (P, T, 4) float quaternions [x, y, z, w] for `plate_ids` at `times`
    source, sources      optional: (n,) index into `sources`, a list of
                         {"name": ..., "detail": ...} saying who made each point
    level                optional: (n,) thinning level 0-255 (see the module docstring)
    """
    os.makedirs(out_dir, exist_ok=True)
    plate_ids = [int(p) for p in plate_ids]
    index = {p: i for i, p in enumerate(plate_ids)}
    plate = np.asarray(plate)
    missing = set(np.unique(plate).tolist()) - set(index)
    if missing:
        raise ValueError("swarm segments ride plates with no rotations: {}".format(
            sorted(missing)[:10]))
    if len(plate_ids) >= 65535:
        raise ValueError("too many plates for a uint16 index")
    t_from = np.asarray(t_from)
    t_to = np.asarray(t_to)
    if np.any(t_from < t_to):
        raise ValueError("a segment's `from` must be >= its `to` (Ma run backwards)")

    lut = np.zeros(max(plate_ids) + 1, dtype=np.uint16)
    for p, i in index.items():
        lut[p] = i
    lon = np.clip(np.round(np.asarray(home_lon) * LON_SCALE), -32767, 32767)
    lat = np.clip(np.round(np.asarray(home_lat) * LAT_SCALE), -32767, 32767)
    parts = [lon.astype("<i2"), lat.astype("<i2"), lut[plate].astype("<u2"),
             t_from.astype("<i2"), t_to.astype("<i2"), np.asarray(birth).astype("<i2"),
             np.asarray(cls).astype("u1")]
    columns = []
    if source is not None:
        if sources is None:
            raise ValueError("`source` needs `sources`, the list it indexes")
        source = np.asarray(source)
        if len(sources) >= 65535 or source.min() < 0 or source.max() >= len(sources):
            raise ValueError("`source` must index `sources` (fewer than 65535)")
        parts.append(source.astype("<u2"))
        columns.append("source")
    if level is not None:
        parts.append(np.clip(np.asarray(level), 0, 255).astype("u1"))
        columns.append("level")
    with gzip.open(os.path.join(out_dir, "segments.bin.gz"), "wb", compresslevel=9) as fh:
        for part in parts:
            fh.write(part.tobytes())

    quats = np.asarray(rotation_quats, dtype="<f4")
    if quats.shape != (len(plate_ids), len(times), 4):
        raise ValueError("rotation_quats must be (plates, times, 4), got {}".format(
            quats.shape))
    with gzip.open(os.path.join(out_dir, "rotations.bin.gz"), "wb", compresslevel=9) as fh:
        fh.write(quats.tobytes())

    manifest = {
        "count": int(len(plate)),
        "times": [int(t) for t in times],
        "plate_ids": plate_ids,
        "classes": list(classes),
        "segments": "segments.bin.gz",
        "rotations": "rotations.bin.gz",
        "lonScale": LON_SCALE,
        "latScale": LAT_SCALE,
    }
    if columns:
        manifest["columns"] = columns
    if source is not None:
        manifest["sources"] = [dict(s) for s in sources]
    if meta:
        manifest["meta"] = meta
    with open(os.path.join(out_dir, "manifest.json"), "w") as fh:
        json.dump(manifest, fh, separators=(",", ":"))
    return os.path.join(out_dir, "manifest.json")


def quaternions_from_matrices(mats):
    """[x, y, z, w] quaternions for rotation matrices (..., 3, 3), matching
    js/rotations.js (q rotates v as q v q*)."""
    m = np.asarray(mats, dtype=float)
    shape = m.shape[:-2]
    m = m.reshape(-1, 3, 3)
    q = np.zeros((len(m), 4))
    tr = m[:, 0, 0] + m[:, 1, 1] + m[:, 2, 2]
    for k in range(len(m)):
        a = m[k]
        if tr[k] > 0:
            s = np.sqrt(tr[k] + 1.0) * 2
            q[k] = [(a[2, 1] - a[1, 2]) / s, (a[0, 2] - a[2, 0]) / s,
                    (a[1, 0] - a[0, 1]) / s, 0.25 * s]
        elif a[0, 0] > a[1, 1] and a[0, 0] > a[2, 2]:
            s = np.sqrt(1.0 + a[0, 0] - a[1, 1] - a[2, 2]) * 2
            q[k] = [0.25 * s, (a[0, 1] + a[1, 0]) / s, (a[0, 2] + a[2, 0]) / s,
                    (a[2, 1] - a[1, 2]) / s]
        elif a[1, 1] > a[2, 2]:
            s = np.sqrt(1.0 + a[1, 1] - a[0, 0] - a[2, 2]) * 2
            q[k] = [(a[0, 1] + a[1, 0]) / s, 0.25 * s, (a[1, 2] + a[2, 1]) / s,
                    (a[0, 2] - a[2, 0]) / s]
        else:
            s = np.sqrt(1.0 + a[2, 2] - a[0, 0] - a[1, 1]) * 2
            q[k] = [(a[0, 2] + a[2, 0]) / s, (a[1, 2] + a[2, 1]) / s, 0.25 * s,
                    (a[1, 0] - a[0, 1]) / s]
    q /= np.linalg.norm(q, axis=1, keepdims=True)
    return q.reshape(shape + (4,))
