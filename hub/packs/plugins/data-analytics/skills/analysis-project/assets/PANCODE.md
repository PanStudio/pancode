# Data Analytics Project (PanCode)

This folder is a pinned Python data-analytics workspace copied from the `analysis-project` skill of `plugin:data-analytics`. Follow the working rules below in every session.

## Working rule

Follow **Prompt -> Code -> Result -> Check -> Interpret** on every analytical question:

1. **Take a first look with `data` via `gateway` and confirm grain first.** Before writing Python or aggregating, joining, plotting or modeling any table, profile it with `gateway(op="call", capability="data", args={op: "inspect"|"stats"|"select", path: "<file>", ...})` (`op: "inspect"` for schema or `.xlsx` sheets; `op: "stats"` with `where`, `group_by` and `aggregates` for exact counts, column profiles and reconciled totals when `complete: true`; use `op: "select"` with `where` only to inspect sample rows, not counts). State explicitly what one row represents (for example order line, order, customer, product or calendar month) and verify key uniqueness.
2. **Code and execute.** Use pandas, Plotly and Streamlit for analysis, joins, models, charts, notebooks and apps. Write short, readable Python or SQL and run it through the pinned `uv` environment (`uv run python ...`, `uv run jupyter nbconvert --to notebook --execute ...`). Never run bare `python`, `python3`, `pip install` or `python -m venv`, and never add packages without explicit user approval.
3. **Quote observed results only.** Every number, table cell, model score or forecast reported in chat or Markdown must come from observed `data` capability output or code executed in the current session. State explicitly anything that was not verified.
4. **Verify independently.** Check totals, row counts before and after every join (`validate=`) or filter, train vs test splits, baselines, and any external BI or spreadsheet numbers before interpreting.
5. **Interpret with limits.** Distinguish what the data shows from causal claims. Name caveats, missing variables, partial periods, sample splits or stability limits.

## Workspace layout and safety

- `data/`: place raw input datasets here (CSV, Parquet, Excel). Treat `data/` as read-only; never edit raw input files in place.
- `out/`: write all generated artifacts here (charts, cleaned tables, exported spreadsheets, executed notebooks, reports).
- Do not modify `pyproject.toml`, `uv.lock`, `.python-version`, `PANCODE.md` or files under `.pancode/` without explicit user approval.
- The pack's helper scripts (`grain_report.py`, the `modelling` run record cell) write board facts to `$PANCODE_BOARD_FACTS` when PanCode sets it; running them is expected.
- Never include API keys, credentials or personal data in notebooks, scripts or reports.

## Skills, agents and MCP servers (`plugin:data-analytics`)

- **Skills** (`/skill <name>` or `/hub`): `analysis-project`, `grain-check`, `pandas-descriptive`, `charts`, `streamlit-app`, `tableau`, `modelling`, `customer-analytics`, `excel`.
- **Agents** (`pancode agents` / dispatch): `data-analyst` (plans and executes analyses under this working rule), `dashboard-builder` (builds interactive Plotly charts and AppTest-verified Streamlit dashboards), `dashboard-reviewer` (read-only check of saved charts and Streamlit apps against backing numbers), `data-quality` (read-only audit of grain, nulls, duplicates and joins).
- **Local MCP servers** (`mcp.json`, launched through `uvx` once trusted): `duckdb` (in-memory SQL over local files) and `excel` (read/write `.xlsx` workbooks scoped to this workspace).
