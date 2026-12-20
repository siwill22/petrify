/*
 * The Explorer host: a whole interactive reconstruction page, built from a recipe.
 *
 * An *Explorer* is a globe, some standard layers, a time slider, a legend, hover
 * popups and no authored narrative. That shape recurs -- across seven hand-written
 * pages in one sibling repo, `setTime` and `prefetchAll` appeared in 7/7,
 * `scheduleRender` in 5/7, `parseHash` and `attachCollapse` in 4/7. Measured on one
 * of them, roughly 8 lines of plumbing per line of genuine decision. This module is
 * that plumbing, written once.
 *
 *     import { mountExplorer } from 'petrify/js/explorer.js';
 *     mountExplorer(await (await fetch('view.json')).json(),
 *                   document.getElementById('app'));
 *
 * What stays the page's business, and is therefore in the recipe rather than here:
 * which layers, which colours, which hover fields, which Display Rule, which Theme.
 * What is NOT expressible here is a *Narrative* -- scroll choreography, authored
 * camera moves, prose interleaved with the map. Those pages stay hand-written; see
 * Geode's docs/adr/0046.
 *
 * The recipe is data, not code: it round-trips through JSON, which is what lets a
 * Python API emit it (petrify's sibling `geode` package) and what makes the
 * provenance drawer able to show the exact calls that produced the page.
 */

import { RasterGlobe } from './raster-globe.js';
import {
  BoundarySeries, VelocityField, PointLayer, PolygonLayer,
} from './index.js';
import {
  themeById, outlineColour, boundaryStyle, boundaryDecoration, velocityStyle,
} from './themes.js';
import { hexToRgb } from './colour.js';
import { symbolPath } from './points.js';
import { attachHover } from './hover.js';
import { attachTimeSeries } from './timeseries-panel.js';
import { attachDistanceHeatmap } from './distance-heatmap-panel.js';
import { TopologyTracer, TraceOverlay, screenToLonLat, tracerState } from './tracer.js';
import { SwarmLayer } from './swarm.js';
import { OnsetLayer, buildOnsetPanel } from './onset-panel.js';

// Reader settings that should survive a remount (a model switch remounts the page):
// whether the background is shown, a swarm's density, dot size, outline and palette.
const remembered = new Map();

/* ---- small helpers -------------------------------------------------------- */

function el(tag, className, html) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (html != null) node.innerHTML = html;
  return node;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/** Numbers for a popup: enough precision to be useful, not so much it reads as noise. */
function fmt(v) {
  if (v == null) return '';
  const n = Number(v);
  if (!Number.isFinite(n)) return String(v);
  if (n >= 100) return n.toFixed(0);
  if (n >= 10) return n.toFixed(1);
  return n.toFixed(2).replace(/\.?0+$/, '');
}

/**
 * A CSS `rgba()` from a hex colour and an alpha.
 *
 * `hexToRgb` returns NORMALISED 0-1 components, because everything else in
 * colour.js works in that space. CSS wants 0-255, and it does not error on
 * `rgba(0.2, 0.33, 0.43, 0.62)` -- it clamps each channel to 0 and renders black.
 * That failure is completely silent: the page looked plausible, and every derived
 * colour in it (continents, panel text, borders, faint symbols) was black.
 */
function rgba(hex, alpha) {
  const [r, g, b] = hexToRgb(hex);
  const byte = (v) => Math.round(v * 255);
  return `rgba(${byte(r)}, ${byte(g)}, ${byte(b)}, ${alpha})`;
}

/* ---- theme tokens --------------------------------------------------------- */

/*
 * A recipe may name a Theme colour instead of writing a hex literal:
 *
 *     "colour": "@accentCool"              a Theme role
 *     "colour": "@boundary.subduction"     whatever ink this Theme gives that type
 *
 * That is what keeps a chart row the same colour as the map line it annotates when
 * the Theme changes -- the alternative is a hex literal in the recipe that silently
 * stops matching.
 */
function makeResolver(theme) {
  const bs = boundaryStyle(theme);
  const pen = outlineColour(theme);
  return function resolve(value) {
    if (typeof value !== 'string' || !value.startsWith('@')) return value;
    const token = value.slice(1);
    if (token.startsWith('boundary.')) {
      const entry = bs[token.slice('boundary.'.length)];
      if (!entry) throw new Error(`unknown boundary type in '${value}'`);
      return entry.stroke;
    }
    if (token === 'outline') return pen ?? theme.roles.land;
    const role = theme.roles[token];
    if (role == null) throw new Error(`unknown theme token '${value}'`);
    return role;
  };
}

/* ---- Display Rules -------------------------------------------------------- */

/*
 * Exactly two, and both derived from pages that exist rather than imagined:
 *
 *   constant    a point's colour depends only on which group it is in.
 *   age_window  bright within `window` Myr of the point's own age, faint outside.
 *
 * The second is a function of (point, current time) and is re-evaluated on every
 * scrub, which is exactly why it cannot be a Python callback -- it has to run in
 * the browser. Anything else goes through `styleJs` (see below), which is a
 * supported path, not a failure.
 *
 * A third rule ships when a real page needs one. Growing this list speculatively is
 * how an API becomes a DSL with bad syntax.
 */
function makeStyleFn(spec, inks, getTime) {
  const rule = spec ?? { type: 'constant' };

  switch (rule.type) {
    case 'constant':
      return (point) => ({ fill: inks.for(point.type).bright });

    case 'age_window': {
      const w = rule.window ?? 5;
      const activeScale = rule.activeScale ?? 1.5;
      return (point, cat, base) => {
        const ink = inks.for(point.type);
        const dist = point.age == null ? Infinity : Math.abs(getTime() - point.age);
        const active = dist <= w;
        // Active points carry the reader's attention -- larger (50% by default), and the only
        // ones eligible for hover/spiderfy (see points.js's pick/_nearestDrawn/
        // _membersNear). `active` rides along in the cached style object because
        // restyle() already merges any extra key a style hook returns.
        return { fill: active ? ink.bright : ink.faint,
                 size: active ? base.size * activeScale : base.size,
                 active };
      };
    }

    default:
      throw new Error(`unknown display rule '${rule.type}'`);
  }
}

/* ---- hover ---------------------------------------------------------------- */

/**
 * Build the popup formatter from a recipe's `hover` block.
 *
 * Wording is the page's business, not the renderer's, so every label comes from the
 * recipe. The one piece of real formatting logic here is `error`: a measurement and
 * its uncertainty belong on one line ("512 Ma +- 3 Myr"), and splitting them into
 * two rows was the thing every hand-written version did by hand.
 */
function makeFormatter(spec) {
  if (!spec) return (p) => `<h3>${escapeHtml(p.sample_id ?? p.type ?? 'Point')}</h3>`;
  const rows = spec.rows ?? [];
  const titleKeys = Array.isArray(spec.title) ? spec.title
    : (spec.title ? [spec.title] : []);

  return function format(point) {
    const out = [];
    for (const row of rows) {
      const value = point[row.key];
      if (value == null || value === '') continue;

      let text = row.numeric === false ? String(value) : fmt(value);
      if (row.unit) text += ` ${row.unit}`;
      if (row.error) {
        const err = point[row.error];
        if (err != null && err !== '') {
          text += ` ± ${fmt(err)}${row.errorUnit ? ` ${row.errorUnit}` : ''}`;
        }
      }
      out.push(`<dt>${escapeHtml(row.label)}</dt><dd>${escapeHtml(text)}</dd>`);
    }

    const title = titleKeys.map((k) => point[k]).find((v) => v != null && v !== '')
      ?? spec.titleFallback ?? '';
    const eyebrow = spec.eyebrow ? point[spec.eyebrow] : null;
    const footer = spec.footer ? point[spec.footer] : null;

    return (eyebrow ? `<span class="dtm-pp-eyebrow">${escapeHtml(eyebrow)}</span>` : '')
      + (title ? `<h3>${escapeHtml(title)}</h3>` : '')
      + (out.length ? `<dl>${out.join('')}</dl>` : '')
      + (footer ? `<p class="dtm-pp-footer">${escapeHtml(footer)}</p>` : '');
  };
}

/* ---- the page shell ------------------------------------------------------- */

function buildShell(root, recipe) {
  root.classList.add('dtm-explorer');
  root.innerHTML = '';

  const stage = el('div', 'dtm-stage');
  const globeEl = el('div', 'dtm-globe');
  const popup = el('div', 'dtm-popup');
  const loading = el('div', 'dtm-loading', '<span></span>Loading reconstruction…');
  stage.append(globeEl, popup, loading);

  const header = el('header', 'dtm-header');
  header.append(el('h1', null, escapeHtml(recipe.title ?? 'Reconstruction')));
  if (recipe.subtitle) header.append(el('p', 'dtm-subtitle', escapeHtml(recipe.subtitle)));

  const legend = el('aside', 'dtm-panel dtm-legend');
  const timebar = el('div', 'dtm-panel dtm-timebar');

  root.append(stage, header, legend, timebar);
  return { stage, globeEl, popup, loading, header, legend, timebar };
}

