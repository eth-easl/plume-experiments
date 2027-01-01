// Trace dashboard: one trace (A) or two traces (A vs B) of the same query, with key figures,
// phase breakdown, runs, timelines and dataflow. Selecting a step (a timeline bar or a dataflow
// node) highlights it in the timeline and the dataflow graph of its trace.

import { esc, fmtBytes, fmtMs, fmtNum, fmtDelta, median, mean, h, showTooltip, hideTooltip, moveTooltip, unpinTooltip } from './util.js';
import { TimelineGroup } from './timeline.js';
import { DataflowGraph, dataflowLegend } from './graph.js';
import { renderSqlPanel } from './sql.js';
import { renderOverview } from './overview.js';

const $ = id => document.getElementById(id);
const SIDES = ['a', 'b'];

const S = {
  traces: [],          // discovered trace files
  bars: [],            // phase definitions from the config
  infos: {},           // id -> /api/trace result
  a: { id: null, run: null, data: null },
  b: { id: null, run: null, data: null },
  query: null,
  sel: null,           // selected step: {side, key}
  phaseMode: 'wall',
  df: { metric: 'size', scale: 'sqrt', showInputs: false, labels: true, expandPlans: true,
        flatPlans: localStorage.getItem('tracevis-plans') !== 'nested' },
  showSql: localStorage.getItem('tracevis-sql') !== 'off',
  sqlWrap: localStorage.getItem('tracevis-sql-wrap') === 'on',
  sql: {},             // side -> /api/sql result for the shown query
  ov: {                // run overview (all queries of the traces)
    metric: localStorage.getItem('tracevis-ov-metric') || 'e2e',
    order: localStorage.getItem('tracevis-ov-order') || 'sorted',
    collapsed: localStorage.getItem('tracevis-ov') === 'off',
    tableSort: null, tableOpen: false,
  },
};
const sqlCache = new Map();  // "id\nquery" -> /api/sql result (a promise while loading)

function fetchSql(id, q) {
  const key = `${id}\n${q}`;
  if (!sqlCache.has(key)) {
    sqlCache.set(key, api(`/api/sql?id=${encodeURIComponent(id)}&q=${encodeURIComponent(q)}`)
      .catch(e => ({ query: q, sql: null, searched: [], error: e.message })));
  }
  return sqlCache.get(key);
}

// ── API ──────────────────────────────────────────────────────────────────────

async function api(path) {
  const res = await fetch(path);
  const body = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
  if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
  return body;
}

let busy = 0;
function status(msg, kind = 'info') {
  const el = $('status');
  el.className = kind;
  el.innerHTML = msg ? (kind === 'loading' ? '<span class="spinner"></span>' : '') + msg : '';
}

async function withLoading(msg, fn) {
  busy++;
  status(msg, 'loading');
  $('main').classList.add('loading');
  try {
    return await fn();
  } catch (e) {
    status(`⚠ ${esc(e.message)}`, 'error');
    throw e;
  } finally {
    if (--busy === 0) {
      $('main').classList.remove('loading');
      if ($('status').className === 'loading') status('');
    }
  }
}

function traceFile(id) { return S.traces.find(t => t.id === id); }
function traceName(id) {
  const t = traceFile(id);
  return t ? (t.group ? `${t.group}/${t.label}` : t.label) : id;
}

async function loadInfo(id) {
  if (!S.infos[id]) {
    const t = traceFile(id);
    const big = t && t.size > 1e6 ? ' (first load decodes the file, this can take ~10 s)' : '';
    S.infos[id] = await withLoading(`Loading ${esc(traceName(id))}${big}…`, () => api(`/api/trace?id=${encodeURIComponent(id)}`));
    if (t) t.loaded = true;
  }
  return S.infos[id];
}

function queryInfo(side, q = S.query) {
  const id = S[side].id;
  return id ? S.infos[id]?.queries.find(x => x.name === q) : null;
}

/** The run to show by default: the one with the median traced latency. */
function defaultRun(qi) {
  if (!qi || !qi.runs.length) return 0;
  const m = median(qi.runs);
  if (m == null) return qi.runs.length - 1;
  let best = 0;
  qi.runs.forEach((v, i) => { if (v != null && Math.abs(v - m) < Math.abs(qi.runs[best] - m)) best = i; });
  return best;
}

// ── State changes ────────────────────────────────────────────────────────────

async function setTrace(side, id, { keepRun = false } = {}) {
  S[side].id = id || null;
  S[side].data = null;
  if (id) await loadInfo(id);
  const names = allQueries();
  if (!names.includes(S.query)) S.query = names[0] || null;
  if (!keepRun || S[side].run == null) S[side].run = defaultRun(queryInfo(side));
  await refresh();
}

