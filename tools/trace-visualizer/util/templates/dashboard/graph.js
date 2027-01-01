// Dataflow graph of one run: the function applications of the query's root composition and the
// data flowing between them (from dataflow.py). Layout ported from dataflow.js.

import { esc, fmtBytes, fmtMs, fmtNum, fmtStat, fmtRange, showTooltip, hideTooltip, moveTooltip, pinTooltip, unpinTooltip } from './util.js';
import { drawOps, opsWidth, noteKind, noteHtml, OP_ROW_H } from './ops.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

// Color follows the function across both graphs
const fnColors = new Map();
export function fnColor(fn) {
  if (!fnColors.has(fn)) fnColors.set(fn, `var(--series-${fnColors.size % 8 + 1})`);
  return fnColors.get(fn);
}
const distColor = d => ({ all: 'var(--dist-all)', each: 'var(--dist-each)', keyed: 'var(--dist-keyed)' }[d] || 'var(--dist-none)');

export function dataflowLegend() {
  const items = [['all', 'all'], ['each', 'each'], ['keyed', 'keyed'], [null, 'other / output']]
    .map(([d, label]) => `<span class="legend-item"><span class="legend-line" style="border-color:${distColor(d)}"></span>${label}</span>`);
  items.push('<span class="legend-item"><span class="legend-line dashed"></span>no data recorded</span>');
  return items.join('');
}

const measureCtx = document.createElement('canvas').getContext('2d');
function textWidth(s, size = 12, weight = 400) {
  measureCtx.font = `${weight} ${size}px ui-monospace, SF Mono, Menlo, monospace`;
  return measureCtx.measureText(s).width;
}

function keyOf(ref) { return (ref.kind === 'app' ? 'a' : ref.kind === 'in' ? 'i' : 'o') + ref.ref; }

function appSub(a) {
  const parts = [];
  if (a.outs.length) parts.push(a.outs.join(', '));
  if (a.inv) parts.push(`×${fmtNum(Math.round(a.inv.mean * 10) / 10)}`);
  if (a.lat) parts.push(fmtMs(a.lat.wall.mean));
  return parts.join(' · ');
}

// ── Plans of metafunction applications ───────────────────────────────────────
// The plan a planner returned, drawn inside the metafunction application's node, nested as it
// executes: a round holds its function applications and the metafunction applications it makes
// itself, each of which holds the round its planner returned, and so on. If the trace has the
// plans' compositions (format v3), a round also shows its input sets and the data flow between
// them, its applications and the nested planner; otherwise its applications are listed without edges.

const PL = { pad: 10, head: 44, gap: 14, colGap: 76, rpad: 8, rhead: 34, sgap: 6, mhead: 32, mpad: 8, pillH: 18 };

function inputName(params, fn, k) {
  const p = params && params[fn];
  return p && k < p.length ? p[k] : `d${k}`;
}

/** A function application node: the trace's step (if it ran) and, with a plan, the statement. */
/** Height of a node's note block: the "what" line and the operator chips (0 without a note). */
function noteBlockH(note) {
  if (!note) return 0;
  return (noteKind(note) ? 14 : 0) + (note.ops.length ? OP_ROW_H + 5 : 0);
}

function noteBlockW(note) {
  return note ? Math.max(textWidth(noteKind(note), 10.5, 600), opsWidth(note)) : 0;
}

function stageNode(st, stmt, g, params) {
  const fn = st ? st.fn : stmt.func;
  const fnParams = stmt?.params || (params && params[fn]) || null;
  const lines = st ? st.inputs.map((d, k) => `${fnParams && k < fnParams.length ? fnParams[k] : `d${k}`} ${fmtNum(d.items)} · ${fmtBytes(d.size)}`) : [];
  const sub = st ? `×${st.n}${st.wall != null ? ' · ' + fmtMs(st.wall) : ''}` : 'not run · 0 invocations';
  const outs = stmt ? Object.values(stmt.outputs).join(', ') : '';
  const note = stmt?.note || st?.note || null;
  const w = Math.max(textWidth(fn, 12, 600) + textWidth(` #${g}`, 10.5), textWidth(sub, 10.5), textWidth(outs, 10),
                     noteBlockW(note), ...lines.map(l => textWidth(l, 10)));
  const ports = stmt ? stmt.args.map(a => a.param) : [];
  const h = Math.max(40 + noteBlockH(note) + 13 * lines.length + (outs ? 13 : 0), 12 + 15 * ports.length);
  return { st, stmt, g, fn, fnParams, lines, sub, outs, ports, note, w: Math.max(150, Math.ceil(w) + 22), h };
}

function portY(node, param) {
  const i = node.ports.indexOf(param);
  return node.y + node.h * (i + 1) / (node.ports.length + 1);
}

/** Sizes the tree of rounds below a metafunction application (all sizes relative to the box's origin). */
function planLayout(a, params) {
  const byPlanner = new Map(a.plans.map(r => [r.plannedBy, r]));

  const metaSize = (x, r, stmt) => {
    const titleW = textWidth(`${x.fn} → ${x.plan || '?'}`, 12, 600) + 16;
    const round = r ? roundSize(r) : null;
    if (round) { round.x = PL.mpad; round.y = PL.mhead; }
    return { x0: x, stmt, round, ports: stmt ? stmt.passed : [], w: Math.max(titleW, round ? round.w + 2 * PL.mpad : 0),
             h: PL.mhead + (round ? round.h + PL.mpad : 0) };
  };

  const roundSize = r => {
    const headW = Math.max(textWidth(r.label, 12, 600) + textWidth(` depth ${r.depth}`, 10.5) + 12, r.planNote ? 300 : 160);
    const stepOfGroup = new Map(r.steps.map(st => [st.group, st]));
    const nextOfGroup = new Map(r.next.map(x => [Number(x.key.split(':')[1]), x]));
    const R = { r, pills: [], stages: [], nested: [], edges: [] };

    if (!r.plan) {  // no composition: the applications in a column, the nested planners to the right
      R.stages = r.steps.map(st => stageNode(st, null, st.group, params));
      let y = PL.rhead;
      const colW = Math.ceil(Math.max(150, headW, ...R.stages.map(n => n.w)));
      R.stages.forEach(n => { n.x = PL.rpad; n.y = y; n.w = colW; y += n.h + PL.sgap; });
      R.nested = r.next.map(x => metaSize(x, byPlanner.get(x.key), null));
      let ny = PL.rhead;
      R.nested.forEach(m => { m.x = PL.rpad + colW + PL.gap; m.y = ny; ny += m.h + PL.gap; });
      R.w = PL.rpad * 2 + colW + (R.nested.length ? PL.gap + Math.max(...R.nested.map(m => m.w)) : 0);
      R.h = PL.rhead + Math.max(y - PL.sgap - PL.rhead, ny - PL.gap - PL.rhead, 0) + PL.rpad;
      return R;
    }

    // With the plan: input sets | applications in dependency columns | nested metafunction applications
    const plan = r.plan, nData = r.passed ? r.passed.length : plan.inputs.length;
    const producer = new Map();  // set -> node it comes from
    const used = new Set();
    plan.statements.forEach(stmt => stmt.meta || stmt.args.forEach(a => a.sources.forEach(x => used.add(x))));
    plan.statements.forEach(stmt => stmt.passed.forEach(x => used.add(x)));
    plan.inputs.forEach((name, i) => {
      if (!used.has(name)) return;  // e.g. the planner config, only read by the nested planner
      const pill = { kind: 'pill', name, planner: i >= nData, idx: i, w: Math.ceil(textWidth(name, 10)) + 16, h: PL.pillH };
      R.pills.push(pill);
      producer.set(name, pill);
    });
    const layerOf = new Map();
    plan.statements.forEach((stmt, g) => {
      if (stmt.meta) return;
      const n = stageNode(stepOfGroup.get(g) || null, stmt, g, params);
      n.layer = 1 + Math.max(0, ...stmt.args.flatMap(a => a.sources.map(x => producer.get(x)?.layer || 0)));
      R.stages.push(n);
      Object.values(stmt.outputs).forEach(x => producer.set(x, n));
      layerOf.set(g, n.layer);
    });
    const nLayers = Math.max(0, ...R.stages.map(n => n.layer));
    plan.statements.forEach((stmt, g) => {
      if (!stmt.meta) return;
      const x = nextOfGroup.get(g) || { key: `${r.inv}:${g}`, fn: stmt.func, plan: null, time: null };
      R.nested.push(metaSize(x, byPlanner.get(x.key), stmt));
    });

    // Columns
    const cols = [R.pills, ...Array.from({ length: nLayers }, (_, l) => R.stages.filter(n => n.layer === l + 1)), R.nested];
    let x = PL.rpad, maxH = 0;
    cols.forEach((col, ci) => {
      if (!col.length) return;
      const w = Math.max(...col.map(n => n.w));
      let y = PL.rhead;
      col.forEach(n => {
        n.x = x;
        n.y = y;
        if (ci > 0 && ci < cols.length - 1) n.w = w;  // applications of a column share their width
        y += n.h + (ci === 0 ? 4 : PL.sgap);
      });
      maxH = Math.max(maxH, y - PL.rhead);
      x += w + PL.colGap;
    });
    R.w = Math.max(headW + 2 * PL.rpad, x - PL.colGap + PL.rpad);
    R.h = PL.rhead + maxH + PL.rpad;

    // Edges: into every bound input of an application, and into the nested planners (passed sets)
    const out = n => [n.x + n.w, n.y + n.h / 2];
    R.stages.forEach(n => n.stmt.args.forEach(a => {
      const k = n.fnParams ? n.fnParams.indexOf(a.param) : -1;
      const d = n.st && k >= 0 ? n.st.inputs[k] : null;
      a.sources.forEach(src => {
        const p = producer.get(src);
        if (!p) return;
        R.edges.push({ from: out(p), to: [n.x, portY(n, a.param)], set: src, param: a.param, dist: a.dist,
                       size: d ? d.size : null, items: d ? d.items : null, invSize: d?.invSize, invItems: d?.invItems,
                       src: p, dst: n, shared: a.sources.length });
      });
    }));
    R.nested.forEach(m => m.ports.forEach((src, i) => {
      const p = producer.get(src);
      if (!p) return;
      const y = m.y + 3 + (PL.mhead - 6) * (i + 1) / (m.ports.length + 1);
      R.edges.push({ from: out(p), to: [m.x + 4, y], set: src, param: null, dist: null, size: null, src: p, dst: m, intoPlanner: true });
    }));
    return R;
  };

  const roots = a.plans.filter(r => r.depth === 1).map(roundSize);
  let y = PL.head;
  roots.forEach(R => { R.x = PL.pad; R.y = y; y += R.h + PL.gap; });
  const titleW = textWidth(`${a.fn} #${a.idx}`, 12, 600) + 40;
  return { roots, w: Math.max(titleW, PL.pad * 2 + Math.max(0, ...roots.map(R => R.w))), h: y - PL.gap + PL.pad };
}