/** A panel's collapse control. Both panels sit over the globe, so both need to be
 *  gettable out of the way rather than only resizable by the window. What collapsing
 *  hides is the stylesheet's call: the legend folds away entirely, the time bar
 *  keeps its controls and drops only the chart. `collapseLabel` names that for a
 *  screen reader. */
function panelSection(panel, titleText, { collapseLabel = `Collapse ${titleText}`,
                                          expandLabel = `Expand ${titleText}` } = {}) {
  const head = el('div', 'dtm-panel-head');
  head.append(el('h2', null, escapeHtml(titleText)));
  const toggle = el('button', 'dtm-panel-toggle', '−');
  toggle.setAttribute('aria-expanded', 'true');
  toggle.setAttribute('aria-label', collapseLabel);
  head.append(toggle);
  const body = el('div', 'dtm-panel-body');
  panel.append(head, body);

  toggle.addEventListener('click', () => {
    const collapsed = panel.classList.toggle('is-collapsed');
    toggle.setAttribute('aria-expanded', String(!collapsed));
    toggle.textContent = collapsed ? '+' : '−';
    toggle.setAttribute('aria-label', collapsed ? expandLabel : collapseLabel);
  });
  return body;
}

/* ---- deep links ----------------------------------------------------------- */

function parseHash(hash) {
  const parts = hash.replace('#', '').split(',').map(Number);
  if (parts.length < 2 || parts.some(Number.isNaN)) return {};
  return { lon: parts[0], lat: parts[1], zoom: parts[2], time: parts[3] };
}

/* ---- mount ---------------------------------------------------------------- */

/**
 * Build a whole Explorer page into `root` from `recipe`.
 *
 * @param recipe  the view record (see SCHEMA.md, "Explorer recipe")
 * @param root    an element to fill; it is emptied first
 * @param opts.legendExtra  an element inserted first in the legend panel, ahead
 *                of the provenance/credit rows -- the hook `model-switch.js`
 *                mounts a reconstruction-model `<select>` into, so a page with
 *                `recipe.reconstructions` gets it without a second UI convention.
 * @returns       { globe, layers, setTime, render, recipe } for anything a page
 *                wants to do on top -- the escape hatch that is not `styleJs`.
 *                `globe.state` (lon/lat/zoom/age) is the live camera/clock, for
 *                a caller (e.g. a reconstruction-model swap) that remounts into
 *                the same `root` and wants to carry the view forward.
 */
