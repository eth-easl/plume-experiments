"""Per-run summaries for the dashboard: steps (function applications), phase totals and key figures.

A *step* is one function application: the invocations sharing a parent and a child group. Its key
is `"<parent record index>:<group>"`, the same key `layout.layout_run` gives every invocation as
`step`, so the dashboard can relate timeline bars and dataflow nodes.

- In the root composition, child group `g` is the composition's statement `g`.
- A metafunction application (an invocation with a `<id>::planner` child) is a step of kind
  `meta`: its cost is the planner run (its phases, span and data are taken from the planner
  child), and its `plan` is the composition the planner returned (the next section, e.g. `q3_r1`).
- The steps of a returned plan belong to that plan's section.
- Every step records `top`, the root child group its invocations descend from, which is the
  application of the root composition (the dataflow node) it is part of.
"""

from .config import Config
from . import ddsl
from .ddsl import Composition
from .layout import _bars, _extent, _r3, _structure
from .model import Run


def _union(intervals: list[tuple[float, float]]) -> float:
    """Total length covered by the intervals."""
    total, cur_s, cur_e = 0.0, None, None
    for s, e in sorted(intervals):
        if cur_e is None or s > cur_e:
            if cur_e is not None:
                total += cur_e - cur_s
            cur_s, cur_e = s, e
        else:
            cur_e = max(cur_e, e)
    if cur_e is not None:
        total += cur_e - cur_s
    return total


def run_latency(run: Run, ts_names: list[str], cfg: Config) -> float | None:
    """Traced latency of a run: the extent of its root invocation (ms)."""
    root = next((inv for inv in run.invocations if inv.parent is None), None)
    if root is None or root.ts is None:
        return None
    index = {n: i for i, n in enumerate(ts_names)}
    start, end = _extent(*_bars(root, cfg, index))
    if start is None or end is None:
        return None
    return _r3(max(0.0, end - start))


