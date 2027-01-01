"""Local web server for the interactive trace dashboard (`tracevis.py serve`).

Serves the dashboard page (templates/dashboard/) and a small JSON API over the trace files found
below one or more result directories. Traces are decoded on first use and kept in an LRU cache.
Composition files (`*.ddsl`) and `timings.txt` are taken from the trace's directory. The SQL text of a
query is `<query>.sql` in the trace's directory if there is one, else `<root>/<suite>/queries/<query>.sql`
below a query root (`--queries`; default: the plume checkout next to this repository), with the suite
(tpch, tpcds, ...) from the run records in `runs/*.json`.

API (all GET, JSON):
    /api/traces[?rescan=1]                 discovered traces
    /api/trace?id=ID                       queries of a trace with per-run latencies
    /api/query?id=ID&q=QUERY&run=N         timeline layout, summary and dataflow of one run
    /api/sql?id=ID&q=QUERY                 the query's SQL text and where it was found
"""

import gzip
import json
import mimetypes
import re
import threading
import time
import traceback
from collections import OrderedDict
from dataclasses import dataclass, field, replace
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

from . import dataflow, ddsl, summary, trace_format
from .config import Config
from .layout import layout_run
from .model import Trace

STATIC_DIR = Path(__file__).parent / "templates" / "dashboard"
TRACE_SUFFIXES = (".plmt", ".plmt.gz", ".plmt.xz")
# The plume checkout next to this repository (…/plume-experiments/tools/trace-visualizer/util/server.py)
DEFAULT_QUERY_ROOTS = [Path(__file__).resolve().parents[3].parent / "plume" / "benchmarks"]


def _suite_of(trace_dir: Path) -> str | None:
    """The benchmark suite of a result directory: from its newest run record, else a tpch/tpcds path part."""
    runs = sorted((trace_dir / "runs").glob("*.json"), reverse=True)
    for rec in runs:
        try:
            suite = json.loads(rec.read_text()).get("suite")
        except (OSError, ValueError, AttributeError):
            continue
        if suite:
            return str(suite)
    for part in reversed(trace_dir.parts):
        m = re.fullmatch(r"(tpch|tpcds|tpc-h|tpc-ds)", part.lower()) or re.match(r"(tpch|tpcds)[_-]", part.lower())
        if m:
            return m.group(1).replace("-", "")
    return None


def _run_record(trace_dir: Path) -> dict | None:
    """What the benchmark runner recorded about the run (the newest `runs/*.json`): suite, scale factor,
    start and end, host, planner config and per query the checksum failures and planning times."""
    recs = sorted((trace_dir / "runs").glob("*.json"), reverse=True)
    for rec in recs:
        try:
            d = json.loads(rec.read_text())
        except (OSError, ValueError):
            continue
        if not isinstance(d, dict):
            continue
        keep = ("runId", "suite", "scaleFactor", "benchmarkType", "configName", "startedAt", "finishedAt",
                "host", "tag", "plannerConfig", "benchmarkConfig")
        out = {k: d.get(k) for k in keep if d.get(k) not in (None, "")}
        out["file"] = rec.name
        out["records"] = len(recs)
        out["queries"] = {}
        for inv in d.get("invocations") or []:
            if isinstance(inv, dict) and inv.get("name"):
                out["queries"][inv["name"]] = {k: inv.get(k) for k in ("checksumFailures", "hasChecksum", "planningMs")}
        return out
    return None


def _find_ci(directory: Path, name: str) -> Path | None:
    """directory/name, the name compared case-insensitively (tpch has both q3.sql and Q10.sql)."""
    exact = directory / name
    if exact.is_file():
        return exact
    if not directory.is_dir():
        return None
    low = name.lower()
    return next((p for p in directory.iterdir() if p.name.lower() == low and p.is_file()), None)


def _natural_key(name: str):
    return [int(p) if p.isdigit() else p.lower() for p in re.split(r"(\d+)", name)]


