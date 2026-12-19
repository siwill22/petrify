# Changelog

Every entry says why, not just what — see `docs/adr/0001` for why that
matters here: a consumer (often an agent session with no other context)
decides whether to update by reading this file, not by reading the diff.

## v0.18.0

Three branches that consumers had been pinning by tip (`geode-tracks`,
`llsvp-viewer-additions`, `hotspot-viewer`) plus the raster and supplied-position work
of PR #12, released together so that viewers can build against a tag. Nothing changes
for a single-model page.

### Multi-model views, per-model layers and the click-to-trace tool

`geode-tracks` and `llsvp-viewer-additions` merged, plus what a four-model hotspot
viewer needed (first consumer: GeodeViewers/Hotspots). Nothing changes for a
single-model page.

- **Every reconstructed layer is per model on a multi-model view, boundaries included.**
  `llsvp-viewer-additions` built boundaries and velocities for the primary model only, so
  switching the model left the first model's plate boundaries on screen under the second
  model's continents.
- **`View.points(df={model: DataFrame})`**: data computed separately under each model
  (a predicted hotspot track's plates and flanks differ between models), same columns,
  any rows. The `{model: column}` lon/lat dicts only covered one row per point.
- **`View.points(connect_by=, connect_width=)`**: one line per value of a column through
  the live points (`PointLayer` `connectBy`, already in `geode-tracks`, had no Python
  entry point).
- **`View.tracer()` and `js/tracer.js`**: click the map at any time and the point is
  carried forward on the resolved rigid plates, 1 Myr at a time, from a per-model 0.25°
  plate-id grid and the plates' rotations (`petrify.tracer.export_tracer`). A plate change
  that pygplates' `DefaultDeactivatePoints` would stop on is reported; when the two plates
  meet at a subduction zone (exported per Myr) it is a consumption, and the site is then
  carried on the upper plate (where accreted material would be). Checked against
  `TopologicalModel` on 600 random points per model (M22, MA16, M25, M16): the same
  present-day position where both keep the point, consumption within 1 Myr, 1.5-2% of
  points disagreeing on whether they are consumed (grid resolution near boundaries).
- A multi-model `.continents()` uses a model's own other polygon set when it lacks the
  requested one (Muller2016 has coastlines only), never another model's.
- A `trail=True` track's trail is a line (`symbol: 'none'`) unless a style module
  draws its vertices; with the moving symbol's marker at every row it read as beads.
- The model switch now updates the credit line to the model on screen.
- Both Robinson seam fixes are kept: `seamSplit` (main) for lines and `splitRingAtSeam`
  (`llsvp-viewer-additions`) for filling seam-crossing rings.

### Tracks

Things whose position at each time is known and is not carried by any plate --
a pole, a hotspot, a plume (first consumer: PlateNet's net-characteristics viewer, whose
poles of plate-motion characteristics are fixed to the mantle frame). Until now every
point layer assigned plates and reconstructed, which would have rotated such a pole away
with whatever plate it happened to sit on. Nothing existing changes behaviour except the
fix listed last.

- **`geode` `points(df, track=..., time=..., trail=True)`**: each row is one track at one
  time, already in the reconstruction frame. One symbol per track moves between its rows
  along great circles; `trail=True` also draws each track's whole path, broken wherever a
  row has no position. No plate model is loaded for these rows.
- **`petrify.build_tracks`, `build_track_trail`, `export_tracks`**: the payloads behind
  it, using the existing `trajectory` transport, so the browser side needs no new path.
- **`PointLayer` `connectBy`**: one connected line per distinct value of a point property,
  instead of one line through every live point. Several tracks share one layer without
  being joined end to end.
- **Composed glyphs in `PointLayer`**: a style may return `mark` (`plus`, `minus`, `dot`,
  `x`, drawn inside the symbol) and `hollow`, and the symbols `x` and `none`. Notation
  where the mark inside a shape carries the meaning (Conrad et al. 2013's + and - diamonds,
  an encircled dot) needed these; a style module cannot draw outside `symbolPath`.
- The Explorer passes `connectLive`, `connectBy` and `connectWidth` from the recipe.
- **Fix: a trajectory point at the last time of its series** was drawn at the previous
  sample when the last sample was `null`, because the end clamp lands there with the
  interpolation fraction at 1. A time exactly on a sample is now decided by that sample.
- Tests: `test/tracks.test.mjs`, `python/tests/test_tracks.py`.

### Raster layers and supplied positions

Two ways in for a simulation rather than a compilation: gridded fields through time,
and points a model moved itself (first consumer: the MantleMemory intraplate-volcanism
model in siwill22/IPV, whose mantle grids, particles and seamount tracks are not
plate rotations). Nothing changes for an existing page.

- **`View.raster(data, label, ...)` and a `raster` layer kind.** `RasterGlobe` could
  already paint one image per age; nothing let a caller holding *numbers* get there.
  `data` is an xarray DataArray with a `time` dimension or a dict of time -> 2-D array
  on any regular lon/lat grid. `python/petrify/raster.py` resamples it onto texel
  centres -- a grid with nodes on whole degrees would otherwise be drawn half a cell
  off -- colours it (matplotlib name or hex stops, linear or log) and writes RGB PNGs
  with zlib alone, no Pillow. More than one raster makes a field picker in the legend,
  with a colour bar drawn from the same stops. A raster drops the `ocean` fill, which
  would otherwise be drawn over it.
- **`View.points(..., positions=, key=)`.** A long table of (key, time, lon, lat) drawn
  as given, as a `trajectory` payload (`petrify.supplied_trajectory`). Routing such
  points through `points_from_dataframe` would have assigned each a plate and rotated
  it, silently replacing the path the source computed. No gprm or pygplates on this
  path.
- **`RasterGlobe.loadTextures()` now drops the previous series' textures.** The cache
  was keyed by age alone, so loading a second series served the first one's images at
  every age already seen. Only a page that switches series could notice.
- The View Script prints `raster(...)` and `positions=` as the caller's variable names.
- **Fix: Robinson streaks at the present day.** `camera.js`'s `robinsonForward` sent a
  longitude of exactly +-180 to the LEFT edge, while `Robinson.seamSplit` (via
  `wrapLonDelta`) tested it as on the RIGHT. Polygons cut at the dateline -- every
  Merdith2021 continent that straddles it, at 0 Ma -- have vertices exactly there, so
  the step to the next vertex was drawn straight across the map. Both now use the
  (-180, 180] wrap, and `seamSplit` cuts a segment whose ends are drawn on opposite
  edges even when `meridianCrossing` finds no interior crossing (an end on the seam).
- **`RasterGlobe` repaints only for a texture on screen.** Each texture landing used to
  trigger a full render, so `prefetchAll()` over a 200-frame series stalled the page for
  the whole burst. Re-picking the field already shown no longer refetches it.

### Tracks and supplied positions together

`points(track=, time=)` and `points(positions=, key=)` both draw positions the caller
already has. `track` reads them from `df` itself, one row per track per time, and can draw
a trail; `positions` joins a second table to `df` by `key` on the page's own times. Passing
both raises, since each would replace the other's positions.

## v0.17.0

A projection switch for Explorer pages, and two fixes that make Robinson usable under
the Explorer's own layers (first consumer: Geode-IgneousZircons). Two changes in
behaviour for existing pages, both listed last.

- **`projections` in the Explorer recipe** (`geode.globe(projections=(...))`) puts a
  button at the end of the time controls that steps through the listed projections.
  It is labelled with the projection a click switches to. `projection` is still where
  the page opens and must be in the list. Without `projections` there is no button.
- **Robinson panning:** a sideways drag or sideways scroll (trackpad swipe,
  shift+wheel) moves the central meridian, one to one with the pointer at the
  equator. Vertical scroll still zooms. Vertical drag does nothing: Robinson has no
  tilt.
- **`RasterGlobe.projector` reports `seamSplit` and `mapHalfWidth` in Robinson mode**,
  answered by a `Robinson` projector kept in step with the globe. Without them,
  boundaries and continents straddling the map edge were drawn back across the whole
  map, since layers only cut at the seam when the projector says there is one.
  Orthographic is unchanged: both report `undefined` there.
- **The `ocean` layer fills Robinson's oval outline** rather than a disc.
- **`VelocityField` drops an arrow whose projected length exceeds half the map
  width**, which on a projection with an edge can only mean it straddles the seam.
- **`age_window` takes `activeScale`** (`geode.age_window(5, active_scale=1.8)`), the
  size of a bright point relative to the layer's `size`. The default stays 1.5.
- `sphere.js`: **`ringBoundingCap`**, a cheap bounding-cap rejection before
  `ringContains`.
- **Behaviour change: collapsing the time bar now hides only the chart.** The play
  button, slider and projection button stay. The slider is how the page is driven,
  and a collapsed panel used to take it away entirely. The legend still collapses
  completely.
- **Behaviour change: in Robinson, a drag no longer changes `lat`**, which Robinson
  ignored anyway, so switching back to the globe returns to the latitude it left.

## v0.16.0

Additions for a host that lets people drag plates around by hand (first consumer:
GeodeViewers' Drag Plates). Nothing existing changes behaviour.

- **`PolygonLayer.setRotations(rotations, time?)`** sets plates' rotations directly
  (plate id → quaternion) instead of looking them up in the rotation table. A layer
  built with `rotations: {}` is now drivable at all. Before, `draw()` bailed until
  `setTime()` had run, and `setTime()` needs a table. `setTime()` and `setRotations()`
  share the per-vertex loop, now `_transformRings()`.
- **Gesture rotations in `rotations.js`:** `quatMultiply`, `quatConjugate`,
  `quatFromAxisAngle`, `quatBetween(a, b)` (the drag: the smallest rotation carrying one
  point onto another), and `quatToPoleAngle` (the inverse of `quatFromPoleAngle`, for
  writing a rotation file).
- **Spherical rings in `sphere.js`:** `ringSignedArea`, `ringContains` and
  `ringCentroid`, on the same flat xyz buffers `PolygonLayer` stores. They handle a
  pole inside the ring, a ring across the antimeridian, and a click on the far side of
  the globe from a ring. A lon/lat point-in-polygon test gets all three wrong, and
  clicking the ocean antipodal to a continent would pick that continent. Interior is on
  the left (counter-clockwise), and the functions document that convention.
- Tests: `test/drag.test.mjs`.

## v0.15.1

- **The `graphite` Theme's outline goes back to `'contrast'` treatment, with
  a dark, muted blue pen (`#305696`) instead of v0.15.0's `'shade'`.** Every
  lightness on land's own near-neutral axis (what `'shade'` draws) failed
  the Theme legibility gate against `accentMuted`, itself a near-neutral
  grey: a real conflict between "close to land" and "distinguishable from
  every accent", not a tuning miss. The new pen keeps the original blue hue
  family but sits only ~4 L\* above land and well down in chroma, found by a
  numeric search over the same CIEDE2000-under-CVD metric the gate uses.

**A live, in-browser reconstruction-model toggle** -- the LLSVP viewer's next
ask, once kimberlites and an alternative LIP catalogue (gprm's same-day
addition of `Rocks.Kimberlites('Tappe2018')` and `Seafloor.
LargeIgneousProvinces('Johansson_centroids')`) needed a plate-id scheme
neither of the view's models natively assigns. First time the Python-first
`geode`/petrify stack has exported more than one reconstruction model for
one view; the older, non-Python-first `viewer/src/reconstructionGroup/`
already does this for both polygons and points and is the pattern mirrored
here (not copied -- a different rendering stack: persistent classes there,
`explorer.js`'s closure-based `mountExplorer()` here).

- **`View`/`geode.globe()` accept `reconstruction=` as a list**, not just a
  string. `self.reconstruction` stays the first/primary model, so every
  existing single-model call site (`Builder.model`, `MODEL_CREDITS`,
  `recipe["credit"]`, `script.py`) needed zero changes. New
  `anchor_plates=`/`partition_polygons=` are `{model_name: value}`
  overrides; `anchor_plate=` is the single-model shorthand.
- **`anchor_plate=`/`anchor_plates=` finally exposed above `Builder`**:
  `petrify.export`'s `export_polygons`/`export_points`/`build_points` have
  always accepted `anchor_plate`, but nothing above `Builder` ever set it to
  anything but the implicit default 0. `Builder._base()` now includes
  `anchor_plate` in its cache key too, so a re-export cannot silently reuse a
  differently-anchored cache entry. **Correction (2026-09-24, same day)**:
  the LLSVP viewer initially set Torsvik & Cocks (2017) to anchor **1**,
  reading `reconstructionGroupConfig.ts`'s `anchorPlates: { torsvikcocks2017:
  1 }` as a general fact about this model. It is not — that config is a
  display-time correction specific to the Paleomagnetic Poles/GAPWaP viewer
  (which exports at anchor 0 and applies the anchor as a live client-side
  reference rotation, purely so a VGP path reads relative to the plate that
  carried it), not a claim that anchor 1 is this model's "true" frame. Anchor
  0 vs 1 do give measurably different rotations at 180 Ma (~28% of rendered
  pixels differ) — that part was correct — but the choice of *which* anchor
  is still per-viewer, not a global convention; this stack's own
  `anchor_plate=` default (0) is what most consumers should keep using unless
  they have a viewer-specific reason, checked the same way this one now
  documents, not to copy.
- **Points' rotation tables hold a plate's oldest rotation past the end of its
  sequence.** Measured: `get_rotation` returns the identity beyond a plate's last
  pole (not the oldest pole, as two comments here claimed -- corrected), so a
  point shown there snapped back to its present-day position. Torsvik & Cocks
  (2017)'s Pacific plate 901 ends at 150 Ma; Shatsky Rise's eruption star jumped
  ~60 deg at 151 Ma. `_rotation_block` now repeats the oldest defined rotation
  over a trailing run of identities. Points only (continents unchanged). The
  geode points cache key carries a `rotations` rule tag, so this re-exports
  rather than reusing stale tables.
- **Legend: an ungrouped points layer is one row, not a heading + button.**
  A `.points()` layer without `group=` used to get a heading, an "all"/"none"
  button, and (after the first fix) one row repeating the heading -- the button
  duplicated the row. Now it is a single row (swatch, name, live count) that
  toggles `layer.visible` and fades when off. Grouped layers keep their heading
  and all/none shortcut. Swatches now draw the layer's own `symbol` via the
  map's `symbolPath` (now exported from `points.js`), not always a circle;
  `style_js` layers keep the circle since their symbol can vary per point.
- **`lon=`/`lat=` accept `{model: column}` dicts** on a multi-model view, for
  positions that are themselves model-dependent (e.g. an eruption-age
  paleoposition held fixed in the mantle frame).
- **`export_points()` gains `polygons=` ('static' default, or 'continents'),
  finally threaded through to `points_from_dataframe()`, which has accepted
  it all along.** Required for Müller et al. (2022): confirmed directly
  against gprm's `fetch_Muller2022` source -- it populates continent
  polygons but never calls `add_static_polygons`, so partitioning against
  the default has nothing to test points against for that model.
- **`plate_id=` may be `{model_name: column}`, not just a column name.** A
  compilation's plate ids are usually native to the one model they were
  built/QA'd against (Torsvik & Cocks 2016's `CEED6` LIPs to Torsvik & Cocks
  2017, say) -- applying them under a DIFFERENT model's rotation file is
  wrong, not just imprecise, since it feeds one model's plate numbering to
  another model's Euler poles. Naming only the model(s) a column is valid
  for means every other model in the view still gets ordinary partitioning,
  exactly as if no override had been given.
- **Fix: `View.points()`'s internal lon/lat/age rename could silently
  collide with a source frame's own same-named column.** `prepared =
  df.rename(columns={lon: "Longitude", lat: "Latitude"})` assumed the
  target names were free; a source frame that already carries a column
  literally named `'Longitude'`/`'Latitude'`/`'Age'` -- e.g. a raw gprm
  loader's own columns, plotted via a caller-computed `lon=`/`lat=` pair
  instead (exactly the LLSVP viewer's kimberlite mantle-frame star: gprm's
  `Rocks.Kimberlites` already has real `Longitude`/`Latitude` columns, and
  the star is drawn from separately-computed `fixed_lon`/`fixed_lat`) --
  ended up with two columns sharing one name, and every later
  `row[lon_field]` lookup in `points_from_dataframe` returned a Series, not
  a scalar (a bare `TypeError`, not a silent wrong answer, but still found
  by hitting it, not by inspection). Now drops a colliding pre-existing
  column before renaming. Three new tests in
  `python/tests/test_view_points.py` (lon/lat collision, age collision, and
  the ordinary no-collision case is provably unaffected).
- Export layout: one model exported (every existing page) is byte-for-byte
  unchanged, `data/<file>.json`. More than one: every model's own
  `data/<model-slug>/<file>.json`, plus a `reconstructions[]` catalog
  (`{id, label, anchorPlate, layerUrls}`) and `initialReconstruction` in the
  recipe alongside the existing `layers[]` (unchanged in shape -- the
  primary model's own URLs, still the one place every layer's
  colour/symbol/hover/legend lives). Boundaries/velocities are explicitly
  NOT multi-model aware yet -- nothing in this viewer uses them, and a
  per-model series costs 13-76 MB per the reconstructionGroup viewer's own
  measurements, real future scope rather than assumed to work.
- **New `js/model-switch.js`, `mountReconstructionSwitcher(recipe, root)`.**
  A drop-in replacement for `mountExplorer` that degrades straight to it
  for a recipe with no `reconstructions[]` (every existing page) or fewer
  than two. For a multi-model recipe: a `<select>` mounted into the legend
  panel (via two small, additive `mountExplorer` hooks -- `opts.legendExtra`
  and reading `globe.state` for the live camera/clock), and on change, a
  FULL REMOUNT into the same root with the new model's layer URLs swapped
  in and camera/time carried forward as values. Chosen over a surgical
  in-place patch (mirroring `ReconstructionGroupInstance` exactly): this
  viewer has no boundaries/velocities layers to avoid re-fetching, and a
  full remount touches `explorer.js`'s shared draw-loop/legend/hover
  closures not at all, where a surgical patch would have to rewrite them.
  `index.html`'s template now imports `mountReconstructionSwitcher` in
  place of `mountExplorer` directly -- a single-model recipe's behaviour is
  unaffected.
- **`symbolPath()`'s `'star'` case**, `restyle()`'s defaults, and
  `explorer.js`'s `loadLayer()` all gained `starPoints`/`symbol` plumbing
  two commits ago; this pass's `'diamond'` symbol (kimberlites' plate-frame
  marker) needed none of that repeated -- already generic.

**Fix: `PolygonLayer` under Robinson no longer draws stray lines for a ring
crossing the seam.** Found while building the LLSVP viewer (`.continents()`
alone, Robinson, any centre) — a ring crossing the antimeridian relative to
the current central meridian used to sweep a straight line back across the
whole map instead of wrapping. Root cause, not a guess: `polygons.js`'s
seam-crossing detection/handling (`hasSeamSplit`/`seamSplit`/`mapHalfWidth`)
was written against `js/robinson.js`'s standalone `Robinson` projector class
— which nothing in this codebase actually instantiates (`grep -rn "new
Robinson("` returns nothing). `js/raster-globe.js`'s own `.projector`
(what every real `geode`-built page actually uses) never implemented that
contract at all, so the seam path was silently dead code and every ring,
seam-crossing or not, was filled by the naive closed-path loop.

The proper fix, not a stroke-only fallback: ported `StoryMaps/shared/js/
robinsonSeams.js` (a small adapter) and its vendored `d3-geo-clip` subtree
(the actual antimeridian clip-and-rejoin algorithm, ISC-licensed, unmodified
from `d3-geo` v3.1.1 apart from two `d3-array` imports inlined to stay
dependency-free) into `js/robinsonSeams.js` and `js/vendor/d3-geo-clip/`.
`StoryMaps/lips` and `detrital-zircons` had already solved this exact
problem, per-page, with the same module — this generalises it into
`polygons.js` itself instead of leaving it a third page's copy-paste, which
is what `Geode/docs/plans/python-first-viewer-api.md`'s own staging notes
say never happened when Robinson moved into this repository
(`robinsonSeams.js` "did not move, because it pulls a vendored d3-geo
subtree with it").

`polygons.js`'s `projectRings()` now takes a `canSplitRings` path
(`projector.centreLon`/`mapHalfWidth`/`projectDelta`, all optional) that
converts a seam-crossing ring back to lon/lat, splits it into fillable
pieces with `splitRingAtSeam`, and fills each piece independently — ahead of
the old stroke-only fallback, which stays in place for a projector that
only implements the older contract. `raster-globe.js`'s `.projector` getter
now exposes all three for Robinson (`undefined` otherwise, same convention
`axis` already uses); `mapHalfWidth` reduces to exactly `radius` in this
class's own `_robinsonR` scaling convention, worked out algebraically and
left as a comment rather than a magic number.

Also fixed in the same pass: `artifact.py`'s JS bundling only ever copied
top-level `.js`/`.css` files into an exported page's `lib/` — silently
dropping the new vendored `vendor/d3-geo-clip/` subdirectory from every
export. Now copies directories too.

Verified against the real bug: `TorsvikCocks2017` continents under
Robinson, centred at `(110, 0)` (the LLSVP viewer's own choice) and `(0, 0)`
— re-screenshotted with Playwright, stray lines gone at both. The ported
module's output checked byte-for-byte against the original StoryMaps
`robinsonSeams.js` on the real "East Antarctica" ring (the one its own pole-
vertex-dropping fix names by name): identical. One residual, pre-existing
characteristic, not a regression — a ring that wraps close to a pole (East
Antarctica) still projects somewhat flattened along the map's bottom edge,
because the vendored clip's rejoin step legitimately produces a boundary
that follows the frame there, and this codebase's straight-line-between-
points rendering doesn't know to curve along it. The *original* StoryMaps
module produces byte-identical output for that ring, so this is not
something the port introduced or regressed.

Three additions scoped for Geode's LLSVP/Deep Mantle Upwelling viewer plan
(`Geode/docs/plans/llsvp-viewer.md`), which needs a one-sided preview
window on a point layer, a static (never-reconstructed) raster
background, and — found only once the real LIP dataset was actually
wired up against a real Reconstruction Model — a way to trust an
existing plate assignment. None of the three existed before.

- **`View.points()` gains `window=`, meaningful only with
  `lifespan="range"`.** A point that should preview in the run-up to some
  later event and then disappear (not persist — that's `lifespan="since"`)
  needs `from`/`to` bounds, which `points.js`'s `range` lifespan already
  reads, but nothing on the Python side could set them; `age`/`lon`/`lat`
  were the only column mappings `.points()` exposed. Rather than a general
  `from_field`/`to_field` column-mapping addition, `window` computes
  `from = age + window, to = age` internally from the single `age` column
  already being carried — smaller, and fits the actual recurring shape of
  this need (a single global width, not a per-row one) better than generic
  column mapping would. Carried through via the same `fields`-passthrough
  mechanism `hover`/`group` already use, under the two literal keys
  `points.js` reads — no changes needed in `petrify/points.py` or any JS
  at all. Verified directly (no pygplates needed — `view.py` has none of
  that as a module-level dependency): `from`/`to` compute correctly,
  `window=` without `lifespan="range"` raises, `lifespan="range"` without
  `window` is unchanged from today's behaviour.
- **New `View.background(image, ...)` verb**, and a `"background"` recipe
  key alongside `layers[]` (not inside it — the base texture is set once
  on `RasterGlobe`, not drawn in overlay draw order). `js/raster-globe.js`
  already renders a static, non-reconstructed raster — every `geode`-built
  page instantiates it, but nothing on the Python/recipe side has ever
  called its `loadTextures()`; the `ocean` disc has stood in for every
  page so far. A single-frame manifest (`{"frames": [{"age": 0, "file":
  ...}]}`) is the degenerate case of the paleogeography series
  `loadTextures()` already handles — checked `_renderRaster()` directly:
  with one frame, `span` is `0` and `mix` is forced to `0`, so this needed
  no shader or cross-fade changes. `.background()` replaces the default
  `ocean` layer rather than stacking with it, since both answer the same
  "what gives the globe a body" question. Verified end-to-end through a
  real `View.export()` (image copied, manifest written in the exact shape
  `loadTextures()` expects, `ocean` absent from `layers[]`,
  `source`/`doi`/`caption` surviving into `recipe["background"]`) —
  caught and fixed one bug in the process: those three arguments were
  first stored under a `_meta` key, which `artifact.py`'s `_public()`
  strips before *any* layer's spec is written, so they were silently lost
  until moved to plain (non-underscore) keys, the same convention
  `label`/`legend_title` already use.
- **`View.points()` gains `plate_id=`, a column name.** Found by actually
  running the real `CEED6_LIPCentersAround5Ma.gpml` compilation (31 LIPs)
  against Torsvik & Cocks (2017): 16 of 31 -- mostly oceanic ones (Broken
  Ridge, Kerguelen, Ontong Java, Shatsky Rise...) -- fell outside every
  static polygon and were silently pinned at their present-day position,
  even though the source file already carries its own `PLATEID1` for
  every feature. `points_from_dataframe()` always partitioned by
  point-in-polygon before this and had no way to be told "trust this
  column instead" -- reasonable for the deposit compilations it was
  designed around, wrong for a compilation whose plate ids reflect real
  domain expertise partitioning cannot recover. `plate_id_field` (petrify)
  /`plate_id` (geode) overrides only rows where the column is non-null and
  non-zero; partitioning still runs for every row, both to fill in
  anything the column leaves out and because it is what sets the drawn
  feature's own `reconstruction_plate_id` for the (unexposed-by-`geode`)
  `trajectory` transport. An overridden row's `plate_begin_age` is left
  `None` (always valid), since the age that partitioning found belongs to
  a different polygon, not the supplied plate. `unassigned`'s count (the
  "N points fell outside every static polygon" warning) is reduced by
  however many rows got overridden, so the warning still means what it
  says. Verified end-to-end on the real dataset: 0 unassigned, all 31
  plate ids matching the source file's own `PLATEID1` exactly, cache
  fingerprint extended to include the override column so a rebuild with a
  different `plate_id=` cannot hit a stale cache entry.

Three more additions, all found extending the same LLSVP viewer once the
three above were in place and its author asked for a richer eruption
marker: a big, obvious symbol for the eruption itself, and a second,
permanently fixed marker for where it happened relative to the (also
fixed) LLSVP backdrop, distinct from the existing blue dot that tracks
where the erupted material has been carried since.

- **`View.points()` gains `symbol=`**, the whole layer's marker shape
  (`'circle'` the default, `'square'`, `'diamond'`, `'triangle'`,
  `'triangle-down'`, `'hexagon'`, `'cross'`, now also `'star'`).
  `points.js`'s `symbolPath()` already dispatches on a `symbol` string per
  point/category — a five-pointed star was the only shape missing — but
  the layer-wide default baked into `restyle()` was a hardcoded `'circle'`
  literal, not read from `this.options` at all, so there was no way for a
  whole layer to ask for anything else without a `style_js` escape hatch
  for what is a one-line, page-wide choice. Now `this.options.symbol ||
  'circle'`, threaded from the recipe the same way `size`/`keylineAlpha`
  already are (`explorer.js`'s `loadLayer` now passes `symbol: spec.symbol
  ?? 'circle'` into `PointLayer.load()`).
- **`window=`, with `lifespan="range"`, now also accepts a `(before,
  after)` pair**, not just a single number. The single-number case
  (`from = age + window, to = age`) is unchanged and still means "visible
  only in the run-up to `age`, never after" — right for a preview. A pair
  instead brackets `age` on both sides (`from = age + before, to = age -
  after`), for a brief, symmetric pulse marking the event itself, which a
  one-sided window cannot express (it can end exactly at `age`, never
  after it). No JS change: still just the same `from`/`to` fields
  `points.js`'s `range` lifespan already reads.
- **An explicit `0` in `plate_id=` is now a real override — the anchor
  plate, i.e. "hold this point at its literal position forever" — not a
  no-op indistinguishable from "no override".** Before, `points_from_
  dataframe()`'s override loop treated `given == 0` exactly like a null/NaN
  cell: skipped, deferring to whatever partitioning found. That makes it
  impossible to ever explicitly ask for the anchor plate through this
  column, which is exactly what a marker meant to sit at a literal,
  never-reconstructed lon/lat needs (the LLSVP viewer's new "eruption
  site, mantle frame" star: reconstructed once, in Python, to its
  eruption-age paleoposition, then never rotated again). Distinguishing
  the two required a second look at `points.js`'s own `_plateValidAt()`,
  which has a *deliberate*, separate reason to distrust plate 0: when
  partitioning itself falls through to plate 0 (a point outside every
  static polygon), the point is shown only at the present, on the theory
  that "unassigned" is not the same claim as "assigned to the anchor" and
  showing it moving-with-nothing at every past time would misrepresent
  data that was never really reconstructed at all. An override to 0 is
  the opposite claim — the caller looked at this specific point and
  decided it belongs at the anchor — so it needs to bypass that gate
  rather than trigger it. Both Python and JS now carry a `plate_forced`
  flag, set only by an explicit override (any value, including 0), which
  `_plateValidAt()` checks first and trusts unconditionally. Covered by
  new tests on both sides: `python/tests/test_points.py` (override to a
  real plate, null leaves partitioning alone, explicit `0` forces the
  anchor and is distinguished from an already-unassigned row in the
  `unassigned` count) and `test/points.test.mjs` (an untrusted plate-0
  point is hidden before the present; a `plate_forced` one is not).

Two smaller follow-ups, once the LLSVP viewer's author actually looked at the
result and asked for the eruption star to read as more obviously "the main
event": `symbolPath()`'s `'star'` case had a point count hardcoded to five,
and there was no layer-wide way to ask for a thicker keyline than the
existing `keyline_alpha` (opacity, not weight) controls.

- **`symbol='star'` point count is now `starPoints=`**, a layer-wide style
  option (default 5, unchanged) resolved and passed through exactly like
  `symbol`/`size` already are — `View.points()` gains a matching
  `star_points=` kwarg. `symbolPath()` itself only needed the hardcoded `5`
  and `10` replaced with the parameter and `points * 2`; the geometry was
  already general.
- **`View.points()` gains `keyline_width=`.** `points.js` already read a
  layer-wide `this.options.keylineWidth` (`explorer.js`'s `loadLayer` was
  already passing `spec.keylineWidth ?? 0.6` through) — nothing on the
  Python side had ever set it in a recipe, so every layer got the same
  0.6px pen regardless of how bold a mark needed to be. Threaded through
  the same way `symbol` is: `spec["keylineWidth"] = keyline_width` only
  when given, so an unset call is byte-identical to before.
- **`'star'`'s inner/outer radius ratio is now 0.5, not ~0.38.** Asked for
  after switching from 5 to 7-8 points: the tighter ratio, fine for a
  classic five-point star, reads as thin and spiky at higher point counts.
  A single shared constant, not configurable per layer — no caller has
  asked for the old ratio, and it is one visual language for the shape,
  not a per-page choice like point count or colour.

## v0.15.0

Two fixes, both found while Geode built a "Map Orientation" control (an
oblique, freely-recentreable flat Projection) on top of v0.14.0's paleomag
poles/GAPWaP path work — neither was reachable before that existed.

- **`PointLayer`'s `connectLive` polyline now breaks at a flat projector's
  antimeridian seam.** `_drawConnectedLine()` previously stroked a straight
  line between every pair of consecutive live points with no seam
  awareness at all, unlike this library's OTHER line-drawing paths
  (`_drawRing()`, `tracePolyline()`, `PolygonLayer`), which all already
  route through a projector's `seamSplit()` hook. Fine as long as nothing
  crossed the antimeridian; a GAPWaP path under an oblique Map Orientation
  crosses whatever the CURRENT seam is routinely, and drew as a stray line
  slicing across the whole map. Fixed by giving `_drawConnectedLine()` the
  same `seam(prev, v) -> [exitPoint, entryPoint]` handling `_drawRing()`
  already has — not a call to `tracePolyline()` itself, since that helper
  draws one flat stroke colour per call and this needs to keep varying
  colour per segment (a style hook's per-point `fill` producing a gradient
  along the sequence). Covered by a new test with a minimal seam-having
  mock projector.
- **The `graphite` Theme's Outline Treatment changed from `'contrast'` to
  `'shade'`.** `roles.outline` was a pale blue with no relation to
  `roles.land`'s grey, which is what `'contrast'` treatment draws literally
  — fine on Themes designed around a hue contrast, but graphite's own
  description promises "no colour cast at all", and the pale-blue pen
  visibly broke that promise once anything (VGP poles, a GAPWaP path) was
  meant to be the only coloured thing on screen. `'shade'` keeps land's own
  hue/chroma and only borrows `roles.outline`'s LIGHTNESS
  (`colour.js`'s `withLightnessOf()`), so `roles.outline` was retuned to a
  value close to land's own (roughly 14 L\* above it) rather than the old
  saturated blue's — same mechanism already used by every OTHER Theme whose
  land and pen are meant to read as one hue family.

## v0.14.0

Three small, independent additions, all for Geode's planned paleomagnetic-poles
feature (`docs/adr/0029`/`paleomagnetic-poles.md` in that repo).

- **`points_from_dataframe(partition_lon_field=, partition_lat_field=)`.**
  Every point dataset this library has served so far needed exactly one
  coordinate pair, used both for the drawn position and for the
  point-in-polygon plate assignment. A paleomagnetic pole needs two: the
  pole is what gets drawn, but the plate it moves with is decided by where
  its sample site sits, not by the pole position (Geode's
  `docs/adr/0029`/`paleomagnetic-poles.md`). Both default to `None`
  ("same as `lon_field`/`lat_field`"), verified identical to today's
  behaviour against a from-scratch pytest suite — this repo carried no
  Python tests before now. When given, a second, throwaway partition
  recovers `plate_id`/`plate_begin_age` for the record only; the geometry
  `pygplates.Feature`s built from `lon_field`/`lat_field` — and their own
  `reconstruction_plate_id`, which is what `'trajectory'` transport
  actually reconstructs from — are completely untouched, so a caller
  combining a split with `'trajectory'` still reconstructs the drawn
  point, never the partition anchor. Names are deliberately `partition_*`,
  not `site_*`/`pole_*`: this module still does not know what a
  paleomagnetic pole is (ADR-0001).
- **A geographic-circle draw primitive on `PointLayer`.** A style hook can
  now return `ringRadiusDeg` (plus `ringColor`/`ringFill`) to draw a true
  angular-radius circle around a point — e.g. a pole's A95 — sampled on
  the sphere with the same `tangentFrame`/`travel` great-circle math the
  rest of this library already uses for velocity arrows, and projected
  point by point through `tracePolyline` so it foreshortens near the
  horizon (and breaks cleanly at a flat projection's seam) instead of
  drawing as a flat screen-space ellipse. Absent `ringRadiusDeg`, a point
  draws exactly as before.
- **`connectLive` on `PointLayer`.** Strokes a polyline through the live
  points, in their original input order, instead of (or alongside) each
  one's own symbol — for a sampled path or a time-ordered sequence where
  the order itself is the point. Each segment takes its colour from the
  earlier vertex's resolved `fill`, so a style hook returning a different
  colour per point produces a gradient along the line for free, with no
  separate colour-ramp API. A point that is not currently live is skipped
  rather than breaking the line; the pen only lifts where a live point has
  no screen position at all (behind the horizon) — the same distinction
  `isLive()` and the horizon already draw everywhere else in this file.

## v0.11.0

The drawer could already say how to set up the environment and show exactly what
`geode` built (the View Script). Neither says what the author's own analysis
actually did — the fetch/filter/classify steps in the notebook's data block, which
`geode` deliberately never sees.

- **Added `view.notebook(path, steps=[...])`.** An optional, author-written,
  one-line-per-step account of the analysis, shown in "Reproduce this yourself"
  before the setup instructions. Deliberately not derived from anything: the data
  block is arbitrary code outside `View`'s knowledge, and a tool guessing at a
  summary would risk claiming an audit trail it does not have — the same failure
  mode ADR-0048 already rules out for the View Script. Kept as a keyword on the
  existing `.notebook()` verb rather than a new one, per ADR-0046's cap on the verb
  surface.
- Renamed the `requirements` list's CSS class from `.dtm-prov-reqs` to the shared
  `.dtm-prov-list`, since `steps` needed the identical numbered-list styling and two
  copies of the same rule serve nothing.
- Validated on the zircons case study's own (modest) analysis — four real steps.
  A richer example exists (`StoryMaps/detrital-zircons`'s classifier pipeline) but
  predates `petrify`'s Python API entirely; migrating it is separate, future work.

## v0.13.0

The zircons case study's four static distance-to-subduction-zone heatmaps
(bundled into the provenance drawer as evidence, v0.12.0) were always meant to
prove the plumbing before this: one live, filterable version of the same idea,
in the viewer itself.

- **Added `view.distance_heatmap(samples, baseline, ...)`.** A new chart above
  the time slider — a quantile-shift bar over a time/distance density heatmap,
  with toggle buttons per category (e.g. rock type, tectonic setting) that
  recompute both live, client-side. Unlike every other verb, it does not
  compute anything itself: `samples`/`baseline` are DataFrames the caller
  already produced (typically via `gprm.utils.molchan`), because that analysis
  is expensive, exploratory, and often keyed to a different dataset than the
  view's own `.points()`. See Geode's ADR-0052 for the full reasoning, and why
  the baseline ships as precomputed deciles rather than raw points.
- **Added active-point sizing to the `age_window` display rule.** A point
  within the highlight window now renders 50% larger, and — new — inactive
  (faint) points are fully inert to hover: no tooltip, no spiderfy
  participation, whether as an anchor or as a fanned-out member. Traced through
  `points.js`'s `pick()`/`_nearestDrawn()`/`_membersNear()`, gated on a new
  `active` flag that rides along in the same per-point style cache `restyle()`
  already merges arbitrary hook output into — no new storage needed.
- `recipe.charts` and `recipe.distanceHeatmap` both mount into the same slot
  above the slider and both stay generically available; a page uses one or the
  other, not by any special-casing in `explorer.js`.

## v0.12.0

`steps` says what the analysis does; nothing said whether there is anything to
check that against. A reader curious about a specific step -- "does this sample
really sit closer to subduction zones than chance?" -- had no way to see evidence
for it without leaving the page.

- **Added `view.notebook(path, figures=[{"path": ..., "caption": ...}, ...])`.**
  Static images, bundled into the export and rendered under "What the analysis
  does" right after `steps`, as supporting evidence. Nothing checks a figure
  against the steps or against the view -- the caption carries the honesty, same
  as `cites()` does for a package this drawer cannot show directly. A figure from
  a genuinely separate analysis (different dataset, different repository) must
  say so in its own caption.
- First real use: the zircons case study's four distance-to-subduction-zone
  heatmaps (mafic/felsic x convergent/rift), from a distinct, soon-to-be-published
  whole-rock compilation -- not the dataset `igneous_zircons.py` itself uses, and
  its caption says so.

## v0.11.1

v0.11.0's "Reproduce this yourself" ran the concept (`steps`) straight into the
implementation (the file, `requirements`, the code) with no visual break — a
reader scanning for where "what it does" ends and "how to run it" begins had
nothing to look for.

- **Split the section under two subheadings** when `steps` is present: "What the
  analysis does" (the concept), then "Running it yourself" (the file, setup, code).
  Absent `steps`, the section renders exactly as before — no new heading noise for
  pages that only have `requirements`.

## v0.10.2

Testing v0.10.1's own instructions end to end — clone the repo, `pip install -e
python/`, run the notebook from that same directory — reproduced a real
`AttributeError: module 'petrify' has no attribute 'export_series'`.

- **Fixed `geode.build._petrify()`'s import, which the rename made fragile.**
  The repository a reader clones is itself named `petrify`, so running the
  notebook from the directory `git clone` created leaves an empty `petrify/`
  sitting in the current directory. Python's import system builds a namespace
  package out of that empty directory before pip's editable-install finder
  ever gets a chance to run — `import petrify` "succeeds" but returns
  something with no `export_series` and no `__file__`. `_petrify()` was only
  catching `ImportError`, which this case never raises. It now also checks for
  the attribute, and on failure drops the shadowed module from `sys.modules`
  before re-importing with the real path prepended. Reproduced and confirmed
  fixed in a throwaway venv following the documented steps exactly, not just
  reasoned through.

## v0.10.1

The provenance drawer's own first real user hit two problems in one sitting:
the run-it-yourself steps sat at the bottom, past the reference material nobody
should try to run, and the actual sequence — checked package by package, not run
end to end — still failed on a transitive dependency nobody's README mentioned.

- **Reordered the drawer around what a reader with no context does first.**
  "Reproduce this yourself" (the notebook + `requirements`, the one tier with a
  real setup cost) now comes right after the free "change a colour" tier, not
  after the View Script. The View Script moved down and now says outright — not
  as an implied caveat — "you do not need to do anything with this."
- **The notebook's own filename and download link are now shown directly in
  "Reproduce this yourself"**, derived from the file's `url`, not from prose a page
  author has to keep in sync by hand. A reader following a numbered list to
  `python <notebook>.py` no longer has to infer which earlier heading that file
  came from.
- **Added `file.role` ('notebook' | 'viewScript')** so the host can tell these two
  well-known files apart structurally instead of matching on `title` text. Any
  other bundled file still renders, generically, in a fallback loop.
- **The zircons case study's `requirements` needed a fourth package.** A bare
  `conda create ... python pygmt pygplates` has no `setuptools`; `gprm`'s own
  dependency `PlateTectonicTools` still imports the `pkg_resources` API current
  `setuptools` has dropped. Fixed with `"setuptools<81"` pinned into the create
  line — found only by actually running the sequence, not by checking each
  package's own channel in isolation. See `SCHEMA.md`'s new note on this.

## v0.10.0

Renamed from `deep-time-map` to `petrify`, and the repository made public.

The old name described what the library draws (a map of deep time); the new
one describes what it draws it *of* — the rock surface, imaged from outside,
with no claim on anything beneath it. That distinction matters now that the
Geode monorepo pulls this in as a sibling: Geode looks into the Earth, this
library only ever renders its outer shell.

- **Python package renamed `deep_time_map` → `petrify`.** Console scripts
  follow: `petrify-export`, `petrify-verify`, `petrify-timeseries`.
- **No behaviour changed.** Every consumer needs its import paths and vendored
  copies updated, not its code re-tested.
- GitHub renames redirect the old URL automatically, but pinned submodules and
  hand-vendored copies do not update themselves — see the repos that vendor
  this one for their own follow-up.

## v0.9.1

v0.9.0 shipped the provenance drawer but buried it: "How this was made" sat as a
small bordered button at the very bottom of the legend, past the credits, so a
reader who did not scroll never saw it. And once opened it showed the View Script
and the notebook without saying which of them a curious reader could actually *run*
— the View Script closes over data that only exists in the author's session, so
"here is the code" was true but misleading about what came next.

- **The button reads "View the code" and opens first, not last.** Full-width,
  filled with the Theme's cool accent rather than a subtle border, and the first
  thing `mountExplorer` appends to the legend panel.
- **The drawer now states three tiers, not two.** (1) `view.json` itself — always
  offered, downloadable, no Python needed to change a colour or a hover field. (2)
  The View Script — for reading and checking, explicitly labelled as not runnable
  standalone. (3) The author's notebook, now with an optional `requirements` list
  (`view.notebook(path, requirements=[...])`) spelling out what actually reproducing
  the analysis needs — a conda environment, a non-PyPI package, an expected runtime.
  Author-supplied, not guessed: the section is simply absent if none were given.
- **Every shown file gets its own download link**, not just a fetched-and-displayed
  `<pre>` block — "read this" and "keep a copy of this" were previously the same
  action and now are not.

## v0.9.0

The library could draw a reconstruction but not *be* one. This release closes that:
it now ships the raster host the layers draw over, a whole page built from a recipe,
and a Python API that emits both. A consumer no longer needs a hand-written renderer
and a hand-written page to use any of it.

- **Added `js/raster-globe.js` and `js/camera.js`: the WebGL projection host.**
  Moved in from a consumer repo where 710 lines of shader and camera maths sat
  outside the library that depended on them — orthographic, Spilhaus and Robinson,
  each a fragment shader inverting the projection per pixel, with a 2-D overlay
  using the identical camera maths so vectors register with the raster exactly.

  It was never consumer-specific (no host-repo references in any of it), and keeping
  it out meant the library could draw layers but had nothing to draw them *on*. The
  class is `RasterGlobe` rather than the old `Globe`, because `Orthographic` and
  `Robinson` in this barrel are projectors and a third thing called `Globe` invited
  exactly the confusion the rename removes.

  `camera.js` imports `sphere.js` and `robinson.js` rather than redefining them; the
  original had its own copies of the unit-vector helpers and the published Robinson
  table. Its `robinsonForward()` takes a third `centreLonDeg` argument and is
  therefore NOT re-exported from the barrel, where `robinson.js`'s two-argument
  function of the same name already lives.

  Not moved: the antimeridian seam splitter, which depends on a vendored copy of
  d3-geo's clip. `robinson.js`'s own `meridianCrossing()`/`wrapLonDelta()` are the
  library-native path for the same problem.

- **Added `js/explorer.js` + `js/explorer.css`: a whole Explorer page from a recipe.**
  An *Explorer* is a globe, standard layers, a time slider, a legend, hover popups
  and no authored narrative. Measured across seven hand-written pages in one
  consumer repo: `setTime` and `prefetchAll` in 7/7, `scheduleRender` in 5/7,
  `parseHash` and `attachCollapse` in 4/7, across 4,773 lines. On the page used as
  the case study, roughly eight lines of plumbing per line of genuine decision.

  `mountExplorer(recipe, root)` is that plumbing, written once. The recipe is data,
  not code — it round-trips through JSON, which is what lets a generator emit it and
  what lets a published page show the decisions that produced it.

  Deliberately NOT covered: Narratives — scroll choreography, authored camera moves,
  prose interleaved with the map. Three such pages exist and each is large for an
  unrelated reason, so absorbing them would mean three different escape hatches.
  That is a stated ceiling, not a gap. The one hatch that does ship is `styleJs`,
  a module supplying a point's style directly, for genuinely bespoke symbols.

  Exactly two Display Rules ship (`constant`, `age_window`), each justified by a
  page that exists. A third ships when a real page needs one; growing the list
  speculatively is how an API becomes a DSL with bad syntax.

- **Added `python/geode/`: the notebook API.** Nine verbs (`globe`, `continents`,
  `boundaries`, `velocities`, `points`, `timeseries`, `theme`, `caption`, `export`)
  that turn a DataFrame into a standalone offline viewer. It sits on
  `petrify`'s exporters rather than replacing them.

  What it does not do is reduce anyone's Python. Measured on the case study: of the
  341 lines in that page's build scripts, this removes about 35 — the `sys.path`
  boilerplate and one long `export_points(...)` call. The wrangling and the science
  are the author's and stay theirs. What it removes is the JavaScript.

  Two things it adds that neither half had:

  *A cache.* Every export is content-addressed on the parameters that determine it,
  so re-running a view block to change a colour costs nothing, and a reader who
  re-runs it against an exported artifact needs no pygplates. That draws the honest
  boundary: colours, grouping, sizes, hover fields and Theme are free; the model and
  the time range are not, because those are data decisions.

  *A View Script.* Every verb logs its own call, so `export()` emits a canonical,
  ordered, minimal script that provably reproduces the view — faithful by
  construction, and immune to the out-of-order cell execution that makes a notebook
  an unreliable record of itself. The exported page shows it in a drawer, beside a
  statement of what it cannot contain: the analysis libraries, which are named and
  pinned rather than pretended at.

## v0.8.0

- **Added `js/themes.js`: named, coherent looks for map furniture.** Consumers had
  each picked their own land/ocean/background independently and then hand-matched
  them to this library's `DEFAULT_STYLE`, which meant the "house look" was split
  across repos with no single definition. A Theme now assigns one colour per ROLE
  (`page`, `water`, `land`, `outline`, five accents, two speed ramps) and elements
  claim a role rather than a colour, so a drawable added later inherits every Theme
  without any Theme being edited.

  Nine Themes ship, covering every cell of the (lightness x temperature) grid so a
  plain-language request cannot land on nothing. Each also carries `weight` (one
  scalar over every stroke width and decoration size) and `outline`
  (`contrast`/`shade`/`none`), because two coherent looks can differ in ink weight
  alone -- a "for kids" map is thick lines and big subduction triangles, not a hue.

  `boundaryStyle()` returns COMPLETE per-type entries on purpose: `BoundaryLayer`
  shallow-merges caller style over `DEFAULT_STYLE`, so a partial `{ridge: {stroke}}`
  silently drops that type's `width`.

- **Added `js/colour.js`.** sRGB/Lab/CIEDE2000 plus Machado (2009) CVD simulation.
  Not test-only: `outline: 'shade'` derives a pen from the land fill via
  `withLightnessOf()`, and the Theme legibility gate measures with `distanceUnder()`.

  `withLightnessOf` takes the fill's hue and chroma at the pen's reserved lightness,
  rather than offsetting from the page by a fixed amount. The offset version failed
  every `shade` Theme for a structural reason: land is mid-lightness by nature, so a
  fixed offset lands the pen on top of whichever accent already holds that rung.

  DEFAULT_STYLE and the velocity defaults are unchanged; nothing here alters
  existing behaviour unless a consumer opts in by passing a Theme's resolved style.

## v0.7.1

- **Typed the JSDoc on `projectRings` and `tracePolyline`.** This repo ships no `.d.ts`;
  TypeScript consumers get their types by inference from the source. That made two of the
  newest signatures unusable from TS: `{ fillable: [], seam: [] }` infers as `never[]`, and
  `tracePolyline`'s `seam = null` default narrows to exactly `null` — rejecting the very
  function the parameter exists to accept. No behaviour change; the tests are unchanged and
  still pass.

## v0.7.0

- **`PolygonLayer.projectRings(projector)`: where the continents land, without drawing
  them.** Returns `{ fillable, seam }` — flat `[x, y, …]` arrays that are already
  limb-clamped, consistently wound and closed, plus the rings that straddle a flat map's
  seam and may therefore only be stroked. `draw()` is now written in terms of it, so there
  is one tracing loop rather than two that can drift.

  The consumer that forced this is Geode's Old Map viewer, which builds a graded coastal
  wash by stroking the coastline repeatedly at growing widths, and clips it to the land
  side. That needs the *path*, not a finished drawing, and there is no way to recover one
  from `draw()` — a recording shim around the context cannot tell the fillable rings from
  the seam-diverted ones, which is exactly the distinction that matters. Reproducing the
  loop downstream would have meant copying the limb clamping, the winding fix and the seam
  test: the three parts of this layer that are actually difficult, and the three most
  likely to drift out of sync. Per ADR-0001 they stay here.

  Buffers are allocated per call rather than reusing `draw()`'s single scratch array, since
  the caller keeps them.

## v0.6.0

- **`Robinson`: a second reference projector, and the first one with an edge rather than a
  horizon.** Two consumers had independently grown their own copy of the same 19-entry
  Robinson table — Geode for a WebGL plane, StoryMaps for a canvas — and they had drifted
  into *different behaviour at the antimeridian*, which is the part that actually matters.
  The table, `robinsonForward`/`robinsonInverse` and `meridianCrossing` are exported
  separately from the projector class precisely because a consumer with its own renderer
  (Geode's shader, which genuinely belongs downstream under ADR-0001's rule) wants the
  arithmetic without the canvas projector, and should read the same numbers rather than a
  second transcription of them.

- **Lines are now broken at a flat map's seam, via an optional `seamSplit(a, b)` on the
  projector.** Every layer here was written against a camera, where a point is either
  visible or behind the horizon. A whole-world flat map is cut open somewhere instead, and
  a segment spanning that cut is one small step on the sphere but a leap from one side of
  the canvas to the other — drawn as-is it streaks across the entire map, which reads as a
  data problem rather than a projection one. `tracePolyline` takes an optional `seam` hook
  and `BoundaryLayer` passes it through, including for the trench triangles, which would
  otherwise be strewn along the phantom segment. The crossing is solved on the sphere, not
  by interpolating longitude: a great circle's longitude is nowhere near linear in its
  latitude at high latitude, and this library already resolves subduction-triangle sides on
  the sphere for the same reason.

  **`PolygonLayer` degrades rather than lies.** A ring straddling the seam cannot be
  filled — its vertices are split between the two map edges, so any closed path through
  them sweeps back across the map and fills the ocean. Cutting a ring into per-side pieces
  and closing each along the map boundary is a harder, separate job this does not do yet.
  Until it does, such a ring is *outlined* — stroked with the same pen, broken properly at
  the seam — while every ring that does not touch the seam still fills normally. A correct
  outline beats both filling it wrongly and dropping it silently. Detected from the
  projected points the layer already computes, via the projector's optional `mapHalfWidth`,
  so the fast path stays free: the per-ring cost documented in that file is in
  microseconds, and two extra `atan2` per vertex would not have been.

- Adds `test/`, run with `node --test "test/*.test.mjs"` — Node's built-in runner, so the
  repo stays dependency-free.

## v0.5.0

- **`AggregateLayer` + `aggregates.json`: summarised points, one glyph per equal-area
  cell.** `PointLayer` answers "where is each thing?"; a dataset of tens of thousands of
  occurrences cannot answer "what is here, and how much of it?" that way, because at ~3.4 px
  a symbol the categories overlap into a cloud in which none is legible. Measured on the
  motivating dataset: 68,641 PBDB coral occurrences, where the individual-symbol view is a
  density smear and the question being asked ("which taxon dominates here, and when did that
  change?") is invisible in it. The layer draws a pie or a dominant-category disc per
  occupied cell, sized by count or by distinct-taxon richness.
  Three things it deliberately does **not** do, each documented in SCHEMA.md: it does not
  implement the grid (cell centres ship in the payload, so swapping to HEALPix is an
  exporter-only change and the same tessellation is never written twice in two languages);
  it does not interpolate between frames (a cell has no correspondence across time the way a
  rigid point does — contents change by membership, not motion — so it cuts hard like
  `BoundarySeries`); and it does not know what the categories mean, per ADR-0001.

- **`petrify.aggregate`: `EqualAreaGrid`, `build_aggregates`, `build_latitude`.**
  The grid is exactly equal-area by construction — rings of equal area (equal steps in
  sin φ), each cut into the same number of longitude divisions, so every cell is exactly
  `4π / (rings × lon_cells)` steradians. `verify_equal_area()` checks it by Monte Carlo
  and it passes to within √n counting noise. This is not a refinement over a lon/lat
  degree grid, it is a correctness fix: degree cells shrink as cos φ, so counting into
  them inflates apparent density toward the poles, which is fatal for exactly the
  latitudinal-gradient question this was built for. Cost, stated rather than hidden: polar
  cells are elongated north–south. No new dependency — `healpy` is not installed in the
  environment this was written for, and adding one to get a better aspect ratio was not
  worth it when the property that matters (equal area) is available in five lines.
  `build_aggregates()` reuses the **same** `rotations` block `build_points()` writes and
  duplicates `PointLayer.isLive()`'s rule exactly, including the `plate_begin_age` check
  v0.4.0 added — if either diverged, a pie would summarise points the map does not draw
  and nothing on screen would show it.

- **`attachLatitudePanel` + `latitude.json`: the whole record on two axes.** A globe shows
  one age; scrubbing reveals a trend only to someone already watching for one, and never in
  a screenshot. Latitude up, age across, coloured by the active Grouping. Two axis
  conventions that differ from `aggregates.json`'s and are documented at both ends: age bins
  keep their **true widths** (ICS stages run from under 1 Myr to 21.6, and equal columns
  would hide that a long bin accumulates more taxa by lasting longer), and latitude bands
  are equal in **degrees, not area** (this axis is read as latitude; equal-area bands would
  be nonlinear and put the tropics across most of the height). Band totals are therefore not
  area-normalised, which SCHEMA.md says outright so nobody reads them as densities.
  A DOM module, so it stays out of `index.js` alongside `hover.js` and
  `timeseries-panel.js`.

- **`PointLayer.load()` and the new loaders go through `fetchMaybeGzippedJSON`.**
  `gzipFetch.js` has existed since the boundary frames needed it, but `PointLayer` still
  used a bare `fetch().json()`, so the one payload most likely to run to megabytes was the
  one that could not be pre-gzipped. A real export measured while writing this release is
  68,641 points; a static host (GitHub Pages) will not compress that for you. Behaviour on
  a non-`.gz` URL is byte-for-byte unchanged, since the helper sniffs the gzip magic number
  rather than trusting the extension.

- **`rotation_block()` is public.** It was `_rotation_block`, private, and the new
  aggregation path needs exactly it: a consumer summarising the same points a different
  way must reconstruct them with the identical rotations rather than making an
  independent `pygplates.reconstruct` call. Reaching into a private name to get that
  would have been the wrong seam.

- **`attachLatitudePanel` builds its return object before bootstrapping.** Its
  `setGrouping()` returns `api` so calls can chain, and the bootstrap call at the end
  of the function ran while that `const` was still in its temporal dead zone -- a
  `ReferenceError` on first load, every single time. Found by the first consumer to
  actually render it. Recorded because "returns itself for chaining" plus "called
  during construction" is a combination that will recur.

- **Time direction is an explicit option on BOTH panels, and they share one axis
  geometry.** `timeseries.js` had always put the oldest time on the left; the new
  `latitude-panel.js` put the present there. Stacked in a consumer, as they are meant to
  be, that produced two charts on what a reader takes to be one shared age axis running
  in opposite directions -- which does not look like a misconfiguration, it looks like the
  data is wrong. Both now take `timeDirection: 'oldest-left' | 'present-left'`, defaulting
  to this library's original `'oldest-left'` so nothing that exists today changes.
  Direction alone was not enough: the latitude panel also reserved a 30 px gutter for its
  latitude labels while the time-series panel insets by half a thumb width, so a given age
  still landed up to 23 px apart. The latitude labels moved inside the plot and both now
  inset by the same `inset`, so the axes agree by construction. The consuming viewer
  measures it (`npm run check:paleobio` reports the two cursors' x at five ages).

- **`attachLatitudePanel` builds its return object before bootstrapping.** A diversity-through-time curve is a CSV and
  `timeseries-panel.js` already reads those, so the consumer that motivated this release
  needs nothing new for it. Recorded because the obvious move was to add one.

## v0.4.0

- **`PointLayer.isLive()` enforces `plate_begin_age`** — a point is no longer drawn
  (any `lifespan` mode, either transport) at a time older than its assigned plate's own
  begin age, or, for an unassigned point (`plate_id: 0`), any time other than the
  present. v0.3.0 added `plate_begin_age` as pure metadata and left consuming it to
  each caller; a real consumer (Geode's Boucot paleolithology layer) then shipped
  without ever reading it, and a user found the result empirically: geologically real
  Cretaceous mid-Pacific samples (e.g. a Resolution Guyot reef-limestone site) sitting
  frozen at their present-day position century after century as the age slider moved,
  because `plate_id: 0` carries an identity rotation forever. Broader still: 115 of
  8698 points in that same dataset were assigned a real plate whose own static polygon
  begins later than the point's own age — same silent freeze, just less obviously
  wrong since the plate id isn't 0. Both are `pygplates`' own documented behavior
  (holds the oldest defined pole fixed rather than erroring), so nothing was
  "computed incorrectly" — the number was just never checked against the field
  exposed for exactly this purpose. Moving the check into `isLive()` itself, rather
  than leaving every consumer to re-derive it, is what v0.3.0's own changelog entry
  already reasoned through for the export half; this is the render-time half of the
  same fix. Backward compatible: a point from a dataset that never went through
  `points_from_dataframe()` has neither field (`undefined`, not `null`), and
  `isLive()` treats that exactly as before.

## v0.3.0

- **`points_from_dataframe()` exposes `plate_begin_age`** — the assigned static
  polygon's own begin age, alongside the `plate_id` it already returned. Motivated by a
  real bug in a downstream consumer (StoryMaps' `detrital-zircons` prototype): a sample
  older than the static polygon its plate id came from silently reconstructed as
  motionless, since `pygplates` holds a plate's oldest defined rotation fixed rather
  than erroring on an over-old query, instead of any visible failure. Geode's own
  Plate-Frame Point feature (`docs/adr/0025`) already enforces exactly this rule
  (`age > assignedFeature.beginAge` -> no plate here yet) but only for that one
  click-time, TypeScript-side path — this is the same fact made available to any
  Python-side consumer of `points_from_dataframe`/`build_points`, most relevantly
  Geode's own planned `prep_paleomag.py` (`docs/adr/0029`), which has the identical
  failure mode for a VGP reconstructed to an age older than its sample site's assigned
  polygon. A mechanism, not a policy: this adds the field, it does not filter or null
  anything out — what a caller does with an over-old point (exclude at build time,
  flag at render time, ignore) is left to it, the same "export carries WHERE, renderer
  decides WHEN" split `age` itself already follows. `null` (not `Infinity`, not valid
  JSON) for a point that fell outside every polygon.

## v0.2.0

- **`petrify.timeseries`** — arc length of boundary segments, grouped
  through time, migrated from StoryMaps' `build_timeseries.py` (see
  `docs/adr/0001`: it satisfies the scope rule as much as anything else
  here, and was only ever in StoryMaps by accident of where development
  started). Grouping is a caller-supplied function, not fixed to
  `boundary_type` — the built-in grouping (the CLI's default) is one case
  of it, not the only one. Output is `boundary_length.csv`, documented
  as a data contract in `SCHEMA.md` alongside the JSON files, since
  `js/timeseries.js` already reads this shape.

## v0.1.0 — first tagged release

Everything before this point predates the tagging discipline in
`docs/adr/0001`, so it's bundled into one release rather than reconstructed
as several. Extracted from the StoryMaps `plate-boundaries` prototype with
boundaries, velocities, and the `Orthographic` reference projector, then
grew:

- **`PointLayer`** — symbolised points on the sphere, with hit-testing and
  cluster spiderfy so overlapping points at one location can be inspected
  individually. For deposits, samples, or any other point dataset a
  consumer wants to place on the globe.
- **`PolygonLayer`** — flat canvas fill for arbitrary sphere polygons
  (continents to start), for consumers without a 3D engine to draw a lit
  mesh with. `BoundarySeries` scrubbing was also made synchronous when the
  target frame is already cached, so scrubbing over prefetched frames no
  longer costs two renders per slider event.
- **Time-series charts** (`timeseries.js`, `timeseries-panel.js`) — a
  host-agnostic widget keyed to the same reconstruction time as the globe,
  for e.g. boundary length by type through time. Belongs here on the same
  "no WebGL/consumer-manifest knowledge required" basis as the geometry
  layers, even though it never calls `project()`.
- **Transparent gzip support** (`gzipFetch.js`) — `BoundaryLayer`,
  `BoundarySeries`, and `VelocityField` now sniff the gzip magic number
  in a fetched response rather than trusting the URL or
  `Content-Encoding`, so a large deployment (e.g. Geode, packing
  thousands of per-age frames under GitHub Pages' 1 GB cap) can pre-gzip
  its JSON without callers needing to know.