function buildGraph(q, settings) {
  const nodes = [], byKey = new Map(), edges = [];
  const add = n => { n.inEdges = []; n.outEdges = []; nodes.push(n); byKey.set(n.key, n); return n; };
  const addEdge = (s, t, e) => {
    const ed = { e, s, t };
    edges.push(ed);
    s.outEdges.push(ed);
    t.inEdges.push(ed);
    return ed;
  };
  // Flat view: metafunction applications whose every round has its recorded plan are dissolved into
  // their rounds' applications (the others are drawn nested, as without it)
  const flat = new Set(settings.expandPlans && settings.flatPlans
    ? q.apps.filter(a => a.plans?.length && a.plans.every(r => r.plan)).map(a => a.idx) : []);
  q.apps.forEach(a => { if (!flat.has(a.idx)) add({ key: 'a' + a.idx, kind: 'app', app: a, order: a.idx * 10 }); });
  if (settings.showInputs) q.inputs.forEach(c => add({ key: 'i' + c.name, kind: 'in', input: c }));
  q.outputs.forEach(o => add({ key: 'o' + o.name, kind: 'out', output: o }));
  const isFlat = ref => ref.kind === 'app' && flat.has(ref.ref);
  q.edges.forEach(e => {
    if (isFlat(e.from) || isFlat(e.to)) return;
    const s = byKey.get(keyOf(e.from)), t = byKey.get(keyOf(e.to));
    if (s && t) addEdge(s, t, e);
  });
  const { bands, groups } = flat.size ? flattenPlans(q, flat, byKey, add, addEdge, settings.showInputs) : { bands: [], groups: [] };

  const used = nodes.filter(n => n.kind === 'app' || n.kind === 'stage' || n.kind === 'pill' || n.inEdges.length || n.outEdges.length);
  used.forEach(n => {
    if (n.kind === 'app') {
      const a = n.app;
      const w = Math.max(textWidth(a.fn, 12, 600) + textWidth(` #${a.idx}`, 10.5), textWidth(appSub(a), 10.5), noteBlockW(a.note));
      n.w = Math.max(130, Math.ceil(w) + 22);
      const ports = new Set(n.inEdges.map(ed => ed.e.param)).size;
      n.h = Math.max(46 + (a.note ? noteBlockH(a.note) + 4 : 0), ports * 17 + 12);
      if (settings.expandPlans && a.plans && a.plans.length) {
        n.plans = planLayout(a, q.params);
        n.portH = Math.max(n.h, PL.head);  // edges attach to the header part
        n.w = Math.max(n.w, n.plans.w);
        n.h = Math.max(n.h, n.plans.h);
      }
    } else if (n.kind === 'stage') {
      n.w = n.S.w;
      n.h = Math.max(n.S.h, new Set(n.inEdges.map(ed => ed.e.param)).size * 17 + 12);
      n.S.h = n.h;
    } else if (n.kind === 'pill') {
      n.w = Math.ceil(textWidth(n.name, 10)) + 16;
      n.h = PL.pillH;
    } else {
      const label = n.kind === 'in' ? n.input.name : n.output.name;
      n.w = Math.ceil(textWidth(label, 10.5)) + 18;
      n.h = 20;
    }
  });
  let bounds = { w: 100, h: 100 };
  if (used.length && bands.length) {
    flatLayers(used, bands, groups);
    bounds = layout(used, edges, true, Math.max(...bands.map(b => b.last + 1)), groups);
    placeBands(bands, groups, bounds);
  } else if (used.length) {
    bounds = layout(used, edges);
  }
  return { nodes: used, edges, q, bounds, bands, groups };
}

// ── Flat view of the plans ───────────────────────────────────────────────────
// The rounds' applications join the graph of the root composition, and every edge runs from the
// application that produced a set to the one reading it, however many planner calls the set was passed
// through: a round's first inputs are, in order, the sets its planner call passed in, and the outputs of a
// planner call are, in order, the outputs of the round its planner returned. Rounds are drawn as bands,
// in the order they ran; the sets a planner created for its round (e.g. a stage template) are pills in it,
// shown with the composition inputs.

function flattenPlans(q, flat, byKey, add, addEdge, showInputs) {
  const bands = [], groups = [];
  const rootName = q.composition || q.name;
  const rootRes = new Map();  // root set -> {node producing it, path of names it had on the way}
  q.edges.forEach(e => {
    if (e.from.kind === 'app' && flat.has(e.from.ref)) return;
    const n = byKey.get(keyOf(e.from));
    if (n && e.set && !rootRes.has(e.set)) rootRes.set(e.set, { node: n, path: [] });
  });

  // Dissolved applications reading what another one produced come after it
  const metas = q.apps.filter(a => flat.has(a.idx)), deps = new Map(metas.map(a => [a.idx, new Set()]));
  q.edges.forEach(e => {
    if (e.from.kind === 'app' && e.to.kind === 'app' && flat.has(e.from.ref) && flat.has(e.to.ref) && e.from.ref !== e.to.ref)
      deps.get(e.to.ref).add(e.from.ref);
  });
  const order = [], done = new Set();
  while (order.length < metas.length) {
    const next = metas.find(a => !done.has(a.idx) && [...deps.get(a.idx)].every(d => done.has(d)))
      || metas.find(a => !done.has(a.idx));  // a cycle: take the next one as it comes
    order.push(next);
    done.add(next.idx);
  }

  order.forEach(a => {
    const byPlanner = new Map(a.plans.map(r => [r.plannedBy, r]));
    // One group per dissolved application, one lane per branch of its planner calls: a round continues its
    // parent's lane, a round's further planner calls (another subtree, planned on its own) open lanes of their own
    const group = { meta: a, bands: [], lanes: [] };
    groups.push(group);
    const newLane = () => { const ln = { group, idx: group.lanes.length, bands: [] }; group.lanes.push(ln); return ln; };
    // Sets fed into the metafunction application by the root composition, by the param they are passed as
    const rootIn = new Map(q.edges.filter(e => e.to.kind === 'app' && e.to.ref === a.idx).map(e => [e.param, e]));

    const round = (r, resolveIn, parent, lane) => {
      const band = { r, meta: a, group, parent, lane, kids: 0, idx: bands.length, nodes: [], depth: r.depth };
      bands.push(band);
      group.bands.push(band);
      lane.bands.push(band);
      const plan = r.plan, nData = r.passed ? r.passed.length : 0;
      const stepOfGroup = new Map(r.steps.map(st => [st.group, st]));
      const scope = new Map();  // set name in this round -> {node, path}
      const lookup = name => {
        if (scope.has(name)) return scope.get(name);
        const i = plan.inputs.indexOf(name);
        let res = i >= 0 ? resolveIn(i, name) : null;
        if (!res && showInputs) {
          const node = add({ key: `p${r.inv}:${name}`, kind: 'pill', name, round: r, band, lane, idx: i, planner: i < 0 || i >= nData,
                             order: band.idx * 1000 - 1 });
          band.nodes.push(node);
          res = { node, path: [] };
        }
        scope.set(name, res);
        return res;
      };
      band.lookup = lookup;
      plan.statements.forEach((stmt, g) => {
        if (!stmt.meta) {
          const st = stepOfGroup.get(g) || null;
          const S = stageNode(st, stmt, g, q.params);
          const node = add({ key: `s${r.inv}:${g}`, kind: 'stage', S, round: r, band, lane, order: band.idx * 1000 + g });
          band.nodes.push(node);
          stmt.args.forEach(arg => {
            const k = S.fnParams ? S.fnParams.indexOf(arg.param) : -1;
            const d = st && k >= 0 ? st.inputs[k] : null;
            arg.sources.forEach(src => {
              const res = lookup(src);
              if (!res) return;
              addEdge(res.node, node, {
                set: src, param: arg.param, dist: arg.dist, traced: !!d, shared: arg.sources.length,
                size: d ? { mean: d.size, n: 1 } : null, items: d ? { mean: d.items, n: 1 } : null,
                invSize: d?.invSize, invItems: d?.invItems, via: res.path,
              });
            });
          });
          Object.values(stmt.outputs).forEach(x => scope.set(x, { node, path: [{ set: x, where: r.label }] }));
          return;
        }
        const child = byPlanner.get(`${r.inv}:${g}`);
        if (!child) return;
        const cb = round(child, (i, name) => {
          const src = stmt.passed[i];
          if (src == null) return null;
          const res = lookup(src);
          return res && { node: res.node, path: [...res.path, { set: name, where: child.label }] };
        }, band, band.kids++ ? newLane() : lane);
        Object.values(stmt.outputs).forEach((x, k) => {
          const o = child.plan.outputs[k];
          if (o == null) return;
          const res = cb.lookup(o);
          if (res) scope.set(x, { node: res.node, path: [...res.path, { set: x, where: r.label }] });
        });
      });
      return band;
    };

    a.plans.filter(r => r.depth === 1).forEach(r => {
      const b = round(r, (i, name) => {
        const set = r.passed ? r.passed[i] : name;
        const e = rootIn.get(set), rs = e ? e.set : set;
        const pr = rootRes.get(rs);
        if (!pr) return null;
        const path = pr.path.length ? pr.path : [{ set: rs, where: rootName }];
        return { node: pr.node, path: [...path, { set: name, where: r.label }] };
      }, null, newLane());
      // The application's outputs in the root composition come from the plan's outputs: edges to the nodes
      // reading them, and, for applications dissolved later, where to find them
      a.outs.forEach((set, k) => {
        const o = r.plan.outputs[k], res = o != null ? b.lookup(o) : null;
        if (res && !rootRes.has(set)) rootRes.set(set, { node: res.node, path: [...res.path, { set, where: rootName }] });
      });
      q.edges.filter(e => e.from.kind === 'app' && e.from.ref === a.idx).forEach(e => {
        const k = a.outs.indexOf(e.set), o = k >= 0 ? r.plan.outputs[k] : null;
        const t = byKey.get(keyOf(e.to));
        if (o == null || !t) return;
        const res = b.lookup(o);
        if (!res) return;
        addEdge(res.node, t, { ...e, via: [...res.path, { set: e.set, where: rootName }] });
      });
    });
    group.bands.forEach(b => { b.metaBands = group.bands; });
  });
  return { bands, groups };
}

