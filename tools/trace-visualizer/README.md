# Trace Visualizer

Two ways to look at traces:

- **Dashboard** (`tracevis.py serve`): a local web page to browse all traces below a result directory, one trace
  or two of the same query side by side (static vs adaptive, or two runs of the same mode).
- **Static exports** (`tracevis.py render`, `dataflow.py`): single self-contained HTML files.

## Dashboard

```sh
python3 tracevis.py serve ~/plume_results                  # then open http://127.0.0.1:8000/
python3 tracevis.py serve results/a results/b --port 0     # several roots, any free port
python3 tracevis.py serve ~/plume_results --cache 8 --preload
python3 tracevis.py serve ~/plume_results --queries ~/src/plume/benchmarks   # where the queries' SQL is
```

The server (Python standard library only) searches the directories recursively for `*.plmt[.gz|.xz]` and reads
`*.ddsl` and `timings.txt` from each trace's directory. Traces are decoded on first use (a large trace takes
~10 s) and the last `--cache` traces (default 4) are kept in memory. It listens on 127.0.0.1 only, unless `--host`
says otherwise. Pick trace **A**, optionally trace **B** (`⇄ static/adaptive` picks A's counterpart in the same
directory), a query and a run (the run with the median latency is the default). The URL keeps the selection, so it
can be bookmarked or shared.

The SQL of the selected query is shown next to the dataflow. It is `<query>.sql` from the trace's directory if
there is one, else `<root>/<suite>/queries/<query>.sql` below a query root (file name compared case-insensitively).
The suite (`tpch`, `tpcds`, ...) is the `suite` of the newest run record in `runs/*.json` (else a `tpch`/`tpcds`
directory name in the path). The default root is `../plume/benchmarks` next to this repository; `--queries DIR`
(repeatable) replaces it, with DIR holding `<suite>/queries/<query>.sql` or the `.sql` files themselves.

- **Run overview** (top; ▾ collapses it to one line): the whole run, every query of the trace, from what is known
  without going through the invocations: the run record (`runs/*.json`: suite, scale factor, mode, queries ×
  repetitions, start, duration, host, checksum status; the planner config, with B only the settings that differ) and
  the latencies. Σ and geomean of the per-query latency (end-to-end from `timings.txt` or traced; per query the median
  over its runs), and a bar per query (click one to show it): its latency, or with B the ratio B/A on a log scale
  (▼ B faster, ▲ B slower, grey within ±5 %), sorted or in query order. With B also the geomean ratio, the number of
  queries faster/unchanged/slower and the queries that move the Σ latency most; without B the slowest queries.
  *All queries* is a sortable table of every query. With B, totals are over the queries both traces have.
- **Key figures** of the selected query: traced latency (root invocation), end-to-end latency (`timings.txt`), work (Σ invocation
  durations), busy time (time any invocation ran), planning time and adaptive rounds, invocations, input data,
  peak memory, nodes. With B: both values and the relative change (▲ slower/larger, ▼ faster/smaller).
- **Where the time goes**: time per phase (the config's bars) as wall-clock time (time during which any invocation
  was in the phase) or summed over invocations. Click a phase to show only it in the timelines.
- **Runs**: traced latency of every run (click one to show it) and the `timings.txt` values; **Sections**: the
  root composition and every plan returned by a planner (start, duration, planner time, steps).
- **Timeline**: the Gantt view of `render`, with A and B time-synced (Ctrl/⌘+scroll zoom, drag pan,
  Shift+scroll row height, double-click a bar to zoom to it).
- **What each application computes**: plume writes a `//` note above every stage's statement in the composition,
  e.g. `// stage 4 · join · JOIN(inner: l_orderkey = o_orderkey) → AGGREGATE(by o_orderkey: sum) · split 12`. Dataflow
  nodes and the stages inside expanded plans show its headline (`join`, `scan item · split 12`, `fetch date_dim`) and
  the operators as chips (join › project › aggregate); their tooltips and the timeline's invocation tooltips list each
  operator with its details (join keys, filter predicate, group-by columns, sort keys). The notes come from the `.ddsl`
  for the root composition and from the recorded plans (format v3) for adaptive rounds, so the rounds are annotated
  only if the `plume_planner` function was built with a plume that writes them. Compositions without notes look as before.
