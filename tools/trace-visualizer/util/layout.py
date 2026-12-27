"""Turns decoded runs into the bar/slot layout consumed by the HTML viewer."""

from .config import Config, Ref
from .model import Run

US_PER_MS = 1000


def _resolve(refs: list[Ref], ts: list[int], index: dict[str, int]) -> float | None:
    """Value of the first reference that is set (non-zero timestamp or any literal), in ms."""
    for r in refs:
        if isinstance(r, str):
            v = ts[index[r]]
            if v:
                return v / US_PER_MS
        else:
            return r / US_PER_MS
    return None


def _find_slot(start: float, end: float, busy_until: list[float]) -> int:
    for i, t in enumerate(busy_until):
        if start > t:
            busy_until[i] = end
            return i
    busy_until.append(end)
    return len(busy_until) - 1


def _r3(v: float) -> float:
    return round(v, 3)


def _bars(inv, cfg: Config, index: dict[str, int]):
    """The invocation's phases (one per config bar, None if unset) and its span, or None for unset ends."""
    phases = []
    for bar in cfg.bars:
        s = _resolve(bar.start, inv.ts, index)
        e = _resolve(bar.end, inv.ts, index)
        phases.append(None if s is None or e is None else [_r3(min(s, e)), _r3(e)])
    return phases, _resolve(cfg.span_start, inv.ts, index), _resolve(cfg.span_end, inv.ts, index)


def _extent(phases, start, end):
    """The span, falling back to the extent of the phases for an unset end."""
    present = [p for p in phases if p]
    if start is None:
        start = min((p[0] for p in present), default=None)
    if end is None:
        end = max((p[1] for p in present), default=None)
    return start, end


def _structure(invs):
    """Sections, metafunction planners and the section each invocation belongs to.

    A metafunction application is an invocation with a leaf child `<id>::planner` (the planner
    run); that child is folded into the application's bar. Sections are the root and every other
    invocation with children that is not a metafunction application (the plans returned by
    planners, registered compositions). Every invocation belongs to the closest section above it.
    """
    children: dict[int, list[int]] = {}
    for i, inv in enumerate(invs):
        if inv.parent is not None:
            children.setdefault(inv.parent, []).append(i)
    planner_of = {}
    for i, inv in enumerate(invs):
        for c in children.get(i, []):
            if invs[c].id == f"{inv.id}::planner" and c not in children:
                planner_of[i] = c
                break
    is_section = [inv.parent is None or (i in children and i not in planner_of)
                  for i, inv in enumerate(invs)]
    # Records are in pre-order, so a parent's section is known before its children's
    section_of = []
    for i, inv in enumerate(invs):
        section_of.append(section_of[inv.parent] if inv.parent is not None else i)
        if is_section[i]:
            section_of[i] = i
    return children, planner_of, is_section, section_of


def layout_run(run: Run, ts_names: list[str], cfg: Config, root_label: str | None = None) -> dict:
    index = {name: i for i, name in enumerate(ts_names)}
    invs = run.invocations
    children, planner_of, is_section, section_of = _structure(invs)
    folded = set(planner_of.values())

    # Every (parent, group) pair gets a run-wide group id, numbered in pre-order
    group_ids: dict[tuple[int, int], int] = {}
    group_sizes: dict[int, int] = {}

    # Sections in pre-order, with their extent (the span of their own invocation)
    sections: dict[int, dict] = {}
    for i, inv in enumerate(invs):
        if not is_section[i] or inv.ts is None:
            continue
        start, end = _extent(*_bars(inv, cfg, index))
        label = root_label if inv.parent is None and root_label else inv.id
        sections[i] = {"label": label, "start": None if start is None else _r3(start),
                       "end": None if end is None or start is None else _r3(max(start, end)),
                       "invocations": []}

    for i, inv in enumerate(invs):
        if inv.ts is None or is_section[i] or i in folded:
            continue  # no timing information, drawn as a section, or part of its application's bar
        if inv.id in cfg.ignore:
            continue
        phases, start, end = _bars(inv, cfg, index)
        if i in planner_of:
            # Phases the application lacks are taken from its planner run
            p_phases, _, _ = _bars(invs[planner_of[i]], cfg, index)
            phases = [a or b for a, b in zip(phases, p_phases)]
        start, end = _extent(phases, start, end)
        if start is None or end is None:
            continue  # nothing recorded for this invocation

        group = child_index = None
        if inv.parent is not None:
            key = (inv.parent, inv.group)
            group = group_ids.setdefault(key, len(group_ids))
            child_index = group_sizes.get(group, 0)
            group_sizes[group] = child_index + 1

        plan = None
        if i in planner_of:
            plan = next((invs[c].id for c in children[i] if is_section[c]), None)

        sections[section_of[i]]["invocations"].append({
            "id": inv.id,
            "group_index": inv.group if inv.parent is not None else None,
            "child_index": child_index,
            "group": group,
            "step": None if inv.parent is None else f"{inv.parent}:{inv.group}",  # see summary.py
            "slot": 0,
            "start": _r3(start),
            "end": _r3(max(start, end)),
            "on_remote": bool(cfg.remote and inv.ts[index[cfg.remote]]),
            "node_id": inv.node,
            "data": None if inv.data is None else [[d.items, d.size] for d in inv.data],
            "phases": phases,
            "plan": plan,
        })

    # Pack every section into its own rows: by group (tree order), longest first, then greedily
    out_sections, invocations, num_slots = [], [], 0
    for sec in sections.values():
        sec_invs = sec.pop("invocations")
        if not sec_invs and sec["start"] is None:
            continue  # nothing to draw
        sec_invs.sort(key=lambda x: (x["group"] if x["group"] is not None else float("inf"),
                                     -(x["end"] - x["start"])))
        busy_until: list[float] = []
        for inv in sec_invs:
            inv["slot"] = _find_slot(inv["start"], inv["end"], busy_until)
            inv["section"] = len(out_sections)
            inv["group_size"] = group_sizes[inv["group"]] if inv["group"] is not None else None
        sec["num_slots"] = len(busy_until) or 1
        num_slots += sec["num_slots"]
        out_sections.append(sec)
        invocations.extend(sec_invs)

    ends = [i["end"] for i in invocations] + [s["end"] for s in out_sections if s["end"] is not None]
    return {
        "invocations": invocations,
        "sections": out_sections,
        "num_slots": num_slots or 1,
        "max_time": _r3(max(ends, default=0)),
    }