/** Layers of the flat view: longest path, with a round right of the round whose planner call made it (only
 *  that one: with per-subtree barriers, rounds of other subtrees overlap), and a dissolved application's
 *  first round right of everything feeding the application from outside. */
function flatLayers(nodes, bands, groups) {
  const status = new Map(), topo = [];
  const visit = n => {
    status.set(n, 1);
    for (const ed of n.outEdges) {
      if (status.get(ed.t) === 1) ed.back = true;
      else if (!status.get(ed.t)) visit(ed.t);
    }
    status.set(n, 2);
    topo.push(n);
  };
  nodes.forEach(n => { if (!status.get(n)) visit(n); });
  topo.reverse();
  const hasIn = nodes.some(n => n.kind === 'in');
  nodes.forEach(n => { n.layer = 0; });
  bands.forEach(b => { b.first = b.last = 0; });
  for (let pass = 0; pass < bands.length + 3; pass++) {
    groups.forEach(g => {
      let m = hasIn ? 0 : -1;
      g.bands.forEach(b => b.nodes.forEach(n => n.inEdges.forEach(ed => {
        if (!ed.back && ed.s.kind !== 'in' && ed.s.lane?.group !== g) m = Math.max(m, ed.s.layer);
      })));
      g.start = m + 1;
    });
    bands.forEach(b => { b.start = b.parent ? b.parent.last + 1 : b.group.start; });
    topo.forEach(n => {
      if (n.kind === 'in') return;
      let l = hasIn ? 1 : 0;
      n.inEdges.forEach(ed => { if (!ed.back && ed.s.kind !== 'in') l = Math.max(l, ed.s.layer + 1); });
      if (n.band) l = Math.max(l, n.band.start);
      n.layer = l;
    });
    bands.forEach(b => { b.first = b.start; b.last = Math.max(b.start, ...b.nodes.map(n => n.layer)); });
  }
  // Pills sit right before their first reader, inputs one column left of theirs
  nodes.forEach(n => {
    if (n.kind === 'pill' && n.outEdges.length) n.layer = Math.max(n.band.first, Math.min(...n.outEdges.map(ed => ed.t.layer)) - 1);
  });
  nodes.forEach(n => {
    if (n.kind === 'in') {
      n.layer = Math.max(0, Math.min(...n.outEdges.map(ed => ed.t.layer)) - 1);
      n.order = Math.min(...n.outEdges.map(ed => ed.t.order)) - 5;
    } else if (n.kind === 'out') {
      n.order = Math.max(...n.inEdges.map(ed => ed.s.order)) + 5;
    }
  });
  groups.forEach(g => {
    g.l0 = Math.min(...g.bands.map(b => b.first));
    g.l1 = Math.max(...g.bands.map(b => b.last));
  });
}

// Vertical anatomy of the flat view: a group (dissolved application) has its title, then its lanes; a lane
// has the titles of its rounds, then their nodes
const META_HEAD = 26, BAND_TITLE = 28, LANE_PAD = 12, LANE_GAP = 14, GROUP_PAD = 10, GROUP_GAP = 40, CLEAR = 14;

/** The bands' extent, from the columns of the layout and the lanes' places (after it). */
function placeBands(bands, groups, bounds) {
  const pad = GAP_X / 2 - 8;
  bands.forEach(b => {
    b.x = bounds.colX[b.first] - pad;
    b.w = bounds.colX[b.last] + bounds.colW[b.last] + pad - b.x;
    b.y = b.lane.top;
    b.h = b.lane.h;
  });
  groups.forEach(g => {
    const b = g.bands[0];
    const x0 = Math.min(...g.bands.map(m => m.x)), x1 = Math.max(...g.bands.map(m => m.x + m.w));
    b.outer = { x: x0 - 6, w: x1 - x0 + 12, y: g.y, h: g.h };
  });
}

const GAP_X = 110;
const NODE_SEP = 16;
const DUMMY_SEP = 8;
const MARGIN = 40;

function layout(nodes, edges, fixedLayers = false, minLayers = 0, groups = null) {
  if (!fixedLayers) assignLayers(nodes);
  return place(nodes, edges, minLayers, groups);
}

/** Longest-path layers of the root composition's graph (cycles broken at DFS back edges). */
function assignLayers(nodes) {
  const apps = nodes.filter(n => n.kind === 'app');

  // Break cycles (DFS back edges), then longest-path layering of the applications
  const status = new Map(), topo = [];
  const visit = n => {
    status.set(n, 1);
    for (const ed of n.outEdges) {
      if (ed.t.kind !== 'app') continue;
      if (status.get(ed.t) === 1) ed.back = true;
      else if (!status.get(ed.t)) visit(ed.t);
    }
    status.set(n, 2);
    topo.push(n);
  };
  apps.forEach(n => { if (!status.get(n)) visit(n); });
  topo.reverse();
  const base = nodes.some(n => n.kind === 'in') ? 1 : 0;
  topo.forEach(n => {
    n.layer = base;
    n.inEdges.forEach(ed => { if (ed.s.kind === 'app' && !ed.back) n.layer = Math.max(n.layer, ed.s.layer + 1); });
  });
  nodes.forEach(n => {
    if (n.kind === 'in') {
      n.layer = Math.max(0, Math.min(...n.outEdges.map(ed => ed.t.layer)) - 1);
      n.order = Math.min(...n.outEdges.map(ed => ed.t.order)) - 5;
    } else if (n.kind === 'out') {
      n.layer = Math.max(...n.inEdges.map(ed => ed.s.layer)) + 1;
      n.order = Math.max(...n.inEdges.map(ed => ed.s.order)) + 5;
    }
  });
}

function place(nodes, edges, minLayers = 0, groups = null) {
  // Dummy nodes for edges spanning several layers; in the flat view, one within a group's columns runs in
  // the lane of the node it leads to (or else comes from)
  const all = nodes.slice();
  const inGroup = (n, l) => n.lane && l >= n.lane.group.l0 && l <= n.lane.group.l1;
  edges.forEach(ed => {
    ed.chain = [ed.s];
    if (!ed.back) {
      for (let l = ed.s.layer + 1; l < ed.t.layer; l++) {
        const d = { kind: 'dummy', layer: l, w: 0, h: 2, order: ed.s.order + 1, edge: ed,
                    lane: inGroup(ed.t, l) ? ed.t.lane : inGroup(ed.s, l) ? ed.s.lane : null };
        all.push(d);
        ed.chain.push(d);
      }
    }
    ed.chain.push(ed.t);
  });
  all.forEach(n => { n.up = []; n.down = []; });
  edges.forEach(ed => {
    if (ed.back) return;
    for (let i = 0; i + 1 < ed.chain.length; i++) {
      ed.chain[i].down.push(ed.chain[i + 1]);
      ed.chain[i + 1].up.push(ed.chain[i]);
    }
  });

  const nLayers = Math.max(minLayers, ...all.map(n => n.layer + 1));
  const layers = Array.from({ length: nLayers }, () => []);
  all.forEach(n => layers[n.layer].push(n));
  layers.forEach(L => { L.sort((a, b) => a.order - b.order); L.forEach((n, i) => { n.pos = i; }); });

  // Crossing reduction: barycenter sweeps, keeping the best ordering
  const crossings = () => {
    let c = 0;
    for (let l = 0; l + 1 < nLayers; l++) {
      const links = [];
      layers[l].forEach(u => u.down.forEach(v => links.push([u.pos, v.pos])));
      for (let i = 0; i < links.length; i++)
        for (let j = i + 1; j < links.length; j++)
          if ((links[i][0] - links[j][0]) * (links[i][1] - links[j][1]) < 0) c++;
    }
    return c;
  };
  let best = crossings(), bestOrder = layers.map(L => L.slice());
  for (let it = 0; it < 24 && best > 0; it++) {
    const down = it % 2 === 0;
    for (let s = 0; s < nLayers; s++) {
      const l = down ? s : nLayers - 1 - s;
      layers[l].forEach(n => {
        const nb = down ? n.up : n.down;
        n.bc = nb.length ? nb.reduce((acc, m) => acc + m.pos, 0) / nb.length : n.pos;
      });
      layers[l].sort((a, b) => a.bc - b.bc || a.pos - b.pos);
      layers[l].forEach((n, i) => { n.pos = i; });
    }
    const c = crossings();
    if (c < best) { best = c; bestOrder = layers.map(L => L.slice()); }
  }
  bestOrder.forEach((L, l) => { layers[l] = L; L.forEach((n, i) => { n.pos = i; }); });

  // x: one column per layer
  const colW = layers.map(L => Math.max(0, ...L.map(n => n.w)));
  const colX = [];
  let x = MARGIN;
  for (let l = 0; l < nLayers; l++) { colX.push(x); x += colW[l] + GAP_X; }
  all.forEach(n => { n.x = colX[n.layer] + (colW[n.layer] - n.w) / 2; n.cx = colX[n.layer] + colW[n.layer] / 2; });

  if (groups && groups.length) placeLanes(layers, all, groups, nLayers);
  else relaxY(layers);
  const minY = Math.min(...all.map(n => n.y - n.h / 2), ...(groups || []).map(g => g.y));
  const dy = MARGIN - minY;
  all.forEach(n => { n.y += dy; n.top = n.y - n.h / 2; });
  (groups || []).forEach(g => { g.y += dy; g.lanes.forEach(ln => { ln.top += dy; }); });
  const bottom = Math.max(...all.map(n => n.top + n.h), ...(groups || []).map(g => g.y + g.h));
  const bounds = { w: x - GAP_X + MARGIN, h: bottom + MARGIN, colX, colW };

  // Ports: one per input set (incoming) and per produced set (outgoing), ordered by neighbor position
  nodes.forEach(n => {
    const assign = (list, keyFn, neighborY, side) => {
      const groups = new Map();
      list.forEach(ed => {
        const k = keyFn(ed);
        if (!groups.has(k)) groups.set(k, []);
        groups.get(k).push(ed);
      });
      const ports = [...groups.entries()].map(([k, eds]) => ({
        k, eds, ny: eds.reduce((acc, ed) => acc + neighborY(ed), 0) / eds.length,
      }));
      ports.sort((a, b) => a.ny - b.ny);
      ports.forEach((p, i) => {
        const y = n.top + (n.portH || n.h) * (i + 1) / (ports.length + 1);
        p.eds.forEach(ed => { ed[side] = y; });
      });
    };
    assign(n.inEdges, ed => ed.e.param ?? ed.e.set, ed => ed.chain[ed.chain.length - 2].y, 'ty');
    assign(n.outEdges, ed => ed.e.set, ed => ed.chain[1].y, 'sy');
  });
  return bounds;
}

