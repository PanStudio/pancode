---
name: analysis-project
description: "Data-analysis project setup: checks read-only whether a workspace is ready to work in (uv, pinned Python, .venv vs uv.lock, Jupyter, Chrome for PNG export, uvx, pypi.org) without syncing, starts a new project by copying a pinned uv template into a folder the user names, and structures its decision-oriented notebook with a prompt appendix. Syncs only with the user's go. Not for the analysis itself; use pandas-descriptive or grain-check."
triggers:
  - start an analysis project
  - new analysis project
  - set up a data analysis project
  - create a python analytics project
  - scaffold an analysis folder
  - check this workspace
  - is this folder ready
  - is my environment ready
  - uv not found
  - project notebook
  - analysis notebook
  - reproducible notebook
  - prompt appendix
  - export my prompts
---

# Start an analysis project and its notebook

Use this skill when the user asks to start, create or set up a data-analysis project (sections 1 to 6), to check that a
workspace is ready (section 4), or to structure its analysis notebook and prompt appendix (section 7). The project is a pinned uv workspace with pandas, scikit-learn,
statsmodels, matplotlib, Plotly, Streamlit, openpyxl and Jupyter (plus an optional `export` extra with Kaleido for
static Plotly PNGs), a `PANCODE.md` with the working rule, and an empty `data/` folder. No dataset is bundled.

## 1. Confirm the folder

Ask which folder to create the project in unless the user already named one. Use a new or empty folder. If it holds
files, list what is there and ask before going on; never overwrite an existing `pyproject.toml`, `uv.lock`,
`.python-version`, `PANCODE.md` or `data/README.md`.

## 2. Copy the assets

Copy every file under this skill's `<base_dir>/assets/` into the folder, keeping relative paths:

| Asset | Copied to |
| --- | --- |
| `<base_dir>/assets/pyproject.toml` | `<folder>/pyproject.toml` |
| `<base_dir>/assets/uv.lock` | `<folder>/uv.lock` |
| `<base_dir>/assets/.python-version` | `<folder>/.python-version` |
| `<base_dir>/assets/PANCODE.md` | `<folder>/PANCODE.md` |
| `<base_dir>/assets/data/README.md` | `<folder>/data/README.md` |

Copy the bytes unchanged: the lock file pins every package, and editing it breaks the pins. Create `out/` for generated
files. List the files you wrote.

## 3. Sync only with the user's go

`uv sync` in the folder installs the pinned Python and every locked package into `.venv`, which needs the network and
`uv` on `PATH`. Ask before running it. With the user's go, run `uv sync --frozen` from the folder (add `--extra export`
for static Plotly PNGs) and report the result. Without it, say that the first `uv run` in the folder does the same.
Install nothing else yourself; section 4 names the fix for anything missing.

## 4. Check this workspace

When the user asks whether a project is ready, or a command fails on a missing tool, run the read-only check from the
project folder. It needs only `uv` and the standard library, so it works before `.venv` exists:

```bash
uv run --no-project --offline --python 3 python <base_dir>/scripts/check_workspace.py
```

It prints one `OK`, `WARN` or `FAIL` line each for `uv`, the pinned Python, `.venv` against `uv.lock`, the Jupyter
kernel, Kaleido plus Chrome for PNG export (optional), `uvx` for the MCP servers and pypi.org, with the fix for macOS,
Windows and Linux, and exits 1 on any `FAIL`. It syncs, installs and downloads nothing. If `uv --version` itself fails,
give the user the install command from https://docs.astral.sh/uv/ for their platform. Relay each fix and run none of
them without the user's go. pypi.org is needed only for the first sync and the first MCP launch; inside PanCode the
sandbox may ask the user to allow it, or the user can run `uv sync --frozen` in their own terminal.

## 5. Propose settings, never write them

Never write files under `.pancode/`. When the user wants PanCode settings for the project, propose the change through
`configure_pancode`, which shows the user the exact diff to approve. Safety rules, such as keeping `data/` read-only,
are the user's to set: describe the rule and leave the choice to the user.

## 6. Next steps

Point the user at `PANCODE.md` for the working rule: put raw data in `data/`, write outputs to `out/`, run Python with
`uv run python ...`, inspect a new file with PanCode's built-in `data` tool (`op="inspect"`: rows, column types, nulls)
before writing pandas, and confirm a table's grain with `grain-check` before aggregating it.

## 7. Structure the analysis notebook

A notebook is trustworthy when another person can run it top to bottom, get the same numbers, check each claim and
trace the reasoning and prompts behind it. Use these sections in this order:

1. **Question:** one decision-oriented question naming the metric, scope and decision, stated before looking at
   results (never "explore the data").
2. **Data and grain:** input files, what one row represents, date range, filters, units, printed row and entity counts.
3. **Method:** why the aggregation, check, forecast or model fits; for models the split, baseline and metric; for
   clustering the features, scaling and k selection.
4. **Result:** the table or figure that answers the question, with units and a title stating the finding.
5. **Independent check:** at least one key result reproduced another way (a BI view, a hand-traced subset, SQL or a
   control script) beside the notebook's number, with the exact difference.
6. **Interpretation:** what the verified result means for the decision, citing printed outputs.
7. **Limitations:** association vs causation, single split or seed, missing variables, partial periods, quality gaps.
8. **Prompt and verification appendix:** key prompts, errors caught and how results were checked.

Keep it re-runnable: locate the workspace root relative to the notebook (never an absolute, home or drive path), fix
every `random_state` and seed, write figures, CSVs and executed copies under `out/`, and quote in Markdown only numbers
printed by a code cell above, updating the prose whenever code changes. Execute it top to bottom before sharing
(`uv run jupyter nbconvert --to notebook --execute <notebook.ipynb> --output-dir out`) to catch hidden state and stale
outputs. Keep secrets, credentials and personally identifying records out of notebooks and exports.

For the appendix, PanCode exports user prompts numbered P1, P2, ... with timestamps, models and touched files (no tool
dumps): `/export --prompts out/prompts.md` inside PanCode for the current session, or
`pancode session prompts --out out/prompts.md` from a terminal in the project folder across its sessions. Turn it into
a compact table, one row per material prompt: number, what was asked, any mistake caught (wrong grain, unverified
metric, leakage, wrong denominator) and how it was verified or corrected. Keep human judgment and sign-off separate
from agent-generated code.