@dataclass
class TraceFile:
    id: str
    path: Path
    label: str  # the experiment directory, or the file name for a file not called `traces.*`
    group: str  # the directory above the experiment, relative to the root
    mode: str | None  # "static" / "adaptive", guessed from the label

    def to_json(self, loaded: bool) -> dict:
        return {"id": self.id, "label": self.label, "group": self.group, "mode": self.mode,
                "size": self.path.stat().st_size, "loaded": loaded}


@dataclass
class Bundle:
    trace: Trace
    prog: ddsl.Program
    timings: dict[str, list[float]]
    warnings: list[str] = field(default_factory=list)
    record: dict | None = None


def _stem(path: Path) -> str:
    name = path.name
    for suf in TRACE_SUFFIXES:
        if name.endswith(suf):
            return name[: -len(suf)]
    return path.stem


def discover(roots: list[Path]) -> dict[str, TraceFile]:
    found: dict[str, TraceFile] = {}
    for root in roots:
        files = [root] if root.is_file() else sorted(
            p for p in root.rglob("*") if p.is_file() and p.name.endswith(TRACE_SUFFIXES))
        for p in files:
            base = root.parent if root.is_file() else root
            rel = p.relative_to(base).as_posix()
            tid = rel if len(roots) == 1 else f"{root.name}/{rel}"
            exp_dir = p.parent
            label = exp_dir.name if _stem(p) == "traces" else f"{exp_dir.name}/{_stem(p)}"
            group = exp_dir.parent.relative_to(base).as_posix() if exp_dir != base else ""
            if group == ".":
                group = ""
            low = label.lower()
            mode = "adaptive" if "adaptive" in low else "static" if "static" in low else None
            found[tid] = TraceFile(tid, p, label, group, mode)
    return dict(sorted(found.items(), key=lambda kv: (_natural_key(kv[1].group), _natural_key(kv[1].label))))


class _LRU:
    def __init__(self, size: int):
        self.size = max(1, size)
        self.items: OrderedDict = OrderedDict()
        self.lock = threading.Lock()

    def get(self, key):
        with self.lock:
            if key in self.items:
                self.items.move_to_end(key)
                return self.items[key]
        return None

    def put(self, key, value):
        with self.lock:
            self.items[key] = value
            self.items.move_to_end(key)
            while len(self.items) > self.size:
                self.items.popitem(last=False)

    def __contains__(self, key):
        with self.lock:
            return key in self.items


class ApiError(Exception):
    def __init__(self, status: HTTPStatus, msg: str):
        super().__init__(msg)
        self.status = status