const sep = (a, b) => a.h / 2 + b.h / 2 + (a.kind === 'dummy' && b.kind === 'dummy' ? DUMMY_SEP : NODE_SEP);

/** Places a layer's nodes (in their order) as close to the desired y as spacing allows, within [lo, hi]. */
function squeeze(L, desired, lo = -Infinity, hi = Infinity) {
  if (!L.length) return;
  const d = desired.map((v, i) => Math.min(hi - L[i].h / 2, Math.max(lo + L[i].h / 2, v)));
  const a = d.slice(), b = d.slice();
  for (let i = 1; i < L.length; i++) a[i] = Math.max(a[i], a[i - 1] + sep(L[i - 1], L[i]));
  for (let i = L.length - 2; i >= 0; i--) b[i] = Math.min(b[i], b[i + 1] - sep(L[i], L[i + 1]));
  L.forEach((n, i) => { n.y = (a[i] + b[i]) / 2; });
  if (lo === -Infinity && hi === Infinity) return;
  // Within bounds: push down from the top, then up from the bottom (it fits: the caller checked the room)
  L.forEach((n, i) => { n.y = Math.max(n.y, i ? L[i - 1].y + sep(L[i - 1], n) : lo + n.h / 2); });
  for (let i = L.length - 1; i >= 0; i--)
    L[i].y = Math.min(L[i].y, i + 1 < L.length ? L[i + 1].y - sep(L[i], L[i + 1]) : hi - L[i].h / 2);
}

/** y: start stacked, then pull nodes towards their neighbors (those `keep` accepts) while keeping order and spacing. */
function relaxY(layers, keep = null, iters = 40) {
  const nb = (n, dir) => { const l = dir === 'up' ? n.up : dir === 'down' ? n.down : n.up.concat(n.down); return keep ? l.filter(keep) : l; };
  layers.forEach(L => {
    let y = 0;
    L.forEach((n, i) => { if (i) y += sep(L[i - 1], n); n.y = y; });
  });
  for (let it = 0; it < iters; it++) {
    const down = it % 2 === 0;
    for (let s = 0; s < layers.length; s++) {
      const L = layers[down ? s : layers.length - 1 - s];
      const desired = L.map(n => {
        const near = it < iters * 3 / 4 ? nb(n, down ? 'up' : 'down') : nb(n, 'both');
        const ref = near.length ? near : nb(n, 'both');
        return ref.length ? ref.reduce((acc, m) => acc + m.y, 0) / ref.length : n.y;
      });
      squeeze(L, desired);
    }
  }
}

/** Places a layer's free nodes around the groups' frames in it: each in the gap nearest to where it wants
 *  to be that still has room, in order. */
function squeezeAround(L, desired, blocks) {
  const gaps = [];
  let lo = -Infinity;
  blocks.forEach(([y0, y1]) => { if (y0 > lo) gaps.push([lo, y0]); lo = Math.max(lo, y1); });
  gaps.push([lo, Infinity]);
  const used = gaps.map(() => 0), parts = gaps.map(() => []);
  let gi = 0;
  L.forEach((n, i) => {
    const need = n.h + NODE_SEP;
    let best = -1, bestD = Infinity;
    for (let k = gi; k < gaps.length; k++) {
      const [g0, g1] = gaps[k];
      if (used[k] + need > g1 - g0) continue;
      const dist = desired[i] < g0 ? g0 - desired[i] : desired[i] > g1 ? desired[i] - g1 : 0;
      if (dist < bestD) { best = k; bestD = dist; }
    }
    if (best < 0) best = gaps.length - 1;
    used[best] += need;
    parts[best].push(i);
    gi = best;
  });
  parts.forEach((idx, k) => {
    if (idx.length) squeeze(idx.map(i => L[i]), idx.map(i => desired[i]), gaps[k][0] + NODE_SEP / 2, gaps[k][1] - NODE_SEP / 2);
  });
}

/** y of the flat view: every lane laid out on its own, lanes packed into their group, groups packed where
 *  their columns overlap (top to bottom, each as high as it fits); then the free nodes, between the frames. */
function placeLanes(layers, all, groups, nLayers) {
  const pack = (items, gap) => {
    const sky = new Array(nLayers).fill(-Infinity);
    items.forEach(it => {
      let y = 0;
      for (let l = it.l0; l <= it.l1; l++) y = Math.max(y, sky[l] + gap);
      it.y = y;
      for (let l = it.l0; l <= it.l1; l++) sky[l] = y + it.h;
    });
  };
  groups.forEach(g => {
    g.lanes.forEach(ln => {
      const own = layers.map(L => L.filter(n => n.lane === ln));
      const items = own.flat();
      relaxY(own.filter(L => L.length), m => m.lane === ln);
      const top = items.length ? Math.min(...items.map(n => n.y - n.h / 2)) : 0;
      const bot = items.length ? Math.max(...items.map(n => n.y + n.h / 2)) : 24;
      items.forEach(n => { n.ry = n.y - top; });
      ln.items = items;
      ln.h = BAND_TITLE + (bot - top) + LANE_PAD;
      ln.l0 = Math.min(...ln.bands.map(b => b.first), ...items.map(n => n.layer));
      ln.l1 = Math.max(...ln.bands.map(b => b.last), ...items.map(n => n.layer));
    });
    pack(g.lanes, LANE_GAP);
    g.h = META_HEAD + Math.max(...g.lanes.map(ln => ln.y + ln.h)) + GROUP_PAD;
  });
  pack(groups, GROUP_GAP);
  groups.forEach(g => g.lanes.forEach(ln => {
    ln.top = g.y + META_HEAD + ln.y;
    ln.items.forEach(n => { n.y = ln.top + BAND_TITLE + n.ry; });
  }));
  // Free nodes: pulled towards all their neighbors, kept out of the frames of the groups in their column
  const blocks = layers.map((_, l) => groups.filter(g => l >= g.l0 && l <= g.l1)
    .map(g => [g.y - CLEAR, g.y + g.h + CLEAR]).sort((p, q) => p[0] - q[0]));
  const free = layers.map(L => L.filter(n => !n.lane));
  free.forEach(L => { let y = 0; L.forEach((n, i) => { if (i) y += sep(L[i - 1], n); n.y = y; }); });
  for (let it = 0; it < 40; it++) {
    const down = it % 2 === 0;
    for (let s = 0; s < nLayers; s++) {
      const l = down ? s : nLayers - 1 - s, L = free[l];
      if (!L.length) continue;
      const desired = L.map(n => {
        const near = it < 30 ? (down ? n.up : n.down) : n.up.concat(n.down);
        const ref = near.length ? near : n.up.concat(n.down);
        return ref.length ? ref.reduce((acc, m) => acc + m.y, 0) / ref.length : n.y;
      });
      squeezeAround(L, desired, blocks[l]);
    }
  }
}

/** The longest of the variants of a title's second part that fits beside its first part (used px) in width. */
function fitSub(used, width, variants) {
  return variants.find(v => used + textWidth(v, 10.5) <= width) ?? '';
}

function edgePath(ed) {
  const pts = [[ed.s.x + ed.s.w, ed.sy]];
  ed.chain.slice(1, -1).forEach(d => pts.push([d.cx, d.y]));
  pts.push([ed.t.x, ed.ty]);
  if (ed.back) {
    const [p, q] = [pts[0], pts[1]];
    const lift = Math.min(p[1], q[1]) - 60;
    return `M${p[0]},${p[1]} C${p[0] + 120},${p[1]} ${p[0] + 120},${lift} ${(p[0] + q[0]) / 2},${lift} ` +
           `S${q[0] - 120},${q[1]} ${q[0]},${q[1]}`;
  }
  let d = `M${pts[0][0]},${pts[0][1]}`;
  for (let i = 1; i < pts.length; i++) {
    const [px, py] = pts[i - 1], [qx, qy] = pts[i];
    const dx = Math.max(20, (qx - px) / 2);
    d += ` C${px + dx},${py} ${qx - dx},${qy} ${qx},${qy}`;
  }
  return d;
}


const MIN_W = 1.5, MAX_W = 18;
const ZOOM_MIN = 0.05, ZOOM_MAX = 8;

function el(tag, attrs = {}, parent = null) {
  const n = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  if (parent) parent.appendChild(n);
  return n;
}

export class DataflowGraph {
  /** settings: shared {metric, scale, showInputs, labels}; onSelect(side, appIdx | null). */
  constructor(host, side, settings, onSelect, onSelectStep = () => {}) {
    this.onSelectStep = onSelectStep;
    this.selectedStep = null;
    this.inner = new Map();  // step key -> <g> of a function application inside a plan
    this.host = host;
    this.side = side;
    this.settings = settings;
    this.onSelect = onSelect;
    this.q = null;
    this.graph = null;
    this.selected = null;
    this.view = { k: 1, tx: 0, ty: 0 };
    host.classList.add('df');
    this.svg = el('svg', { class: 'df-svg' });
    this.vp = el('g', {}, this.svg);
    host.replaceChildren(this.svg);
    this._controls();
    this._attach();
  }

  setData(q) {
    this.q = q;
    this.render();
    this._fitted = false;  // a new graph is fitted at once, a re-render (e.g. a setting changed) animates
    this.fit();
  }

  edgeValue(e) {
    const st = this.settings.metric === 'size' ? e.size : e.items;
    return st ? st.mean : null;
  }

  widthScale(edges) {
    const vals = edges.map(ed => this.edgeValue(ed.e)).filter(v => v > 0);
    if (!vals.length) return () => MIN_W;
    const max = Math.max(...vals), min = Math.min(...vals);
    const s = this.settings.scale;
    const f = s === 'log' ? v => Math.log1p(v / min) : s === 'sqrt' ? Math.sqrt : v => v;
    return v => (v > 0 ? MIN_W + (MAX_W - MIN_W) * f(v) / f(max) : 1.25);
  }