export async function mountExplorer(recipe, root, opts = {}) {
  if (recipe.explorer !== 1) {
    throw new Error(`unsupported explorer recipe version ${recipe.explorer}`);
  }

  const theme = themeById(recipe.theme);
  const resolve = makeResolver(theme);
  const pen = outlineColour(theme);
  const dom = buildShell(root, recipe);

  applyThemeVars(root, theme, pen);

  /* ---- camera and clock ---------------------------------------------------- */

  const cam = recipe.camera ?? {};
  const clock = recipe.time ?? {};
  const linked = parseHash(location.hash);

  const view = {
    lon: linked.lon ?? cam.lon ?? 0,
    lat: linked.lat ?? cam.lat ?? 0,
    zoom: linked.zoom ?? cam.zoom ?? 1,
  };
  const zoomLimits = cam.zoomLimits ?? [0.6, 4.0];

  // Declared before the layers load: a points layer's `style` hook closes over this
  // and is invoked synchronously during construction, before the await returns here.
  // Reading it in the temporal dead zone would throw.
  let time = linked.time ?? clock.initial ?? clock.start ?? 0;
  const getTime = () => time;

  const globe = new RasterGlobe(dom.globeEl,
    { projection: recipe.projection ?? 'orthographic' });

  // `recipe.background` is the globe's own base texture (a single-frame case of the
  // same paleogeography-series manifest RasterGlobe already knows how to load), not a
  // layer in draw order -- kicked off here, alongside the layer loads below, rather
  // than awaited immediately, so an image fetch never blocks vector layers from
  // starting theirs.
  const backgroundLoad = recipe.background
    ? globe.loadTextures(recipe.background.url)
    : Promise.resolve();

  /* ---- layers -------------------------------------------------------------- */

  const specs = recipe.layers ?? [];
  // One ink book per points layer, built before the load so the `style` hook (invoked
  // synchronously during construction) and the legend rows read the same object.
  const inkBooks = new Map();
  for (const spec of specs) {
    if (spec.kind === 'points') inkBooks.set(spec, makeInkBook(spec, theme, resolve));
  }
  const [loaded] = await Promise.all([
    Promise.all(specs.map((spec) => loadLayer(spec, {
      theme, resolve, pen, getTime, inks: inkBooks.get(spec),
    }))),
    backgroundLoad,
  ]);

  const layers = {};
  specs.forEach((spec, i) => { layers[spec.id ?? spec.kind] = loaded[i]; });

  // The background can be switched off from the legend. The ocean disc it replaced
  // (view.background() drops it) is drawn instead, so the globe keeps a body.
  const bg = recipe.background
    ? { on: remembered.get('background') ?? true,
      image: globe.frames?.length ? globe.textureBase + globe.frames[0].file : null }
    : null;
  if (bg) {
    globe.set({ opacity: bg.on ? 1 : 0 });
    const fill = resolve('@water');
    globe.addOverlay((ctx, g) => {
      if (bg.on) return;
      ctx.save();
      ctx.beginPath();
      traceWorldOutline(ctx, g);
      ctx.fillStyle = fill;
      ctx.fill();
      ctx.restore();
    });
  }

  // Draw order is the recipe's order, so "what sits on top of what" is a decision the
  // recipe states rather than one buried here. The ocean disc replaces the raster for
  // pages that do not ship paleogeography textures; without it the globe has no body
  // and the vectors float on the page background.
  for (let i = 0; i < specs.length; i++) {
    const spec = specs[i];
    const layer = loaded[i];
    if (spec.kind === 'ocean') {
      const fill = resolve(spec.fill ?? '@water');
      const edge = spec.edge === null ? null : resolve(spec.edge ?? '@outline');
      globe.addOverlay((ctx, g) => {
        ctx.save();
        ctx.beginPath();
        traceWorldOutline(ctx, g);
        ctx.fillStyle = fill;
        ctx.fill();
        if (edge) {
          ctx.strokeStyle = rgba(edge, spec.edgeAlpha ?? 0.28);
          ctx.lineWidth = 1;
          ctx.stroke();
        }
        ctx.restore();
      });
    } else if (layer) {
      globe.addOverlay((ctx, g) => layer.draw(ctx, g.projector));
    }
  }

  // Rasters are not overlays: they ARE the globe's own texture series, under every
  // overlay, and only one series can be loaded at a time. Several in a recipe means
  // the reader picks one (see buildRasterLegend); the first is what the page opens on.
  const rasterSpecs = specs.filter((s) => s.kind === 'raster');
  if (rasterSpecs.length) {
    await globe.loadTextures(rasterSpecs[0].url);
    globe.prefetchAll();
  }

  const boundarySpec = specs.find((s) => s.kind === 'boundaries');
  const series = boundarySpec ? layers[boundarySpec.id ?? 'boundaries'] : null;
  const velocitySpec = specs.find((s) => s.kind === 'velocities');
  const velocities = velocitySpec ? layers[velocitySpec.id ?? 'velocities'] : null;
  const pointSpecs = specs.filter((s) => s.kind === 'points');

  /* ---- time range ---------------------------------------------------------- */

  // Preferring the boundary series' own range over the recipe's keeps the slider
  // honest about what was actually exported: a recipe claiming 0-1000 Ma against
  // frames that stop at 410 would otherwise scrub into empty space.
  const [minTime, maxTime] = series ? series.timeRange
    : [clock.start ?? 0, clock.end ?? 100];
  time = Math.max(minTime, Math.min(maxTime, time));

  /* ---- render loop --------------------------------------------------------- */

  let timeseries = null;
  const timecodeEl = el('span', 'dtm-timecode');
  let updateCounts = () => {};
  let updateScale = () => {};

  function render() {
    globe.set({ age: time, lon: view.lon, lat: view.lat, zoom: view.zoom });
    globe.render();
    timecodeEl.textContent = `${Math.round(time)} Ma`;
    updateScale();
    // The chart repaints on the same frame as the globe rather than running its own
    // loop, so one scrub event is still one render.
    timeseries?.draw();
  }

  // Coalesce every redraw request into one frame. A scrub fires far faster than the
  // display refreshes, and each raw event would otherwise cost a full repaint.
  let frame = null;
  function scheduleRender() {
    if (frame !== null) return;
    frame = requestAnimationFrame(() => { frame = null; render(); });
  }

  function setTime(next, { updateSlider = true } = {}) {
    time = Math.max(minTime, Math.min(maxTime, next));
    if (updateSlider) scrub.value = String(maxTime - (time - minTime));

    for (let i = 0; i < specs.length; i++) {
      const layer = loaded[i];
      if (!layer || specs[i].kind === 'boundaries') continue;
      // restyle() re-reads the display rule for every point, so each fill is
      // recomputed against the NEW time before positions update. Order against
      // setTime() does not matter: restyle() only touches cached colour, setTime()
      // only touches position and live flags.
      layer.restyle?.();
      layer.setTime?.(time);
    }
    timeseries?.setTime(time);
    updateCounts();
    // A boundary frame may not be in cache. Warm frames swap synchronously and are
    // picked up by the render scheduled below; a cold one calls back when it lands.
    series?.setTime(time, scheduleRender);
    scheduleRender();
  }

  /* ---- legend -------------------------------------------------------------- */

  const legendBody = panelSection(dom.legend, recipe.legendTitle ?? 'Legend');

  // Ahead of even provenance: a reconstruction-model switcher is a statement about
  // what the whole map currently shows, closer to the header than to a credit line.
  if (opts.legendExtra) legendBody.append(opts.legendExtra);

  // The tracer's readout is the answer to a click, so it sits at the top where it is
  // seen without scrolling the legend.
  const tracerSpec = specs.find((s) => s.kind === 'tracer');
  if (tracerSpec) {
    legendBody.append(buildTracerPanel(layers[tracerSpec.id ?? 'tracer'], tracerSpec,
      dom.stage, globe, getTime, scheduleRender, recipe.credit?.modelLabel));
  }

  // First in the panel (after any model switcher), not last: a reader who never
  // scrolls the legend should still see this. It used to sit after the credits,
  // below everything else, which is exactly why it went unnoticed.
  if (recipe.provenance) legendBody.append(buildProvenance(recipe.provenance, root));

  if (rasterSpecs.length) {
    legendBody.append(buildRasterLegend(rasterSpecs, async (spec) => {
      await globe.loadTextures(spec.url);
      globe.prefetchAll();
      scheduleRender();
    }));
  }

  if (bg && recipe.background.legend) {
    legendBody.append(buildBackgroundLegend(recipe.background, bg, (on) => {
      bg.on = on;
      remembered.set('background', on);
      globe.set({ opacity: on ? 1 : 0 });
      scheduleRender();
    }));
  }

  if (series && boundarySpec.legend !== false) {
    legendBody.append(buildBoundaryLegend(series, theme, scheduleRender));
  }

  const counters = [];
  for (const spec of pointSpecs) {
    const layer = layers[spec.id ?? 'points'];
    if (spec.legend === false) continue;
    const { node, update } = buildPointLegend(layer, spec, inkBooks.get(spec),
      scheduleRender);
    legendBody.append(node);
    counters.push(update);
  }
  // Reader-editable onsets (view.onsets()), in a panel docked right of the map. Built
  // before the swarm legends count anything, so the first counts already reflect them.
  for (const spec of specs.filter((s) => s.kind === 'onsets')) {
    const panel = buildOnsetPanel(layers[spec.id ?? 'onsets'], {
      root,
      stage: dom.stage,
      swarms: (spec.swarms ?? []).map((id) => layers[id]),
      projector: () => globe.projector,
      getTime,
      seek: (t) => { stopPlaying(); setTime(t); },
      changed: () => { updateCounts(); scheduleRender(); },
      resized: () => { globe._resize(); scheduleRender(); },
    });
    root.append(panel.node);
    counters.push(panel.update);
  }

  for (const spec of specs.filter((s) => s.kind === 'swarm')) {
    if (spec.legend === false) continue;
    const { node, update } = buildSwarmLegend(layers[spec.id ?? 'swarm'], spec,
      scheduleRender, () => updateCounts());
    legendBody.append(node);
    counters.push(update);
  }
  updateCounts = () => { for (const fn of counters) fn(); };

  if (velocities) {
    const { node, update } = buildVelocityRow(velocities, velocitySpec, globe, theme,
      scheduleRender);
    legendBody.append(node);
    updateScale = update;
  }

  const creditBits = [];
  if (recipe.credit?.modelLabel) {
    creditBits.push(`Reconstruction: ${escapeHtml(recipe.credit.modelLabel)}`);
  }
  for (const spec of pointSpecs) {
    const caption = layers[spec.id ?? 'points']?.meta?.caption;
    if (caption) creditBits.push(escapeHtml(caption));
  }
  if (recipe.caption) creditBits.push(escapeHtml(recipe.caption));
  if (creditBits.length) {
    legendBody.append(el('p', 'dtm-credit', creditBits.join('<br>')));
  }

  /* ---- time bar ------------------------------------------------------------ */

  // Collapsing the time bar hides the chart only: the slider is how the page is
  // driven, so it stays reachable however small the reader makes the panel.
  const timeBody = panelSection(dom.timebar, 'Time',
    { collapseLabel: 'Hide the chart', expandLabel: 'Show the chart' });

  const chartEl = el('div', 'dtm-chart');
  const controls = el('div', 'dtm-controls');
  const play = el('button', 'dtm-play', '▶');
  play.setAttribute('aria-label', 'Play through time');
  const scrub = el('input', 'dtm-scrub');
  scrub.type = 'range';
  scrub.min = String(minTime);
  scrub.max = String(maxTime);
  scrub.step = String(clock.step ?? 1);
  // The slider runs backwards -- present at the right, deep time at the left, the way
  // a timeline reads. Done by inverting the VALUE rather than flipping the element in
  // CSS, so the native keyboard behaviour stays sensible: right arrow still means
  // "later", which a scaleX(-1) would have reversed.
  const sliderToTime = (v) => maxTime - (Number(v) - minTime);

  controls.append(play, scrub, timecodeEl);
  const projectionButton = buildProjectionToggle(recipe.projections, globe, () => {
    hideTransientUi();
    scheduleRender();
  });
  if (projectionButton) controls.append(projectionButton);
  timeBody.append(chartEl, controls);

  scrub.addEventListener('input', () => {
    stopPlaying();
    setTime(sliderToTime(scrub.value), { updateSlider: false });
  });

  /* ---- hover --------------------------------------------------------------- */

  // A pinned or hovered popup is anchored to where a point WAS on screen; after a
  // projection switch that is somewhere else entirely, so it goes.
  const hovers = [];
  function hideTransientUi() {
    for (const h of hovers) h.clear();
  }

  // Swarms first: where a swarm dot and a points-layer symbol are both under the
  // pointer, the symbol (drawn on top) is the one that keeps the popup.
  for (const spec of specs.filter((s) => s.kind === 'swarm')) {
    if (!spec.hover) continue;
    hovers.push(attachHover({
      element: dom.stage,
      popup: dom.popup,
      layer: layers[spec.id ?? 'swarm'],
      render,
      format: swarmFormatter(spec.hover),
      spiderfy: false,
    }));
  }

  for (const spec of pointSpecs) {
    if (!spec.hover) continue;
    hovers.push(attachHover({
      element: dom.stage,
      popup: dom.popup,
      layer: layers[spec.id ?? 'points'],
      render,
      format: makeFormatter(spec.hover),
    }));
  }

  /* ---- charts -------------------------------------------------------------- */

  // Two chart mechanisms, both generic and both exposing draw()/setTime(), so the
  // render loop and setTime() below need no branch of their own -- whichever one
  // mounts is assigned to the same `timeseries` variable. Neither is page-specific
  // (see Geode's ADR-0049): a future page can use either, or neither.
  if (recipe.distanceHeatmap) {
    // Failing to load the chart must not take the globe down with it: it is context
    // for the map, not the map.
    try {
      const dh = recipe.distanceHeatmap;
      timeseries = await attachDistanceHeatmap({
        element: chartEl,
        samplesUrl: dh.samplesUrl,
        baselineUrl: dh.baselineUrl,
        categories: dh.categories,
        note: dh.note,
        range: [minTime, maxTime],
        thumbWidth: recipe.charts?.thumbWidth ?? 14,
        onSeek: (t) => { stopPlaying(); setTime(t); },
        onRender: scheduleRender,
      });
    } catch (err) {
      console.warn('distance heatmap unavailable:', err.message);
    }
  } else if (recipe.charts?.sources?.length) {
    try {
      const sources = recipe.charts.sources.map((src) => ({
        url: src.url,
        series: Object.fromEntries(Object.entries(src.series).map(([k, s]) => [
          k, { ...s, colour: resolve(s.colour) },
        ])),
      }));
      timeseries = await attachTimeSeries({
        element: chartEl,
        sources,
        range: [minTime, maxTime],
        thumbWidth: recipe.charts.thumbWidth ?? 14,
        mode: recipe.charts.mode ?? 'shade',
        onSeek: (t) => { stopPlaying(); setTime(t); },
        onRender: scheduleRender,
      });
      if (timeseries.clipping()) {
        chartEl.append(el('p', 'dtm-chart-note', 'record extends beyond this range'));
      }
    } catch (err) {
      console.warn('time series unavailable:', err.message);
    }
  }

  /* ---- pointer controls ---------------------------------------------------- */

  attachControls(dom.stage, globe, view, zoomLimits, scheduleRender);
  window.addEventListener('resize', scheduleRender);

  /* ---- playback ------------------------------------------------------------ */

  const rate = clock.playRate ?? 25;         // Myr per second of wall clock
  let playing = null;

  function stopPlaying() {
    if (playing === null) return;
    cancelAnimationFrame(playing);
    playing = null;
    play.textContent = '▶';
  }

  function startPlaying() {
    play.textContent = '❚❚';
    let last = performance.now();
    const step = (now) => {
      const dt = Math.min((now - last) / 1000, 0.25);
      last = now;
      let next = time + dt * rate;
      if (next > maxTime) next = minTime;    // loop back round to the present
      setTime(next);
      playing = requestAnimationFrame(step);
    };
    playing = requestAnimationFrame(step);
  }

  play.addEventListener('click', () => {
    if (playing === null) startPlaying(); else stopPlaying();
  });

  /* ---- go ------------------------------------------------------------------ */

  setTime(time);
  dom.loading.classList.add('is-done');
  setTimeout(() => { dom.loading.style.display = 'none'; }, 900);

  // Far too much to pull eagerly on load -- a 1 Ma series over a billion years is
  // ~1000 files -- but once the page is up and idle it is worth warming so scrubbing
  // stops hitting the network.
  if (series && recipe.prefetch !== false) {
    setTimeout(() => series.prefetchAll(), recipe.prefetchDelay ?? 4000);
  }

  return { globe, layers, series, velocities, setTime, render: scheduleRender, recipe };
}