class Store:
    """Discovered traces, decoded on demand."""

    def __init__(self, roots: list[Path], cfg: Config, cache_size: int, query_roots: list[Path] | None = None):
        self.roots = roots
        self.query_roots = DEFAULT_QUERY_ROOTS if query_roots is None else query_roots
        self.cfg = cfg
        self.files = discover(roots)
        self.bundles = _LRU(cache_size)
        self.payloads = _LRU(256)
        self.locks: dict[str, threading.Lock] = {}
        self.locks_lock = threading.Lock()

    def rescan(self) -> None:
        self.files = discover(self.roots)

    def file(self, tid: str) -> TraceFile:
        f = self.files.get(tid)
        if f is None:
            raise ApiError(HTTPStatus.NOT_FOUND, f"unknown trace {tid!r}")
        return f

    def bundle(self, tid: str) -> Bundle:
        f = self.file(tid)
        b = self.bundles.get(tid)
        if b is not None:
            return b
        with self.locks_lock:
            lock = self.locks.setdefault(tid, threading.Lock())
        with lock:  # decode every trace only once, even with concurrent requests
            b = self.bundles.get(tid)
            if b is not None:
                return b
            t0 = time.time()
            try:
                trace = trace_format.read(str(f.path))
            except (trace_format.TraceFormatError, OSError) as e:
                raise ApiError(HTTPStatus.UNPROCESSABLE_ENTITY, f"cannot read {f.path}: {e}") from None
            warnings = []
            unknown = self.cfg.referenced_names() - set(trace.ts_names)
            if unknown and trace.ts_names:
                warnings.append("config references timestamps not in the trace (treated as unset): "
                                + ", ".join(sorted(unknown)))
            try:
                prog = ddsl.read([str(f.path.parent)])
            except (ddsl.DdslError, OSError) as e:
                warnings.append(f"compositions not loaded: {e}")
                prog = ddsl.Program()
            timings = {}
            tpath = f.path.parent / "timings.txt"
            if tpath.exists():
                try:
                    timings = dataflow.read_timings(str(tpath))
                except (OSError, ValueError) as e:
                    warnings.append(f"timings not loaded: {e}")
            b = Bundle(trace, prog, timings, warnings, _run_record(f.path.parent))
            self.bundles.put(tid, b)
            print(f"  loaded {f.id} in {time.time() - t0:.1f}s", flush=True)
            return b

    def _cfg_for(self, b: Bundle) -> Config:
        """The config, with references to timestamps the trace lacks dropped (treated as unset)."""
        names = set(b.trace.ts_names)
        if not b.trace.ts_names or self.cfg.referenced_names() <= names:
            return self.cfg
        known = lambda refs: [r for r in refs if not isinstance(r, str) or r in names]
        return Config(bars=[replace(bar, start=known(bar.start), end=known(bar.end)) for bar in self.cfg.bars],
                      span_start=known(self.cfg.span_start), span_end=known(self.cfg.span_end),
                      remote=self.cfg.remote if self.cfg.remote in names else None, ignore=self.cfg.ignore)

    # ── Endpoints ────────────────────────────────────────────────────────────

    def api_traces(self, params) -> dict:
        if params.get("rescan"):
            self.rescan()
        return {
            "roots": [str(r) for r in self.roots],
            "traces": [f.to_json(f.id in self.bundles) for f in self.files.values()],
            "bars": [{"label": b.label, "face": b.face, "edge": b.edge} for b in self.cfg.bars],
        }

    def api_trace(self, params) -> dict:
        tid = _param(params, "id")
        b = self.bundle(tid)
        cfg = self._cfg_for(b)
        queries = []
        for name in sorted(set(b.trace.queries), key=_natural_key):
            runs = b.trace.queries[name]
            queries.append({
                "name": name,
                "runs": [summary.run_latency(r, b.trace.ts_names, cfg) if r.has_ts else None for r in runs],
                "invocations": [len(r.invocations) for r in runs],
                "timings": b.timings.get(name),
                "composition": name in b.prog.compositions,
            })
        f = self.file(tid)
        return {"id": tid, "label": f.label, "group": f.group, "mode": f.mode, "path": str(f.path),
                "queries": queries, "warnings": b.warnings, "record": b.record}

    def _run(self, tid: str, q: str, run: int):
        b = self.bundle(tid)
        runs = b.trace.queries.get(q)
        if runs is None:
            raise ApiError(HTTPStatus.NOT_FOUND, f"query {q!r} not in {tid}")
        if not 0 <= run < len(runs):
            raise ApiError(HTTPStatus.NOT_FOUND, f"run {run} out of range (0..{len(runs) - 1})")
        return b, runs[run]

    def summary(self, tid: str, q: str, run: int) -> dict:
        key = ("summary", tid, q, run)
        s = self.payloads.get(key)
        if s is None:
            b, r = self._run(tid, q, run)
            s = summary.summarize(r, b.trace.ts_names, self._cfg_for(b), b.prog.compositions.get(q))
            self.payloads.put(key, s)
        return s

    def api_sql(self, params) -> dict:
        """The SQL text of a query, without decoding the trace."""
        tid, q = _param(params, "id"), _param(params, "q")
        if not re.fullmatch(r"[\w.-]+", q):
            raise ApiError(HTTPStatus.BAD_REQUEST, f"bad query name {q!r}")
        d = self.file(tid).path.parent
        suite = _suite_of(d)
        name = q + ".sql"
        candidates = [d]
        for root in self.query_roots:
            if suite:
                candidates += [root / suite / "queries", root / suite]
            candidates.append(root)  # a query directory given directly
        searched = []
        for c in candidates:
            path = _find_ci(c, name)
            if path is not None:
                try:
                    text = path.read_text(errors="replace")
                except OSError:
                    continue
                return {"query": q, "suite": suite, "sql": text, "source": str(path)}
            searched.append(str(c / name))
        return {"query": q, "suite": suite, "sql": None, "searched": searched}

    def api_query(self, params) -> bytes:
        tid, q, run = _param(params, "id"), _param(params, "q"), int(_param(params, "run", "0"))
        key = ("query", tid, q, run)
        cached = self.payloads.get(key)
        if cached is not None:
            return cached
        b, r = self._run(tid, q, run)
        cfg = self._cfg_for(b)
        warnings: list[str] = []
        comp = b.prog.compositions.get(q)
        flow = dataflow.build_query(q, [r], comp, b.prog, b.trace.ts_names, cfg, None, warnings)
        flow["warnings"] = [w.split(":", 1)[1].strip() if w.startswith(q + ":") else w for w in warnings
                            if comp is not None or "no composition found" not in w]
        sm = self.summary(tid, q, run)
        # Metafunction applications: the plans their planners returned (from the trace; their compositions
        # are not logged, so the data flow inside the plans is unknown)
        rounds = summary.plans(sm)
        _attach_plan_sources(rounds, r, comp)
        for app in flow["apps"]:
            if app["idx"] in rounds:
                app["plans"] = rounds[app["idx"]]
        flow["params"] = {name: fn.params for name, fn in b.prog.functions.items()}
        out = {
            "id": tid, "query": q, "run": run,
            "layout": layout_run(r, b.trace.ts_names, cfg, q) if r.has_ts else None,
            "summary": sm,
            "dataflow": flow,
        }
        data = _encode(out)
        self.payloads.put(key, data)
        return data