async function setQuery(q) {
  if (!q || q === S.query) return;
  S.query = q;
  SIDES.forEach(s => { S[s].run = defaultRun(queryInfo(s)); });
  await refresh();
}

async function setRun(side, run) {
  S[side].run = run;
  await refresh({ keepZoom: true });
}

function allQueries() {
  const names = new Set();
  SIDES.forEach(s => { if (S[s].id) S.infos[S[s].id]?.queries.forEach(q => names.add(q.name)); });
  return [...names].sort((x, y) => x.localeCompare(y, undefined, { numeric: true }));
}

let refreshToken = 0;
async function refresh({ keepZoom = false } = {}) {
  const token = ++refreshToken;
  writeHash();
  renderPickers();
  const q = S.query;
  const sides = SIDES.filter(s => S[s].id && queryInfo(s));
  if (!q || !sides.length) {
    S.a.data = S.b.data = null;
    renderAll(keepZoom);
    return;
  }
  const fetchSide = s => api(`/api/query?id=${encodeURIComponent(S[s].id)}&q=${encodeURIComponent(q)}&run=${S[s].run}`);
  const sqlPromise = Promise.all(SIDES.map(s => sides.includes(s) ? fetchSql(S[s].id, q) : null));
  const results = await withLoading(`Loading ${esc(q)}…`, () => Promise.all(SIDES.map(s => sides.includes(s) ? fetchSide(s) : null)));
  const sqls = await sqlPromise;
  if (token !== refreshToken) return;
  SIDES.forEach((s, i) => { S[s].data = results[i]; S.sql[s] = sqls[i]; });
  // Keep the selection if the step still exists
  if (S.sel && !stepOf(S.sel.side, S.sel.key)) S.sel = null;
  renderAll(keepZoom);
}

function stepOf(side, key) {
  return key == null ? null : S[side].data?.summary.steps.find(st => st.key === key) || null;
}

function select(side, key) {
  S.sel = key == null || (S.sel && S.sel.side === side && S.sel.key === key) ? null : { side, key };
  applySelection();
  writeHash();
}

function applySelection() {
  const keyFor = side => (S.sel && S.sel.side === side ? S.sel.key : null);
  timelines.timelines.forEach(t => { t.highlight = keyFor(t.side.toLowerCase()); });
  timelines.draw();
  graphs.forEach(g => {
    const st = stepOf(g.side.toLowerCase(), keyFor(g.side.toLowerCase()));
    g.setSelected(st ? st.top : null, st ? st.key : null);
  });
}

// ── URL hash ─────────────────────────────────────────────────────────────────

function writeHash() {
  const p = new URLSearchParams();
  if (S.a.id) p.set('a', S.a.id);
  if (S.b.id) p.set('b', S.b.id);
  if (S.query) p.set('q', S.query);
  if (S.a.id && S.a.run != null) p.set('ra', S.a.run);
  if (S.b.id && S.b.run != null) p.set('rb', S.b.run);
  if (S.sel) p.set('step', `${S.sel.side}:${S.sel.key}`);
  history.replaceState(null, '', '#' + p.toString());
}

function readHash() {
  const p = new URLSearchParams(location.hash.slice(1));
  return { a: p.get('a'), b: p.get('b'), q: p.get('q'), ra: p.get('ra'), rb: p.get('rb'), step: p.get('step') };
}

// ── Header pickers ───────────────────────────────────────────────────────────

function traceOptions(sel, current, allowNone) {
  sel.replaceChildren();
  if (allowNone) sel.append(h('option', { value: '' }, '— compare with… —'));
  const groups = new Map();
  S.traces.forEach(t => {
    if (!groups.has(t.group)) groups.set(t.group, []);
    groups.get(t.group).push(t);
  });
  for (const [g, list] of groups) {
    const parent = g ? h('optgroup', { label: g }) : sel;
    list.forEach(t => parent.append(h('option', { value: t.id }, `${t.label}${t.loaded ? '' : '  ·'}`)));
    if (g) sel.append(parent);
  }
  sel.value = current || '';
}

function counterpartOf(id) {
  const t = traceFile(id);
  if (!t || !t.mode) return null;
  const other = t.mode === 'static' ? 'adaptive' : 'static';
  const label = t.label.replace(new RegExp(t.mode, 'i'), other);
  return S.traces.find(x => x.group === t.group && x.label === label)?.id || null;
}