/* ---- click-to-trace ------------------------------------------------------- */

function fmtLonLat(lon, lat) {
  const ns = lat >= 0 ? 'N' : 'S';
  const ew = lon >= 0 ? 'E' : 'W';
  return `${Math.abs(lat).toFixed(1)}°${ns} ${Math.abs(lon).toFixed(1)}°${ew}`;
}

/**
 * The tracer's control and readout. While armed, a click (not a drag) on the globe
 * picks a point at the current time and traces it to the present. The pick lives in
 * `tracerState`, outside this mount, so a reconstruction-model switch re-traces the
 * same click under the new model.
 */
function buildTracerPanel(layer, spec, stage, globe, getTime, render, modelLabel) {
  const wrap = el('div', 'dtm-legend-group dtm-tracer');
  const head = el('div', 'dtm-legend-grouphead');
  head.append(el('h3', null, escapeHtml(spec.label ?? 'Trace a point')));
  const arm = el('button', 'dtm-legend-all', tracerState.armed ? 'on' : 'off');
  arm.title = 'When on, click the map to trace that point forward to the present';
  const clear = el('button', 'dtm-legend-all', 'clear');
  head.append(arm, clear);
  wrap.append(head);
  const hint = el('p', 'dtm-tracer-hint',
    'Turn on, then click the map to carry a point forward on the plates.');
  const out = el('div', 'dtm-tracer-out');
  wrap.append(hint, out);

  function setArmed(on) {
    tracerState.armed = on;
    arm.textContent = on ? 'on' : 'off';
    arm.classList.toggle('is-on', on);
    stage.classList.toggle('is-tracing', on);
  }
  setArmed(tracerState.armed);
  arm.addEventListener('click', () => setArmed(!tracerState.armed));
  clear.addEventListener('click', () => {
    tracerState.pick = null;
    layer.overlay.result = null;
    out.innerHTML = '';
    hint.style.display = '';
    render();
  });

  function report(r) {
    const s = r.start;
    const lines = [`<b>Picked</b> ${fmtLonLat(s.lon, s.lat)} at ${s.time} Ma`
      + (s.plate ? `, plate ${s.plate}` : '')];
    if (r.error) {
      lines.push(escapeHtml(r.error));
    } else {
      const consumed = r.events.filter((e) => e.kind === 'consumed');
      consumed.forEach((e, i) => {
        lines.push(`<b>${e.time} Ma</b>: ${i ? 'then ' : ''}reached a subduction zone at `
          + `${fmtLonLat(e.lon, e.lat)} (plate ${e.from} meets ${e.to}, `
          + `${e.rate.toFixed(1)} cm/yr): subducted, or accreted to plate ${e.to}.`);
      });
      const reorg = r.events.filter((e) => e.kind === 'reorganised');
      if (reorg.length) {
        const e = reorg[0];
        lines.push(`${reorg.length} plate boundary reorganisation`
          + `${reorg.length > 1 ? 's' : ''} (first ${e.time} Ma, plate ${e.from} to ${e.to}): `
          + 'pygplates would stop tracking here; the point carries on.');
      }
      const n = r.events.filter((e) => e.kind === 'transfer').length;
      if (n) lines.push(`${n} transfer${n > 1 ? 's' : ''} between plates moving alike`);
      lines.push(`<b>${consumed.length ? 'Accretion site now' : 'Present day'}</b> `
        + `${fmtLonLat(r.end.lon, r.end.lat)}, plate ${r.end.plate}`);
    }
    if (modelLabel) lines.push(`<span class="dtm-tracer-model">${escapeHtml(modelLabel)}</span>`);
    out.innerHTML = lines.map((l) => `<p>${l}</p>`).join('');
    hint.style.display = 'none';
  }

  async function run(pick) {
    out.innerHTML = '<p>tracing…</p>';
    const r = await layer.tracer.trace(pick.lon, pick.lat, pick.time);
    layer.overlay.result = r;
    layer.overlay.setTime(getTime());
    report(r);
    render();
  }

  let down = null;
  stage.addEventListener('pointerdown', (e) => { down = [e.clientX, e.clientY]; });
  stage.addEventListener('pointerup', (e) => {
    if (!tracerState.armed || !down) return;
    const moved = Math.hypot(e.clientX - down[0], e.clientY - down[1]);
    down = null;
    if (moved > 4) return;
    const rect = globe.overlayCanvas.getBoundingClientRect();
    const ll = screenToLonLat(globe, e.clientX - rect.left, e.clientY - rect.top);
    if (!ll) return;
    tracerState.pick = { lon: ll[0], lat: ll[1], time: getTime() };
    run(tracerState.pick);
  });

  if (tracerState.pick) run(tracerState.pick);
  return wrap;
}

/* ---- theme -> CSS --------------------------------------------------------- */

function applyThemeVars(root, theme, pen) {
  const r = theme.roles;
  const vars = {
    '--dtm-page': r.page,
    '--dtm-water': r.water,
    '--dtm-land': r.land,
    '--dtm-ink': r.outline,
    '--dtm-pen': pen ?? r.land,
    '--dtm-hot': r.accentHot,
    '--dtm-warm': r.accentWarm,
    '--dtm-bright': r.accentBright,
    '--dtm-muted': r.accentMuted,
    '--dtm-cool': r.accentCool,
    // Panels float over the globe, so they need a wash of the page colour rather
    // than the page colour itself -- opaque panels on a dark globe read as holes.
    '--dtm-panel': rgba(r.page, 0.82),
    '--dtm-ink-dim': rgba(r.outline, 0.62),
    '--dtm-rule': rgba(r.outline, 0.18),
  };
  for (const [k, v] of Object.entries(vars)) root.style.setProperty(k, v);
  root.dataset.lightness = theme.lightness;
  root.dataset.theme = theme.id;
}

/* ---- layer loading -------------------------------------------------------- */

