"""
Data for tracing a point forward through a topological reconstruction in the browser.

A reader clicks a point on the map at some time in the past; the page carries it forward
to the present on the resolved plates, one step at a time, and says where it ends up --
or where it reached a convergent boundary and stopped riding its own plate. pygplates
cannot run in a browser, so this writes what the tracer needs to do the same job there:

    <out>/manifest.json        grid shape, times, plate-id table, deactivation thresholds,
                               and the plate pairs meeting at a subduction zone each Myr
    <out>/rotations.bin.gz     float32 quaternions [plate, time, xyzw], anchor plate frame
    <out>/plates_<NNN>Ma.bin.gz  uint16 per grid cell: index into the plate-id table
                                 (0 = no rigid plate), rows south to north, columns
                                 west to east from -180

The grid is a plate-id map, not a velocity field: velocities follow exactly from the
plate's rotations, so only the question "which plate is this point on" needs sampling.
Only rigid plate polygons (ResolveTopologyType.boundary) are partitioned. Deforming
networks are not followed -- a point inside one rides the rigid plate the boundary
polygons put it on -- which is the main difference from pygplates' TopologicalModel.

Cell centres sit at half-cell offsets (-180 + res/2, -90 + res/2), so a lookup is a floor
and nothing lands exactly on a pole or the antimeridian.
"""

import gzip
import json
import math
import os

import numpy as np
import pygplates

# pygplates.ReconstructedGeometryTimeSpan.DefaultDeactivatePoints defaults, in the units
# the browser uses (km per Myr: 1 cm/yr = 10 km/Myr).
THRESHOLD_VELOCITY_DELTA_KM_MYR = 7.0      # 0.7 cm/yr
THRESHOLD_DISTANCE_TO_BOUNDARY_KM_MYR = 10.0


def _grid(resolution):
    nlon = int(round(360.0 / resolution))
    nlat = int(round(180.0 / resolution))
    lons = -180.0 + resolution * (np.arange(nlon) + 0.5)
    lats = -90.0 + resolution * (np.arange(nlat) + 0.5)
    return nlon, nlat, lons, lats


def _quaternion(rotation):
    """[x, y, z, w] for a pygplates FiniteRotation, matching js/rotations.js
    quatFromPoleAngle (axis from the Euler pole, angle in degrees)."""
    if rotation.represents_identity_rotation():
        return (0.0, 0.0, 0.0, 1.0)
    lat, lon, angle = rotation.get_lat_lon_euler_pole_and_angle_degrees()
    la, lo = math.radians(lat), math.radians(lon)
    half = math.radians(angle) / 2.0
    s = math.sin(half)
    return (math.cos(la) * math.cos(lo) * s, math.cos(la) * math.sin(lo) * s,
            math.sin(la) * s, math.cos(half))


def plate_grid(model, time, multipoint, nlon, nlat, anchor_plate=0):
    """Plate id of every grid cell at `time` from the model's rigid resolved plates.

    One partition call over a MultiPointOnSphere: pygplates hands back, per plate, the
    subset of points inside it, and the subset is mapped back to cell indices by the
    (exact) coordinates. Cells in no polygon stay 0.
    """
    snapshot = pygplates.TopologicalSnapshot(
        model.dynamic_polygons, model.rotation_model, float(time),
        anchor_plate_id=anchor_plate)
    resolved = snapshot.get_resolved_topologies(
        resolve_topology_types=pygplates.ResolveTopologyType.boundary)
    # Plate pairs that meet along a subduction zone at this time. A point carried
    # from one plate into the other is only called subducted (or accreted) when its
    # two plates are such a pair; pygplates' velocity rule alone also fires at ridge
    # jumps and other reorganisations.
    pairs = set()
    for section in snapshot.get_resolved_topological_sections():
        if section.get_topological_section_feature().get_feature_type() != \
                pygplates.FeatureType.gpml_subduction_zone:
            continue
        for sub in section.get_shared_sub_segments():
            ids = sorted({t.get_feature().get_reconstruction_plate_id()
                          for t in sub.get_sharing_resolved_topologies()})
            for i in range(len(ids)):
                for j in range(i + 1, len(ids)):
                    pairs.add((ids[i], ids[j]))
    partitioner = pygplates.PlatePartitioner(resolved, model.rotation_model)
    inside = []
    partitioner.partition_geometry(multipoint, partitioned_inside_geometries=inside)

    res_lon = 360.0 / nlon
    res_lat = 180.0 / nlat
    ids = np.zeros(nlat * nlon, dtype=np.int64)
    for topology, geometries in inside:
        pid = topology.get_feature().get_reconstruction_plate_id()
        for geom in geometries:
            ll = np.array(geom.to_lat_lon_array()).reshape(-1, 2)
            col = np.floor((ll[:, 1] + 180.0) / res_lon).astype(int) % nlon
            row = np.clip(np.floor((ll[:, 0] + 90.0) / res_lat).astype(int), 0, nlat - 1)
            ids[row * nlon + col] = pid
    return ids, sorted(pairs)