function renderPickers() {
  traceOptions($('trace-a'), S.a.id, false);
  traceOptions($('trace-b'), S.b.id, true);
  SIDES.forEach(s => {
    const sel = $(`run-${s}`), qi = queryInfo(s);
    sel.replaceChildren();
    (qi?.runs || []).forEach((lat, i) => sel.append(h('option', { value: i }, `${i + 1}${lat != null ? ` · ${fmtMs(lat)}` : ''}`)));
    sel.value = S[s].run ?? 0;
    sel.disabled = !qi || qi.runs.length < 2;
  });
  $('run-b-wrap').style.display = S.b.id ? '' : 'none';
  const cp = counterpartOf(S.a.id);
  $('counterpart').disabled = !cp || cp === S.b.id;
  $('swap').disabled = !S.b.id;

  const names = allQueries();
  const qs = $('query');
  qs.replaceChildren(...names.map(n => {
    const la = queryInfo('a', n), lb = queryInfo('b', n);
    const fa = la ? fmtMs(median(la.runs)) : '–';
    const lbl = S.b.id ? `${n}   A ${fa} · B ${lb ? fmtMs(median(lb.runs)) : '–'}` : `${n}   ${fa}`;
    return h('option', { value: n }, lbl);
  }));
  qs.value = S.query || '';
  const strip = $('query-strip');
  strip.replaceChildren(...names.map(n => h('button', {
    class: (n === S.query ? 'active' : '') + (S.b.id && !(queryInfo('a', n) && queryInfo('b', n)) ? ' only' : ''),
    title: S.b.id && !(queryInfo('a', n) && queryInfo('b', n)) ? 'only in one of the traces' : null,
    onclick: () => setQuery(n),
  }, n)));
}

// ── Rendering ────────────────────────────────────────────────────────────────

function sidesShown() { return SIDES.filter(s => S[s].data); }
const SIDE_LABEL = { a: 'A', b: 'B' };
const chip = s => `<span class="chip ${s}">${SIDE_LABEL[s]}</span>`;

function renderAll(keepZoom) {
  renderOverviewCard();
  renderQueryHead();
  renderKpis();
  renderPhases();
  renderRuns();
  renderTimelines(keepZoom);
  renderSql();
  renderDataflows();
  applySelection();
  const notes = [];
  SIDES.forEach(s => { if (S[s].id) (S.infos[S[s].id]?.warnings || []).forEach(w => notes.push(`${SIDE_LABEL[s]}: ${w}`)); });
  if (S.a.id && S.b.id && S.query && (!queryInfo('a') || !queryInfo('b'))) {
    notes.push(`${S.query} is only in ${queryInfo('a') ? 'A' : 'B'}`);
  }
  if (!busy) status(notes.length ? '⚠ ' + notes.map(esc).join(' · ') : '', notes.length ? 'info' : '');
}

// Run overview: every query of the trace(s)
function renderOverviewCard() {
  const sides = SIDES.filter(s => S[s].id && S.infos[S[s].id]).map(s => ({
    s, id: S[s].id, name: traceName(S[s].id), info: S.infos[S[s].id],
  }));
  const set = (key, store) => v => { S.ov[key] = v; if (store) localStorage.setItem(store, v); renderOverviewCard(); };
  renderOverview($('overview'), {
    sides, query: S.query, metric: S.ov.metric, order: S.ov.order, collapsed: S.ov.collapsed,
    tableSort: S.ov.tableSort, tableOpen: S.ov.tableOpen,
    onQuery: q => { setQuery(q); document.getElementById('query-head').scrollIntoView({ behavior: 'smooth', block: 'start' }); },
    onMetric: set('metric', 'tracevis-ov-metric'), onOrder: set('order', 'tracevis-ov-order'),
    onCollapse: v => { S.ov.collapsed = v; localStorage.setItem('tracevis-ov', v ? 'off' : 'on'); renderOverviewCard(); },
    onTableSort: set('tableSort'), onTableOpen: v => { S.ov.tableOpen = v; },
  });
}

function renderQueryHead() {
  const el = $('query-head');
  const shown = sidesShown();
  if (!S.query || !shown.length) { el.replaceChildren(); return; }
  el.innerHTML = `Query <span class="mono">${esc(S.query)}</span>` +
    shown.map(s => `<span class="scope-run">${chip(s)} run ${S[s].run + 1} of ${queryInfo(s)?.runs.length ?? '?'}</span>`).join('');
}