async function loadLayer(spec, ctx) {
  const { theme, resolve, pen, getTime } = ctx;

  switch (spec.kind) {
    case 'ocean':
      return null;                      // drawn inline; nothing to load

    case 'raster':
      return null;                      // the globe's own texture series, loaded by mount

    case 'continents':
    case 'polygons':
      return PolygonLayer.load(spec.url, {
        fill: rgba(resolve(spec.fill ?? '@land'), spec.fillAlpha ?? 0.62),
        stroke: pen ? rgba(resolve(spec.stroke ?? '@outline'), spec.strokeAlpha ?? 0.45)
          : 'rgba(0,0,0,0)',
        lineWidth: (spec.lineWidth ?? 0.7) * theme.weight,
      });

    case 'boundaries':
      return BoundarySeries.load(spec.url, {
        style: boundaryStyle(theme),
        ...boundaryDecoration(theme),
      });

    case 'velocities':
      return VelocityField.load(spec.url, velocityStyle(theme));

    case 'tracer': {
      // Data for the click-to-trace tool; it draws the current trace as an overlay.
      const tracer = await TopologyTracer.load(spec.url);
      const overlay = new TraceOverlay({
        colour: resolve(spec.colour ?? '#ffffff'),
        accretedColour: resolve(spec.accretedColour ?? '#ff6b4a'),
      });
      return {
        tracer,
        overlay,
        draw: (c, projector) => overlay.draw(c, projector),
        setTime: (t) => overlay.setTime(t),
      };
    }

    case 'onsets':
      return OnsetLayer.load(spec, remembered, `geode-onsets:${location.pathname}:${spec.id}`);

    case 'swarm':
      return SwarmLayer.load(spec.url, {
        size: spec.size ?? 1.6,
        ramp: spec.ramp,
        classes: (spec.classes ?? []).map((c) => ({
          ...c, colour: c.colour ? resolve(c.colour) : undefined,
        })),
      });

    case 'points': {
      const inks = ctx.inks;
      const style = spec.styleJs
        // The escape hatch, and a supported path rather than a failure: a module
        // exporting `default (point, category, api) => ({ fill, symbol, size })`.
        // Pages whose symbols are genuinely bespoke -- pie glyphs, say -- belong
        // here rather than in a third Display Rule nobody else can use.
        ? (await import(/* @vite-ignore */ new URL(spec.styleJs, location.href).href))
          .default
        : makeStyleFn(spec.rule, inks, getTime);

      return PointLayer.load(spec.url, {
        size: spec.size ?? 3.4,
        symbol: spec.symbol ?? 'circle',
        starPoints: spec.starPoints ?? 5,
        keyline: spec.keyline === null ? null
          : rgba(resolve(spec.keyline ?? '@page'), spec.keylineAlpha ?? 0.55),
        keylineWidth: spec.keylineWidth ?? 0.6,
        lifespan: spec.lifespan ?? 'since',
        ageWindow: spec.ageWindow ?? 5,
        connectLive: spec.connectLive ?? false,
        connectBy: spec.connectBy ?? null,
        connectWidth: spec.connectWidth ?? 1.5,
        style: (point, cat, base) => style(point, cat, { ...base, time: getTime(), inks }),
      });
    }

    default:
      throw new Error(`unknown layer kind '${spec.kind}'`);
  }
}

/**
 * Per-group inks, each as a bright/faint pair.
 *
 * Faint is the same hue at low alpha rather than a separately chosen colour: the two
 * have to read as the same category seen in two states, and two independently picked
 * colours do not. The alpha is dropped hard (0.07 by default) because on a dense
 * mostly-faint globe the contrast between "just formed" and "formed long ago" has to
 * survive thousands of overlapping symbols.
 *
 * Groups the recipe did not colour are assigned Theme accents on first sight, in a
 * fixed order -- so `v.points(df, group=...)` with no palette still produces a
 * legible map, and produces the SAME map on every load, since the assignment order
 * follows the exported point order rather than object-key iteration.
 */
function makeInkBook(spec, theme, resolve) {
  const fade = spec.rule?.fade ?? 0.07;
  const ACCENTS = ['accentHot', 'accentCool', 'accentBright', 'accentWarm', 'accentMuted'];
  const pair = (hex) => ({ bright: hex, faint: rgba(hex, fade) });

  const book = {};
  for (const [group, colour] of Object.entries(spec.colours ?? {})) {
    book[group] = pair(resolve(colour));
  }

  let next = 0;
  return {
    for(group) {
      if (group == null) return book.__default ?? pair(theme.roles.accentMuted);
      if (!book[group]) book[group] = pair(theme.roles[ACCENTS[next++ % ACCENTS.length]]);
      return book[group];
    },
  };
}

/* ---- legends -------------------------------------------------------------- */

/** Boundary rows double as per-type visibility toggles. */
function buildBoundaryLegend(series, theme, render) {
  const list = el('ul', 'dtm-legend-list');
  for (const [type, style] of Object.entries(boundaryStyle(theme))) {
    const li = el('li');
    // The subduction swatch carries a triangle: the decoration is the whole point of
    // the symbol, and a plain line makes it indistinguishable from the others.
    const swatch = type === 'subduction'
      ? `<span class="dtm-swatch dtm-swatch-sz" style="background:${style.stroke}">`
        + `<i style="border-bottom-color:${style.stroke}"></i></span>`
      : `<span class="dtm-swatch" style="background:${style.stroke}"></span>`;
    li.innerHTML = `${swatch}<span>${escapeHtml(style.label)}</span>`;
    li.addEventListener('click', () => {
      // The visibility object is shared with every loaded frame, so a toggle applies
      // across the whole series rather than only the frame on screen.
      series.visible[type] = !series.visible[type];
      li.classList.toggle('is-off', !series.visible[type]);
      render();
    });
    list.append(li);
  }
  return list;
}

/**
 * The field picker and its colour bar.
 *
 * A choice, not a set of toggles: one texture series is on the globe at a time, so the
 * rows behave like radio buttons and there is always exactly one selected. The colour
 * bar is drawn from the same stops the exporter painted the textures with, so the two
 * cannot disagree -- the browser never sees the values, only their colours.
 */
function fmtTick(v) {
  const n = Number(v);
  // fmt() rounds to two decimals, which reads a seeding probability of 3e-5 as 0.
  return n !== 0 && Math.abs(n) < 0.01 ? n.toExponential(1) : fmt(n);
}

function buildRasterLegend(specs, select) {
  const wrap = el('div', 'dtm-legend-group');
  const head = el('div', 'dtm-legend-grouphead');
  head.append(el('h3', null, specs.length > 1 ? 'Field' : escapeHtml(specs[0].label)));
  wrap.append(head);

  const list = el('ul', 'dtm-legend-list');
  const bar = el('div', 'dtm-colourbar');
  const rows = [];

  function showBar(spec) {
    const cb = spec.colourbar;
    const units = spec.units ? ` ${escapeHtml(spec.units)}` : '';
    const scale = cb.scale === 'log' ? ' <span class="dtm-colourbar-note">log</span>' : '';
    bar.innerHTML = `<div class="dtm-colourbar-ramp" style="background:`
      + `linear-gradient(to right, ${cb.stops.join(', ')})"></div>`
      + `<div class="dtm-colourbar-ticks"><span>${fmtTick(cb.min)}</span>`
      + `<span>${fmtTick(cb.max)}${units}${scale}</span></div>`;
  }

  if (specs.length > 1) {
    for (const spec of specs) {
      const li = el('li');
      li.innerHTML = `<span class="dtm-swatch" style="background:linear-gradient(`
        + `to right, ${spec.colourbar.stops.join(', ')})"></span>`
        + `<span>${escapeHtml(spec.label)}</span>`;
      li.addEventListener('click', async () => {
        // Re-picking the field on screen would throw away and refetch its whole series.
        if (!li.classList.contains('is-off')) return;
        for (const [, row] of rows) row.classList.toggle('is-off', row !== li);
        showBar(spec);
        await select(spec);
      });
      list.append(li);
      rows.push([spec, li]);
    }
    rows.forEach(([, row], i) => row.classList.toggle('is-off', i !== 0));
    wrap.append(list);
  }

  showBar(specs[0]);
  wrap.append(bar);
  return wrap;
}

/**
 * The legend's marker swatch: the layer's own symbol, drawn by the same
 * `symbolPath` the map uses, so a diamond layer's key is a diamond. A `style_js`
 * layer can vary its symbol per point, so it keeps the neutral circle.
 */
function symbolSwatch(spec, fill, keyline) {
  const size = 14;
  const dpr = globalThis.devicePixelRatio || 1;
  const canvas = document.createElement('canvas');
  canvas.width = size * dpr;
  canvas.height = size * dpr;
  canvas.style.width = `${size}px`;
  canvas.style.height = `${size}px`;
  canvas.setAttribute('aria-hidden', 'true');
  const ctx = canvas.getContext('2d');
  if (!ctx) return canvas;
  ctx.scale(dpr, dpr);
  const symbol = spec.styleJs ? 'circle' : (spec.symbol ?? 'circle');
  ctx.beginPath();
  symbolPath(ctx, symbol, size / 2, size / 2, symbol === 'circle' ? 4.4 : 4,
    spec.starPoints ?? 5);
  ctx.lineJoin = 'round';
  if (symbol === 'cross') {
    ctx.strokeStyle = fill;
    ctx.lineWidth = 1.6;
    ctx.stroke();
  } else {
    ctx.fillStyle = fill;
    ctx.fill();
    if (keyline) {
      ctx.strokeStyle = keyline;
      ctx.lineWidth = 0.8;
      ctx.stroke();
    }
  }
  return canvas;
}

/**
 * A layer split by `group=` gets a heading, one toggle row per category, and an
 * all/none shortcut. A layer without groups (the common case: one `.points()` call,
 * one kind of thing) is a single row -- swatch, name, live count -- that toggles the
 * whole layer (`layer.visible`); no heading repeating the same name, no button
 * duplicating the row. Either way a row that is off fades rather than disappearing.
 */
