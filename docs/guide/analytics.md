# Data analytics with PanCode

This page follows one path: a new analysis project from the general
`plugin:data-analytics` pack, a first question about a CSV file, the board that
shows what each turn produced, PanCode in VS Code's terminal, and a project
prepared to run with no network. The course kit `plugin:analytics-classroom`
closes the page as one example of a pack built on the general one.

The packs are described in full in [Data analytics packs](panhub.md#data-analytics-packs).

## Start a project

```bash
pancode hub new plugin:data-analytics my-analysis
cd my-analysis
pancode
```

`hub new` copies the pack's starter project into the new folder and installs
the pack there at project scope. The folder holds a pinned
[uv](https://docs.astral.sh/uv/) project (`pyproject.toml`, `uv.lock` and
`.python-version` with pandas, scikit-learn, statsmodels, matplotlib, openpyxl
and Jupyter), a `PANCODE.md` with the working rule, an empty `data/` and the
pack's project settings in `.pancode/`. As its last step `hub new` runs
[`pancode prepare`](#work-offline), which installs the pinned Python, syncs
`.venv` and fetches the DuckDB and Excel MCP servers, so it needs the network
and `uv` on `PATH`. Without `uv` it prints the install command for your
platform; install `uv`, then run `pancode prepare` in the folder.

On the first start PanCode asks you to review the project's configuration once
with `/trust`: the settings (a session cost cap, the `data-analysis` working-set
profile, which keeps recent numeric command output in view) and the safety
policy (`data/` is read-only). Until you approve them, PanCode leaves them
unapplied. `hub new` already approved the plugin state it wrote, so the pack's
skills, agents and servers load from the first start.

Put your data files in `data/` and ask. The project handbook asks PanCode to
work in five steps for every analytical question: the prompt, the code, the
result, a check of that result, and an interpretation in plain words. Python
runs through `uv run`, so the model uses the project's pinned packages.

## What the pack adds

- **Skills.** Twelve skills cover grain checks, descriptive pandas, honest
  charts, Tableau reconciliation and calculations, baselines for machine
  learning, customer clustering, a rerunnable project notebook, time-series
  forecasts, cohort retention, Pareto and RFM, and the choice between SQL, a
  workbook and pandas. PanCode names a likely skill in the turn's reminder when
  your words match its triggers, and the model can load it before working.
- **SQL and workbooks.** The `duckdb` MCP server runs SQL over local CSV and
  Parquet files in an in-memory database, and the `excel` server reads and
  writes `.xlsx` workbooks inside the project. Their read tools run without a
  question; tools that write or run a query ask first, as any action does at
  the `default` autonomy level.
- **Agents.** `data-analyst` runs a whole analysis as a worker,
  `chart-reviewer` checks a saved figure against its table, and `data-quality`
  audits grain, nulls, duplicates, dates and join keys. The two reviewers are
  read-only. See them with `pancode agents`.

To reply in a language other than the one you write in, set
[`chat.replyLanguage`](configuration-and-connections.md#chat) to a BCP 47
tag such as `el` or `de`. Code, commands, file and column names stay as they
are.

## The board

In a terminal with panes, `Alt+K` or `/board` opens the
[board dock](panes-and-files.md#the-board-dock) to the right of the session.
It shows views: documents of checks, tables, key facts and pictures of the
figures a turn produced.
PanCode's own views are Data, Chart and Experiment, built from the
[board facts](#board-facts) below; a pack can add more, such as the classroom
kit's Lab view. `Tab` in the pane cycles views, `Enter`
opens a row one level down, `r` runs the view again, and a view marked to
refresh on turns runs again by itself after a turn that changed files. Without
panes, `/view board` lists the same views, previews each one, and lists the
rows that open below the view you open.

In the desktop app the same views are the Board drill-in of a task, and the
figures a turn produced appear under its answer
([Board](gui.md#board)).

A pack adds a view by declaring a command that prints one
[`pancode.board.view/v1`](../architecture/board-views.md#the-view-document-pancodeboardviewv1)
document, so the pack ships no interface code
([Board views](authoring-plugins.md#board-views)).

### Board facts

PanCode records what each turn of a session produced, for the board, in the
session directory: the figures it wrote (an image file and the script that made
it, or an image output of a notebook it ran, by cell), the datasets it read,
wrote or queried (with rows, columns, column types and null counts for CSV,
TSV and `.xlsx` files), and the last DuckDB query. It records names, counts and query text,
never cell values. The record follows the session through resume and fork.

Analysis code can add what PanCode cannot see from outside, such as a
dataset's grain or a model's score against its baseline, as small JSON files in
the folder PanCode names in `PANCODE_BOARD_FACTS` for the commands its session
runs, kept per project in PanCode's state directory and never in the project
([Board fact files](../architecture/board-views.md#board-fact-files)).
In the data-analytics pack, `grain_report.py` writes a dataset fact (rows,
columns, the grain it tested and how many keys repeat), and the `ml-baseline`
skill ends each evaluation by writing an experiment fact (model, target,
features, split, metric, baseline and leakage notes); a rerun replaces its
fact. A fact whose source or data file changed later reads as stale.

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
the editor's own panels. The board's views stay reachable through `/view
board`, and `/board`, `Alt+K`, `/files` and `/panes` say why panes are off.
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

## Work offline

```bash
pancode prepare
```

Run it once while online, for example before a class or a flight. It installs
the pinned Python, syncs `uv.lock` into `.venv`, fetches every `uvx` MCP server
a session would start, then starts Python and each server with the network
denied to prove they work, and records the result in PanCode's state directory
for this folder. From then
on PanCode starts those servers with `UV_OFFLINE=1` and tells the model to run
`uv run --offline`, until the lock file, the Python version or a server's spec
changes. `pancode doctor` shows an `offline readiness` row: ready, stale with
what changed, or never prepared. Details are in
[Prepare a project for offline use](panhub.md#prepare-a-project-for-offline-use).

## Example: the classroom kit

`plugin:analytics-classroom` is a business-analytics course kit for students
who do not program, built on the general pack:

```bash
pancode hub new plugin:analytics-classroom my-course
```

Because the kit requires `plugin:data-analytics`, that one command installs
both packs into the course folder, the general pack first; the report says
`required by plugin:analytics-classroom`. The kit adds no skills of its own. It
adds Greek trigger phrases to the general pack's English skills through
[`skillTriggers`](authoring-plugins.md#added-skill-triggers), so a student's
Greek words reach the same skills, and its project settings set
`chat.replyLanguage: el`.

The course folder holds an original, fictional retail dataset shaped like
Tableau's Superstore sample so the same numbers can be checked in Tableau and in
pandas, Greek labs with starter notebooks, reference numbers in `controls/`,
and `tools/check.py`, which recomputes a lab's numbers and prints OK or DIFF for
each. The kit declares a board view, Lab, that runs `uv run python tools/check.py
--json`: the course overview, whose rows open one lab's checks, refreshed after
every turn that changed files. A second view, Class, is for the instructor: it
runs `tools/class_board.py --json submissions` on the `submissions/` folder of
student folders or ZIP files and shows one row per submission with each lab
passed, failed or not run, opening to that submission's labs, failed checks and
missing files. It runs only on the refresh key and never runs student code. Its full contents are in
[Data analytics packs](panhub.md#data-analytics-packs).

For a class, `node scripts/build-classroom-zip.mjs --out course.zip` in a
PanCode checkout builds a deterministic ZIP of the course folder with both
packs installed and `.pancode/` settings in place, skipping the prepare step so
the archive holds no `.venv`. Each student unzips it, runs `pancode prepare`
once while online, and starts `pancode` in the folder.