def export_tracer(model, model_name, times, out_dir, anchor_plate=0, resolution=0.5,
                  quiet=False):
    times = [int(t) for t in times]
    os.makedirs(out_dir, exist_ok=True)
    nlon, nlat, lons, lats = _grid(resolution)
    glon, glat = np.meshgrid(lons, lats)
    multipoint = pygplates.MultiPointOnSphere(list(zip(glat.ravel(), glon.ravel())))

    grids = {}
    subduction = {}
    for t in times:
        grids[t], pairs = plate_grid(model, t, multipoint, nlon, nlat, anchor_plate)
        subduction[str(t)] = [list(p) for p in pairs]
        if not quiet and t % 25 == 0:
            filled = (grids[t] != 0).mean() * 100
            print("  tracer {:3d} Ma  {:3d} plates  {:5.1f}% of cells on a plate".format(
                t, len(np.unique(grids[t])) - (0 in grids[t]), filled))

    plate_ids = sorted({int(p) for g in grids.values() for p in np.unique(g) if p != 0})
    index = {pid: i + 1 for i, pid in enumerate(plate_ids)}      # 0 reserved: no plate
    if len(plate_ids) >= 65535:
        raise ValueError("too many plates for a uint16 index")
    lut = np.zeros(max(plate_ids) + 1, dtype=np.uint16)
    for pid, i in index.items():
        lut[pid] = i

    frames = []
    total = 0
    for t in times:
        name = "plates_{:03d}Ma.bin.gz".format(t)
        data = lut[grids[t]].astype("<u2").tobytes()
        with gzip.open(os.path.join(out_dir, name), "wb", compresslevel=9) as fh:
            fh.write(data)
        total += os.path.getsize(os.path.join(out_dir, name))
        frames.append({"time": t, "file": name})

    # Rotations of every plate that appears in any grid, at every time, relative to the
    # anchor plate. A plate is only ever used at times its polygon exists, which is
    # within its rotation sequence.
    rot = np.zeros((len(plate_ids), len(times), 4), dtype="<f4")
    for i, pid in enumerate(plate_ids):
        for j, t in enumerate(times):
            rot[i, j] = _quaternion(model.rotation_model.get_rotation(
                float(t), pid, anchor_plate_id=anchor_plate))
    with gzip.open(os.path.join(out_dir, "rotations.bin.gz"), "wb", compresslevel=9) as fh:
        fh.write(rot.tobytes())

    manifest = {
        "model": model_name,
        "anchor_plate_id": anchor_plate,
        "resolution": resolution,
        "nlon": nlon,
        "nlat": nlat,
        "times": times,
        "plate_ids": plate_ids,
        "rotations": "rotations.bin.gz",
        "frames": frames,
        "subduction_pairs": subduction,
        "deactivate": {
            "velocity_delta_km_myr": THRESHOLD_VELOCITY_DELTA_KM_MYR,
            "distance_to_boundary_km_myr": THRESHOLD_DISTANCE_TO_BOUNDARY_KM_MYR,
        },
        "pygplates_version": str(pygplates.Version.get_imported_version()),
        "note": "Rigid plate polygons only; deforming networks are not followed.",
    }
    with open(os.path.join(out_dir, "manifest.json"), "w") as fh:
        json.dump(manifest, fh, separators=(",", ":"))
    if not quiet:
        print("  tracer: {} frames, {} plates, {:.1f} MB".format(
            len(frames), len(plate_ids),
            (total + os.path.getsize(os.path.join(out_dir, "rotations.bin.gz"))) / 1e6))
    return os.path.join(out_dir, "manifest.json")