// Key figures
function renderKpis() {
  const el = $('kpis');
  const shown = sidesShown();
  if (!shown.length) { el.replaceChildren(h('div', { class: 'kpi' }, 'Select a trace.')); return; }
  const k = s => S[s].data?.summary.kpi || {};
  const e2e = s => {
    const qi = queryInfo(s);
    if (!qi?.timings?.length) return null;
    return qi.timings.length === qi.runs.length ? qi.timings[S[s].run] : mean(qi.timings);
  };
  const tiles = [
    { label: 'Traced latency', get: s => k(s).latency, fmt: fmtMs, better: true, sub: 'root invocation of the selected run' },
    { label: 'End-to-end latency', get: e2e, fmt: fmtMs, better: true,
      sub: s => { const qi = queryInfo(s); return qi?.timings?.length === qi?.runs.length ? 'timings.txt, this run' : 'timings.txt, mean'; } },
    { label: 'Work', get: s => k(s).work, fmt: fmtMs, better: true, sub: 'Σ invocation durations' },
    { label: 'Busy', get: s => k(s).busy, fmt: fmtMs, better: true, sub: 'time any invocation was running' },
    { label: 'Planning', get: s => k(s).rounds ? k(s).planning : null, fmt: fmtMs, better: true,
      sub: s => k(s).rounds ? `${k(s).rounds} adaptive round${k(s).rounds === 1 ? '' : 's'}` : 'no metafunction' },
    { label: 'Invocations', get: s => k(s).invocations, fmt: fmtNum, better: null, sub: s => `${k(s).steps ?? '–'} function applications` },
    { label: 'Input data', get: s => k(s).bytesIn, fmt: fmtBytes, better: null, sub: s => `${fmtNum(k(s).itemsIn)} items` },
    { label: 'Peak memory', get: s => k(s).memPeak, fmt: fmtBytes, better: true, sub: 'largest invocation' },
    { label: 'Nodes', get: s => k(s).nodes, fmt: fmtNum, better: null, sub: 'distinct node ids' },
  ].filter(t => shown.some(s => t.get(s) != null));

  el.replaceChildren(...tiles.map(t => {
    const sub = s => typeof t.sub === 'function' ? t.sub(s) : t.sub;
    if (shown.length === 1) {
      const s = shown[0];
      return h('div', { class: 'kpi' }, h('div', { class: 'kpi-label' }, t.label),
        h('div', { class: 'kpi-main' }, t.fmt(t.get(s))), h('div', { class: 'kpi-sub' }, sub(s)));
    }
    const [va, vb] = [t.get('a'), t.get('b')];
    return h('div', { class: 'kpi' }, h('div', { class: 'kpi-label' }, t.label),
      h('div', { class: 'kpi-rows', html:
        `${chip('a')}<span class="v">${t.fmt(va)}</span><span></span>` +
        `${chip('b')}<span class="v">${t.fmt(vb)}</span>${fmtDelta(va, vb, t.better)}` }),
      h('div', { class: 'kpi-sub' }, sub('b') === sub('a') ? sub('a') : `A: ${sub('a')} · B: ${sub('b')}`));
  }));
}

// Phase breakdown
function renderPhases() {
  const shown = sidesShown();
  const chart = $('phase-chart'), table = $('phase-table');
  if (!shown.length) { chart.replaceChildren(); table.replaceChildren(); return; }
  const mode = S.phaseMode;
  const val = (s, i) => S[s].data.summary.phases[i]?.[mode] || 0;
  const idx = S.bars.map((_, i) => i).filter(i => shown.some(s => val(s, i) > 0));
  const totals = Object.fromEntries(shown.map(s => [s, idx.reduce((acc, i) => acc + val(s, i), 0)]));
  const max = Math.max(...Object.values(totals), 1e-9);
  const filter = timelines.phaseFilter;

  chart.replaceChildren(...shown.map(s => {
    const stack = h('div', { class: 'phase-stack', style: `width:${100 * totals[s] / max}%` });
    idx.forEach(i => {
      const v = val(s, i);
      if (v <= 0) return;
      const bar = S.bars[i];
      const seg = h('span', { class: filter !== null && filter !== i ? 'dim' : '', style: `flex:${v};background:${bar.face}` });
      seg.addEventListener('mouseenter', ev => showTooltip(
        `<div class="tt-title"><span class="sw" style="background:${bar.face};border-color:${bar.edge}"></span>${esc(bar.label)}<span class="tt-pin">${SIDE_LABEL[s]}</span></div>` +
        `<table><tr><td class="k">${mode === 'wall' ? 'wall clock' : 'Σ invocations'}</td><td>${fmtMs(v)}</td></tr>` +
        `<tr><td class="k">share</td><td>${(100 * v / totals[s]).toFixed(1)}%</td></tr></table>`, ev));
      seg.addEventListener('mousemove', moveTooltip);
      seg.addEventListener('mouseleave', hideTooltip);
      seg.addEventListener('click', () => setPhaseFilter(i));
      stack.append(seg);
    });
    return h('div', { class: 'phase-row' }, h('span', { html: chip(s) }), h('div', { class: 'phase-track' }, stack),
      h('div', { class: 'phase-total' }, fmtMs(totals[s])));
  }));

  const two = shown.length === 2;
  const head = `<tr><th></th><th>Phase</th>${shown.map(s => `<th class="num">${chip(s)}</th>`).join('')}${two ? '<th class="num">Δ</th>' : ''}` +
               shown.map(s => `<th class="num">share ${SIDE_LABEL[s]}</th>`).join('') + '</tr>';
  const rows = idx.map(i => {
    const bar = S.bars[i];
    return `<tr class="clickable${filter === i ? ' selected' : ''}" data-phase="${i}"><td><span class="sw" style="background:${bar.face};border-color:${bar.edge}"></span></td>` +
      `<td>${esc(bar.label)}</td>${shown.map(s => `<td class="num">${fmtMs(val(s, i))}</td>`).join('')}` +
      `${two ? `<td class="num">${fmtDelta(val('a', i), val('b', i))}</td>` : ''}` +
      shown.map(s => `<td class="num muted">${totals[s] ? (100 * val(s, i) / totals[s]).toFixed(1) + '%' : '–'}</td>`).join('') + '</tr>';
  }).join('');
  table.innerHTML = `<table class="data">${head}${rows}</table>`;
  table.querySelectorAll('tr[data-phase]').forEach(tr => tr.addEventListener('click', () => setPhaseFilter(Number(tr.dataset.phase))));
}