def _plan_json(prog: ddsl.Program, comp: ddsl.Composition) -> dict:
    """The statements of a composition, as the dashboard draws the data flow inside a plan."""
    statements = []
    for st in comp.statements:
        fn = prog.functions.get(st.func)
        statements.append({
            "func": st.func, "meta": bool(fn and fn.meta),
            "params": fn.params if fn else None,
            "args": [{"param": a.param, "dist": a.dist, "sources": a.sources} for a in st.args if a.param not in st.passed],
            "passed": st.passed, "outputs": st.outputs, "by": st.by, "note": ddsl.parse_note(st.note),
        })
    return {"inputs": comp.inputs, "outputs": comp.outputs, "statements": statements}


def _attach_plan_sources(rounds: dict[int, list[dict]], run, root_comp: ddsl.Composition | None) -> None:
    """Adds to every round the composition its planner returned (if the trace has it, format v3) and the
    sets the planning metafunction application passed to it (its first inputs). A plan whose statements
    do not fit the round's child groups is dropped (with a note), so no wrong data flow is drawn."""
    invs = run.invocations
    parsed: dict[int, tuple[ddsl.Program, ddsl.Composition] | None] = {}

    def comp_at(idx: int):
        if idx not in parsed:
            parsed[idx] = None
            if invs[idx].parent is None:
                if root_comp is not None:
                    parsed[idx] = (ddsl.Program(), root_comp)
            elif idx in run.plans:
                try:
                    prog = ddsl.parse(run.plans[idx], source=invs[idx].id)
                    comp = prog.compositions.get(invs[idx].id)
                    parsed[idx] = (prog, comp) if comp is not None else None
                except ddsl.DdslError:
                    parsed[idx] = None
        return parsed[idx]

    for rs in rounds.values():
        for rd in rs:
            rd["plan"] = rd["passed"] = rd["planNote"] = None
            pc = comp_at(rd["inv"])
            if pc is None:
                if run.plans:
                    rd["planNote"] = "no plan recorded for this round"
                continue
            prog, comp = pc
            groups: dict[int, str] = {}
            for inv in invs:
                if inv.parent == rd["inv"]:
                    groups.setdefault(inv.group, inv.id)
            bad = [g for g, fn in groups.items() if g >= len(comp.statements) or comp.statements[g].func != fn]
            if bad:
                rd["planNote"] = (f"the plan's statements do not fit the trace (child group {bad[0]}); "
                                  "traces from before the empty-group fix shift groups after statements without invocations")
                continue
            rd["plan"] = _plan_json(prog, comp)
            if rd["plannedBy"]:
                parent_idx, g = (int(x) for x in rd["plannedBy"].split(":"))
                parent = comp_at(parent_idx)
                if parent is not None and g < len(parent[1].statements):
                    rd["passed"] = parent[1].statements[g].passed