- **SQL**: the query's text, highlighted, with line numbers, *Wrap* (long lines) and *Copy*. Shown once if A and B
  have the same text, else one block each. *SQL* in the dataflow toolbar hides it; drag the divider to resize it
  (double-click resets).
- **Dataflow**: the graph of `dataflow.py` for the selected run of each trace. With *Expand plans*, a metafunction
  application (e.g. `plume_planner`) shows the plans its planner returned, *Flat* (default) or *Nested*.
  **Flat** draws one graph: the application becomes a frame holding its rounds as bands (each labelled with its
  planner time and duration). A round sits right of the round whose planner call made it, in the same lane; when a
  round makes several planner calls (subtrees with their own round barriers), each further subtree continues in a
  lane of its own below, linked by a dashed fork line. Frames of independent applications (e.g. one per subtree of
  the root composition) are stacked where their columns overlap, so subtrees that run side by side are drawn side by
  side, and applications reading another one's results are placed right of it. Every edge runs from the application that
  produced a set straight to the one reading it, however many planner calls passed the set on, also from one
  dissolved application into another. This works because a
  round's first inputs are, in order, the sets its planner call passed in, and a planner call's outputs are, in
  order, the outputs of the round its planner returned. An edge's tooltip lists the names the set had on the way
  (e.g. `out_2 q3 → out_2 q3_r1 → out_2 q3_r2`). Sets a planner created for its round (stage templates) are dashed
  pills, shown with *Composition inputs*. A metafunction application with a round whose plan is not recorded
  (traces before format v3) is drawn nested. **Nested** draws the plan as it
  executes: each round (`q3_r1`, ...) holds its function applications (invocations, wall clock, input sets with
  sizes) and the metafunction application it makes itself, which in turn holds the next round (`q3_r2`, ...). Traces in format v3
  record the composition each planner returned, so a round also shows its data flow: its input sets on the left
  (the first ones passed in by the metafunction application, linked by dotted lines; dashed ones created by the
  planner), edges from sets to the inputs of the applications (width and tooltip from the traced input sizes), and
  the sets passed on to the next planner. Applications of the plan that never ran are dashed. A plan whose
  statements do not fit the round's invocations is not drawn, and the round says so. Older traces show the rounds
  without edges. Zoom with the − / % / + / Fit control in the graph's corner (the % button resets to actual size),
  double-click (Shift+double-click zooms out), the keys `+` `-` `0` (fit) `1` (100 %) and arrows, or the scroll wheel
  once you have clicked into the graph (Ctrl/⌘+scroll works anytime). ⤢ makes the graph use most of the window height.

**Selecting a step** (click a timeline bar, a dataflow node or a step inside an expanded plan) highlights its invocations in the timeline and its
application in the dataflow graph of the same trace; Esc clears it. Steps are not matched between A and B. Keys: `[`/`]` previous/next query, `R` reset the timeline zoom.

## Static exports

Renders trace files into a single self-contained, interactive HTML file.

```sh
# Render one or more traces (several traces are shown stacked and time-synced)
python3 tracevis.py render a.plmt b.plmt -o viewer.html
python3 tracevis.py render a.plmt -c my_config.json --labels baseline
python3 tracevis.py render a.plmt.gz b.plmt.xz -o viewer.html   # compressed traces
python3 tracevis.py render a.plmt b.plmt --last 1                 # only the last run of each query
```

Trace files are decompressed with gzip or xz when their name ends in `.gz` or `.xz`.
Runs without timestamps are shown empty in the viewer.

The trace format is specified in [FORMAT.md](FORMAT.md).

### Sections (metafunctions)

Each composition gets its own section of rows, labeled in the left gutter and tinted over its time span: the
query's root composition, and every plan a metafunction's planner returns (e.g. the adaptive rounds `q1_r1`,
`q1_r2`, ...). An invocation is drawn in the section of the closest composition above it. A metafunction
application (an invocation with a `<id>::planner` child) is drawn as one bar in its parent's section: the
planner run's phases are folded into it, and its remaining span is the time its plan (the next section) runs.
Hover a section label for its start and duration.

## Dataflow graph

Shows the execution graph of one query at a time (selectable) in a self-contained interactive HTML page.