def summarize(run: Run, ts_names: list[str], cfg: Config, comp: Composition | None = None) -> dict:
    index = {n: i for i, n in enumerate(ts_names)}
    invs = run.invocations
    if not invs:
        return {"steps": [], "sections": [], "phases": [], "kpi": {}}
    children, planner_of, is_section, section_of = _structure(invs)
    folded = set(planner_of.values())
    has_ts = run.has_ts

    # Sections in pre-order (the root composition and every returned plan)
    # The root child group each invocation descends from
    top: list[int | None] = []
    for inv in invs:
        if inv.parent is None:
            top.append(None)
        elif invs[inv.parent].parent is None:
            top.append(inv.group)
        else:
            top.append(top[inv.parent])

    # A plan's depth: the number of plans it is nested in, plus one (the root composition has 0)
    sec_idx: dict[int, int] = {}
    sections = []
    for i, inv in enumerate(invs):
        if not is_section[i]:
            continue
        sec_idx[i] = len(sections)
        start = end = None
        if has_ts:
            start, end = _extent(*_bars(inv, cfg, index))
        planned_by = parent_sec = None
        if inv.parent is not None:
            meta = invs[inv.parent]
            planned_by = None if meta.parent is None else f"{meta.parent}:{meta.group}"
            parent_sec = sec_idx.get(section_of[inv.parent])
        sections.append({"label": inv.id, "kind": "root" if inv.parent is None else "plan",
                         "start": None if start is None else _r3(start),
                         "end": None if end is None or start is None else _r3(max(start, end)),
                         "planner": None, "steps": 0, "top": top[i], "inv": i,
                         "depth": 0 if parent_sec is None else sections[parent_sec]["depth"] + 1,
                         "plannedBy": planned_by})

    steps: dict[str, dict] = {}
    n_bars = len(cfg.bars)
    phase_intervals: list[list[tuple[float, float]]] = [[] for _ in range(n_bars)]
    busy_intervals: list[tuple[float, float]] = []
    for i, inv in enumerate(invs):
        if inv.parent is None or is_section[i] or i in folded:
            continue
        key = f"{inv.parent}:{inv.group}"
        st = steps.get(key)
        if st is None:
            sec = sec_idx[section_of[i]]
            st = steps[key] = {
                "key": key, "fn": inv.id, "kind": "meta" if i in planner_of else "app",
                "section": sec, "group": inv.group, "top": top[i], "order": i, "label": None, "note": None,
                "plan": None, "n": 0, "nodes": set(), "remote": 0,
                "start": None, "end": None, "sumSpan": 0.0, "maxSpan": 0.0, "_spans": [],
                "phases": [0.0] * n_bars, "itemsIn": 0, "bytesIn": 0, "memPeak": None, "memSum": 0,
                "_inputs": [],
            }
            sections[sec]["steps"] += 1
        # A metafunction application costs its planner run
        src = invs[planner_of[i]] if i in planner_of else inv
        if i in planner_of:
            st["plan"] = next((invs[c].id for c in children[i] if is_section[c]), None)
        st["n"] += 1
        st["nodes"].add(inv.node)
        if src.data:
            st["itemsIn"] += sum(d.items for d in src.data)
            st["bytesIn"] += sum(d.size for d in src.data)
            for k, d in enumerate(src.data):  # per input set (data entry): totals and per-invocation range
                if k == len(st["_inputs"]):
                    st["_inputs"].append({"items": 0, "size": 0, "invItems": [d.items, d.items], "invSize": [d.size, d.size]})
                agg = st["_inputs"][k]
                agg["items"] += d.items
                agg["size"] += d.size
                agg["invItems"] = [min(agg["invItems"][0], d.items), max(agg["invItems"][1], d.items)]
                agg["invSize"] = [min(agg["invSize"][0], d.size), max(agg["invSize"][1], d.size)]
        if src.max_mem:
            st["memPeak"] = max(st["memPeak"] or 0, src.max_mem)
            st["memSum"] += src.max_mem
        if not has_ts:
            continue
        if cfg.remote and inv.ts[index[cfg.remote]]:
            st["remote"] += 1
        phases, s, e = _bars(src, cfg, index)
        if i in planner_of:
            # Like the timeline bar: the application's own phases (e.g. planning) and the planner
            # run's; the application's span would cover the whole plan it returns
            own, _, _ = _bars(inv, cfg, index)
            phases = [a or b for a, b in zip(own, phases)]
            s = e = None
        s, e = _extent(phases, s, e)
        if s is None or e is None:
            continue
        e = max(s, e)
        st["_spans"].append((s, e))
        busy_intervals.append((s, e))
        st["sumSpan"] += e - s
        st["maxSpan"] = max(st["maxSpan"], e - s)
        st["start"] = s if st["start"] is None else min(st["start"], s)
        st["end"] = e if st["end"] is None else max(st["end"], e)
        for b, p in enumerate(phases):
            if p:
                st["phases"][b] += p[1] - p[0]
                phase_intervals[b].append((p[0], p[1]))

    # Labels: the statements of the root composition and of the recorded plans (format v3) are named by
    # the sets they produce; plume's `//` note above a statement says what it computes
    section_comps: dict[int, Composition | None] = {}

    def comp_of(sec_idx: int) -> Composition | None:
        if sec_idx not in section_comps:
            sec = sections[sec_idx]
            c = None
            if sec["kind"] == "root":
                c = comp
            elif sec["inv"] in run.plans:
                try:
                    c = ddsl.parse(run.plans[sec["inv"]], source=sec["label"]).compositions.get(sec["label"])
                except ddsl.DdslError:
                    c = None
            section_comps[sec_idx] = c
        return section_comps[sec_idx]

    for st in steps.values():
        c = comp_of(st["section"])
        # A composition that does not fit the trace names nothing
        stmt = c.statements[st["group"]] if c is not None and st["group"] < len(c.statements) \
            and c.statements[st["group"]].func == st["fn"] else None
        if stmt is not None:
            st["note"] = ddsl.parse_note(stmt.note)
        if st["kind"] == "meta":
            st["label"] = f"→ {st['plan']}" if st["plan"] else None
            if st["plan"]:
                for sec in sections:
                    if sec["label"] == st["plan"] and sec["planner"] is None:
                        sec["planner"] = _r3(st["sumSpan"])
                        break
        elif stmt is not None:
            outs = list(stmt.outputs.values())
            st["label"] = ", ".join(outs) if outs else None

    out_steps = []
    for st in sorted(steps.values(), key=lambda s: s["order"]):
        spans = st.pop("_spans")
        st["inputs"] = st.pop("_inputs")
        st["nodes"] = sorted(st["nodes"])
        st["busy"] = _r3(_union(spans))
        st["wall"] = None if st["start"] is None else _r3(st["end"] - st["start"])
        for k in ("start", "end"):
            st[k] = None if st[k] is None else _r3(st[k])
        st["sumSpan"] = _r3(st["sumSpan"])
        st["maxSpan"] = _r3(st["maxSpan"])
        st["phases"] = [_r3(v) for v in st["phases"]]
        out_steps.append(st)

    phases = [{"label": bar.label, "color": bar.face,
               "sum": _r3(sum(st["phases"][b] for st in out_steps)),
               "wall": _r3(_union(phase_intervals[b]))}
              for b, bar in enumerate(cfg.bars)]

    plan_secs = [s for s in sections if s["kind"] == "plan"]
    mem = [st["memPeak"] for st in out_steps if st["memPeak"]]
    kpi = {
        "latency": run_latency(run, ts_names, cfg),
        "invocations": sum(st["n"] for st in out_steps if st["kind"] == "app"),
        "steps": sum(1 for st in out_steps if st["kind"] == "app"),
        "nodes": len({n for st in out_steps for n in st["nodes"]}),
        "bytesIn": sum(st["bytesIn"] for st in out_steps if st["kind"] == "app"),
        "itemsIn": sum(st["itemsIn"] for st in out_steps if st["kind"] == "app"),
        "memPeak": max(mem) if mem else None,
        "rounds": len(plan_secs),
        "planning": _r3(sum(st["sumSpan"] for st in out_steps if st["kind"] == "meta")),
        "busy": _r3(_union(busy_intervals)),
        "work": _r3(sum(st["sumSpan"] for st in out_steps)),
    }
    return {"steps": out_steps, "sections": sections, "phases": phases, "kpi": kpi}


def plans(summary: dict) -> dict[int, list[dict]]:
    """The plans returned by the metafunction applications of the root composition, by the application's
    statement (root child group): every round in execution order with its depth, its steps (without
    the nested metafunction applications) and the nested application that planned the next round."""
    by_top: dict[int, list[dict]] = {}
    steps_of: dict[int, list[dict]] = {}
    for st in summary["steps"]:
        steps_of.setdefault(st["section"], []).append(st)
    for si, sec in enumerate(summary["sections"]):
        if sec["kind"] != "plan" or sec["top"] is None:
            continue
        own = steps_of.get(si, [])
        nested = [st for st in own if st["kind"] == "meta"]
        by_top.setdefault(sec["top"], []).append({
            **{k: sec[k] for k in ("label", "depth", "start", "end", "planner", "plannedBy", "inv")},
            "steps": [st for st in own if st["kind"] != "meta"],
            "next": [{"key": st["key"], "plan": st["plan"], "fn": st["fn"], "time": st["sumSpan"]} for st in nested],
        })
    return by_top

