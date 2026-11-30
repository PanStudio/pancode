---
name: analysis-project
description: "Starts a new data-analysis project in a folder the user names by copying this skill's pinned uv Python project (pyproject.toml, uv.lock, .python-version, PANCODE.md, data/README.md) into it, then syncs the environment only with the user's go. Not for analysing data in an existing project; use pandas-descriptive or grain-check."
triggers:
  - start an analysis project
  - new analysis project
  - set up a data analysis project
  - create a python analytics project
  - scaffold an analysis folder
---

# Start an analysis project

Use this skill when the user asks to start, create or set up a data-analysis project. The project is a pinned uv
workspace with pandas, scikit-learn, statsmodels, matplotlib, Plotly, Streamlit, openpyxl and Jupyter (plus an optional
`export` extra with Kaleido for static Plotly PNGs), a `PANCODE.md` with the working rule, and an empty `data/` folder.
No dataset is bundled.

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
`uv` on `PATH`. Ask before running it. With the user's go, run `uv sync --frozen` from the folder and report the result.
Without it, say that the first `uv run` in the folder does the same.

If `uv` is missing, give the install command from https://docs.astral.sh/uv/ for the user's platform and install
nothing yourself.

## 4. Propose settings, never write them

Never write files under `.pancode/`. When the user wants PanCode settings for the project, propose the change through
`configure_pancode`, which shows the user the exact diff to approve. Safety rules, such as keeping `data/` read-only,
are the user's to set: describe the rule and leave the choice to the user.

## 5. Next steps

Point the user at `PANCODE.md` for the working rule: put raw data in `data/`, write outputs to `out/`, run Python with
`uv run python ...`, and confirm a table's grain with `grain-check` before aggregating it.
