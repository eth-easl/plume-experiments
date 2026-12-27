#!/usr/bin/env python3
"""
Trace visualizer: renders binary trace files into an interactive HTML viewer.

Usage:
    tracevis.py render TRACE [TRACE ...] [-c CONFIG] [-o OUTPUT] [--labels NAME ...] [--last N]
    tracevis.py serve DIR [DIR ...] [-c CONFIG] [--port PORT] [--host HOST] [--cache N] [--preload]
"""

import argparse
import sys
from pathlib import Path

from util import config, html, trace_format

DEFAULT_CONFIG = Path(__file__).parent / "config" / "default.json"


def _stem(path: str) -> str:
    """File name without its extension, ignoring a compression suffix (`a.plmt.gz` -> `a`)."""
    p = Path(path)
    if p.suffix in trace_format.COMPRESSIONS:
        p = p.with_suffix("")
    return p.stem


def trace_labels(paths: list[str]) -> list[str]:
    """File stems, falling back to `<parent dir>/<stem>` and then to the full file name when they collide."""
    stems = [_stem(p) for p in paths]
    labels = [f"{Path(p).resolve().parent.name}/{s}" if stems.count(s) > 1 else s
              for p, s in zip(paths, stems)]
    return [Path(p).name if labels.count(l) > 1 else l for p, l in zip(paths, labels)]


def cmd_render(args) -> None:
    labels = args.labels or trace_labels(args.traces)
    if len(labels) != len(args.traces):
        sys.exit(f"Error: got {len(labels)} labels for {len(args.traces)} traces")

    try:
        cfg = config.load(args.config)
    except config.ConfigError as e:
        sys.exit(f"Error in config {args.config}: {e}")

    traces = []
    for label, path in zip(labels, args.traces):
        print(f"Reading {path}...")
        try:
            trace = trace_format.read(path)
        except trace_format.TraceFormatError as e:
            sys.exit(f"Error reading {path}: {e}")
        if args.last:
            trace.queries = {q: runs[-args.last:] for q, runs in trace.queries.items()}
        all_runs = [r for runs in trace.queries.values() for r in runs]
        n_no_ts = sum(1 for r in all_runs if r.invocations and not r.has_ts)
        if n_no_ts < sum(1 for r in all_runs if r.invocations):
            unknown = cfg.referenced_names() - set(trace.ts_names)
            if unknown:
                sys.exit(f"Error: config references timestamps not in {path}: {', '.join(sorted(unknown))}")
        n_invs = sum(len(r.invocations) for r in all_runs)
        print(f"  {len(trace.queries)} queries, {n_invs} total invocations")
        if n_no_ts:
            print(f"  Note: {n_no_ts} run(s) have no timestamps and will be shown empty")
        traces.append((label, trace))

    html.write(traces, cfg, args.output, args.title)
    print(f"Written: {args.output}")


def cmd_serve(args) -> None:
    from util import server
    try:
        cfg = config.load(args.config)
    except config.ConfigError as e:
        sys.exit(f"Error in config {args.config}: {e}")
    roots = [Path(d).expanduser().resolve() for d in args.dirs]
    missing = [str(r) for r in roots if not r.exists()]
    if missing:
        sys.exit(f"Error: not found: {', '.join(missing)}")
    query_roots = [Path(d).expanduser().resolve() for d in args.queries] if args.queries else None
    server.serve(roots, cfg, args.host, args.port, args.cache, args.preload, query_roots)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)

    p = sub.add_parser("render", help="Generate an interactive HTML viewer from trace files")
    p.add_argument("traces", nargs="+", metavar="TRACE", help="Binary trace file(s), optionally compressed (.gz, .xz)")
    p.add_argument("-c", "--config", default=str(DEFAULT_CONFIG),
                   help="Visualization config (default: config/default.json)")
    p.add_argument("-o", "--output", default="trace_viewer.html",
                   help="Output HTML file (default: trace_viewer.html)")
    p.add_argument("--labels", nargs="+", metavar="NAME",
                   help="Display names for the traces (default: file names)")
    p.add_argument("--title", default="Trace Viewer", help="HTML page title")
    p.add_argument("--last", type=int, metavar="N",
                   help="Keep only the last N runs of each query (default: all)")
    p.set_defaults(func=cmd_render)

    p = sub.add_parser("serve", help="Serve the interactive dashboard for the traces below result directories")
    p.add_argument("dirs", nargs="+", metavar="DIR",
                   help="Result directories, searched recursively for trace files (or trace files)")
    p.add_argument("-c", "--config", default=str(DEFAULT_CONFIG),
                   help="Visualization config (default: config/default.json)")
    p.add_argument("--host", default="127.0.0.1", help="Address to listen on (default: 127.0.0.1)")
    p.add_argument("--port", type=int, default=8000, help="Port (default: 8000, 0 = any free port)")
    p.add_argument("--cache", type=int, default=4, metavar="N",
                   help="Number of decoded traces kept in memory (default: 4)")
    p.add_argument("--preload", action="store_true", help="Decode the first N traces at startup")
    p.add_argument("--queries", action="append", metavar="DIR",
                   help="Where to find the SQL of the queries: a directory with <suite>/queries/<query>.sql "
                        "(or <query>.sql); repeatable (default: ../plume/benchmarks next to this repository)")
    p.set_defaults(func=cmd_serve)

    args = parser.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