  render() {
    const q = this.q;
    this.vp.replaceChildren();
    this.inner = new Map();
    if (!q || !q.apps.length) { this.graph = null; return; }
    const graph = this.graph = buildGraph(q, this.settings);
    const width = this.widthScale(graph.edges);
    this.innerWidth = v => (v > 0 ? Math.min(MAX_W, width(v)) : 1.25);
    const qLat = q.traceLatency ? q.traceLatency.mean : null;
    if (graph.bands.length) this.renderBands(el('g', { class: 'bands' }, this.vp), graph);
    const gEdges = el('g', {}, this.vp), gLabels = el('g', {}, this.vp), gNodes = el('g', {}, this.vp);
    graph.edges.forEach(ed => { ed.w = width(this.edgeValue(ed.e)); });
    graph.edges.slice().sort((a, b) => b.w - a.w).forEach(ed => {
      const v = this.edgeValue(ed.e);
      const g = el('g', { class: 'edge' + (v > 0 ? '' : ' zero') }, gEdges);
      const d = edgePath(ed);
      el('path', { d, class: 'vis', style: `stroke:${distColor(ed.e.dist)};stroke-width:${ed.w}` }, g);
      el('path', { d, class: 'hit', 'stroke-width': Math.max(ed.w, 10) }, g);
      ed.g = g;
      g.addEventListener('mouseenter', ev => { this.hover({ edge: ed }); showTooltip(this.edgeTooltip(ed), ev); });
      g.addEventListener('mousemove', moveTooltip);
      g.addEventListener('mouseleave', () => { this.hover(null); hideTooltip(); });
      g.addEventListener('click', ev => { ev.stopPropagation(); pinTooltip(this.edgeTooltip(ed), ev); });
    });
    if (this.settings.labels) {
      const seen = new Set();
      graph.edges.forEach(ed => {
        if ((ed.t.kind !== 'app' && ed.t.kind !== 'stage') || !ed.e.param) return;
        const k = `${ed.t.key}/${ed.e.param}`;
        const t = el('text', { x: ed.t.x - 5, y: ed.ty - Math.max(3, ed.w / 2 + 2), 'text-anchor': 'end', class: 'edge-label' }, gLabels);
        t.textContent = seen.has(k) ? '' : ed.e.param;
        seen.add(k);
        ed.label = t;
      });
    }
    graph.nodes.forEach(n => {
      const g = el('g', { class: `node ${n.kind}`, transform: `translate(${n.x},${n.top})` }, gNodes);
      n.g = g;
      let hoverTarget = g;
      if (n.kind === 'stage') {
        g.setAttribute('class', `node stage inner${n.S.st ? '' : ' not-run'}`);
        this.drawStage(g, n.S, n.round, false);
      } else if (n.kind === 'pill') {
        g.setAttribute('class', `node pill-node${n.planner ? ' planner' : ''}`);
        el('rect', { width: n.w, height: n.h, rx: 9 }, g);
        const t = el('text', { x: n.w / 2, y: n.h / 2 + 3.5, 'text-anchor': 'middle' }, g);
        t.textContent = n.name;
      } else if (n.kind === 'app' && n.plans) {
        hoverTarget = this.renderPlans(g, n);
      } else if (n.kind === 'app') {
        const a = n.app, color = fnColor(a.fn);
        el('rect', { class: 'box', width: n.w, height: n.h, rx: 6 }, g);
        el('rect', { x: 0, y: 0, width: 4, height: n.h, rx: 2, style: `fill:${color}` }, g);
        // Without a note: title and figures centred; with one: title, what it computes, then the figures
        const nb = a.note ? noteBlockH(a.note) + 4 : 0;
        const y0 = (n.h - 46 - nb) / 2;
        const t = el('text', { x: 12, y: y0 + 20, 'font-size': 12, 'font-weight': 600 }, g);
        t.textContent = a.fn;
        const idx = el('tspan', { class: 'sub', 'font-weight': 400, dx: 6 }, t);
        idx.textContent = `#${a.idx}`;
        if (a.note) this.renderNote(g, a.note, 12, y0 + 26);
        const sub = el('text', { x: 12, y: y0 + 35 + nb, class: 'sub' }, g);
        sub.textContent = appSub(a);
        if (a.lat && qLat) {
          const x0 = 12, w = n.w - 20, y = n.h - 6;
          el('rect', { class: 'track', x: x0, y, width: w, height: 3, rx: 1.5 }, g);
          const s = Math.min(1, a.lat.start.mean / qLat), e = Math.min(1, a.lat.end.mean / qLat);
          el('rect', { x: x0 + w * s, y, width: Math.max(2, w * (e - s)), height: 3, rx: 1.5, style: `fill:${color}` }, g);
        }
      } else {
        el('rect', { class: 'box', width: n.w, height: n.h, rx: 10 }, g);
        const t = el('text', { x: n.w / 2, y: n.h / 2 + 4, 'text-anchor': 'middle', class: 'pill' }, g);
        t.textContent = n.kind === 'in' ? n.input.name : n.output.name;
      }
      hoverTarget.addEventListener('mouseenter', ev => { this.hover({ node: n }); showTooltip(this.nodeTooltip(n), ev); });
      hoverTarget.addEventListener('mousemove', moveTooltip);
      hoverTarget.addEventListener('mouseleave', () => { this.hover(null); hideTooltip(); });
      g.addEventListener('click', ev => {
        ev.stopPropagation();
        if (n.kind !== 'app') return;
        this.onSelect(this.side, this.selected === n.app.idx ? null : n.app.idx);
      });
    });
    this.applyHighlight();
  }

  /** The flat view: a frame per dissolved metafunction application, a band per round in its lane (a round
   *  continues the lane of the round that planned it; a further subtree planned there opens a lane below,
   *  linked to it by a fork line). */
  renderBands(parent, graph) {
    graph.groups.forEach(g => {
      const a = g.meta, mb = g.bands, o = mb[0].outer;
      const og = el('g', { class: 'flat-meta' }, parent);
      el('rect', { class: 'flat-meta-box', x: o.x, y: o.y, width: o.w, height: o.h, rx: 8 }, og);
      el('rect', { x: o.x, y: o.y, width: 4, height: o.h, rx: 2, style: `fill:${fnColor(a.fn)}` }, og);
      const t = el('text', { x: o.x + 12, y: o.y + 17, class: 'flat-meta-title' }, og);
      t.textContent = `${a.fn} #${a.idx}`;
      const planning = a.plans.reduce((acc, r) => acc + (r.planner || 0), 0);
      const lanes = g.lanes.length;
      const rounds = `${mb.length} round${mb.length === 1 ? '' : 's'}${lanes > 1 ? ` in ${lanes} branches` : ''}`;
      const ts = el('tspan', { class: 'sub', dx: 8 }, t);
      ts.textContent = fitSub(textWidth(t.textContent, 12, 600) + 8, o.w - 20, [
        `${rounds} · planning ${fmtMs(planning)}${a.lat ? ` · ${fmtMs(a.lat.wall.mean)} in total` : ''}`,
        `${rounds} · planning ${fmtMs(planning)}`, rounds, `${mb.length}r`]);
      og.addEventListener('mouseenter', ev => showTooltip(`<div class="tt-title"><span class="sw" style="background:${fnColor(a.fn)}"></span>${esc(a.fn)} <span class="muted">#${a.idx}</span></div>` +
        `<div class="tt-sub">metafunction application of ${esc(this.q.composition || this.q.name)}, drawn flat: a round follows the round that planned it; subtrees planned on their own run in lanes of their own</div>` +
        `<table><tr><td class="k">rounds</td><td>${mb.length}, nested ${Math.max(...mb.map(m => m.depth))} deep</td></tr>` +
        (lanes > 1 ? `<tr><td class="k">branches</td><td>${lanes}</td></tr>` : '') +
        `<tr><td class="k">planning</td><td>${fmtMs(planning)}</td></tr>${a.lat ? `<tr><td class="k">wall clock</td><td>${fmtMs(a.lat.wall.mean)}</td></tr>` : ''}</table>`, ev));
      og.addEventListener('mousemove', moveTooltip);
      og.addEventListener('mouseleave', hideTooltip);
    });
    graph.bands.forEach(b => {
      const r = b.r, p = b.parent;
      if (p && p.lane !== b.lane) {
        // Fork: from the planning round's head down to the head of the round in the new lane
        const x0 = p.x + p.w, y0 = p.y + 14, x1 = b.x, y1 = b.y + 14, xm = (x0 + x1) / 2;
        el('path', { class: 'flat-fork', d: `M${x0},${y0} H${xm} V${y1} H${x1}` }, parent);
      }
      const bg = el('g', { class: `flat-band depth-${b.depth % 2}` }, parent);
      el('rect', { class: 'flat-band-box', x: b.x, y: b.y, width: b.w, height: b.h, rx: 6 }, bg);
      const t = el('text', { x: b.x + 8, y: b.y + 18, class: 'flat-band-title' }, bg);
      t.textContent = r.label;
      const sub = el('tspan', { class: 'sub', dx: 6 }, t);
      const pl = r.planner != null ? `planner ${fmtMs(r.planner)}` : null, dur = r.start != null && r.end != null ? fmtMs(r.end - r.start) : null;
      sub.textContent = fitSub(textWidth(r.label, 11.5, 600) + 6, b.w - 16, [[pl, dur].filter(Boolean).join(' · '), dur || '']);
      const by = p ? p.r.label : `${b.meta.fn} #${b.meta.idx}`;
      const forks = b.metaBands.filter(m => m.parent === b).length;
      bg.addEventListener('mouseenter', ev => showTooltip(`<div class="tt-title">${esc(r.label)} <span class="muted">depth ${r.depth}</span></div>` +
        `<div class="tt-sub">the plan returned by the planner call of ${esc(by)}${p && p.lane !== b.lane ? ', a subtree planned on its own (own lane)' : ''}</div><table>` +
        (r.planner != null ? `<tr><td class="k">planner</td><td>${fmtMs(r.planner)}</td></tr>` : '') +
        (r.start != null ? `<tr><td class="k">starts</td><td>${fmtMs(r.start)}</td></tr>` : '') +
        (r.start != null && r.end != null ? `<tr><td class="k">duration</td><td>${fmtMs(r.end - r.start)} <span class="muted">until its last nested round ends</span></td></tr>` : '') +
        `<tr><td class="k">applications</td><td>${r.steps.length}</td></tr>` +
        (forks ? `<tr><td class="k">planner calls</td><td>${forks}${forks > 1 ? ' <span class="muted">(subtrees continue in their own lanes)</span>' : ''}</td></tr>` : '') +
        `</table>`, ev));
      bg.addEventListener('mousemove', moveTooltip);
      bg.addEventListener('mouseleave', hideTooltip);
    });
  }

  /** Draws a note block (the "what" line, then the operator chips) with its top at y; returns its height. */
  renderNote(parent, note, x, y) {
    if (!note) return 0;
    let dy = 0;
    const kind = noteKind(note);
    if (kind) {
      const t = el('text', { x, y: y + 10, class: 'note-kind' }, parent);
      t.textContent = kind;
      dy += 14;
    }
    if (note.ops.length) {
      dy += 2;
      dy += drawOps(el, parent, note, x, y + dy) + 3;
    }
    return dy;
  }