function buildPointLegend(layer, spec, inks, render) {
  const hasCategories = Object.keys(layer.categories ?? {}).length > 0;
  const wrap = el('div', hasCategories ? 'dtm-legend-group' : 'dtm-legend-single');
  let allBtn = null;
  if (hasCategories) {
    const head = el('div', 'dtm-legend-grouphead');
    if (spec.legend?.title) head.append(el('h3', null, escapeHtml(spec.legend.title)));
    allBtn = el('button', 'dtm-legend-all', 'none');
    head.append(allBtn);
    wrap.append(head);
  }

  const list = el('ul', 'dtm-legend-list');
  wrap.append(list);
  const keyline = layer.options?.keyline ?? null;

  // Totals are of the whole dataset; the live count beside each row is of what is
  // showing NOW, which under lifespan:'since' means "how many had already formed by
  // this time" -- cumulative, not a moving-window count.
  const totals = {};
  for (const p of layer.points) totals[p.type] = (totals[p.type] || 0) + 1;

  const rows = [];
  const countEls = {};
  const showCounts = spec.legend?.counts !== false;

  function addRow(id, label, ink, total, isOn, setOn) {
    const li = el('li');
    const swatch = el('span', 'dtm-swatch dtm-swatch-sym');
    swatch.append(symbolSwatch(spec, ink, keyline));
    li.append(swatch);
    li.insertAdjacentHTML('beforeend', `<span>${escapeHtml(label)}`
      + (showCounts ? `<span class="dtm-legend-count"> · 0</span>` : '')
      + `</span>`);
    li.title = `${total} in the dataset -- click to show/hide`;
    if (showCounts) countEls[id] = li.querySelector('.dtm-legend-count');

    li.addEventListener('click', () => {
      setOn(!isOn());
      li.classList.toggle('is-off', !isOn());
      render();
      syncAll();
    });
    list.append(li);
    rows.push({ li, isOn, setOn });
  }

  if (hasCategories) {
    for (const [type, cat] of Object.entries(layer.categories)) {
      // The BRIGHT ink, always -- a legend row showing the faint variant would be
      // reporting what the map looks like at the current time rather than what the
      // category is, and under a fade of 0.07 it would be invisible.
      addRow(type, cat.label || type, inks.for(type).bright, totals[type] || 0,
        () => layer.types[type] !== false,
        (on) => { layer.types[type] = on; });
    }
  } else {
    addRow('__layer', spec.legend?.title ?? 'Show', inks.for(null).bright,
      layer.points.length,
      () => layer.visible,
      (on) => { layer.visible = on; });
  }

  function syncAll() {
    if (allBtn) allBtn.textContent = rows.some((r) => r.isOn()) ? 'none' : 'all';
  }

  if (allBtn) {
    allBtn.addEventListener('click', () => {
      const anyOn = rows.some((r) => r.isOn());
      for (const r of rows) {
        r.setOn(!anyOn);
        r.li.classList.toggle('is-off', anyOn);
      }
      render();
      syncAll();
    });
  }
  syncAll();

  return {
    node: wrap,
    update() {
      for (const [id, node] of Object.entries(countEls)) {
        node.textContent = ` · ${layer.liveCount(hasCategories ? id : null)}`;
      }
    },
  };
}

/**
 * A swarm's legend: a heading, a colour bar for its age ramp if any class uses it, the
 * reader's controls (density when the payload can be thinned, dot size, an outline, and
 * a choice of palette when the recipe offers more than one), and one show/hide row per
 * class with a live count. A class with a `fallback` is drawn as that class while its
 * own row is off, so the row reads as "highlight these", not "show these".
 */
function buildSwarmLegend(layer, spec, render, recount) {
  const wrap = el('div', 'dtm-legend-group');
  const head = el('div', 'dtm-legend-grouphead');
  head.append(el('h3', null, escapeHtml(spec.legend?.title ?? spec.label ?? 'Points')));
  wrap.append(head);

  const key = (name) => `swarm:${spec.id}:${name}`;
  const ramps = spec.ramp ? [spec.ramp, ...(spec.rampOptions ?? [])] : [];
  const gradient = (r) => `linear-gradient(to right, ${r.stops.join(', ')})`;
  const usesAge = layer.classes.some((c) => c.colourBy === 'age') && ramps.length;

  let bar = null;
  const ageSwatches = [];
  if (usesAge) {
    bar = el('div', 'dtm-swarm-ramp');
    const r = spec.ramp;
    bar.style.background = gradient(r);
    const ticks = el('div', 'dtm-swarm-ticks');
    ticks.innerHTML = `<span>${r.min}</span><span>${escapeHtml(r.label ?? 'age (Myr)')}`
      + `</span><span>${r.max}</span>`;
    wrap.append(bar, ticks);
  }
  const useRamp = (i) => {
    const r = ramps[i] ?? ramps[0];
    layer.setRamp(r);
    if (bar) bar.style.background = gradient(r);
    for (const sw of ageSwatches) sw.style.background = gradient(r);
  };

  // Controls, each remembered across a model switch.
  if (spec.controls !== false) {
    const box = el('div', 'dtm-swarm-controls');
    const control = (label, input) => {
      const name = el('label', null, escapeHtml(label));
      box.append(name, input);
      return input;
    };
    const select = (options, value) => {
      const sel = el('select', 'dtm-swarm-select');
      for (const [v, text] of options) {
        const o = el('option', null, escapeHtml(text));
        o.value = String(v);
        sel.append(o);
      }
      sel.value = String(value);
      return sel;
    };

    if (layer.thinnable) {
      const levels = [[0, 'all'], [1, '1 in 2'], [2, '1 in 4'], [3, '1 in 8'],
        [4, '1 in 16'], [5, '1 in 32'], [6, '1 in 64']];
      const start = remembered.get(key('density')) ?? spec.density ?? 0;
      layer.setDensity(start);
      const sel = control('Density', select(levels, start));
      sel.addEventListener('change', () => {
        const v = Number(sel.value);
        remembered.set(key('density'), v);
        layer.setDensity(v);
        recount();
        render();
      });
    }

    const scale = remembered.get(key('scale')) ?? 1;
    layer.scale = scale;
    const range = el('input', 'dtm-swarm-range');
    Object.assign(range, { type: 'range', min: '0.5', max: '5', step: '0.25' });
    range.value = String(scale);
    control('Dot size', range);
    range.addEventListener('input', () => {
      layer.scale = Number(range.value);
      remembered.set(key('scale'), layer.scale);
      render();
    });

    const outlines = { none: null, dark: 'rgba(0,0,0,0.85)', light: 'rgba(255,255,255,0.9)' };
    const outline = remembered.get(key('outline')) ?? 'none';
    layer.outline = outlines[outline];
    const osel = control('Outline', select([['none', 'none'], ['dark', 'dark'],
      ['light', 'light']], outline));
    osel.addEventListener('change', () => {
      layer.outline = outlines[osel.value];
      remembered.set(key('outline'), osel.value);
      render();
    });

    if (usesAge && ramps.length > 1) {
      const which = remembered.get(key('ramp')) ?? 0;
      const rsel = control('Colours', select(ramps.map((r, i) => [i, r.name ?? `palette ${i + 1}`]),
        which));
      rsel.addEventListener('change', () => {
        remembered.set(key('ramp'), Number(rsel.value));
        useRamp(Number(rsel.value));
        render();
      });
    }
    wrap.append(box);
  }

  const list = el('ul', 'dtm-legend-list');
  wrap.append(list);
  const countEls = [];
  layer.classes.forEach((cl, c) => {
    if (cl.legend === false) { countEls.push(null); return; }
    const li = el('li');
    const swatch = el('span', 'dtm-swatch dtm-swarm-swatch');
    if (cl.colourBy === 'age') {
      swatch.style.background = gradient(spec.ramp);
      ageSwatches.push(swatch);
    } else if (cl.hollow) {
      swatch.style.border = `1.5px solid ${cl.colour}`;
    } else {
      swatch.style.background = cl.colour;
    }
    li.append(swatch);
    li.insertAdjacentHTML('beforeend', `<span>${escapeHtml(cl.label ?? cl.key)}`
      + `<span class="dtm-legend-count"> · 0</span></span>`);
    countEls.push(li.querySelector('.dtm-legend-count'));
    if (!layer.classOn[c]) li.classList.add('is-off');
    li.addEventListener('click', () => {
      layer.classOn[c] = !layer.classOn[c];
      li.classList.toggle('is-off', !layer.classOn[c]);
      render();
    });
    list.append(li);
  });
  if (usesAge && ramps.length > 1) useRamp(remembered.get(key('ramp')) ?? 0);

  return {
    node: wrap,
    update() {
      const counts = layer.liveCounts();
      countEls.forEach((node, c) => {
        if (node) node.textContent = ` · ${counts[c].toLocaleString()}`;
      });
    },
  };
}

/** Hover text for a swarm dot: what it is, who made it, when, and how old it is now. */
function swarmFormatter(hover) {
  const opts = typeof hover === 'object' ? hover : {};
  const born = opts.birthLabel ?? 'Born';
  return (p) => {
    const rows = [`<dt>${escapeHtml(born)}</dt><dd>${p.birth} Ma</dd>`];
    if (p.age != null) {
      rows.push(`<dt>Age</dt><dd>${Math.max(0, Math.round(p.age))} Myr</dd>`);
    }
    return `<span class="dtm-pp-eyebrow">${escapeHtml(p.label)}</span>`
      + (p.source ? `<h3>${escapeHtml(p.source)}</h3>` : '')
      + `<dl>${rows.join('')}</dl>`
      + (p.detail ? `<p class="dtm-pp-footer">${escapeHtml(p.detail)}</p>` : '');
  };
}

