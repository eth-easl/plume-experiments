// Run overview: key figures of a whole benchmark run (every query of a trace), and with two traces the
// comparison of the runs as a whole: per-query latency ratios, wins and losses, the biggest changes and
// the differences of the planner configs. Only figures the dashboard already has without going through
// the invocations of every run: latencies and the run record.
//
// Per query, latencies are the median over its runs (robust to a cold first run). Totals add the
// per-query values up; with two traces they are taken over the queries both traces have.

import { esc, fmtMs, fmtNum, fmtDelta, median, h, showTooltip, hideTooltip, moveTooltip } from './util.js';

const SIDE_LABEL = { a: 'A', b: 'B' };
const chip = s => `<span class="chip ${s}">${SIDE_LABEL[s]}</span>`;
const TIE = 0.05;  // |B/A − 1| below this counts as unchanged
const natural = (x, y) => x.localeCompare(y, undefined, { numeric: true });

// ── Per-query values ─────────────────────────────────────────────────────────

/** Median latency of a query: end-to-end (timings.txt) or traced (root invocation). */
export function queryLatency(qi, metric) {
  if (!qi) return null;
  if (metric === 'e2e') return qi.timings?.length ? median(qi.timings) : null;
  return median(qi.runs);
}

const maxOf = v => { const x = v.filter(y => y != null); return x.length ? Math.max(...x) : null; };
const sum = v => v.reduce((a, b) => a + (b ?? 0), 0);
const geomean = v => v.length ? Math.exp(v.reduce((a, b) => a + Math.log(b), 0) / v.length) : null;

function fmtDuration(ms) {
  if (ms == null || !isFinite(ms)) return '–';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ${String(s % 60).padStart(2, '0')} s`;
  return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min`;
}

