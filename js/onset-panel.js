/*
 * Onsets the reader edits, and the side panel they are edited in (view.onsets()).
 *
 * A recipe `onsets` layer names sources -- hotspots, say -- fixed in the mantle frame,
 * each with a default onset in Ma (null: off). The swarms it lists hide a source's points
 * from before its onset (SwarmLayer.setOnsets), so the payload holds every point a source
 * COULD have made and the reader decides which it did.
 *
 * OnsetLayer is the state and the map overlay: a ring round every source erupting at
 * the current time and a heavier one round the source picked in the panel.
 * buildOnsetPanel() is the panel docked to the right of the map: a table of every
 * source (on/off, onset), and for the picked one a description, an onset slider and the
 * recipe's charts of its per-model time series, with the onset and the current time
 * marked. Clicking a chart moves the time; clicking a source on the map picks it.
 *
 * Edits live in a Map shared through `remembered` (so a model switch, which remounts the
 * page, keeps them) and in localStorage (so a reload does, in this browser only).
 */

const DEG = Math.PI / 180;
const SVG = 'http://www.w3.org/2000/svg';

function esc(s) {
  return String(s).replace(/[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function el(tag, className, html) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (html != null) node.innerHTML = html;
  return node;
}

function niceMax(v) {
  if (!(v > 0)) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) if (v <= m * p) return m * p;
  return 10 * p;
}

export class OnsetLayer {
  /**
   * @param spec    the recipe layer: { items: [{ key, lon, lat, onset, info }], swarms,
   *                max, colour, charts, title }
   * @param series  the per-model series JSON, or null
   * @param memory  a Map that outlives a remount (explorer.js's `remembered`)
   * @param store   localStorage key for this page's edits
   */
  constructor(spec, series, memory, store) {
    this.spec = spec;
    this.series = series;
    this.memory = memory;
    this.store = store;
    this.max = spec.max ?? 300;
    this.colour = spec.colour ?? '#ffb000';
    this.items = [...spec.items].sort((a, b) => a.key.localeCompare(b.key));
    this.byKey = new Map(this.items.map((it) => [it.key, it]));
    this.xyz = new Map(this.items.map((it) => {
      const lo = it.lon * DEG;
      const la = it.lat * DEG;
      return [it.key, [Math.cos(la) * Math.cos(lo), Math.cos(la) * Math.sin(lo), Math.sin(la)]];
    }));

    let saved = memory.get('onsets');
    if (!saved) {
      try { saved = JSON.parse(localStorage.getItem(store) ?? 'null'); } catch { saved = null; }
    }
    this.onsets = new Map(this.items.map((it) => [it.key,
      saved && it.key in saved ? saved[it.key] : it.onset]));
    // The onset a source returns to when switched back on: its default, else its oldest
    // dated sample, else the start of the window.
    this.lastOn = new Map(this.items.map((it) => [it.key, it.onset ?? this.oldestSample(it.key)
      ?? this.max]));
    for (const [k, o] of this.onsets) if (o != null) this.lastOn.set(k, o);
    this.selected = memory.get('onsetSelected')
      ?? (this.items.find((it) => it.onset != null) ?? this.items[0]).key;
    this.rings = memory.get('onsetRings') ?? true;
    this.time = 0;
    this.visible = true;
  }

  static async load(spec, memory, store) {
    let series = null;
    if (spec.url) {
      try { series = await (await fetch(spec.url)).json(); } catch { series = null; }
    }
    return new OnsetLayer(spec, series, memory, store);
  }

  oldestSample(key) {
    const s = this.series?.hotspots?.[key]?.samples ?? [];
    const ages = s.filter((x) => !x.excl).map((x) => x.age);
    return ages.length ? Math.min(this.max, Math.ceil(Math.max(...ages))) : null;
  }

  save() {
    const obj = Object.fromEntries(this.onsets);
    this.memory.set('onsets', obj);
    try { localStorage.setItem(this.store, JSON.stringify(obj)); } catch { /* private mode */ }
  }

  erupting(key, t = this.time) {
    const o = this.onsets.get(key);
    return o != null && o >= t;
  }

  setTime(t) { this.time = t; }

  draw(ctx, projector) {
    ctx.save();
    if (this.rings) {
      ctx.strokeStyle = this.colour;
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      for (const it of this.items) {
        if (!this.erupting(it.key)) continue;
        const p = projector.project(this.xyz.get(it.key));
        if (!p) continue;
        ctx.moveTo(p[0] + 7, p[1]);
        ctx.arc(p[0], p[1], 7, 0, 2 * Math.PI);
      }
      ctx.stroke();
    }
    const v = this.xyz.get(this.selected);
    const p = v && projector.project(v);
    if (p) {
      ctx.beginPath();
      ctx.arc(p[0], p[1], 11, 0, 2 * Math.PI);
      ctx.lineWidth = 3.5;
      ctx.strokeStyle = 'rgba(0,0,0,0.7)';
      ctx.stroke();
      ctx.lineWidth = 1.8;
      ctx.strokeStyle = '#ffffff';
      ctx.stroke();
    }
    ctx.restore();
  }

  /** The source drawn nearest (x, y) on screen, within 10 px. */
  nearest(x, y, projector) {
    let best = null;
    let bestD = 100;
    for (const it of this.items) {
      const p = projector.project(this.xyz.get(it.key));
      if (!p) continue;
      const d = (p[0] - x) ** 2 + (p[1] - y) ** 2;
      if (d < bestD) { bestD = d; best = it.key; }
    }
    return best;
  }
}

/* ---- charts ---------------------------------------------------------------- */

/**
 * One chart of a source's series as an SVG string. Time runs old (left) to young
 * (right), as on the time slider; the span before the onset is shaded (no products),
 * the onset is a dashed line and the current time a solid one.
 */
function chartSvg(chart, rec, item, { xmax, onset, time, colour, width }) {
  const H = chart.height ?? 96;
  const pad = { l: 34, r: 8, t: 6, b: 16 };
  const w = width - pad.l - pad.r;
  const h = H - pad.t - pad.b;
  const x = (t) => pad.l + (1 - t / xmax) * w;
  const parts = [];

  const samples = chart.samples ? (rec?.samples ?? []).filter((s) => s.km != null) : [];
  let ymax = 0;
  for (const ln of chart.lines ?? []) {
    for (const v of rec?.[ln.key] ?? []) if (v != null && v > ymax) ymax = v;
  }
  for (const s of samples) if (s.km > ymax) ymax = s.km;
  const ref = chart.ref ? Number(item.info?.[chart.ref]) : NaN;
  if (Number.isFinite(ref) && ref > ymax) ymax = ref * 1.1;
  if (chart.ymax) ymax = Math.min(ymax, chart.ymax);
  ymax = niceMax(ymax);
  const y = (v) => pad.t + h - (Math.min(v, ymax) / ymax) * h;

  // Before the onset: shaded.
  if (onset != null && onset < xmax) {
    parts.push(`<rect x="${pad.l}" y="${pad.t}" width="${x(onset) - pad.l}" height="${h}" `
      + 'class="dtm-ch-pre"/>');
  }
  // Frame and grid.
  parts.push(`<line x1="${pad.l}" y1="${pad.t + h}" x2="${pad.l + w}" y2="${pad.t + h}" class="dtm-ch-axis"/>`);
  parts.push(`<line x1="${pad.l}" y1="${pad.t}" x2="${pad.l}" y2="${pad.t + h}" class="dtm-ch-axis"/>`);
  for (let t = 0; t <= xmax; t += 50) {
    parts.push(`<line x1="${x(t)}" y1="${pad.t + h}" x2="${x(t)}" y2="${pad.t + h + 3}" class="dtm-ch-axis"/>`
      + `<text x="${x(t)}" y="${H - 3}" class="dtm-ch-tick" text-anchor="middle">${t}</text>`);
  }
  if (!(chart.samples && !samples.length)) {
    parts.push(`<text x="${pad.l - 4}" y="${pad.t + 8}" class="dtm-ch-tick" text-anchor="end">${ymax}</text>`
      + `<text x="${pad.l - 4}" y="${pad.t + h}" class="dtm-ch-tick" text-anchor="end">0</text>`);
  }

  // 0/1 series as strips along the top.
  (chart.bars ?? []).forEach((bar, bi) => {
    const vals = rec?.[bar.key] ?? [];
    const yy = pad.t + 1 + bi * 5;
    let start = null;
    for (let t = 0; t <= vals.length; t++) {
      const on = t < vals.length && vals[t];
      if (on && start === null) start = t;
      if (!on && start !== null) {
        parts.push(`<rect x="${x(t - 0.5)}" y="${yy}" width="${x(start - 0.5) - x(t - 0.5)}" `
          + `height="4" fill="${bar.colour ?? '#a8803a'}"/>`);
        start = null;
      }
    }
  });

  if (Number.isFinite(ref)) {
    parts.push(`<line x1="${pad.l}" y1="${y(ref)}" x2="${pad.l + w}" y2="${y(ref)}" class="dtm-ch-ref"/>`
      + `<text x="${pad.l + w - 2}" y="${y(ref) - 2}" class="dtm-ch-tick" text-anchor="end">`
      + `${esc(chart.refLabel ?? chart.ref)} ${ref}</text>`);
  }

  for (const ln of chart.lines ?? []) {
    const vals = rec?.[ln.key] ?? [];
    let d = '';
    let pen = false;
    for (let t = 0; t < vals.length && t <= xmax; t++) {
      const v = vals[t];
      if (v == null) { pen = false; continue; }
      d += `${pen ? 'L' : 'M'}${x(t).toFixed(1)},${y(v).toFixed(1)}`;
      pen = true;
    }
    parts.push(`<path d="${d}" fill="none" stroke="${ln.colour ?? '#ffffff'}" stroke-width="1.4"/>`);
  }

  for (const s of samples) {
    const sx = x(s.age);
    const sy = y(s.km);
    if (s.err) {
      parts.push(`<line x1="${x(s.age + s.err)}" y1="${sy}" x2="${x(s.age - s.err)}" y2="${sy}" `
        + 'class="dtm-ch-err"/>');
    }
    const title = `<title>${esc(s.label)}: ${s.age} Ma, ${s.km} km${s.est ? ' (age estimated)' : ''}`
      + `${s.excl ? ' (not used)' : ''}</title>`;
    if (s.est) {
      parts.push(`<path d="M${sx},${sy - 4}L${sx + 4},${sy}L${sx},${sy + 4}L${sx - 4},${sy}Z" `
        + `class="dtm-ch-est${s.excl ? ' is-excl' : ''}">${title}</path>`);
    } else {
      parts.push(`<circle cx="${sx}" cy="${sy}" r="3" class="dtm-ch-sample${s.excl ? ' is-excl' : ''}">`
        + `${title}</circle>`);
    }
  }
  if (chart.samples && !samples.length) {
    parts.push(`<text x="${pad.l + w / 2}" y="${pad.t + h / 2}" class="dtm-ch-tick" text-anchor="middle">`
      + `${esc(chart.empty ?? 'no dated samples')}</text>`);
  }

  if (onset != null) {
    parts.push(`<line x1="${x(onset)}" y1="${pad.t}" x2="${x(onset)}" y2="${pad.t + h}" `
      + `stroke="${colour}" stroke-width="1.5" stroke-dasharray="4 3"/>`);
  }
  parts.push(`<line x1="${x(time)}" y1="${pad.t}" x2="${x(time)}" y2="${pad.t + h}" class="dtm-ch-now"/>`);

  return `<svg xmlns="${SVG}" width="${width}" height="${H}" viewBox="0 0 ${width} ${H}" `
    + `data-l="${pad.l}" data-w="${w}">${parts.join('')}</svg>`;
}

/* ---- the panel ------------------------------------------------------------- */

/**
 * @param layer  the OnsetLayer
 * @param ctx    { root, stage, swarms: [SwarmLayer], projector: () => projector,
 *                 getTime, seek(t), changed(), resized() }
 * @returns { node, update() }  update() follows the current time
 */
export function buildOnsetPanel(layer, ctx) {
  const { spec } = layer;
  const memory = layer.memory;

  function apply() {
    const onsetOf = (k) => (layer.onsets.has(k) ? layer.onsets.get(k) : undefined);
    for (const s of ctx.swarms) s?.setOnsets?.(onsetOf);
  }
  apply();

  const panel = el('aside', 'dtm-panel dtm-side');
  const head = el('div', 'dtm-panel-head');
  head.append(el('h2', null, esc(spec.title ?? 'Sources')));
  const fold = el('button', 'dtm-panel-toggle', '−');
  head.append(fold);
  const body = el('div', 'dtm-side-body');
  panel.append(head, body);

  // Folding the panel gives the map its width back.
  let open = memory.get('sideOpen') ?? true;
  function setOpen(v) {
    open = v;
    memory.set('sideOpen', v);
    panel.classList.toggle('is-folded', !open);
    fold.textContent = open ? '−' : '+';
    ctx.root.classList.toggle('has-side', open);
    ctx.resized();
  }
  fold.addEventListener('click', () => setOpen(!open));

  /* tools */
  const tools = el('div', 'dtm-side-tools');
  const btn = (text) => el('button', 'dtm-legend-all', text);
  const allOn = btn('all on');
  const allOff = btn('all off');
  const reset = btn('reset');
  const copy = btn('copy as CSV');
  const ring = el('button', 'dtm-legend-all dtm-side-ring');
  tools.append(allOn, allOff, reset, copy, ring);
  body.append(tools);

  /* table */
  const tableWrap = el('div', 'dtm-side-table');
  const table = el('table');
  table.innerHTML = '<thead><tr><th></th><th>Plume</th><th>Onset (Ma)</th>'
    + '<th title="Default onset">Default</th><th title="Dated samples">Dated</th></tr></thead>';
  const tbody = el('tbody');
  table.append(tbody);
  tableWrap.append(table);
  body.append(tableWrap);

  const rows = new Map();
  for (const it of layer.items) {
    const tr = el('tr');
    const box = el('input');
    box.type = 'checkbox';
    const num = el('input', 'dtm-side-num');
    Object.assign(num, { type: 'number', min: '0', max: String(layer.max), step: '1' });
    const nSamples = (layer.series?.hotspots?.[it.key]?.samples ?? []).length;
    const tdBox = el('td');
    tdBox.append(box);
    const tdName = el('td', 'dtm-side-name', esc(it.key));
    const tdNum = el('td');
    tdNum.append(num);
    tr.append(tdBox, tdName, tdNum, el('td', 'dtm-side-dim', it.onset ?? '–'),
      el('td', 'dtm-side-dim', nSamples || ''));
    tbody.append(tr);
    rows.set(it.key, { tr, box, num, name: tdName });
    box.addEventListener('change', () => set(it.key, box.checked ? layer.lastOn.get(it.key) : null));
    num.addEventListener('change', () => set(it.key, Number(num.value)));
    tr.addEventListener('click', (e) => {
      if (e.target === box || e.target === num) return;
      select(it.key);
    });
  }

  /* detail for the picked source */
  const detail = el('div', 'dtm-side-detail');
  const title = el('h3');
  const desc = el('p', 'dtm-side-desc');
  const sliderRow = el('div', 'dtm-side-slider');
  const slider = el('input', 'dtm-swarm-range');
  Object.assign(slider, { type: 'range', min: '0', max: String(layer.max), step: '1' });
  const sliderLabel = el('span');
  sliderRow.append(slider, sliderLabel);
  const charts = el('div', 'dtm-side-charts');
  detail.append(title, desc, sliderRow, charts);
  body.append(detail);

  function rowState(key) {
    const r = rows.get(key);
    const o = layer.onsets.get(key);
    const it = layer.byKey.get(key);
    r.box.checked = o != null;
    r.num.disabled = o == null;
    r.num.value = String(o ?? layer.lastOn.get(key));
    r.tr.classList.toggle('is-off', o == null);
    r.tr.classList.toggle('is-edited', o !== it.onset);
    r.tr.classList.toggle('is-picked', key === layer.selected);
    r.name.classList.toggle('is-erupting', layer.erupting(key, ctx.getTime()));
  }

  function describe() {
    const it = layer.byKey.get(layer.selected);
    const info = it.info ?? {};
    title.textContent = it.key;
    const bits = [`${Math.abs(it.lat).toFixed(1)}°${it.lat >= 0 ? 'N' : 'S'}, `
      + `${Math.abs(it.lon).toFixed(1)}°${it.lon >= 0 ? 'E' : 'W'}`];
    for (const [k, v] of Object.entries(info)) {
      if (v == null || v === '') continue;
      bits.push(`${esc((spec.columnLabels ?? {})[k] ?? k)}: ${esc(v)}`);
    }
    desc.innerHTML = bits.join(' · ');
  }

  function drawCharts() {
    const it = layer.byKey.get(layer.selected);
    const rec = layer.series?.hotspots?.[it.key];
    const width = Math.max(240, charts.clientWidth || 360);
    const o = layer.onsets.get(it.key);
    const html = [];
    for (const ch of spec.charts ?? []) {
      html.push(`<div class="dtm-ch"><div class="dtm-ch-title">${esc(ch.title)}</div>`
        + chartSvg(ch, rec, it, { xmax: layer.max, onset: o, time: ctx.getTime(),
          colour: layer.colour, width })
        + '</div>');
    }
    if (!rec) html.push('<p class="dtm-side-desc">No time series for this source.</p>');
    charts.innerHTML = html.join('');
  }

  function sliderState() {
    const o = layer.onsets.get(layer.selected);
    slider.disabled = o == null;
    slider.value = String(layer.max - (o ?? layer.lastOn.get(layer.selected)));
    sliderLabel.textContent = o == null ? 'off' : `onset ${o} Ma`;
  }

  function refresh() {
    for (const key of rows.keys()) rowState(key);
    describe();
    sliderState();
    drawCharts();
    ring.textContent = `${layer.rings ? '◉' : '○'} erupting now · `
      + `${layer.items.filter((it) => layer.erupting(it.key, ctx.getTime())).length}`;
  }

  function set(key, value) {
    if (value != null) {
      value = Math.max(0, Math.min(layer.max, Math.round(value)));
      layer.lastOn.set(key, value);
    }
    layer.onsets.set(key, value);
    apply();
    layer.save();
    refresh();
    ctx.changed();
  }

  function select(key, scroll = false) {
    layer.selected = key;
    memory.set('onsetSelected', key);
    refresh();
    if (scroll) rows.get(key).tr.scrollIntoView({ block: 'nearest' });
    ctx.changed();
  }

  slider.addEventListener('input', () => set(layer.selected, layer.max - Number(slider.value)));
  allOn.addEventListener('click', () => {
    for (const it of layer.items) {
      if (layer.onsets.get(it.key) == null) layer.onsets.set(it.key, layer.lastOn.get(it.key));
    }
    apply(); layer.save(); refresh(); ctx.changed();
  });
  allOff.addEventListener('click', () => {
    for (const it of layer.items) layer.onsets.set(it.key, null);
    apply(); layer.save(); refresh(); ctx.changed();
  });
  reset.addEventListener('click', () => {
    for (const it of layer.items) {
      layer.onsets.set(it.key, it.onset);
      layer.lastOn.set(it.key, it.onset ?? layer.oldestSample(it.key) ?? layer.max);
    }
    apply(); layer.save(); refresh(); ctx.changed();
  });
  ring.addEventListener('click', () => {
    layer.rings = !layer.rings;
    memory.set('onsetRings', layer.rings);
    refresh();
    ctx.changed();
  });
  copy.addEventListener('click', async () => {
    const q = (v) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
    const csv = ['key,onset',
      ...layer.items.map((it) => `${q(it.key)},${layer.onsets.get(it.key) ?? ''}`)].join('\n');
    try {
      await navigator.clipboard.writeText(csv);
      copy.textContent = 'copied';
    } catch {
      copy.textContent = 'copy failed';
    }
    setTimeout(() => { copy.textContent = 'copy as CSV'; }, 1500);
  });

  // Clicking a chart moves the time there.
  charts.addEventListener('click', (e) => {
    const svg = e.target.closest('svg');
    if (!svg) return;
    const r = svg.getBoundingClientRect();
    const l = Number(svg.dataset.l);
    const w = Number(svg.dataset.w);
    const f = (e.clientX - r.left - l) / w;
    if (f < 0 || f > 1) return;
    ctx.seek(Math.round(layer.max * (1 - f)));
  });

  // Clicking a source on the map picks it. A press that turned into a drag is a pan.
  let downAt = null;
  ctx.stage.addEventListener('pointerdown', (e) => { downAt = [e.clientX, e.clientY]; });
  ctx.stage.addEventListener('click', (e) => {
    if (downAt && Math.hypot(e.clientX - downAt[0], e.clientY - downAt[1]) > 4) return;
    const rect = ctx.stage.getBoundingClientRect();
    const key = layer.nearest(e.clientX - rect.left, e.clientY - rect.top, ctx.projector());
    if (key) select(key, true);
  });

  setOpen(open);
  refresh();
  requestAnimationFrame(() => {
    rows.get(layer.selected)?.tr.scrollIntoView({ block: 'nearest' });
    drawCharts();
  });

  let lastT = null;
  return {
    node: panel,
    update() {
      const t = ctx.getTime();
      if (t === lastT) return;
      lastT = t;
      refresh();
    },
  };
}