/**
 * The background raster's show/hide row, with a thumbnail of the image itself as the
 * swatch and its source beneath.
 */
function buildBackgroundLegend(spec, state, toggle) {
  const wrap = el('div', 'dtm-legend-group');
  const list = el('ul', 'dtm-legend-list');
  const li = el('li');
  const swatch = el('span', 'dtm-swatch dtm-swarm-swatch');
  if (state.image) {
    swatch.style.background = `url("${state.image}") center / cover`;
  }
  li.append(swatch);
  li.insertAdjacentHTML('beforeend', `<span>${escapeHtml(spec.legend.title)}</span>`);
  li.classList.toggle('is-off', !state.on);
  li.addEventListener('click', () => {
    const on = !state.on;
    li.classList.toggle('is-off', !on);
    toggle(on);
  });
  list.append(li);
  wrap.append(list);
  if (spec.source) {
    wrap.append(el('div', 'dtm-swarm-ticks', escapeHtml(spec.source)));
  }
  return wrap;
}

/**
 * The velocity toggle, and a scale reference beside it.
 *
 * The label is pinned to a round speed and the drawn bar sized to match, rather than
 * the other way round: "5 cm/yr" is a reference a reader can use, "20.7 cm/yr" is
 * just the arbitrary length of a box in the legend.
 */
function buildVelocityRow(velocities, spec, globe, theme, render) {
  const wrap = el('div', 'dtm-legend-group');
  const row = el('div', 'dtm-velocity-row');
  const toggle = el('button', 'dtm-velocity-toggle', spec.label ?? 'Plate velocity');
  row.append(toggle);
  wrap.append(row);

  toggle.addEventListener('click', () => {
    velocities.visible = !velocities.visible;
    toggle.classList.toggle('is-off', !velocities.visible);
    render();
  });

  if (spec.scaleBar === false) return { node: wrap, update: () => {} };

  const SPEEDS = spec.scaleSpeeds ?? [200, 100, 50, 20, 10];   // km/Myr = 20..1 cm/yr
  const scale = el('div', 'dtm-scale');
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('height', '10');
  svg.innerHTML = '<line x1="0" y1="5" x2="40" y2="5" stroke="currentColor" '
    + 'stroke-width="1.3"/><polygon points="49,5 39,9 39,1" fill="currentColor"/>';
  const label = el('span', 'dtm-scale-label');
  scale.append(svg, label);
  wrap.append(scale);

  // The bar depends only on the globe radius, so it changes on zoom and resize and
  // never on time. Rewriting its attributes every frame invalidated style on frames
  // where nothing about the legend had moved.
  let lastRadius = null;

  return {
    node: wrap,
    update() {
      if (globe.radius === lastRadius) return;
      lastRadius = globe.radius;
      // Arrow length for a speed comes from the library, so it cannot drift out of
      // step with what draw() actually renders.
      const pxFor = (kmPerMyr) => velocities.lengthFor(kmPerMyr, globe.radius);
      const speed = SPEEDS.find((s) => pxFor(s) <= 56) ?? SPEEDS.at(-1);
      const len = Math.max(12, pxFor(speed));
      svg.setAttribute('width', String(len + 10));
      svg.querySelector('line').setAttribute('x2', String(len));
      svg.querySelector('polygon')
        .setAttribute('points', `${len + 9},5 ${len - 1},9 ${len - 1},1`);
      label.textContent = `${speed / 10} cm/yr`;
    },
  };
}

/* ---- provenance ----------------------------------------------------------- */

/**
 * The drawer that connects the picture back to the science.
 *
 * Ordered by what a reader with NO context does first, not by how the pieces are
 * generated. That used to be the same order (view.json, View Script, notebook) and
 * it was wrong: the two actionable tiers a reader might actually act on immediately
 * are "change a colour" and "reproduce this from scratch" -- the View Script is
 * reference material nobody should try to run, so it no longer sits between them.
 *
 *   1. **this view.json** -- a plain data file. Download it, edit a colour or a
 *      hover field, reload. No Python, no install, nothing to set up.
 *   2. **Reproduce this yourself** -- the notebook (if bundled) plus
 *      `prov.requirements`: a literal, ordered terminal session, because this is
 *      the one tier with a real setup cost and the one most likely to be attempted.
 *   3. **View Script** -- generated, canonical, provably what produced this view,
 *      but explicitly labelled "you do not need to do anything with this": it
 *      closes over data that only exists in the notebook's own session, so it
 *      cannot be run on its own, and that has to be stated plainly rather than
 *      implied by a caveat a skimming reader will miss.
 *
 * And a fourth thing stated rather than shown: the analysis libraries. A panel
 * claiming to show "the code" while silently omitting the package that did the
 * science would be worse than one that names and pins it.
 *
 * `file.role` ('notebook' | 'viewScript') is how this function tells the two
 * well-known files apart, rather than matching on `file.title` text -- see
 * python/geode/artifact.py, which sets it. Any OTHER bundled file (no `role`)
 * still renders generically, in the fallback loop, so this stays extensible.
 */
function buildProvenance(prov, root) {
  const btn = el('button', 'dtm-prov-open', prov.label ?? 'View the code');
  const drawer = el('div', 'dtm-prov');
  const close = el('button', 'dtm-prov-close', '×');
  close.setAttribute('aria-label', 'Close');
  const body = el('div', 'dtm-prov-body', '<p class="dtm-prov-loading">Loading…</p>');
  drawer.append(close, body);
  root.append(drawer);

  const download = (url, label) => `<a class="dtm-prov-download" href="${escapeHtml(url)}" `
    + `download>${escapeHtml(label ?? 'Download')}</a>`;

  const fetchText = async (url) => {
    try { return { text: await (await fetch(url)).text() }; } catch (err) { return { err }; }
  };

  let loaded = false;
  btn.addEventListener('click', async () => {
    drawer.classList.add('is-open');
    if (loaded) return;
    loaded = true;
    const parts = [];

    const files = prov.files ?? [];
    const notebookFile = files.find((f) => f.role === 'notebook');
    const scriptFile = files.find((f) => f.role === 'viewScript');
    const otherFiles = files.filter((f) => f !== notebookFile && f !== scriptFile);

    // Tier 1, always present and never fetched: view.json sits beside index.html by
    // construction (see Geode's docs/adr/0049), so this is true of every Explorer
    // this host has ever mounted, not just this page.
    parts.push(`<section><h3>Change what you see</h3>`
      + `<p>Colours, the legend, hover fields, the theme -- everything about this `
      + `view lives in one plain JSON file. Edit it in a text editor and reload; `
      + `no Python, no build step. ${download('view.json', 'Download view.json')}</p>`
      + `</section>`);

    // Tier 2, moved up from the bottom: the one tier with a real setup cost, and
    // therefore the one a reader most needs signposted before they scroll past it.
    if (notebookFile || prov.requirements?.length || prov.steps?.length || prov.figures?.length) {
      const basename = notebookFile ? notebookFile.url.split('/').pop() : null;
      // Two distinct sections: the concept (what the analysis does, in the
      // author's own words -- never derived, since that code is arbitrary and
      // outside this host's or geode's view) and the implementation (the actual
      // file and how to run it). A reader who only wants the first should not
      // have to wade through the second to find where it ends.
      const hasSteps = prov.steps?.length > 0 || prov.figures?.length > 0;
      let concept = '';
      if (prov.steps?.length) {
        const stepItems = prov.steps.map((s) => `<li>${escapeHtml(s)}</li>`).join('');
        concept = `<h4>What the analysis does</h4><ol class="dtm-prov-list">${stepItems}</ol>`;
      }
      if (prov.figures?.length) {
        // Supporting evidence, not proof: nothing here is checked against the
        // steps above, so each figure's own caption -- author-written, like
        // `steps` -- has to carry any honesty about where it actually came from.
        const figureItems = prov.figures.map((f) => `<figure>`
          + `<img src="${escapeHtml(f.url)}" alt="${escapeHtml(f.caption ?? '')}" loading="lazy">`
          + (f.caption ? `<figcaption>${escapeHtml(f.caption)}</figcaption>` : '')
          + `</figure>`).join('');
        concept += `<div class="dtm-prov-figures">${figureItems}</div>`;
      }
      let implementation = (hasSteps ? `<h4>Running it yourself</h4>` : '')
        + `<p>This view was made by running a Python program -- people call `
        + `this kind of file a "notebook" -- on a computer with some extra `
        + `scientific software installed. If none of that means anything to you, `
        + `that's fine; every step is below.</p>`;
      let notebookBlock = '';
      if (notebookFile) {
        const { text, err } = await fetchText(notebookFile.url);
        implementation += `<p>The program itself is called <code>${escapeHtml(basename)}</code> `
          + `${download(notebookFile.url, `Download ${basename}`)}. Save it into an `
          + `empty folder on your computer -- the steps below assume everything `
          + `happens inside that same folder.</p>`;
        notebookBlock = err
          ? `<p class="dtm-prov-missing">not bundled (${escapeHtml(err.message)})</p>`
          : `<pre><code>${escapeHtml(text)}</code></pre>`;
      }
      const reqItems = (prov.requirements ?? []).map((s) => `<li>${escapeHtml(s)}</li>`).join('');
      parts.push(`<section><h3>Reproduce this yourself</h3>${concept}${implementation}`
        + (reqItems ? `<ol class="dtm-prov-list">${reqItems}</ol>` : '')
        + notebookBlock + `</section>`);
    }

    // Tier 3, moved down: reference material, not a second way to run this. Stated
    // as an instruction ("you do not need to do anything with this"), not implied.
    if (scriptFile) {
      const { text, err } = await fetchText(scriptFile.url);
      parts.push(`<section><div class="dtm-prov-filehead">`
        + `<h3>View Script <span class="dtm-prov-tag">reference only</span></h3>`
        + `${download(scriptFile.url, 'Download')}</div>`
        + `<p><strong>You do not need to do anything with this.</strong> It is an `
        + `exact, automatically-generated record of the handful of lines of code `
        + `that decided what you see -- shown so anyone can check, line by line, `
        + `that the notebook above really does produce this exact view. It will `
        + `NOT run if you copy and paste it: it refers to a table of data that `
        + `only exists after the notebook's own earlier steps have already run. `
        + `That code already lives, unchanged, inside the notebook above.</p>`
        + (err ? `<p class="dtm-prov-missing">not bundled (${escapeHtml(err.message)})</p>`
               : `<pre><code>${escapeHtml(text)}</code></pre>`)
        + `</section>`);
    }

    // Any other bundled file: no special framing exists for it, so render it
    // generically rather than silently dropping it.
    for (const file of otherFiles) {
      const { text, err } = await fetchText(file.url);
      parts.push(`<section><div class="dtm-prov-filehead"><h3>${escapeHtml(file.title)}</h3>`
        + `${download(file.url, 'Download')}</div>`
        + (file.note ? `<p>${escapeHtml(file.note)}</p>` : '')
        + (err ? `<p class="dtm-prov-missing">not bundled (${escapeHtml(err.message)})</p>`
                : `<pre><code>${escapeHtml(text)}</code></pre>`)
        + `</section>`);
    }

    if (prov.libraries?.length) {
      const rows = prov.libraries.map((lib) => `<li><code>${escapeHtml(lib.call)}</code>`
        + `<span> — ${escapeHtml(lib.package)}`
        + (lib.version ? ` ${escapeHtml(lib.version)}` : '') + `</span>`
        + (lib.citation ? `<p>${escapeHtml(lib.citation)}</p>` : '') + `</li>`).join('');
      parts.push(`<section><h3>Analysis libraries</h3>`
        + `<p>Not reproduced here: these run outside the browser. The record names `
        + `and pins the call instead.</p><ul class="dtm-prov-libs">${rows}</ul></section>`);
    }

    body.innerHTML = parts.join('') || '<p>No provenance bundled.</p>';
  });

  close.addEventListener('click', () => drawer.classList.remove('is-open'));
  return btn;
}