function setPhaseFilter(i) {
  timelines.phaseFilter = timelines.phaseFilter === i ? null : i;
  renderPhaseLegend();
  renderPhases();
  timelines.draw();
}

// Runs and sections
function renderRuns() {
  const el = $('runs'), secEl = $('sections');
  const sides = SIDES.filter(s => queryInfo(s));
  if (!sides.length) { el.replaceChildren(); secEl.replaceChildren(); $('runs-caption').textContent = ''; return; }
  const all = sides.flatMap(s => [...queryInfo(s).runs, ...(queryInfo(s).timings || [])]).filter(v => v != null);
  const lo = Math.min(...all) * 0.95, hi = Math.max(...all) * 1.05 || 1;
  const x = v => `${(100 * (v - lo) / ((hi - lo) || 1)).toFixed(2)}%`;
  const rows = sides.map(s => {
    const qi = queryInfo(s);
    const plot = h('div', { class: 'runs-plot' });
    (qi.timings || []).forEach(v => plot.append(h('span', { class: 'tick', style: `left:${x(v)}`, title: `timings.txt: ${fmtMs(v)}` })));
    qi.runs.forEach((v, i) => {
      if (v == null) return;
      const dot = h('span', { class: `dot ${s}${i === S[s].run ? ' sel' : ''}`, style: `left:${x(v)}` });
      dot.addEventListener('mouseenter', ev => showTooltip(`<div class="tt-title">${SIDE_LABEL[s]} · run ${i + 1}</div><table>` +
        `<tr><td class="k">traced latency</td><td>${fmtMs(v)}</td></tr>` +
        (qi.timings?.length === qi.runs.length ? `<tr><td class="k">end-to-end</td><td>${fmtMs(qi.timings[i])}</td></tr>` : '') +
        `<tr><td class="k">invocations</td><td>${fmtNum(qi.invocations[i])}</td></tr></table>` +
        (i === S[s].run ? '' : '<div class="tt-note">click to show this run</div>'), ev));
      dot.addEventListener('mousemove', moveTooltip);
      dot.addEventListener('mouseleave', hideTooltip);
      dot.addEventListener('click', () => { hideTooltip(); setRun(s, i); });
      plot.append(dot);
    });
    return h('div', { class: 'runs-row' }, h('span', { html: chip(s) }), plot);
  });
  const ticks = [0, 0.25, 0.5, 0.75, 1].map(f => lo + f * (hi - lo));
  const axis = h('div', { class: 'runs-axis' }, ...ticks.map(v => h('span', { style: `left:${x(v)}` }, fmtMs(v))));
  el.replaceChildren(...rows, axis);
  const n = sides.map(s => `${SIDE_LABEL[s]}: ${queryInfo(s).runs.length} run${queryInfo(s).runs.length === 1 ? '' : 's'}`).join(' · ');
  $('runs-caption').textContent = `${n} · dots: traced latency (click to select) · ticks: timings.txt`;

  // Sections (root composition and adaptive rounds)
  const shown = sidesShown();
  const secRows = [];
  shown.forEach(s => {
    const secs = S[s].data.summary.sections;
    secs.forEach(sec => secRows.push(`<tr><td>${chip(s)}</td><td><span class="sec-badge">${esc(sec.kind === 'root' ? S.query : sec.label)}</span></td>` +
      `<td class="num">${sec.start != null ? fmtMs(sec.start) : '–'}</td><td class="num">${sec.start != null && sec.end != null ? fmtMs(sec.end - sec.start) : '–'}</td>` +
      `<td class="num">${sec.planner != null ? fmtMs(sec.planner) : '<span class="muted">–</span>'}</td><td class="num">${sec.steps}</td></tr>`));
  });
  secEl.innerHTML = secRows.length ? `<div class="card-head" style="margin:12px 0 0"><h2>Sections</h2><span class="caption">root composition and the plans returned by planners</span></div>` +
    `<table class="data"><tr><th></th><th>Section</th><th class="num">start</th><th class="num">duration</th><th class="num">planner</th><th class="num">steps</th></tr>${secRows.join('')}</table>` : '';
}