  /** Draws a metafunction application with the plan its planner returned; returns the header (hover target). */
  renderPlans(g, n) {
    const a = n.app, L = n.plans, color = fnColor(a.fn);
    g.classList.add('meta');
    el('rect', { class: 'box', width: n.w, height: n.h, rx: 8 }, g);
    el('rect', { x: 0, y: 0, width: 4, height: n.h, rx: 2, style: `fill:${color}` }, g);
    const head = el('g', { class: 'meta-head' }, g);
    el('rect', { x: 0, y: 0, width: n.w, height: PL.head - 8, fill: 'transparent' }, head);
    const t = el('text', { x: 14, y: 18, 'font-size': 12, 'font-weight': 600 }, head);
    t.textContent = a.fn;
    const idx = el('tspan', { class: 'sub', 'font-weight': 400, dx: 6 }, t);
    idx.textContent = `#${a.idx}`;
    const planning = a.plans.reduce((acc, r) => acc + (r.planner || 0), 0);
    const depth = Math.max(0, ...a.plans.map(r => r.depth));
    const withPlan = a.plans.filter(r => r.plan).length;
    const sub = el('text', { x: 14, y: 32, class: 'sub' }, head);
    sub.textContent = `${a.plans.length} round${a.plans.length === 1 ? '' : 's'}, nested ${depth} deep · planning ${fmtMs(planning)}` +
                      `${a.lat ? ' · ' + fmtMs(a.lat.wall.mean) + ' in total' : ''} · ` +
                      (withPlan === a.plans.length ? 'data flow from the recorded plans'
                        : withPlan ? `data flow for ${withPlan} of ${a.plans.length} rounds` : 'plans not recorded: no data flow inside');
    // The sets the root composition passes in, from the node's input ports to the first round's inputs
    L.roots.forEach(R => {
      this.renderRound(g, R);
      (R.r.passed || []).forEach((set, i) => {
        const ed = n.inEdges.find(e => e.e.param === set);
        const pill = R.pills.find(p => p.idx === i);
        if (!ed || !pill) return;
        this.passLine(g, [0, ed.ty - n.top], [R.x + pill.x, R.y + pill.y + pill.h / 2], 6 + i * 3, set);
      });
    });
    return head;
  }

  /** An elbow line for a set handed down a level: along the left border, then into the input set. */
  passLine(parent, from, to, lane, set) {
    const d = `M${from[0]},${from[1]} H${lane} V${to[1]} H${to[0]}`;
    const p = el('path', { class: 'pass-line', d }, parent);
    p.addEventListener('mouseenter', ev => showTooltip(`<div class="tt-title">${esc(set)}</div><div class="tt-sub">passed to the plan as its input ${esc(set)}</div>`, ev));
    p.addEventListener('mousemove', moveTooltip);
    p.addEventListener('mouseleave', hideTooltip);
  }

  renderRound(parent, R) {
    const r = R.r;
    const rg = el('g', { class: `round depth-${r.depth % 2}`, transform: `translate(${R.x},${R.y})` }, parent);
    el('rect', { class: 'round-box', width: R.w, height: R.h, rx: 6 }, rg);
    const ht = el('text', { x: PL.rpad, y: 15, 'font-size': 12, 'font-weight': 600 }, rg);
    ht.textContent = r.label;
    const dp = el('tspan', { class: 'sub', 'font-weight': 400, dx: 6 }, ht);
    dp.textContent = `depth ${r.depth}`;
    const hs = el('text', { x: PL.rpad, y: 28, class: 'sub' }, rg);
    hs.textContent = [r.start != null && r.end != null ? fmtMs(r.end - r.start) : null,
                      r.start != null ? `starts ${fmtMs(r.start)}` : null,
                      r.planNote ? (r.planNote.startsWith('no plan') ? 'plan not recorded' : 'plan does not fit the trace ⓘ') : null].filter(Boolean).join(' · ');
    if (r.planNote) { hs.style.pointerEvents = 'all'; el('title', {}, hs).textContent = r.planNote; }

    // Edges first, so the nodes are drawn over them
    const ge = el('g', {}, rg);
    R.edges.forEach(e => {
      const [x0, y0] = e.from, [x1, y1] = e.to;
      const dx = Math.max(16, (x1 - x0) / 2);
      const d = `M${x0},${y0} C${x0 + dx},${y0} ${x1 - dx},${y1} ${x1},${y1}`;
      const v = this.settings.metric === 'size' ? e.size : e.items;
      const w = v > 0 ? this.innerWidth(v) : 1.25;
      const g = el('g', { class: 'edge' + (v > 0 ? '' : ' zero') }, ge);
      el('path', { d, class: 'vis', style: `stroke:${distColor(e.dist)};stroke-width:${w}` }, g);
      el('path', { d, class: 'hit', 'stroke-width': Math.max(w, 8) }, g);
      g.addEventListener('mouseenter', ev => showTooltip(this.innerEdgeTooltip(e, r), ev));
      g.addEventListener('mousemove', moveTooltip);
      g.addEventListener('mouseleave', hideTooltip);
      if (e.param && w < 14) {
        const t = el('text', { x: x1 - 4, y: y1 - Math.max(3, w / 2 + 2), 'text-anchor': 'end', class: 'edge-label' }, ge);
        t.textContent = e.param;
      }
    });

    R.pills.forEach(p => {
      const pg = el('g', { class: 'pill-node' + (p.planner ? ' planner' : ''), transform: `translate(${p.x},${p.y})` }, rg);
      el('rect', { width: p.w, height: p.h, rx: 9 }, pg);
      const t = el('text', { x: p.w / 2, y: p.h / 2 + 3.5, 'text-anchor': 'middle' }, pg);
      t.textContent = p.name;
      pg.addEventListener('mouseenter', ev => showTooltip(`<div class="tt-title">${esc(p.name)}</div><div class="tt-sub">input ${p.idx} of ${esc(r.label)}: ` +
        `${p.planner ? 'created by the planner (plan input set)' : 'passed in by the metafunction application'}</div>`, ev));
      pg.addEventListener('mousemove', moveTooltip);
      pg.addEventListener('mouseleave', hideTooltip);
    });

    R.stages.forEach(S => {
      const sg = el('g', { class: 'inner' + (S.st ? '' : ' not-run'), transform: `translate(${S.x},${S.y})` }, rg);
      this.drawStage(sg, S, r, true);
    });

    // The metafunction applications this round makes, each holding the round its planner returned
    R.nested.forEach(M => {
      const x = M.x0;
      const mg = el('g', { class: 'nested-meta', transform: `translate(${M.x},${M.y})` }, rg);
      el('rect', { class: 'meta-box', width: M.w, height: M.h, rx: 7 }, mg);
      el('rect', { x: 0, y: 0, width: 3, height: M.h, rx: 1.5, style: `fill:${fnColor(x.fn)}` }, mg);
      const hd = el('g', { class: 'inner meta-chip' }, mg);
      el('rect', { class: 'box', x: 4, y: 3, width: M.w - 8, height: PL.mhead - 6, rx: 5 }, hd);
      const t1 = el('text', { x: 10, y: 16, 'font-size': 11.5, 'font-weight': 600 }, hd);
      t1.textContent = `${x.fn} → ${x.plan || '?'}`;
      const t2 = el('text', { x: 10, y: 27, class: 'sub' }, hd);
      t2.textContent = [x.time != null ? `planner ${fmtMs(x.time)}` : null, M.ports.length ? `passes ${M.ports.join(', ')}` : null].filter(Boolean).join(' · ');
      this.inner.set(x.key, hd);
      hd.addEventListener('mouseenter', ev => showTooltip(`<div class="tt-title">${esc(x.fn)}<span class="tt-pin">${this.side} · click to select</span></div>` +
        `<div class="tt-sub">metafunction application in ${esc(r.label)}; its planner returned ${esc(x.plan || '?')}</div>` +
        `<table><tr><td class="k">planning</td><td>${fmtMs(x.time)}</td></tr>` +
        (M.ports.length ? `<tr><td class="k">passes</td><td>${esc(M.ports.join(', '))}</td></tr>` : '') + '</table>', ev));
      hd.addEventListener('mousemove', moveTooltip);
      hd.addEventListener('mouseleave', hideTooltip);
      hd.addEventListener('click', ev => {
        ev.stopPropagation();
        this.onSelectStep(this.side, this.selectedStep === x.key ? null : x.key);
      });
      if (M.round) {
        this.renderRound(mg, M.round);
        // The passed sets become the first inputs of the returned plan
        M.ports.forEach((set, i) => {
          const pill = M.round.pills.find(p => p.idx === i);
          if (!pill) return;
          const y0 = 3 + (PL.mhead - 6) * (i + 1) / (M.ports.length + 1);
          this.passLine(mg, [4, y0], [M.round.x + pill.x, M.round.y + pill.y + pill.h / 2], 2 + i * 2, set);
        });
      }
    });
  }

  /** Draws a function application of a plan into sg (its origin at the node's corner); with `own`, also
   *  its tooltip and click (the flat view's nodes get them from render()). */
  drawStage(sg, S, r, own) {
    const st = S.st, sc = fnColor(S.fn);
    el('rect', { class: 'box', width: S.w, height: S.h, rx: 5 }, sg);
    el('rect', { x: 0, y: 0, width: 3, height: S.h, rx: 1.5, style: `fill:${sc}` }, sg);
    const st1 = el('text', { x: 10, y: 15, 'font-size': 12, 'font-weight': 600 }, sg);
    st1.textContent = S.fn;
    const gi = el('tspan', { class: 'sub', 'font-weight': 400, dx: 6 }, st1);
    gi.textContent = `#${S.g}`;
    const st2 = el('text', { x: 10, y: 29, class: 'sub' }, sg);
    st2.textContent = S.sub;
    let ly = 42;
    ly += this.renderNote(sg, S.note, 10, ly - 9);
    if (S.outs) {
      const ot = el('text', { x: 10, y: ly, class: 'port' }, sg);
      ot.textContent = `→ ${S.outs}`;
      ly += 13;
    }
    S.lines.forEach((line, k) => {
      const lt = el('text', { x: 10, y: ly + 13 * k, class: 'port' }, sg);
      lt.textContent = line;
    });
    if (!st) return;
    this.inner.set(st.key, sg);
    sg.addEventListener('click', ev => {
      ev.stopPropagation();
      this.onSelectStep(this.side, this.selectedStep === st.key ? null : st.key);
    });
    if (!own) return;
    sg.addEventListener('mouseenter', ev => showTooltip(this.stageTooltip(st, r, S.stmt), ev));
    sg.addEventListener('mousemove', moveTooltip);
    sg.addEventListener('mouseleave', hideTooltip);
  }