/* ---- projection ---------------------------------------------------------- */

/**
 * The body of the map: a disc for a globe, an oval for Robinson. Robinson's outline
 * is its two edge meridians, traced through the globe's own forward projection so
 * the fill and every layer drawn over it agree to the pixel. A hair inside +-180,
 * since exactly 180 is the seam and could wrap to either side.
 */
function traceWorldOutline(ctx, g) {
  if (g.projection !== 'robinson') {
    ctx.arc(g.cx, g.cy, g.radius, 0, Math.PI * 2);
    return;
  }
  const edge = 180 - 1e-6;
  for (let lat = -90; lat <= 90; lat += 2) {
    const [x, y] = g.projectDelta(edge, lat);
    if (lat === -90) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  }
  for (let lat = 90; lat >= -90; lat -= 2) {
    const [x, y] = g.projectDelta(-edge, lat);
    ctx.lineTo(x, y);
  }
  ctx.closePath();
}

const PROJECTION_NAMES = { orthographic: 'Globe', robinson: 'Robinson', spilhaus: 'Spilhaus' };

// Small line icons, drawn in currentColor so they follow the theme.
const PROJECTION_ICONS = {
  orthographic: '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.2"/>'
    + '<ellipse cx="8" cy="8" rx="2.6" ry="6.2"/><path d="M1.8 8h12.4"/></svg>',
  robinson: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 3.2h10'
    + 'c1.6 1.4 2.3 3 2.3 4.8s-.7 3.4-2.3 4.8H3C1.4 11.4.7 9.8.7 8S1.4 4.6 3 3.2z"/>'
    + '<path d="M.8 8h14.4M8 3.2v9.6"/></svg>',
  spilhaus: '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2" y="2" width="12"'
    + ' height="12" rx="1.5"/><path d="M2 8h12M8 2v12"/></svg>',
};

/**
 * A button beside the time slider that steps through `projections` in order. It is
 * labelled with the projection a click switches TO, the way a play button shows
 * play rather than the paused state it is in. Returns null when there is nothing to
 * switch between.
 */
function buildProjectionToggle(projections, globe, onChange) {
  if (!Array.isArray(projections) || projections.length < 2) return null;
  const btn = el('button', 'dtm-projection');
  btn.type = 'button';

  const next = () => {
    const i = projections.indexOf(globe.projection);
    return projections[(i + 1) % projections.length];
  };
  const label = () => {
    const target = next();
    const name = PROJECTION_NAMES[target] ?? target;
    btn.innerHTML = `${PROJECTION_ICONS[target] ?? ''}<span>${escapeHtml(name)}</span>`;
    btn.title = `Switch to ${name}`;
    btn.setAttribute('aria-label', `Switch to ${name} projection`);
  };

  btn.addEventListener('click', () => {
    globe.setProjection(next());
    label();
    onChange();
  });
  label();
  return btn;
}

/* ---- pointer ------------------------------------------------------------- */

// A drag across one globe radius turns the Earth by this much. Fixed in screen terms
// rather than degrees per pixel, so the globe tracks the pointer at the same rate
// whatever the window size or zoom.
const DEGREES_PER_RADIUS = 90;

function attachControls(stageEl, globe, view, zoomLimits, render) {
  let dragging = false;
  let lastX = 0;
  let lastY = 0;

  // Robinson: move the central meridian by a screen distance. 180 degrees of
  // longitude spans one globe radius at the equator (see RasterGlobe.render()),
  // so the map tracks the pointer one to one there.
  function panLongitude(dx) {
    view.lon += dx * 180 / (globe.radius || 1);
    view.lon = ((view.lon + 540) % 360) - 180;
  }

  stageEl.addEventListener('pointerdown', (e) => {
    dragging = true;
    lastX = e.clientX;
    lastY = e.clientY;
    stageEl.classList.add('is-dragging');
    stageEl.setPointerCapture(e.pointerId);
  });

  stageEl.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    if (globe.projection === 'robinson') {
      // A flat map pans rather than turns: the central meridian follows the pointer
      // exactly, and latitude stays put (Robinson has no tilt to change).
      panLongitude(-(e.clientX - lastX));
    } else {
      const scale = DEGREES_PER_RADIUS / (globe.radius || 1);
      view.lon -= (e.clientX - lastX) * scale;
      view.lat += (e.clientY - lastY) * scale;
    }

    // Clamping short of the pole avoids the degenerate view matrix exactly at 90,
    // where east and north are undefined.
    view.lat = Math.max(-89.9, Math.min(89.9, view.lat));
    if (view.lon > 180) view.lon -= 360;
    if (view.lon < -180) view.lon += 360;

    lastX = e.clientX;
    lastY = e.clientY;
    render();
  });

  const endDrag = (e) => {
    if (!dragging) return;
    dragging = false;
    stageEl.classList.remove('is-dragging');
    stageEl.releasePointerCapture?.(e.pointerId);
  };
  stageEl.addEventListener('pointerup', endDrag);
  stageEl.addEventListener('pointercancel', endDrag);

  stageEl.addEventListener('wheel', (e) => {
    e.preventDefault();
    // Sideways scrolling (a trackpad swipe, shift+wheel) pans a flat map round the
    // world; anything mostly vertical still zooms.
    if (globe.projection === 'robinson' && Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
      panLongitude(e.deltaX);
      render();
      return;
    }
    const factor = Math.exp(-e.deltaY * 0.0015);
    view.zoom = Math.max(zoomLimits[0], Math.min(zoomLimits[1], view.zoom * factor));
    render();
  }, { passive: false });
}