// Timelines
const timelines = new TimelineGroup([], { onSelect: (side, key) => select(side.toLowerCase(), key) });
timelines.onRowH = v => { $('rowh').value = v; $('rowh-val').textContent = v; };

function renderTimelines(keepZoom) {
  const host = $('timelines');
  timelines.bars = S.bars;
  timelines.clear();
  host.replaceChildren();
  const shown = sidesShown();
  shown.forEach(s => {
    const body = h('div');
    const title = h('div', { class: 'tl-title', html: `${chip(s)} <span class="mono">${esc(traceName(S[s].id))}</span>` +
      `<span class="muted">run ${S[s].run + 1} · ${fmtMs(S[s].data.summary.kpi.latency)}</span>` });
    host.append(h('div', { class: 'tl-block' }, title, body));
    const t = timelines.add(body, s.toUpperCase(), s.toUpperCase());
    t.stepInfo = key => stepOf(s, key);
    t.setData(S[s].data.layout);
  });
  requestAnimationFrame(() => timelines.refit(keepZoom));
  renderPhaseLegend();
  renderNodeLegend();
}

function renderPhaseLegend() {
  const el = $('phase-legend');
  el.replaceChildren(...S.bars.map((bar, i) => {
    const item = h('span', { class: 'legend-item' + (timelines.phaseFilter === i ? ' active' : '') },
      h('span', { class: 'legend-sw', style: `background:${bar.face};border-color:${bar.edge}` }), bar.label);
    item.addEventListener('click', () => setPhaseFilter(i));
    return item;
  }));
}

function renderNodeLegend() {
  const el = $('node-legend');
  const ids = [...new Set(sidesShown().flatMap(s => (S[s].data.layout?.invocations || []).map(i => i.node_id)))]
    .filter(x => x != null).sort((x, y) => x - y);
  if (ids.length < 2) { el.replaceChildren(); timelines.nodeFilter = null; return; }
  el.replaceChildren(h('span', { class: 'caption' }, 'Nodes:'), ...ids.map(id => {
    const item = h('span', { class: 'legend-item' + (timelines.nodeFilter === id ? ' active' : '') }, `node ${id}`);
    item.addEventListener('click', () => {
      timelines.nodeFilter = timelines.nodeFilter === id ? null : id;
      renderNodeLegend();
      timelines.draw();
    });
    return item;
  }));
}

// Dataflow graphs
let graphs = [];
function renderDataflows() {
  const host = $('dataflows');
  host.replaceChildren();
  graphs = [];
  sidesShown().forEach(s => {
    const flow = S[s].data.dataflow;
    const body = h('div');
    const notes = h('div', { class: 'df-notes' }, (flow.warnings || []).length ? '⚠ ' + flow.warnings.join(' · ') : '');
    const title = h('div', { class: 'tl-title', html: `${chip(s)} <span class="mono">${esc(traceName(S[s].id))}</span>` +
      `<span class="muted">${flow.composition ? `composition ${esc(flow.composition)}` : 'no composition (.ddsl) found: applications without edges'}</span>` });
    host.append(h('div', { class: 'df-block' }, title, notes, body));
    const g = new DataflowGraph(body, s.toUpperCase(), S.df, (side, appIdx) => {
      const sd = side.toLowerCase();
      const st = appIdx == null ? null : S[sd].data.summary.steps.find(x => x.section === 0 && x.group === appIdx);
      select(sd, st ? st.key : null);
    }, (side, key) => select(side.toLowerCase(), key));
    graphs.push(g);
    requestAnimationFrame(() => g.setData(flow));
  });
  $('df-legend').innerHTML = dataflowLegend();
}