function fmtWhen(iso) {
  const d = iso ? new Date(iso) : null;
  if (!d || isNaN(d)) return null;
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function fmtRatio(r) {
  if (r == null) return '–';
  return `${r >= 10 || r < 0.1 ? r.toFixed(1) : r.toFixed(2)}×`;
}

/** "B 12% faster" / "B 1.8× slower" for a ratio B/A. */
function ratioWords(r) {
  if (r == null) return '';
  if (Math.abs(r - 1) < TIE) return `within ±${TIE * 100}%`;
  if (r < 1) { const f = 1 / r; return f >= 1.5 ? `B ${f.toFixed(2)}× faster` : `B ${((1 - r) * 100).toFixed(0)}% faster`; }
  return r >= 1.5 ? `B ${r.toFixed(2)}× slower` : `B ${((r - 1) * 100).toFixed(0)}% slower`;
}
const ratioClass = r => r == null || Math.abs(r - 1) < TIE ? 'tie' : r < 1 ? 'good' : 'bad';

// ── Rendering ────────────────────────────────────────────────────────────────

/**
 * ctx: { sides: [{s, id, name, info}], query, metric, order, collapsed,
 *        onQuery(q), onMetric(m), onOrder(o), onCollapse(bool), tableSort, onTableSort(sort) }
 */
export function renderOverview(host, ctx) {
  const { sides } = ctx;
  if (!sides.length) { host.replaceChildren(); host.hidden = true; return; }
  host.hidden = false;
  const two = sides.length === 2;
  const hasE2e = sides.every(sd => sd.info.queries.some(q => q.timings?.length));
  const metric = ctx.metric === 'e2e' && !hasE2e ? 'traced' : ctx.metric;
  const metricName = metric === 'e2e' ? 'end-to-end' : 'traced';

  // Queries
  const names = sd => sd.info.queries.map(q => q.name);
  const qi = (sd, q) => sd.info.queries.find(x => x.name === q);
  const lat = (sd, q) => queryLatency(qi(sd, q), metric);
  let common = names(sides[0]);
  if (two) { const other = new Set(names(sides[1])); common = common.filter(n => other.has(n)); }
  const onlyIn = two ? sides.map(sd => names(sd).filter(n => !common.includes(n))) : [[], []];
  const scope = two ? common : names(sides[0]);

  const head = h('div', { class: 'card-head' },
    h('button', { class: 'btn ov-toggle', title: ctx.collapsed ? 'Show the run overview' : 'Hide the run overview',
      'aria-expanded': String(!ctx.collapsed), onclick: () => ctx.onCollapse(!ctx.collapsed) }, ctx.collapsed ? '▸' : '▾'),
    h('h2', {}, two ? 'Runs compared' : 'Run overview'),
    h('span', { class: 'caption' }, two
      ? `all ${fmtNum(common.length)} queries both traces have${onlyIn.some(x => x.length) ? ` (only in A: ${onlyIn[0].length}, only in B: ${onlyIn[1].length})` : ''}`
      : `all ${fmtNum(scope.length)} queries of the trace`),
    h('span', { class: 'grow' }),
    hasE2e ? seg([['e2e', 'End-to-end', 'Client-measured latency (timings.txt)'], ['traced', 'Traced', 'Extent of the root invocation in the trace']],
      metric, ctx.onMetric, 'Latency') : null,
  );
  if (ctx.collapsed) {
    host.replaceChildren(head, h('div', { class: 'ov-mini', html: miniSummary() }));
    return;
  }

  host.replaceChildren(head, metaBlock(), kpiTiles(), chartBlock(), lowerBlock(), allQueriesTable());

  function miniSummary() {
    const tot = sides.map(sd => sum(scope.map(q => lat(sd, q))));
    if (!two) return `${fmtNum(scope.length)} queries · Σ ${metricName} latency <b>${fmtMs(tot[0])}</b>`;
    const g = geomean(scope.map(q => [lat(sides[0], q), lat(sides[1], q)]).filter(([a, b]) => a > 0 && b > 0).map(([a, b]) => b / a));
    return `${fmtNum(scope.length)} queries · Σ ${metricName} latency ${chip('a')} <b>${fmtMs(tot[0])}</b> ${chip('b')} <b>${fmtMs(tot[1])}</b> ${fmtDelta(tot[0], tot[1])}` +
      ` · geomean B/A <b>${fmtRatio(g)}</b> <span class="muted">(${ratioWords(g)})</span>`;
  }

  // Who ran what, where, when; with two traces: how their configs differ
  function metaBlock() {
    const rows = sides.map(sd => {
      const r = sd.info.record || {};
      const start = r.startedAt ? Date.parse(r.startedAt) : NaN, end = r.finishedAt ? Date.parse(r.finishedAt) : NaN;
      const reps = r.benchmarkConfig?.repetitions ?? maxOf(sd.info.queries.map(q => q.runs.length));
      const fails = r.queries ? sum(Object.values(r.queries).map(x => x.checksumFailures || 0)) : null;
      const checked = r.queries ? Object.values(r.queries).filter(x => x.hasChecksum).length : 0;
      const bits = [
        r.suite && `<b>${esc(r.suite)}</b>`, r.scaleFactor && esc(r.scaleFactor), r.benchmarkType && esc(r.benchmarkType),
        r.plannerConfig && (r.plannerConfig.adaptive ? 'adaptive' : 'static'),
        `${fmtNum(sd.info.queries.length)} queries × ${fmtNum(reps)} run${reps === 1 ? '' : 's'}`,
        fmtWhen(r.startedAt) && `started ${esc(fmtWhen(r.startedAt))}`,
        isFinite(end - start) && `took ${fmtDuration(end - start)}`,
        r.host && `<span class="muted" title="${esc(r.host)}">${esc(r.host.split('.')[0])}</span>`,
      ].filter(Boolean);
      const check = fails == null ? '' : fails
        ? `<span class="ov-status bad" title="Queries whose result did not match the expected checksum">⚠ ${fmtNum(fails)} checksum failure${fails === 1 ? '' : 's'}</span>`
        : checked ? `<span class="ov-status good" title="${checked} queries checked against their expected result">✓ checksums ok</span>` : '';
      return `<div class="ov-meta-row">${chip(sd.s)}<span class="mono ov-name">${esc(sd.name)}</span><span class="ov-bits">${bits.join('<span class="dot-sep">·</span>')}</span>${check}</div>`;
    });
    let cfg = '';
    if (two) {
      const flat = sd => {
        const r = sd.info.record || {};
        const o = { suite: r.suite, scaleFactor: r.scaleFactor, benchmarkType: r.benchmarkType };
        Object.entries(r.benchmarkConfig || {}).forEach(([k, v]) => { o[k] = v; });
        Object.entries(r.plannerConfig || {}).forEach(([k, v]) => { o[k] = v; });
        return o;
      };
      const [fa, fb] = sides.map(flat);
      const keys = [...new Set([...Object.keys(fa), ...Object.keys(fb)])].filter(k => JSON.stringify(fa[k]) !== JSON.stringify(fb[k]));
      const known = sides.every(sd => sd.info.record);
      cfg = !known ? '<div class="ov-cfg muted">No run record (runs/*.json) for ' + sides.filter(sd => !sd.info.record).map(sd => SIDE_LABEL[sd.s]).join(' and ') + ': configs cannot be compared.</div>'
        : !keys.length ? '<div class="ov-cfg muted">Same benchmark and planner config.</div>'
        : `<div class="ov-cfg"><span class="ctl-label">Config differs</span>${keys.map(k =>
            `<span class="ov-diff"><span class="mono">${esc(k)}</span> ${chip('a')}<span class="mono">${esc(fmtVal(fa[k]))}</span> ${chip('b')}<span class="mono">${esc(fmtVal(fb[k]))}</span></span>`).join('')}</div>`;
    } else if (sides[0].info.record?.plannerConfig) {
      const pc = sides[0].info.record.plannerConfig;
      cfg = `<details class="ov-cfg"><summary class="ctl-label">Planner config</summary><div class="ov-cfg-grid">${Object.entries(pc).map(([k, v]) =>
        `<span class="mono muted">${esc(k)}</span><span class="mono">${esc(fmtVal(v))}</span>`).join('')}</div></details>`;
    }
    return h('div', { class: 'ov-meta', html: rows.join('') + cfg });
  }

  // Run-wide key figures
  function kpiTiles() {
    const tot = (sd, f) => sum(scope.map(q => f(sd, q)));
    const pairs = two ? scope.map(q => [q, lat(sides[0], q), lat(sides[1], q)]).filter(([, a, b]) => a > 0 && b > 0) : [];
    const ratios = pairs.map(([, a, b]) => b / a);
    const tiles = [
      { label: `Σ ${metricName} latency`, get: sd => tot(sd, lat), fmt: fmtMs, better: true,
        sub: 'per query: median over its runs' },
      { label: `Geomean ${metricName} latency`, get: sd => geomean(scope.map(q => lat(sd, q)).filter(v => v > 0)), fmt: fmtMs, better: true,
        sub: 'per query, every query weighs the same' },
    ];
    const els = [];
    if (two) {
      const g = geomean(ratios);
      const wins = ratios.filter(r => r < 1 - TIE).length, losses = ratios.filter(r => r > 1 + TIE).length;
      els.push(h('div', { class: 'kpi ov-hero' }, h('div', { class: 'kpi-label' }, 'Geomean B / A'),
        h('div', { class: `kpi-main ${ratioClass(g)}`, html: `${g != null && Math.abs(g - 1) >= TIE ? (g < 1 ? '▼ ' : '▲ ') : ''}${fmtRatio(g)}` }),
        h('div', { class: 'kpi-sub' }, `${ratioWords(g)} · ${metricName} latency over ${fmtNum(ratios.length)} queries`)));
      els.push(h('div', { class: 'kpi' }, h('div', { class: 'kpi-label' }, 'Queries B vs A'),
        h('div', { class: 'ov-wtl', html:
          `<span class="good">▼ ${wins}</span><span class="muted">= ${ratios.length - wins - losses}</span><span class="bad">▲ ${losses}</span>` }),
        h('div', { class: 'kpi-sub' }, `faster · within ±${TIE * 100}% · slower`)));
    }
    tiles.forEach(t => {
      const sub = sd => typeof t.sub === 'function' ? t.sub(sd) : t.sub;
      if (!two) {
        const v = t.get(sides[0]);
        if (v == null) return;
        els.push(h('div', { class: 'kpi' }, h('div', { class: 'kpi-label' }, t.label),
          h('div', { class: 'kpi-main' }, t.fmt(v)), h('div', { class: 'kpi-sub' }, sub(sides[0]))));
        return;
      }
      const [va, vb] = sides.map(t.get);
      if (va == null && vb == null) return;
      const [sa, sb] = sides.map(sub);
      els.push(h('div', { class: 'kpi' }, h('div', { class: 'kpi-label' }, t.label),
        h('div', { class: 'kpi-rows', html: `${chip('a')}<span class="v">${t.fmt(va)}</span><span></span>` +
          `${chip('b')}<span class="v">${t.fmt(vb)}</span>${fmtDelta(va, vb, t.better)}` }),
        h('div', { class: 'kpi-sub' }, sa === sb ? sa : `A: ${sa} · B: ${sb}`)));
    });
    return h('div', { class: 'kpis ov-kpis' }, ...els);
  }

  // Per-query chart: B/A ratio (two traces) or latency (one trace)
  function chartBlock() {
    const box = h('div', { class: 'ov-chart' });
    const ctl = h('div', { class: 'ov-chart-head' },
      h('span', { class: 'ctl-label' }, two ? `Per query: ${metricName} latency B / A` : `Per query: ${metricName} latency`),
      h('span', { class: 'grow' }),
      seg([['sorted', 'Sorted', two ? 'From the biggest gain of B to its biggest loss' : 'Slowest first'], ['name', 'Query order', 'In query order']],
        ctx.order, ctx.onOrder, 'Order'),
    );
    const legend = two
      ? h('div', { class: 'legend ov-legend', html:
          `<span class="legend-item"><span class="legend-sw ov-good"></span>B faster</span>` +
          `<span class="legend-item"><span class="legend-sw ov-tie"></span>within ±${TIE * 100}%</span>` +
          `<span class="legend-item"><span class="legend-sw ov-bad"></span>B slower</span>` +
          `<span class="caption">log scale · click a bar to show the query · ▲ marks the query shown below</span>` })
      : h('div', { class: 'legend ov-legend', html: '<span class="caption">click a bar to show the query · ▲ marks the query shown below</span>' });
    const wrap = h('div', { class: 'ov-chart-block' }, ctl, box, legend);
    requestAnimationFrame(() => drawChart(box));
    box._redraw = () => drawChart(box);
    return wrap;
  }

  function drawChart(box) {
    const W = Math.max(320, box.clientWidth || 900), H = 190;
    const M = { l: 58, r: 10, t: 14, b: 22 };
    const pw = W - M.l - M.r, ph = H - M.t - M.b;
    let rows;
    if (two) {
      rows = scope.map(q => ({ q, a: lat(sides[0], q), b: lat(sides[1], q) })).filter(r => r.a > 0 && r.b > 0)
        .map(r => ({ ...r, v: Math.log2(r.b / r.a), ratio: r.b / r.a }));
      if (ctx.order === 'sorted') rows.sort((x, y) => x.v - y.v || natural(x.q, y.q));
    } else {
      rows = scope.map(q => ({ q, a: lat(sides[0], q) })).filter(r => r.a != null).map(r => ({ ...r, v: r.a }));
      if (ctx.order === 'sorted') rows.sort((x, y) => y.v - x.v || natural(x.q, y.q));
    }
    if (!rows.length) { box.innerHTML = `<div class="muted ov-empty">No ${metricName} latencies.</div>`; return; }
    const n = rows.length, step = pw / n, gap = step >= 6 ? 2 : step >= 3 ? 1 : 0, bw = Math.max(1, step - gap);
    let y, ticks, zero, fmtTickV;
    if (two) {
      const ext = Math.max(Math.log2(1.5), ...rows.map(r => Math.abs(r.v))) * 1.08;
      y = v => M.t + ph / 2 - (v / ext) * (ph / 2);
      zero = y(0);
      const cand = [1 / 16, 1 / 8, 1 / 4, 1 / 2, 2 / 3, 1, 1.5, 2, 4, 8, 16];
      ticks = cand.map(Math.log2).filter(v => Math.abs(v) <= ext);
      if (ticks.length > 7) ticks = ticks.filter(v => Number.isInteger(v));
      fmtTickV = v => v === 0 ? '1×' : v > 0 ? `${sigR(2 ** v)}×` : `1/${sigR(2 ** -v)}`;
    } else {
      const max = Math.max(...rows.map(r => r.v)) * 1.08 || 1;
      y = v => M.t + ph - (v / max) * ph;
      zero = y(0);
      const raw = max / 4, mag = 10 ** Math.floor(Math.log10(raw)), st = [1, 2, 2.5, 5, 10].map(m => m * mag).find(s => s >= raw) || raw;
      ticks = []; for (let v = 0; v <= max; v += st) ticks.push(v);
      fmtTickV = v => v === 0 ? '0' : v >= 1000 ? `${+(v / 1000).toFixed(2)} s` : `${+v.toFixed(1)} ms`;
    }
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('width', W); svg.setAttribute('height', H);
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', two ? `Latency ratio B/A of ${n} queries` : `Latency of ${n} queries`);
    let html = '';
    ticks.forEach(v => {
      const yy = y(v).toFixed(1);
      html += `<line class="ov-grid${v === 0 ? ' zero' : ''}" x1="${M.l}" x2="${W - M.r}" y1="${yy}" y2="${yy}"/>` +
        `<text class="ov-tick" x="${M.l - 6}" y="${yy}" dy="0.32em" text-anchor="end">${esc(fmtTickV(v))}</text>`;
    });
    if (two) {
      html += `<text class="ov-axis-note" x="${M.l - 6}" y="${M.t - 3}" text-anchor="end">B slower ▲</text>` +
        `<text class="ov-axis-note" x="${M.l - 6}" y="${H - 6}" text-anchor="end">B faster ▼</text>`;
    }
    rows.forEach((r, i) => {
      const x = M.l + i * step + gap / 2;
      const y0 = Math.min(zero, y(r.v)), hh = Math.max(1, Math.abs(y(r.v) - zero));
      const cls = two ? ratioClass(r.ratio) : 'single';
      const cur = r.q === ctx.query ? ' cur' : '';
      const rx = Math.min(4, bw / 2, hh / 2);
      html += `<g class="ov-bar ${cls}${cur}" data-i="${i}"><rect class="hit" x="${(M.l + i * step).toFixed(1)}" y="${M.t}" width="${step.toFixed(1)}" height="${ph}"/>` +
        `<path class="mark" d="${barPath(x, y0, bw, hh, rx, two ? r.v >= 0 : true)}"/></g>`;
      if (cur) html += `<path class="ov-cur" d="M${(x + bw / 2).toFixed(1)} ${H - M.b + 3} l4 7 h-8 z"/>`;
    });
    // Direct labels for the extremes (as many as fit)
    const lbl = [];
    if (two) {
      const byV = [...rows.keys()].sort((p, q2) => rows[p].v - rows[q2].v);
      byV.slice(0, 3).forEach(i => rows[i].ratio < 1 - TIE && lbl.push(i));
      byV.slice(-3).forEach(i => rows[i].ratio > 1 + TIE && lbl.push(i));
    } else {
      [...rows.keys()].sort((p, q2) => rows[q2].v - rows[p].v).slice(0, 3).forEach(i => lbl.push(i));
    }
    let lastX = -Infinity;
    lbl.sort((p, q2) => p - q2).forEach(i => {
      const r = rows[i], cx = M.l + i * step + step / 2;
      if (cx - lastX < 30) return;
      lastX = cx;
      const up = !two || r.v >= 0, yy = y(r.v) + (up ? -4 : 11);
      html += `<text class="ov-label" x="${cx.toFixed(1)}" y="${yy.toFixed(1)}" text-anchor="${i < n / 2 ? 'start' : 'end'}">${esc(r.q)}</text>`;
    });
    svg.innerHTML = html;
    svg.querySelectorAll('.ov-bar').forEach(g => {
      const r = rows[Number(g.dataset.i)];
      const tip = () => two
        ? `<div class="tt-title">${esc(r.q)}<span class="tt-pin">${metricName}</span></div><table>` +
          `<tr><td class="k">${chip('a')}</td><td>${fmtMs(r.a)}</td></tr><tr><td class="k">${chip('b')}</td><td>${fmtMs(r.b)}</td></tr>` +
          `<tr><td class="k">B / A</td><td>${fmtRatio(r.ratio)} ${fmtDelta(r.a, r.b)}</td></tr>` +
          `<tr><td class="k">difference</td><td>${r.b >= r.a ? '+' : '−'}${fmtMs(Math.abs(r.b - r.a))}</td></tr></table>` +
          `<div class="tt-note">${esc(ratioWords(r.ratio))} · median over the runs · click to show</div>`
        : `<div class="tt-title">${esc(r.q)}<span class="tt-pin">${metricName}</span></div><table>` +
          `<tr><td class="k">latency</td><td>${fmtMs(r.a)}</td></tr>` +
          `<tr><td class="k">share of Σ</td><td>${(100 * r.a / sum(rows.map(x => x.a))).toFixed(1)}%</td></tr></table>` +
          `<div class="tt-note">median over the runs · click to show</div>`;
      g.addEventListener('mouseenter', ev => showTooltip(tip(), ev));
      g.addEventListener('mousemove', moveTooltip);
      g.addEventListener('mouseleave', hideTooltip);
      g.addEventListener('click', () => { hideTooltip(); ctx.onQuery(r.q); });
    });
    box.replaceChildren(svg);
  }

  // Biggest changes (two traces) or slowest queries
  function lowerBlock() {
    const grid = h('div', { class: 'ov-lower' });
    if (two) {
      const rows = scope.map(q => ({ q, a: lat(sides[0], q), b: lat(sides[1], q) })).filter(r => r.a > 0 && r.b > 0)
        .map(r => ({ ...r, d: r.b - r.a, ratio: r.b / r.a }));
      const net = sum(rows.map(r => r.d));
      const faster = rows.filter(r => r.ratio < 1 - TIE).sort((x, y) => x.d - y.d).slice(0, 6);
      const slower = rows.filter(r => r.ratio > 1 + TIE).sort((x, y) => y.d - x.d).slice(0, 6);
      const table = (title, list) => {
        const el = h('div', { class: 'ov-list' }, h('div', { class: 'ov-list-head' }, title));
        if (!list.length) { el.append(h('div', { class: 'muted caption' }, 'none')); return el; }
        el.append(h('table', { class: 'data', html:
          `<tr><th>Query</th><th class="num">${chip('a')}</th><th class="num">${chip('b')}</th><th class="num">Δ time</th><th class="num">B / A</th><th class="num">of net Δ</th></tr>` +
          list.map(r => `<tr class="clickable${r.q === ctx.query ? ' selected' : ''}" data-q="${esc(r.q)}"><td class="mono">${esc(r.q)}</td>` +
            `<td class="num">${fmtMs(r.a)}</td><td class="num">${fmtMs(r.b)}</td>` +
            `<td class="num"><span class="delta ${r.d < 0 ? 'good' : 'bad'}">${r.d < 0 ? '▼ −' : '▲ +'}${fmtMs(Math.abs(r.d))}</span></td>` +
            `<td class="num">${fmtRatio(r.ratio)}</td>` +
            `<td class="num muted">${net ? `${(100 * r.d / net).toFixed(0)}%` : '–'}</td></tr>`).join('') }));
        return el;
      };
      grid.append(h('div', { class: 'ov-lists' },
        h('div', { class: 'caption ov-net', html: `Net change of Σ ${metricName} latency: <b>${net >= 0 ? '+' : '−'}${fmtMs(Math.abs(net))}</b> · the queries that move it most:` }),
        table('B faster', faster), table('B slower', slower)));
    } else {
      const sd = sides[0];
      const rows = scope.map(q => ({ q, a: lat(sd, q) })).filter(r => r.a != null).sort((x, y) => y.a - x.a);
      const total = sum(rows.map(r => r.a));
      let cum = 0;
      const top = rows.slice(0, 8).map(r => ({ ...r, cum: (cum += r.a) / total }));
      grid.append(h('div', { class: 'ov-lists' }, h('div', { class: 'ov-list' },
        h('div', { class: 'ov-list-head' }, 'Slowest queries'),
        h('table', { class: 'data', html:
          `<tr><th>Query</th><th class="num">latency</th><th class="num">share</th><th class="num">cumulative</th></tr>` +
          top.map(r => `<tr class="clickable${r.q === ctx.query ? ' selected' : ''}" data-q="${esc(r.q)}"><td class="mono">${esc(r.q)}</td>` +
            `<td class="num">${fmtMs(r.a)}</td><td class="num">${(100 * r.a / total).toFixed(1)}%</td><td class="num muted">${(100 * r.cum).toFixed(0)}%</td></tr>`).join('') }))));
    }
    grid.querySelectorAll('tr[data-q]').forEach(tr => tr.addEventListener('click', () => ctx.onQuery(tr.dataset.q)));
    return grid;
  }

  // Every query, sortable: the table view of the chart
  function allQueriesTable() {
    const sort = ctx.tableSort || { key: 'q', dir: 1 };
    const cols = [
      { key: 'q', label: 'Query', get: r => r.q, fmt: v => `<span class="mono">${esc(v)}</span>` },
      ...sides.map(sd => ({ key: `lat${sd.s}`, label: `${chip(sd.s)} latency`, num: true, get: r => r[`lat${sd.s}`], fmt: fmtMs })),
      ...(two ? [
        { key: 'ratio', label: 'B / A', num: true, get: r => r.ratio, fmt: (v, r) => v == null ? '–' : `<span class="delta ${ratioClass(v) === 'tie' ? '' : ratioClass(v)}">${fmtRatio(v)}</span>` },
        { key: 'd', label: 'Δ time', num: true, get: r => r.d, fmt: v => v == null ? '–' : `${v >= 0 ? '+' : '−'}${fmtMs(Math.abs(v))}` },
      ] : []),
      ...sides.map(sd => ({ key: `cs${sd.s}`, label: `${two ? chip(sd.s) + ' ' : ''}checksum`, get: r => r[`cs${sd.s}`], fmt: v => v == null ? '<span class="muted">–</span>' : v ? `<span class="ov-status bad">⚠ ${v}</span>` : '<span class="ov-status good">✓</span>' })),
    ];
    const all = [...new Set(sides.flatMap(names))].sort(natural);
    const rows = all.map(q => {
      const r = { q };
      sides.forEach(sd => {
        r[`lat${sd.s}`] = lat(sd, q);
        const rec = sd.info.record?.queries?.[q];
        r[`cs${sd.s}`] = rec?.hasChecksum ? (rec.checksumFailures || 0) : null;
      });
      if (two && r.lata > 0 && r.latb > 0) { r.ratio = r.latb / r.lata; r.d = r.latb - r.lata; }
      return r;
    });
    const col = cols.find(c => c.key === sort.key) || cols[0];
    rows.sort((x, y) => {
      const a = col.get(x), b = col.get(y);
      if (a == null && b == null) return natural(x.q, y.q);
      if (a == null) return 1;
      if (b == null) return -1;
      return (typeof a === 'string' ? natural(a, b) : a - b) * sort.dir;
    });
    const det = h('details', { class: 'ov-all' });
    det.open = !!ctx.tableOpen;
    det.addEventListener('toggle', () => ctx.onTableOpen?.(det.open));
    det.append(h('summary', { class: 'ctl-label' }, `All queries (${all.length})`));
    const t = h('table', { class: 'data', html:
      `<tr>${cols.map(c => `<th class="${c.num ? 'num ' : ''}sortable${c.key === sort.key ? ' sorted' : ''}" data-k="${c.key}" title="Sort">${c.label}${c.key === sort.key ? (sort.dir > 0 ? ' ↑' : ' ↓') : ''}</th>`).join('')}</tr>` +
      rows.map(r => `<tr class="clickable${r.q === ctx.query ? ' selected' : ''}" data-q="${esc(r.q)}">${cols.map(c => `<td class="${c.num ? 'num' : ''}">${c.fmt(c.get(r), r)}</td>`).join('')}</tr>`).join('') });
    t.querySelectorAll('th[data-k]').forEach(th => th.addEventListener('click', () => {
      const k = th.dataset.k;
      ctx.onTableSort({ key: k, dir: k === sort.key ? -sort.dir : (k === 'q' ? 1 : -1) });
    }));
    t.querySelectorAll('tr[data-q]').forEach(tr => tr.addEventListener('click', () => ctx.onQuery(tr.dataset.q)));
    det.append(h('div', { class: 'table-wrap ov-all-wrap' }, t));
    return det;
  }
}

function seg(options, value, onChange, label) {
  const el = h('div', { class: 'seg', role: 'group', 'aria-label': label });
  options.forEach(([v, text, title]) => el.append(h('button', {
    class: v === value ? 'active' : '', title, 'aria-pressed': String(v === value), onclick: () => v !== value && onChange(v),
  }, text)));
  return el;
}

function fmtVal(v) { return typeof v === 'object' && v !== null ? JSON.stringify(v) : String(v); }
function sigR(v) { return Number.isInteger(v) ? String(v) : v.toFixed(1).replace(/\.0$/, ''); }

/** A bar with rounded corners at its data end only (`up`: the top), anchored square at the baseline. */
function barPath(x, y, w, hh, r, up) {
  const f = v => v.toFixed(1);
  if (r <= 0.5) return `M${f(x)} ${f(y)}h${f(w)}v${f(hh)}h${f(-w)}z`;
  return up
    ? `M${f(x)} ${f(y + hh)}V${f(y + r)}Q${f(x)} ${f(y)} ${f(x + r)} ${f(y)}H${f(x + w - r)}Q${f(x + w)} ${f(y)} ${f(x + w)} ${f(y + r)}V${f(y + hh)}z`
    : `M${f(x)} ${f(y)}V${f(y + hh - r)}Q${f(x)} ${f(y + hh)} ${f(x + r)} ${f(y + hh)}H${f(x + w - r)}Q${f(x + w)} ${f(y + hh)} ${f(x + w)} ${f(y + hh - r)}V${f(y)}z`;
}