```sh
python3 dataflow.py traces.plmt.gz -o dataflow.html                    # *.ddsl and timings.txt next to the trace
python3 dataflow.py traces.plmt.gz --ddsl compositions/ --timings timings.txt -c config/dataflow.json
```

- **Nodes** are the function applications (statements) of the query's composition, labeled with their output set(s),
  number of invocations and wall-clock latency. The thin bar at the bottom shows when the application was active
  relative to the query's traced latency. Composition inputs/outputs are drawn as pills (inputs can be hidden).
- **Edges** are the dataflow from a set into an input set of an application, labeled with the input set and colored by
  distribution (`all`, `each`, `keyed`). Their width shows the mean size or item count (log, √ or linear scale);
  dashed edges have no data recorded.
- **Hovering** (click to pin, Esc to close) shows for an edge the mean size/items with min/max across runs and the
  per-invocation range; for a node the number of invocations, the nodes it ran on (distinct node ids), the
  execution latency (wall clock, per invocation, mean phase durations from the config), the maximum memory
  (largest invocation, per-invocation mean/min/max and sum, if the trace has `max_mem`) and for every input and
  output set its items/size with the least and most per invocation.
- The header shows the mean query latency from the timings file (`Query <name>: <ms>,<ms>,...`, one value per run)
  and the latency of the trace's root invocation.

Compositions may declare metafunctions (`metafunction plume_planner (cfg, plan_in);`) and apply them as
`plume_planner (cfg = c, plan_in = p)(s1, s2) => (result);`: the application's inputs are its parameters followed
by the passed sets. The trace is matched to the composition of the same name: child group `g` of the root invocation holds the
invocations of statement `g`, and the data entries of an invocation are its input sets in parameter order
(further entries, if present, are taken as output sets). The data of an edge is the sum over the consuming
invocations, so an `all` input counts once per invocation. Output sets are not traced; their totals are estimated
from their consumers (marked with ≈). `config/dataflow.json` defines the latency phases for the current
timestamp names; timestamps a config references but the trace lacks are treated as unset.

## Visualization config

The config (default: `config/default.json`) defines which bars are drawn from which timestamps.

```json
{
  "span":   {"start": ["IOQueueStart", "EngineStart", 0], "end": ["FutureReturn", "EngineEnd"]},
  "remote": "RemoteTake",
  "ignore": ["HTTP"],
  "bars": [
    {"label": "IO Queue",    "start": "IOQueueStart", "end": "IOQueueEnd", "color": "#F9B8D3"},
    {"label": "Load Binary", "start": "LoadStart",    "end": ["TransferStart", "EngineStart"]}
  ]
}
```

- **References**: `start`/`end` are either a single reference or a list of them. A reference is a timestamp name from the trace header, or a number (a fixed time in trace units, i.e. µs). The first reference that is set is used: timestamps count as unset when they are `0`, numbers are always set. All names are checked against the trace header.
- **`bars`** (required, drawn in order): `label`, `start`, `end`, and optional `color` (`#RGB`/`#RRGGBB`; the outline is derived from it). Bars without a color get evenly spaced hues. A bar is skipped for an invocation if its start or end is unset; if start > end, start is clamped to end.
- **`span`** (optional): the extent of an invocation's background bar. Without it (or when it is unset), it covers all of the invocation's bars.
- **`remote`** (optional): timestamp that marks an invocation as executed remotely when set.
- **`ignore`** (optional): list of invocation ids (function names, e.g. `"HTTP"`) whose invocations are not drawn. Their children are still shown.

## Layout

```
tracevis.py            CLI entry point
dataflow.py            dataflow graph CLI
config/default.json    default visualization config
config/dataflow.json   latency phases for the dataflow graph
util/model.py          in-memory trace model
util/trace_format.py   binary format encoder/decoder
util/config.py         config loading/validation
util/layout.py         bar computation and row (slot) packing
util/html.py           HTML rendering
util/summary.py        per-run steps, phase totals and key figures (dashboard)
util/server.py         dashboard server and JSON API
util/templates/dashboard/  dashboard page (ES modules, no build step)
util/ddsl.py           composition (.ddsl) parser
util/dataflow.py       per-application aggregation for the dataflow graph
util/templates/        viewer HTML/CSS/JS
```