// The query's SQL: once when A and B have the same text, else one block each
function renderSql() {
  const panel = $('sql-panel');
  $('df-split').classList.toggle('with-sql', S.showSql);
  panel.hidden = !S.showSql;
  if (!S.showSql) return;
  const sides = sidesShown().filter(s => S.sql[s]);
  const entries = [];
  sides.forEach(s => {
    const res = S.sql[s];
    const same = entries.find(e => e.res.sql != null && e.res.sql === res.sql);
    if (same) same.sides.push(s);
    else entries.push({ sides: [s], res });
  });
  entries.forEach(e => {
    e.chips = sides.length > 1 ? e.sides.map(chip).join('') : '';
    if (entries.length > 1 && e.res.sql != null) e.note = 'differs from the other trace';
  });
  renderSqlPanel(panel, entries, {
    wrap: S.sqlWrap,
    onWrap: on => { S.sqlWrap = on; localStorage.setItem('tracevis-sql-wrap', on ? 'on' : 'off'); renderSql(); },
  });
}

/** The divider between the SQL panel and the graphs: drag (or arrow keys) to resize, double-click to reset. */
function bindSqlResizer() {
  const split = $('df-split'), bar = $('sql-resizer');
  const apply = px => {
    if (px == null) split.style.removeProperty('--sql-w');
    else split.style.setProperty('--sql-w', `${Math.round(px)}px`);
  };
  const clamp = px => Math.min(Math.max(px, 220), split.getBoundingClientRect().width * 0.7);
  const refit = () => requestAnimationFrame(() => graphs.forEach(g => g.fit()));
  const saved = Number(localStorage.getItem('tracevis-sql-w'));
  if (saved > 0) apply(saved);
  const save = () => {
    const w = parseFloat(split.style.getPropertyValue('--sql-w'));
    if (w > 0) localStorage.setItem('tracevis-sql-w', String(w)); else localStorage.removeItem('tracevis-sql-w');
  };
  bar.addEventListener('pointerdown', ev => {
    ev.preventDefault();
    bar.setPointerCapture(ev.pointerId);
    bar.classList.add('dragging');
    const left = split.getBoundingClientRect().left;
    const move = e => apply(clamp(e.clientX - left));
    const up = () => {
      bar.classList.remove('dragging');
      bar.removeEventListener('pointermove', move);
      bar.removeEventListener('pointerup', up);
      save();
      refit();
    };
    bar.addEventListener('pointermove', move);
    bar.addEventListener('pointerup', up);
  });
  bar.addEventListener('dblclick', () => { apply(null); save(); refit(); });
  bar.addEventListener('keydown', ev => {
    if (ev.key !== 'ArrowLeft' && ev.key !== 'ArrowRight') return;
    ev.preventDefault();
    apply(clamp($('sql-panel').getBoundingClientRect().width + (ev.key === 'ArrowLeft' ? -40 : 40)));
    save();
    refit();
  });
}

// ── Controls ─────────────────────────────────────────────────────────────────

function seg(id, onChange) {
  const box = $(id);
  box.addEventListener('click', ev => {
    const b = ev.target.closest('button');
    if (!b) return;
    box.querySelectorAll('button').forEach(x => x.classList.toggle('active', x === b));
    onChange(b.dataset.v);
  });
}

