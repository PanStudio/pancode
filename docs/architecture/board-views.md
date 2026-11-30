# Board views and board facts

The board shows analysis views beside a session: in the board dock of a pane
session ([The board dock](../guide/panes-and-files.md#the-board-dock)) and in
`/view board` everywhere else. This page is the reference for the two JSON
contracts behind it: the view document every view arrives as,
`pancode.board.view/v1`, and the fact file analysis code writes for PanCode's
own views, `pancode.board.fact/v1`. The [analytics guide](../guide/analytics.md)
shows them in use.

## How a view reaches the screen

```text
pack command (stdout) ─┐
                       ├─> BoardViewSource.load() ─> pancode.board.view/v1 ─> layout ─> dock pane, /view
core builder ──────────┘
```

- **Sources.** A view is a `BoardViewSource` ([board-source.ts](../../src/core/views/board-source.ts)): an id, a title, its origin (`core` or the declaring `plugin:<name>`), a refresh rule (`turn` or `manual`) and `load(arg?)`, which returns a document and never throws. `boardViewSources` ([board-views.ts](../../src/session-control/board-views.ts)) is the one list the dock and `/view` read: the core views Data, Chart and Experiment first, then each loadable plugin's views in declaration order.
- **Core views.** `boardFactViews` ([views.ts](../../src/domains/board-facts/views.ts)) builds Data, Chart and Experiment from the session's board-facts store and the project's fact files on every load; see [The core views](#the-core-views).
- **Pack views.** `pluginBoardViewSources` ([board-views.ts](../../src/domains/plugins/board-views.ts)) turns each `extensions["dev.pancode"].board.views` entry of a loadable, non-foreign plugin into a source whose `load`, when the workspace's project plugin surface is trusted (`projectPackagesTrusted`, [workspace-trust.ts](../../src/core/workspace-trust.ts)), runs the declared command from the workspace root through `runCommandVector` (`src/core/safe-exec.ts`), with a 30 second limit, and parses its stdout. Where `safety.sandbox` would contain the main session's own bash on this host, the command runs inside that sandbox with the network denied, as `pancode prepare` proves a project offline ([offline-command.ts](../../src/core/offline-command.ts)): the workspace and the temporary directory writable, `.pancode/` read-only, uv's cache, Python and tool directories writable (asked of uv once per process with `--no-config`), and `UV_OFFLINE=1` and `UV_PYTHON_DOWNLOADS=never` set. A command that fails there in a uv project that is not prepared shows one `not prepared` row: `run pancode prepare`. Without a sandbox, or with it turned off, the command runs as the main shell would, behind the same trust gates. The manifest rules are in [Board views](../guide/authoring-plugins.md#board-views).
- **Failures.** A load that cannot produce a valid document returns `boardFailureDocument`: the view's title and one `fail` status row whose detail names the reason (the command did not start, ran past its limit, exited non-zero with its last error line, printed too much, or printed an invalid document with the validator's reason). A foreign plugin's row, and any pack view in a folder whose plugins are not trusted, is labelled `not run`. A project copy that workspace trust blocks (valid, compatible and enabled, with no loadable copy of the same id) still lists its views, each loading as one `not run` row with the hub's own `/trust` diagnostic, so a freshly opened course folder shows what it offers before you trust it.
- **Layout.** `layoutBoardView` ([board-layout.ts](../../src/core/views/board-layout.ts)) turns a document and a width into rows of spans tagged with theme roles. It imports no terminal or React code, so the dock pane (`pancode board view`, [board-view.ts](../../src/cli/board-view.ts)), `/view` ([board-render.ts](../../src/interactive/board-render.ts)) and other surfaces paint the same rows with their own colors.
- **The dock.** The TUI host ([board-dock.ts](../../src/interactive/board-dock.ts)) runs the sources and writes `board-selection.json` (the view list and the requested view) and one file per view under `board/<sha256 of the session id>/` in the state directory ([board-files.ts](../../src/domains/panes/board-files.ts)). The pane process reads those files, validates each document again, and sends back one tap line per request: show a view, refresh it, open a row one level down, hide, or the board key. It never runs a view itself.

## The view document: `pancode.board.view/v1`

The validator is `validateBoardView` and `parseBoardView` in [board-view.ts](../../src/core/views/board-view.ts). A document is accepted whole or refused whole with the first reason, which names the field, such as `document.sections[2].rows[4].state must be one of ok, fail, pending, skipped`. Unknown keys, control characters (a `text` section admits newlines), empty required strings and lists over their ceiling are refused.

```json
{
  "schema": "pancode.board.view/v1",
  "title": "Lab d09",
  "subtitle": "Descriptive analysis with pandas",
  "updatedAt": "2026-11-29T21:40:00Z",
  "sections": [
    { "kind": "status", "title": "Checks", "rows": [
      { "label": "orders-total", "state": "ok", "detail": "8,412 rows" },
      { "label": "returns-rate", "state": "fail", "detail": "expected 0.071, got 0.069" },
      { "label": "Lab d10", "state": "pending", "open": "d10" }
    ] },
    { "kind": "keyValue", "rows": [ { "key": "Dataset", "value": "data/orders.csv" } ] },
    { "kind": "table", "columns": ["Region", "Sales", "Profit"],
      "rows": [["North", 120540.5, 18233], ["South", 98112, null], ["Total", 218652.5, 18233]],
      "highlight": 0, "open": ["north", "south", null] },
    { "kind": "image", "path": "out/sales_by_region.png", "alt": "Sales by region" },
    { "kind": "image", "path": "lab.ipynb", "alt": "Monthly sales", "output": { "cell": 4, "index": 1 } },
    { "kind": "text", "title": "Notes", "text": "Profit is a ratio of sums.\nReturns are joined by Order ID." }
  ]
}
```

| Field | Rule |
| --- | --- |
| `schema` | Exactly `pancode.board.view/v1`. |
| `title` | Required, at most 120 characters. |
| `subtitle` | Optional, at most 240 characters. |
| `updatedAt` | Optional ISO 8601 time with a zone (`Z` or `+hh:mm`): when the facts behind the view were read. The layout shows how long ago that was. |
| `sections` | At most 40, drawn in order, each under its optional `title` (at most 120 characters). |

| Section `kind` | Fields and limits |
| --- | --- |
| `status` | `rows`: at most 500 of `{label, state, detail?, open?}`. `state` is `ok`, `fail`, `pending` or `skipped`. `label` at most 200 characters, `detail` at most 400. `open` is one word of letters, digits, `.`, `_`, `:` and `-` (at most 120 characters): opening the row loads the same view one level down, by appending the word to a pack view's command or passing it to a core builder. |
| `keyValue` | `rows`: at most 500 of `{key, value}`; `key` at most 120 characters, `value` at most 2,000 and may be empty. |
| `table` | `columns`: 1 to 16 names of at most 80 characters. `rows`: at most 1,000, each holding exactly one cell per column: a string of at most 400 characters, a finite number, or `null`. Numbers are right-aligned. `highlight`: the index of one row to mark, such as the best model. `open`: exactly one entry per row, each an `open` word as for a status row or `null` for a row that does not open, such as a totals row; a row that opens ends with an opens mark. |
| `image` | `path`: relative to the session's working directory, forward slashes, no leading `/`, drive letter, `..` or empty part (at most 400 characters). `alt`: required text (at most 400). `output`: for a notebook path, `{cell, index}`, both counted from 1: which image output of which cell. |
| `text` | `text`: at most 16,000 characters, newlines allowed. |

`/view board` lists each view, and once a view is opened it lists every distinct `open` word of its status and table rows as a child entry titled `<view> › <row label or first cell>`, so every level is reachable without the dock ([board-views.ts](../../src/session-control/board-views.ts)).

The whole document is at most 512 KiB. A command that prints more is refused, not cut.

The layout draws an image section as its `alt` text, wrapped, above its path (and cell and output for a notebook), also wrapped. The first `alt` row carries the image's locator and how many rows the `alt` text takes, so a surface that can draw pictures puts the picture in place of those rows and keeps the path rows under it as the caption. The dock pane decodes the PNG, JPEG, GIF or WebP file (at most 8 MiB), or the notebook output, off the render path and redraws when it lands, at most 18 rows tall ([board-images.ts](../../src/cli/board-images.ts)). It sends Kitty graphics when pi-tui reports Kitty and, inside herdr, the terminal around herdr draws them (Kitty or Ghostty); otherwise it draws half-block cells in the terminal's colors. SVG, and a 16-color or colorless terminal, keep the text rows. `/view board` keeps the text rows. The desktop app draws the picture itself ([PanCode on the desktop](../guide/gui.md#board)).

## Board facts

PanCode keeps two kinds of board facts. Neither holds cell values: only paths, column names and types, null and row counts, sizes, times, turn numbers and, for a DuckDB query, the query text as the agent sent it (cut at 500 characters).

### The session store

The `observer.board-facts` middleware (registered in `src/entry/boot/turn-hooks.ts` for the main session on every surface; workers never run it) records each turn of the session in `board-facts.json` in the session directory ([store.ts](../../src/domains/board-facts/store.ts), [collector.ts](../../src/domains/board-facts/collector.ts)). It records only a session whose board has opened. Opening the board on any surface (the dock, `/board`, `/view board`, the desktop app's Board panel) loads a core view, which creates the session's empty store, and an existing store is what turns recording on, so a board opened in another process counts and a resumed or forked session keeps recording. Any other session records nothing and walks no files. Figures and dataset touches start at the turn after the board opens; those of earlier turns are not recovered, while the fact files scripts wrote meanwhile still show, since `PANCODE_BOARD_FACTS` is exported either way. It emits no effects and the turn never waits for it. Each pass that writes the store publishes `board.facts_stored`, and the board dock then reruns a shown core view and marks the other loaded core views stale, so the board shows the turn that just ended.

- **During the turn**, after each tool call: the paths `read`, `write` and `edit` named, the scripts and notebooks a shell command ran (the same parser that decides whether a turn checked its files), dataset paths named on a command line, the `data` tool's path, the dataset files any other MCP call named: the host files its server's declared path arguments resolve to (`toolPathArguments` in the pack's `mcp.json`, such as the Excel server's `read_range` and `write_range` workbook), read or written as declared, or, for a server that declares none, the string arguments of a read-class call that end in a dataset extension; and the files and text of a query to a DuckDB MCP server (`mcp_<id>__execute_query` or `__query` on a server whose id holds `duckdb`).
- **After the turn**, in one pass that yields to the event loop: when a call that can write files PanCode cannot name ran (`bash`, `run_script`, `dispatch`, whose workers write in the workspace, or an MCP tool not classed `read`), a bounded walk of the working directory (hidden folders, `node_modules`, `__pycache__`, `venv` and `site-packages` skipped; at most 20,000 entries, 8 levels and 1.5 seconds) finds images (`.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, `.svg`), notebooks and datasets (`.csv`, `.tsv`, `.parquet`, `.xlsx`, `.xls`, `.jsonl`, `.feather`) written since the turn started.
- **Figures.** An image file is attributed (`madeBy`) to a script or notebook whose run returned after the file was written: the one whose source names the file, else the earliest such run. An inline script, such as a here-document fed to `python -`, names no file and claims nothing. A changed notebook yields one figure per image output, by cell number, cell id and output index (both counted from 1), attributed to the run that executed it, or executed the notebook it was written from (`lab.ipynb` for `lab.nbconvert.ipynb`).
- **Datasets.** Each touched dataset records how it was touched (`read`, `written`, `queried`). A script or notebook that ran also touches each dataset it names in a string literal (`pd.read_csv("data/orders.csv")`) or joins from quoted parts (`ROOT / "data" / "orders.csv"`, `os.path.join("data", "orders.csv")`), looked up from the run's directory, the script's folder and each folder above it up to the project root. Up to 20 a turn get a profile: rows (exact, or a lower bound when a size or time bound stopped the scan), and each column's name, type and null count. A CSV or TSV file is streamed through the `data` tool's reader. An `.xlsx` workbook of at most 8 MiB is profiled from its first sheet by the workbook reader in `packages/scidata` (`inspectXlsx`), which reads only the zip members it needs and refuses encryption, zip64 and other compression; a date-formatted column keeps Excel's serial numbers and reads `date (Excel serial)`. Other formats record their size.
- **Bounds.** The store keeps the newest 200 figures and 100 datasets, the turn count and the last query. A resumed session continues it, a fork copies it, and deleting the session removes it.

### The core views

Each core view reads the store and the fact files when it loads, turns tab, carriage return and newline in any string it shows into a space and every other control character into U+FFFD, so a multi-line query or a file name holding an escape shows on one row instead of refusing the whole view, refreshes after turns, and reads `Nothing recorded yet.` when there is nothing to show. Data and Experiment end with a note counting the fact files that did not validate.

| View | Shows | Opens |
| --- | --- | --- |
| `data` (Data) | One status row per dataset the session touched, newest first: its shape (rows, `≥` when the count is a lower bound, and columns), how it was touched, the grain a dataset fact reports for the same file, `changed since profiled`, and the turn and time. A broken grain is `fail` and a dataset without a profile `pending`. Dataset facts that name no touched file follow under Reported by analysis code, then the last query. | `d` and 10 hex digits naming the dataset: one dataset's path, shape, size, touches, grain, staleness and last query, and its columns with type and null count. |
| `chart` (Chart) | The newest figure as an image section, then one row per figure: the file, or the notebook and cell, with turn, time, the script that made it and the cell id. A figure whose file is gone is `skipped`. | `f` and 10 hex digits naming the figure: that figure alone. |
| `experiment` (Experiment) | One row per experiment fact in the project, newest first: model and target, metric against baseline, the feature count, leakage flags and `stale`. `★` marks the best run per target and metric among runs without leakage flags. A run that does not beat its baseline or carries leakage flags is `fail`; one with no baseline is `pending`. | `e` and 10 hex digits naming the run: model, target, score with its direction, whether the baseline was beaten on the test data, split, leakage, source and time, and the feature list. |

Data and Chart follow the session's store, with Data adding the project's dataset facts; Experiment reads only the project's fact files, so it shows runs from every session.

### Board fact files

Analysis code records what the session store cannot see, such as a dataset's grain or a model's score, as one JSON file per fact in the project's facts directory, `board/projects/<key>/facts/` under PanCode's state directory, where `<key>` is the first 32 hex digits of the SHA-256 of the project root's real path. PanCode reads them with `readBoardFacts` ([fact-files.ts](../../src/domains/board-facts/fact-files.ts)) from `factsDirectory(cwd)`, so the facts outlive any one session and never enter the project or its Git history. Every command the main session runs (bash, `run_script`, verify and other tool children) gets that directory as `PANCODE_BOARD_FACTS` ([tool-env-controls.ts](../../src/core/tool-env-controls.ts)), and the main session's sandbox binds it writable inside the otherwise read-only state directory ([main-session.ts](../../src/core/sandbox/main-session.ts)). Dispatched workers get neither: their sandbox writes only the run's declared write boundaries, a remote worker does not share this host's state directory, and the figures and datasets a worker leaves in the workspace are recorded by the main session's collector when the dispatch returns. A script writes a fact only when `PANCODE_BOARD_FACTS` is set. The `grain_report.py` script and the `ml-baseline` skill of `plugin:data-analytics` write these files.

```json
{
  "schema": "pancode.board.fact/v1",
  "kind": "dataset",
  "id": "orders",
  "at": "2026-11-29T21:40:00Z",
  "source": "scripts/grain_report.py",
  "dataset": {
    "name": "orders",
    "path": "data/orders.csv",
    "rows": 400,
    "columns": [ { "name": "Order ID", "type": "text", "nulls": 0 }, { "name": "Profit", "type": "number", "nulls": 10 } ],
    "grain": { "keys": ["Order ID"], "holds": false, "duplicates": 199 }
  }
}
```

```json
{
  "schema": "pancode.board.fact/v1",
  "kind": "experiment",
  "id": "Ridge-3f2a9c1b",
  "at": "2026-11-29T21:52:10Z",
  "source": "labs/d10/lab.ipynb",
  "experiment": {
    "model": "Ridge",
    "target": "Profit",
    "features": ["Sales", "Discount", "Quantity"],
    "split": "80/20 random, seed 42",
    "metric": { "name": "MAE", "value": 21.4, "better": "lower" },
    "baseline": { "name": "mean", "value": 38.9 },
    "leakage": []
  }
}
```

| Field | Rule |
| --- | --- |
| `schema` | Exactly `pancode.board.fact/v1`. |
| `kind` | `dataset` or `experiment`, with the object of the same name. |
| `id` | 1 to 80 characters of letters, digits, `.`, `_` and `-`, starting with a letter or digit. A file with the same kind and id and a later `at` replaces it, so a rerun overwrites its row. |
| `at` | An ISO 8601 time: when the script recorded the fact. |
| `source` | Optional path, absolute or relative to the project root, of the script or notebook that wrote it. |
| `dataset` | `name` required; optional `path` (absolute or relative to the project root), `rows`, `columns` (at most 512 of `{name, type, nulls}`) and `grain` (`{keys: 1 to 32 names, holds: boolean, duplicates?}`). |
| `experiment` | `model`, `target`, `features` (at most 256), `split` and `metric` (`{name, value, better: higher \| lower}`) required; optional `baseline` (`{name, value}`) and `leakage` (at most 32 notes). |

Strings are 1 to 200 characters and counts are whole numbers from 0. A file over 64 KiB or one that does not validate is left out and counted, so a view can say how many were ignored; only the newest 500 files by modification time are read. A fact is marked stale, never deleted, when its `source` file or its dataset's `path` changed more than two seconds after `at`. Write a fact atomically: write a temporary file in the same folder, then rename it to `<kind>-<id>.json`.