def _param(params: dict, name: str, default: str | None = None) -> str:
    v = params.get(name, [default])[0]
    if v is None:
        raise ApiError(HTTPStatus.BAD_REQUEST, f"missing parameter {name!r}")
    return v


def _encode(obj) -> bytes:
    return json.dumps(obj, separators=(",", ":")).encode()


def make_handler(store: Store):
    routes = {"/api/traces": store.api_traces, "/api/trace": store.api_trace,
              "/api/query": store.api_query, "/api/sql": store.api_sql}

    class Handler(BaseHTTPRequestHandler):
        server_version = "tracevis"

        def log_message(self, fmt, *args):  # quiet: only errors are printed
            pass

        def _send(self, status: HTTPStatus, body: bytes, ctype: str, cache: bool = False) -> None:
            if len(body) > 1024 and "gzip" in self.headers.get("Accept-Encoding", ""):
                body = gzip.compress(body, 5)
                encoded = True
            else:
                encoded = False
            self.send_response(status)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "max-age=3600" if cache else "no-store")
            if encoded:
                self.send_header("Content-Encoding", "gzip")
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            url = urlparse(self.path)
            try:
                if url.path in routes:
                    res = routes[url.path](parse_qs(url.query))
                    self._send(HTTPStatus.OK, res if isinstance(res, bytes) else _encode(res), "application/json")
                    return
                if url.path in ("/", "/index.html"):
                    name = "index.html"
                elif url.path.startswith("/static/"):
                    name = url.path.removeprefix("/static/")
                else:
                    raise ApiError(HTTPStatus.NOT_FOUND, "not found")
                path = (STATIC_DIR / name).resolve()
                if STATIC_DIR.resolve() not in path.parents or not path.is_file():
                    raise ApiError(HTTPStatus.NOT_FOUND, "not found")
                ctype = mimetypes.guess_type(path.name)[0] or "application/octet-stream"
                if ctype.startswith("text/") or ctype.endswith("javascript"):
                    ctype += "; charset=utf-8"
                self._send(HTTPStatus.OK, path.read_bytes(), ctype)
            except ApiError as e:
                self._send(e.status, _encode({"error": str(e)}), "application/json")
            except (BrokenPipeError, ConnectionResetError):
                pass
            except Exception as e:  # report instead of dropping the connection
                traceback.print_exc()
                self._send(HTTPStatus.INTERNAL_SERVER_ERROR, _encode({"error": f"{type(e).__name__}: {e}"}),
                           "application/json")

    return Handler


def serve(roots: list[Path], cfg: Config, host: str, port: int, cache_size: int, preload: bool,
          query_roots: list[Path] | None = None) -> None:
    store = Store(roots, cfg, cache_size, query_roots)
    print(f"Found {len(store.files)} trace(s) below {', '.join(map(str, roots))}")
    qr = [str(r) for r in store.query_roots if r.is_dir()]
    print(f"SQL from the trace directories{', then ' + ', '.join(qr) if qr else ' (no query root found; see --queries)'}")
    for f in store.files.values():
        print(f"  {f.id}")
    if preload:
        def warm():
            for tid in list(store.files)[:cache_size]:
                try:
                    store.bundle(tid)
                except ApiError as e:
                    print(f"  {e}")
        threading.Thread(target=warm, daemon=True).start()
    httpd = ThreadingHTTPServer((host, port), make_handler(store))
    print(f"Dashboard: http://{host}:{httpd.server_address[1]}/   (Ctrl+C to stop)", flush=True)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print()
    finally:
        httpd.server_close()