function bindControls() {
  $('trace-a').addEventListener('change', e => setTrace('a', e.target.value).catch(() => {}));
  $('trace-b').addEventListener('change', e => setTrace('b', e.target.value).catch(() => {}));
  $('run-a').addEventListener('change', e => setRun('a', Number(e.target.value)).catch(() => {}));
  $('run-b').addEventListener('change', e => setRun('b', Number(e.target.value)).catch(() => {}));
  $('query').addEventListener('change', e => setQuery(e.target.value).catch(() => {}));
  const step = d => {
    const names = allQueries(), i = names.indexOf(S.query);
    if (names.length) setQuery(names[(i + d + names.length) % names.length]).catch(() => {});
  };
  $('q-prev').addEventListener('click', () => step(-1));
  $('q-next').addEventListener('click', () => step(1));
  $('counterpart').addEventListener('click', () => { const cp = counterpartOf(S.a.id); if (cp) setTrace('b', cp).catch(() => {}); });
  $('swap').addEventListener('click', () => {
    [S.a, S.b] = [S.b, S.a];
    if (S.sel) S.sel = { ...S.sel, side: S.sel.side === 'a' ? 'b' : 'a' };
    refresh({ keepZoom: true }).catch(() => {});
  });
  $('rescan').addEventListener('click', async () => {
    const res = await withLoading('Searching for traces…', () => api('/api/traces?rescan=1'));
    S.traces = res.traces;
    renderPickers();
    status(`Found ${res.traces.length} trace(s)`);
  });
  $('theme').addEventListener('click', () => {
    const dark = document.documentElement.dataset.theme !== 'dark';
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    localStorage.setItem('tracevis-theme', dark ? 'dark' : 'light');
    timelines.draw();
  });
  seg('phase-mode', v => { S.phaseMode = v; renderPhases(); });
  $('rowh').addEventListener('input', e => timelines.setRowH(Number(e.target.value)));
  $('fit-rows').addEventListener('click', () => timelines.fitRows());
  $('reset-view').addEventListener('click', () => { timelines.refit(false); });
  seg('df-metric', v => { S.df.metric = v; graphs.forEach(g => g.render()); });
  seg('df-scale', v => { S.df.scale = v; graphs.forEach(g => g.render()); });
  $('df-inputs').addEventListener('change', e => { S.df.showInputs = e.target.checked; graphs.forEach(g => { g.render(); g.fit(); }); });
  $('df-plans').addEventListener('change', e => { S.df.expandPlans = e.target.checked; syncPlanMode(); graphs.forEach(g => { g.render(); g.fit(); }); });
  const syncPlanMode = () => {
    $('df-plan-mode').querySelectorAll('button').forEach(b => {
      const on = (b.dataset.v === 'flat') === S.df.flatPlans;
      b.classList.toggle('active', on);
      b.setAttribute('aria-pressed', String(on));
      b.disabled = !S.df.expandPlans;
    });
  };
  syncPlanMode();
  $('df-plan-mode').addEventListener('click', e => {
    const v = e.target.closest('button')?.dataset.v;
    if (!v || (v === 'flat') === S.df.flatPlans) return;
    S.df.flatPlans = v === 'flat';
    localStorage.setItem('tracevis-plans', v);
    syncPlanMode();
    graphs.forEach(g => { g.render(); g.fit(); });
  });
  $('df-labels').addEventListener('change', e => { S.df.labels = e.target.checked; graphs.forEach(g => g.render()); });
  $('df-fit').addEventListener('click', () => graphs.forEach(g => g.fit()));
  $('df-sql').checked = S.showSql;
  bindSqlResizer();
  $('df-sql').addEventListener('change', e => {
    S.showSql = e.target.checked;
    localStorage.setItem('tracevis-sql', S.showSql ? 'on' : 'off');
    renderSql();
    requestAnimationFrame(() => graphs.forEach(g => g.fit()));  // the graphs got wider or narrower
  });
  let ovResize = null;
  window.addEventListener('resize', () => {
    clearTimeout(ovResize);
    ovResize = setTimeout(() => document.querySelectorAll('.ov-chart').forEach(b => b._redraw?.()), 120);
  });
  document.addEventListener('keydown', e => {
    if (e.target.matches('input, select, textarea')) return;
    if (e.key === 'Escape') { unpinTooltip(); S.sel = null; applySelection(); writeHash(); }
    else if (e.key === '[') step(-1);
    else if (e.key === ']') step(1);
    else if ((e.key === 'r' || e.key === 'R') && !e.metaKey && !e.ctrlKey) timelines.refit(false);
  });
}

// ── Start ────────────────────────────────────────────────────────────────────

async function init() {
  const theme = localStorage.getItem('tracevis-theme') ||
    (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  document.documentElement.dataset.theme = theme;
  bindControls();
  const res = await withLoading('Searching for traces…', () => api('/api/traces'));
  S.traces = res.traces;
  S.bars = res.bars;
  if (!S.traces.length) {
    status(`No trace files (*.plmt, *.plmt.gz, *.plmt.xz) found below ${esc(res.roots.join(', '))}`, 'error');
    return;
  }
  const hs = readHash();
  const a = traceFile(hs.a) ? hs.a : S.traces[0].id;
  const b = traceFile(hs.b) ? hs.b : null;
  await Promise.all([loadInfo(a), b ? loadInfo(b) : null]);
  S.a.id = a;
  S.b.id = b;
  const names = allQueries();
  S.query = names.includes(hs.q) ? hs.q : names[0] || null;
  S.a.run = hs.ra != null && queryInfo('a')?.runs.length > Number(hs.ra) ? Number(hs.ra) : defaultRun(queryInfo('a'));
  S.b.run = hs.rb != null && queryInfo('b')?.runs.length > Number(hs.rb) ? Number(hs.rb) : defaultRun(queryInfo('b'));
  await refresh();
  if (hs.step) {
    const [side, key] = hs.step.split(/:(.*)/s);
    if (SIDES.includes(side)) select(side, key);
  }
}

init().catch(e => { console.error(e); status(`⚠ ${esc(e.message)}`, 'error'); });
