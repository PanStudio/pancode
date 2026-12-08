# Data analytics with PanCode

This page covers PanCode's built-in `data` tool for exact tabular queries over
CSV, TSV, `.xlsx` and Parquet, starting a Python analysis project with the
`plugin:data-analytics` pack, reading the board that shows what each turn
produced, and running PanCode in VS Code's terminal.

The pack is described in full in [Data analytics packs](panhub.md#data-analytics-packs).

## Query tables with the data tool

PanCode's built-in
[`data` tool](tool-usage.md#data-inspect-structured-files-through-the-gateway)
runs read-only streaming queries over CSV, TSV, `.xlsx` (`table` or `sheet`
names the sheet, defaulting to the first) and Parquet (whose pinned reader
downloads once on first use), without loading files whole or writing a Python
script:

- **Schema and samples (`op: "inspect"`).** Lists columns, inferred types,
  `.xlsx` sheet names (keeping Excel date serials as stored), SQLite tables,
  and a bounded sample.
- **Exact column profiles (`op: "stats"`).** Profiles selected columns
  (default all): present counts, empty-cell nulls, missing-value sentinels
  (`NA`, `N/A`, `n/a`, `#N/A`, `NaN`, `nan`, `null`, `NULL`, `None`, `<NA>`,
  `-` and `.xlsx` error cells, counted apart with a note), `distinct` (exact up
  to 100,000 per column or group and 4,000,000 across one call, then a flagged
  HyperLogLog estimate), top 5 values, numeric `min`, `max`, `mean`, `sum` and
  population `std`, and earliest and latest dates.
- **Filtered counts and group-by totals (`where`, `group_by`, `aggregates`).**
  `where` filters rows first (`eq`, `ne`, `in`, `lt`, `lte`, `gt`, `gte`,
  `is_null`, `starts_with`, `contains`; a bare value means `eq`, an array means
  `in`, `null` means `is_null`, and string operators test original cell text).
  With `aggregates` (`count`, `count:col`, `count_distinct:col`, `sum:col`,
  `mean:col`, `min:col`, `max:col`, including `A*B` per-row products) and
  optional `group_by` (up to 100,000 groups, sorted by `order_by` with groups
  whose ordering aggregate is null sorted last), `op: "stats"` returns one row
  per group plus a reconciled `total` row, or `total` alone when `group_by` is
  omitted (`aggregates: ["count"]` gives an exact filtered row count).
- **Exact decimal sums and honest typing.** Sums, means and standard deviations
  use exact decimal arithmetic, including Parquet `DECIMAL` columns. Pure
  numbers compare and group by value (`17850.0` equals `17850`, while
  leading-zero strings like `00123` stay text); in columns that also hold text,
  values key as text (so `15E02` is not coerced to `1500`) while `sum`, `mean`
  and numeric `where` bounds still read plain numbers.
- **Dates, `.xlsx` and Parquet details.** ISO 8601 text reads as a date; a
  day/month column such as `12/1/2010` is read as a date when values settle
  which field is the day, and otherwise `stats` flags it ambiguous and `where`
  or `min`/`max` refuses it with both date orders shown until `date_format` is
  passed (for example `"D/M/YYYY H:mm"`). In `.xlsx`, sheets stream in bounded
  memory, date-styled serials convert to ISO dates (`view.converted: true`),
  elapsed duration formats (`[h]`, `[mm]`, `[ss]`) read as durations ordered by
  elapsed time, all-empty rows anywhere in a sheet are skipped, and error cells
  count as missing with a note. In Parquet, `TIME` columns format as readable
  times for all units and nested columns are skipped with a note on default
  queries.
- **Filtered row previews (`op: "select"` with `where`).** Returns matching rows
  paged by `offset` and `limit` (default 50, max 1000). Stopping early at
  `limit` sets `complete: false` and `rowsMatched: null`, so use `op: "stats"`
  with `aggregates: ["count"]` for exact counts. Every pass streams until
  `max_bytes` (default 256 MiB) or 60 s and sets `complete: false` with
  `stoppedBy` if cut short; check `complete: true` before treating figures as
  whole-table totals.

## Start a project

```bash
mkdir my-analysis
cd my-analysis
pancode hub install plugin:data-analytics --project
pancode
```

`hub install --project` installs the pack into the folder's `.pancode/` and
approves the plugin state it wrote, so the pack's skills, agents and servers
load from the first start. Then ask PanCode to start an analysis project here.
The pack's `analysis-project` skill copies a pinned
[uv](https://docs.astral.sh/uv/) project into the folder (`pyproject.toml`,
`uv.lock` and `.python-version` for Python 3.12 with numpy, pandas,
scikit-learn, statsmodels, matplotlib, Plotly, Streamlit, openpyxl and Jupyter,
plus an optional `export` extra with Kaleido), a `PANCODE.md` with the working
rule and an empty `data/`. It runs `uv sync` only when you say so; that
installs the pinned Python and syncs `.venv`, so it needs the network and `uv`
on `PATH`. The skill writes no PanCode settings: it proposes any through
`configure_pancode`, which shows you the change to approve. Ask whether the
folder is ready, and the same skill runs a read-only check of uv, the pinned
Python, `.venv`, Jupyter, `uvx` and pypi.org, with the fix for each. The pack
declares the `pypi` egress preset (`pypi.org`, `files.pythonhosted.org`); a
project-scope install never changes user settings, so it prints the preset and
how to grant it, and a user-scope install asks before adding it to
`safety.egress.main.presets`.

Put your data files in `data/` and ask. The project handbook asks PanCode to
work in five steps for every analytical question: the prompt, the code, the
result, a check of that result, and an interpretation in plain words. Python
runs through `uv run`, so the model uses the project's pinned packages.

## What the pack adds

- **Skills.** Nine skills cover starting and checking an analysis project
  with its notebook, grain and messy transactions, summary tables, spreadsheet
  work, honest charts, Streamlit dashboards, Tableau, modelling (baselines,
  clusters, forecasts) and customer analytics (cohorts, Pareto, RFM). PanCode
  names a matching skill in the turn's reminder when your words match its
  triggers, and the model can load it before working.
- **The data tool first.** Before writing Python, the skills and agents use the
  built-in `data` tool described above for schema, `.xlsx` sheets, exact
  profiles, `where` counts, `group_by` totals reconciled to the grand total,
  and sample matching rows. pandas, Plotly and Streamlit are for joins, models,
  charts, notebooks and apps.
- **SQL and workbooks.** The `duckdb` MCP server runs SQL over local CSV and
  Parquet files in an in-memory database, and the `excel` server reads and
  writes `.xlsx` workbooks inside the project. Their read tools run without a
  question; tools that write or run a query ask first, as any action does at
  the `default` autonomy level.
- **Agents.** `data-analyst` runs a whole analysis as a worker,
  `dashboard-builder` builds charts and Streamlit dashboards and checks every
  KPI before shipping, `dashboard-reviewer` checks saved charts and dashboards
  against their numbers, and `data-quality` audits grain, nulls, duplicates,
  dates and join keys with exact counts. The two reviewers are read-only. See
  them with `pancode agents`.

To reply in a language other than the one you write in, set
[`chat.replyLanguage`](configuration-and-connections.md#chat) to a BCP 47
tag such as `el` or `de`. Code, commands, file and column names stay as they
are.

## The board

In any terminal, with or without panes, `Alt+K`, `Alt+4`, or `/board` opens the
in-process [Board panel](panes-and-files.md#the-board-panel) directly inside PanCode.
It shows views: documents of checks, tables, key facts and pictures of the
figures a turn produced.
PanCode's own views are Data, Chart and Experiment, built from the
[board facts](#board-facts) below. `Tab` cycles views, `Enter` opens a row one
level down, `r` runs the view again, inline images draw via Kitty graphics or
half-block cells, and the shown view refreshes automatically after a turn that
changed files or stored new facts. `/view board` also lists the same views in
`/view`, previews each one, and lists the drill-down rows below the view you open.

In the desktop app the same views are the Board drill-in of a task, and the
figures a turn produced appear under its answer
([Board](gui.md#board)).

### Board facts

PanCode records what each turn of a session produced, for the board, in the
session directory: the figures it wrote (an image file and the script that made
it, or an image output of a notebook it ran, by cell), the datasets it read,
wrote or queried (with rows, columns, column types and null counts for CSV,
TSV and `.xlsx` files), and the last DuckDB query. It records names, counts and query text,
never cell values. The record follows the session through resume and fork.
Recording starts with the turn after the board first opens in the session, on
any surface: the first view that loads creates the session's empty board store,
and the store's existence is what turns recording on, also across a resume, a
fork or another process. A session whose board never opens records nothing. Fact files that analysis
scripts write are kept either way.

Analysis code can add what PanCode cannot see from outside, such as a
dataset's grain or a model's score against its baseline, as small JSON files in
the folder PanCode names in `PANCODE_BOARD_FACTS` for the commands its session
runs, kept per project in PanCode's state directory and never in the project
([Board fact files](../architecture/board-views.md#board-fact-files)).
In the data-analytics pack, `grain_report.py` writes a dataset fact (rows,
columns, the grain it tested and how many keys repeat), and the `modelling`
skill ends each evaluation with a run record step that writes an experiment
fact (model, target, features, split, metric, baseline and leakage notes); a
rerun replaces its fact. The `PANCODE.md` the `analysis-project` skill copies tells the model that
these scripts record facts there. A fact whose source or data file changed later
reads as stale.

The Data view lists each dataset the session touched with its shape and grain
and opens to its columns; the Chart view shows the newest figure and lists the
others; the Experiment view lists every model run in the project, marks the
best per target and metric with `★` (a run with leakage flags is never the
best), and shows a run that does not beat its baseline, or has leakage flags,
as failed. See
[The core views](../architecture/board-views.md#the-core-views).

## In VS Code and other editor terminals

PanCode runs in the integrated terminal of VS Code and its family (Cursor,
Windsurf, VSCodium, including Remote and WSL terminals), JetBrains IDEs and
Zed as the plain terminal interface, with no pane host, so it does not fight
the editor's own panels. `/board` (`Alt+K`) and `/view board` open the board's views in-process without
a pane host, while `/files` and `/panes` say why panes are off.
`interface.panes.inEditorTerminal: true` opens PanCode's pane host there anyway
from the next start ([Turn panes on](panes-and-files.md#turn-panes-on)).

In VS Code:

- **Images.** With `terminal.integrated.enableImages` on and the GPU
  (WebGL) renderer in use, VS Code reports that it can draw images, and PanCode
  draws figures inline in tool results and `/view` previews. When it cannot, an
  image-bearing card shows one line, `Images off in VS Code; enable
  terminal.integrated.enableImages (WebGL)`. `PI_IMAGE_PROTOCOL` overrides the
  choice.
- **Open in the editor.** In `/view`, pressing `o` on an artifact that has a
  file, such as a notebook or a figure, opens it in the running editor window
  (`code --reuse-window <file>`, or the Cursor, Windsurf, VSCodium or Insiders
  command when that is the editor), and the footer names the key as
  `[o] open in VS Code`. PanCode opens files only on that key press, never by
  itself after an edit. Outside these editors `o` shows the artifact's path.
- **External editor.** When neither `VISUAL` nor `EDITOR` is set, the
  commands that open an external editor, such as `Alt+G` for a long draft, use
  the editor's command with `--wait --reuse-window` before `nano` or `vi`.