  innerEdgeTooltip(e, r) {
    const target = e.intoPlanner ? `${esc(e.dst.x0.fn)} (passed to ${esc(e.dst.x0.plan || 'the plan')})`
      : `#${e.dst.g} ${esc(e.dst.fn)} · <b>${esc(e.param)}</b>`;
    const from = e.src.kind === 'pill' ? `input ${esc(e.src.name)} of ${esc(r.label)}` : `#${e.src.g} ${esc(e.src.fn)}`;
    let h = `<div class="tt-title"><span class="sw" style="background:${distColor(e.dist)}"></span>${esc(e.set)} → ${target}</div>`;
    h += `<div class="tt-sub">from ${from}${e.dist ? ` · distribution <b>${esc(e.dist)}</b>` : ''}</div>`;
    if (e.intoPlanner) return h + '<div class="tt-note">The size of sets passed to a planner is not traced; see the input of the application that reads it in the next round.</div>';
    if (e.size == null) return h + '<div class="tt-note">Not run: no invocation received this set.</div>';
    h += `<table><tr><td class="k">Size</td><td>${fmtBytes(e.size)}</td></tr><tr><td class="k">Items</td><td>${fmtNum(e.items)}</td></tr>`;
    if (e.invSize) h += `<tr><td class="k">Per invocation</td><td>${fmtRange(e.invItems, fmtNum)} items · ${fmtRange(e.invSize, fmtBytes)}</td></tr>`;
    h += '</table>';
    if (e.shared > 1) h += `<div class="tt-note">${esc(e.param)} is fed by ${e.shared} sets; the values are for the combined input set.</div>`;
    return h;
  }

  stageTooltip(st, r, stmt = null) {
    const params = this.q.params;
    let h = `<div class="tt-title"><span class="sw" style="background:${fnColor(st.fn)}"></span>${esc(st.fn)} ` +
            `<span class="muted">#${st.group}</span><span class="tt-pin">${this.side} · click to select</span></div>`;
    h += `<div class="tt-sub">statement ${st.group} of plan ${esc(r.label)} (depth ${r.depth})</div>`;
    h += noteHtml(stmt?.note || st.note) + (stmt?.note || st.note ? '<div class="tt-section">Execution</div>' : '') + '<table>';
    h += `<tr><td class="k">Invocations</td><td>${fmtNum(st.n)} <span class="muted">on node${st.nodes.length === 1 ? '' : 's'} ${esc(st.nodes.join(', '))}</span></td></tr>`;
    if (st.start != null) {
      h += `<tr><td class="k">Wall clock</td><td>${fmtMs(st.wall)} <span class="muted">${fmtMs(st.start)} → ${fmtMs(st.end)}</span></td></tr>`;
      h += `<tr><td class="k">Σ invocations</td><td>${fmtMs(st.sumSpan)} <span class="muted">longest ${fmtMs(st.maxSpan)}</span></td></tr>`;
    }
    if (st.memPeak) h += `<tr><td class="k">Max memory</td><td>${fmtBytes(st.memPeak)} <span class="muted">largest invocation</span></td></tr>`;
    h += '</table>';
    if (st.inputs.length) {
      h += '<div class="tt-section">Input sets <span class="muted">(totals · per invocation least – most)</span></div>' +
           '<table><tr><th>set</th><th class="num">items</th><th class="num">size</th><th class="num">items / inv</th><th class="num">size / inv</th></tr>' +
           st.inputs.map((d, k) => `<tr><td>${esc(inputName(params, st.fn, k))}</td><td class="num">${fmtNum(d.items)}</td>` +
             `<td class="num">${fmtBytes(d.size)}</td><td class="num">${fmtRange(d.invItems, fmtNum)}</td><td class="num">${fmtRange(d.invSize, fmtBytes)}</td></tr>`).join('') +
           '</table>';
    }
    if (stmt) {
      h += '<div class="tt-section">Bindings</div><table>' +
           stmt.args.map(a => `<tr><td class="k">${esc(a.param)}</td><td>${esc((a.dist ? a.dist + ' ' : '') + a.sources.join(', '))}</td></tr>`).join('') +
           Object.entries(stmt.outputs).map(([o, set]) => `<tr><td class="k">${esc(o)}</td><td>→ ${esc(set)}</td></tr>`).join('') +
           (stmt.by ? `<tr><td class="k">by</td><td>${esc(stmt.by)}</td></tr>` : '') + '</table>';
    } else {
      h += '<div class="tt-note">The composition of this plan is not in the trace, so it is unknown which sets feed these inputs.</div>';
    }
    return h;
  }

  /** Highlights the application with the given index (the selected step's root group) and, inside a
   *  metafunction application, the selected step of a plan. */
  setSelected(appIdx, stepKey = null) {
    this.selected = appIdx;
    this.selectedStep = stepKey;
    this.applyHighlight();
  }

  hover(target) {
    this.hovered = target;
    this.applyHighlight();
  }

  applyHighlight() {
    const graph = this.graph;
    if (!graph) return;
    graph.nodes.forEach(n => n.g.classList.remove('hl', 'sel'));
    this.inner.forEach((g, key) => g.classList.toggle('sel', key === this.selectedStep));
    graph.edges.forEach(ed => { ed.g.classList.remove('hl'); ed.label?.classList.remove('hl'); });
    let target = this.hovered;
    const selNode = this.selected != null ? graph.nodes.find(n => n.kind === 'app' && n.app.idx === this.selected) : null;
    if (selNode) selNode.g.classList.add('sel');
    if (!target && selNode) target = { node: selNode };
    if (!target) { this.svg.classList.remove('dim'); return; }
    this.svg.classList.add('dim');
    const mark = ed => { ed.g.classList.add('hl'); ed.label?.classList.add('hl'); ed.s.g.classList.add('hl'); ed.t.g.classList.add('hl'); };
    if (target.node) {
      target.node.g.classList.add('hl');
      target.node.inEdges.concat(target.node.outEdges).forEach(mark);
    } else {
      mark(target.edge);
    }
  }

  applyView() {
    const v = this.view;
    this.vp.setAttribute('transform', `translate(${v.tx},${v.ty}) scale(${v.k})`);
    if (this.zoomLabel) this.zoomLabel.textContent = `${Math.round(v.k * 100)}%`;
  }

  /** Zooms by factor around (cx, cy) in host pixels (default: the centre), animated unless instant. */
  zoomBy(factor, cx = null, cy = null, instant = false) {
    const r = this.host.getBoundingClientRect();
    if (cx == null) { cx = r.width / 2; cy = r.height / 2; }
    const v0 = { ...this.view };
    const k = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, v0.k * factor));
    const v1 = { k, tx: cx - (cx - v0.tx) * k / v0.k, ty: cy - (cy - v0.ty) * k / v0.k };
    this.animateTo(v1, instant);
  }

  animateTo(v1, instant = false) {
    cancelAnimationFrame(this._anim);
    if (instant || matchMedia('(prefers-reduced-motion: reduce)').matches) { this.view = v1; this.applyView(); return; }
    const v0 = { ...this.view }, t0 = performance.now(), dur = 180;
    const step = now => {
      const t = Math.min(1, (now - t0) / dur), e = 1 - (1 - t) ** 3;
      // Interpolate the scale geometrically so the point under the cursor stays put
      const k = v0.k * (v1.k / v0.k) ** e;
      const f = v1.k === v0.k ? e : (k - v0.k) / (v1.k - v0.k);
      this.view = { k, tx: v0.tx + (v1.tx - v0.tx) * f, ty: v0.ty + (v1.ty - v0.ty) * f };
      this.applyView();
      if (t < 1) this._anim = requestAnimationFrame(step);
    };
    this._anim = requestAnimationFrame(step);
  }

  /** 100 %: the graph's own size, keeping the point at the centre of the view in place. */
  zoomActual() { this.zoomBy(1 / this.view.k); }

  /** Lets plain scrolling zoom the graph (after a click into it) until the mouse leaves it. */
  setZoomActive(on) {
    this._zoomActive = on;
    this.host.classList.toggle('zoom-active', on);
    if (this.zoomHint) this.zoomHint.textContent = on ? 'scroll to zoom · drag to pan' : 'click, then scroll to zoom';
  }

  /** The zoom control in the graph's corner. */
  _controls() {
    const bar = document.createElement('div');
    bar.className = 'df-zoom';
    const btn = (label, title, fn, cls = '') => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'zbtn ' + cls;
      b.textContent = label;
      b.title = title;
      b.addEventListener('click', ev => { ev.stopPropagation(); fn(); });
      bar.appendChild(b);
      return b;
    };
    btn('−', 'Zoom out (−)', () => this.zoomBy(1 / 1.4));
    this.zoomLabel = btn('100%', 'Actual size (1)', () => this.zoomActual(), 'zlabel');
    btn('+', 'Zoom in (+)', () => this.zoomBy(1.4));
    btn('Fit', 'Fit the whole graph (0)', () => this.fit());
    this.tallBtn = btn('⤢', 'Taller view: use most of the window height', () => this.toggleTall());
    this.zoomHint = document.createElement('span');
    this.zoomHint.className = 'zhint';
    bar.appendChild(this.zoomHint);
    ['mousedown', 'dblclick', 'wheel'].forEach(t => bar.addEventListener(t, ev => ev.stopPropagation()));
    this.host.appendChild(bar);
    this.setZoomActive(false);
  }

  toggleTall() {
    this.tall = !this.tall;
    this.tallBtn.classList.toggle('on', this.tall);
    this.fit();
    if (this.tall) this.host.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }

  fit() {
    if (!this.graph) return;
    const b = this.graph.bounds;
    const width = this.host.getBoundingClientRect().width;
    if (!width) return;
    // Height follows the graph's aspect ratio (tall graphs, e.g. with expanded plans, get more room)
    this.host.style.height = this.tall ? `${Math.round(window.innerHeight * 0.88)}px`
      : `${Math.round(Math.min(Math.max(width * b.h / b.w, 300), window.innerHeight * 0.8))}px`;
    const r = this.host.getBoundingClientRect();
    const k = Math.min(1.4, r.width / b.w, r.height / b.h);
    this.animateTo({ k, tx: (r.width - b.w * k) / 2, ty: (r.height - b.h * k) / 2 }, !this._fitted);
    this._fitted = true;
  }

  _attach() {
    const host = this.host;
    host.addEventListener('wheel', ev => {
      if (!(ev.ctrlKey || ev.metaKey) && !this._zoomActive) return;  // plain scroll scrolls the page
      ev.preventDefault();
      const r = host.getBoundingClientRect();
      const dy = ev.deltaMode === 1 ? ev.deltaY * 16 : ev.deltaY;
      this.zoomBy(Math.exp(-dy * (ev.ctrlKey ? 0.01 : 0.0015)), ev.clientX - r.left, ev.clientY - r.top, true);
    }, { passive: false });
    host.addEventListener('mouseleave', () => this.setZoomActive(false));
    host.addEventListener('dblclick', ev => {
      ev.preventDefault();
      const r = host.getBoundingClientRect();
      this.zoomBy(ev.shiftKey ? 1 / 2 : 2, ev.clientX - r.left, ev.clientY - r.top);
    });
    host.tabIndex = 0;
    host.addEventListener('keydown', ev => {
      if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
      const pan = 60;
      const act = { '+': () => this.zoomBy(1.4), '=': () => this.zoomBy(1.4), '-': () => this.zoomBy(1 / 1.4),
                    '0': () => this.fit(), '1': () => this.zoomActual(),
                    ArrowLeft: () => this.animateTo({ ...this.view, tx: this.view.tx + pan }, true),
                    ArrowRight: () => this.animateTo({ ...this.view, tx: this.view.tx - pan }, true),
                    ArrowUp: () => this.animateTo({ ...this.view, ty: this.view.ty + pan }, true),
                    ArrowDown: () => this.animateTo({ ...this.view, ty: this.view.ty - pan }, true) }[ev.key];
      if (act) { ev.preventDefault(); act(); }
    });
    let drag = null;
    host.addEventListener('mousedown', ev => {
      if (ev.button !== 0) return;
      cancelAnimationFrame(this._anim);
      this.setZoomActive(true);
      drag = { x: ev.clientX, y: ev.clientY, tx: this.view.tx, ty: this.view.ty, moved: false };
      host.classList.add('panning');
    });
    window.addEventListener('mousemove', ev => {
      if (!drag) return;
      const dx = ev.clientX - drag.x, dy = ev.clientY - drag.y;
      if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
      this.view.tx = drag.tx + dx;
      this.view.ty = drag.ty + dy;
      this.applyView();
    });
    window.addEventListener('mouseup', () => { host.classList.remove('panning'); setTimeout(() => { drag = null; }, 0); });
    host.addEventListener('click', () => { if (!drag || !drag.moved) { unpinTooltip(); this.onSelect(this.side, null); } });
  }

  // ── Tooltips (as in dataflow.js) ───────────────────────────────────────────

  nodeName(n) {
    if (n.kind === 'stage') return `#${n.S.g} ${n.S.fn} (${n.round.label})`;
    if (n.kind === 'pill') return `${n.name} (${n.planner ? 'created by the planner for' : 'input of'} ${n.round.label})`;
    return n.kind === 'app' ? `#${n.app.idx} ${n.app.fn}` : n.kind === 'in' ? `input ${n.input.name}` : `output ${n.output.name}`;
  }

  nodeTooltip(n) {
    const q = this.q;
    if (n.kind === 'stage') {
      if (n.S.st) return this.stageTooltip(n.S.st, n.round, n.S.stmt);
      return `<div class="tt-title"><span class="sw" style="background:${fnColor(n.S.fn)}"></span>${esc(n.S.fn)} <span class="muted">#${n.S.g}</span></div>` +
        `<div class="tt-sub">statement ${n.S.g} of plan ${esc(n.round.label)}: not run (no invocations)</div>` + noteHtml(n.S.note);
    }
    if (n.kind === 'pill') {
      return `<div class="tt-title">${esc(n.name)}</div><div class="tt-sub">${n.planner
        ? `created by the planner for ${esc(n.round.label)} (an input set of its plan)`
        : `input ${n.idx} of ${esc(n.round.label)}; where it comes from is not known`}</div>` +
        `<div class="tt-sub">read by ${n.outEdges.map(ed => esc(this.nodeName(ed.t))).join(', ')}</div>`;
    }
    if (n.kind !== 'app') {
      const isIn = n.kind === 'in';
      const name = isIn ? n.input.name : n.output.name;
      const eds = isIn ? n.outEdges : n.inEdges;
      let h = `<div class="tt-title">Composition ${isIn ? 'input' : 'output'} ${esc(name)}</div>`;
      h += `<div class="tt-sub">${isIn ? 'consumed by' : 'produced by'} ${eds.map(ed => esc(this.nodeName(isIn ? ed.t : ed.s))).join(', ')}</div>`;
      return h;
    }
    const a = n.app;
    let h = `<div class="tt-title"><span class="sw" style="background:${fnColor(a.fn)}"></span>${esc(this.nodeName(n))}` +
            `${a.outs.length ? ` → ${esc(a.outs.join(', '))}` : ''}<span class="tt-pin">${this.side} · click to select</span></div>`;
    h += `<div class="tt-sub">${a.by ? 'by ' + esc(a.by) : 'statement ' + a.idx + ' of ' + esc(q.composition || q.name)}</div>`;
    if (a.note) h += noteHtml(a.note) + '<div class="tt-section">Execution</div>';
    const ids = a.nodes.ids.length <= 12 ? a.nodes.ids.join(', ') : `${a.nodes.ids.slice(0, 12).join(', ')}, …`;
    h += '<table>';
    h += `<tr><td class="k">Invocations</td><td>${fmtStat(a.inv, fmtNum)}</td></tr>`;
    h += `<tr><td class="k">Nodes</td><td>${a.nodes.ids.length ? esc(ids) : '–'}</td></tr>`;
    if (a.lat) {
      h += `<tr><td class="k">Execution latency</td><td>${fmtStat(a.lat.wall, fmtMs)} <span class="muted">wall clock, ` +
           `${fmtMs(a.lat.start.mean)} → ${fmtMs(a.lat.end.mean)}</span></td></tr>`;
      h += `<tr><td class="k">Per invocation</td><td>mean ${fmtMs(a.lat.inv.mean)} <span class="muted">(min ${fmtMs(a.lat.inv.min)}, max ${fmtMs(a.lat.inv.max)})</span></td></tr>`;
    }
    if (a.mem) {
      h += `<tr><td class="k">Max memory</td><td>${fmtStat(a.mem.peak, fmtBytes)} <span class="muted">largest invocation</span></td></tr>`;
      h += `<tr><td class="k">Sum over invocations</td><td>${fmtStat(a.mem.sum, fmtBytes)}</td></tr>`;
    }
    h += '</table>';
    h += '<div class="tt-section">Data sets <span class="muted">(totals · per invocation least – most)</span></div>';
    h += '<table><tr><th>set</th><th>bound to</th><th class="num">items</th><th class="num">size</th>' +
         '<th class="num">items / inv</th><th class="num">size / inv</th></tr>';
    a.sets.forEach(s => {
      const label = `<span class="muted">${s.kind}</span> ${esc(s.name)}`;
      const binding = s.binding ? esc(s.binding) : '<span class="muted">unbound</span>';
      if (s.traced) {
        h += `<tr><td>${label}</td><td>${binding}</td><td class="num">${fmtStat(s.items, fmtNum)}</td>` +
             `<td class="num">${fmtStat(s.size, fmtBytes)}</td><td class="num">${fmtRange(s.invItems, fmtNum)}</td>` +
             `<td class="num">${fmtRange(s.invSize, fmtBytes)}</td></tr>`;
      } else if (s.estimate) {
        h += `<tr><td>${label}</td><td>${binding}</td><td class="num est">≈ ${fmtStat(s.items, fmtNum)}</td>` +
             `<td class="num est">≈ ${fmtStat(s.size, fmtBytes)}</td><td class="num muted" colspan="2">estimated</td></tr>`;
      } else {
        h += `<tr><td>${label}</td><td>${binding}</td><td class="num muted" colspan="4">not traced</td></tr>`;
      }
    });
    h += '</table>';
    if (a.lat && a.lat.phases.length) {
      const total = a.lat.phases.reduce((acc, p) => acc + p.mean, 0) || 1;
      h += '<div class="tt-section">Mean phase durations per invocation</div><div class="phase-bar">' +
           a.lat.phases.map(p => `<span style="width:${100 * p.mean / total}%;background:${p.color}"></span>`).join('') +
           '</div><table>' + a.lat.phases.map(p => `<tr><td><span class="sw" style="background:${p.color}"></span></td><td>${esc(p.label)}</td>` +
           `<td class="num">${fmtMs(p.mean)}</td><td class="num muted">max ${fmtMs(p.max)}</td></tr>`).join('') + '</table>';
    }
    return h;
  }

  edgeTooltip(ed) {
    const e = ed.e;
    const target = ed.t.kind === 'app' || ed.t.kind === 'stage' ? `${esc(this.nodeName(ed.t))} · <b>${esc(e.param)}</b>` : `composition output ${esc(e.set)}`;
    let h = `<div class="tt-title"><span class="sw" style="background:${distColor(e.dist)}"></span>${esc(e.set)} → ${target}</div>`;
    h += `<div class="tt-sub">from ${esc(this.nodeName(ed.s))}${e.dist ? ` · distribution <b>${esc(e.dist)}</b>` : ''}</div>`;
    if (e.via && e.via.length > 1) {
      h += `<div class="tt-section">Passed through ${e.via.length - 1} planner call${e.via.length === 2 ? '' : 's'}</div>` +
           `<div class="tt-via">${e.via.map(v => `<span class="mono">${esc(v.set)}</span> <span class="muted">${esc(v.where)}</span>`).join(' → ')}</div>`;
    }
    if (!e.traced || !e.size) return h + '<div class="tt-note">No data recorded for this edge.</div>';
    h += '<table>';
    h += `<tr><td class="k">Size</td><td>${fmtStat(e.size, fmtBytes)}</td></tr>`;
    h += `<tr><td class="k">Items</td><td>${fmtStat(e.items, fmtNum)}</td></tr>`;
    if ((ed.t.kind === 'app' || ed.t.kind === 'stage') && e.invItems) h += `<tr><td class="k">Per invocation</td><td>${fmtRange(e.invItems, fmtNum)} items · ${fmtRange(e.invSize, fmtBytes)}</td></tr>`;
    h += '</table>';
    if (e.shared > 1) h += `<div class="tt-note">${esc(e.param)} is fed by ${e.shared} sets; the values are for the combined input set.</div>`;
    if (e.dist === 'all' && ed.t.kind !== 'out') h += '<div class="tt-note">Distribution <b>all</b>: every invocation receives the whole set, so the total counts it once per invocation.</div>';
    return h;
  }
}
