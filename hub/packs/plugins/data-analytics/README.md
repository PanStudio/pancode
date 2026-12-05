# PanCode · Data Analytics Pack

General-purpose tabular data analytics pack for PanCode.

## What this pack includes

- **Built-in `data` capability first**: every skill and agent takes its first look via `gateway(op="call", capability="data", args={op: ..., path: ...})` (`op: "inspect"` for schema and `.xlsx` sheet names; `op: "stats"` on CSV, TSV, xlsx and Parquet for column profiles, exact `where` counts, and reconciled `group_by` totals when `complete: true`; `op: "select"` with `where` for sample rows, or with `sql` on SQLite) before moving to pandas, Plotly and Streamlit.
- **9 skills** (`skills/`):
  - `analysis-project`: start a new analysis project by copying a pinned uv project (`assets/`: `pyproject.toml`, `.python-version`, `PANCODE.md`, `data/README.md`) into a folder the user names, syncing it only with the user's go (`uv sync` generates `uv.lock`), check read-only that a workspace is ready (`scripts/check_workspace.py`: uv, pinned Python, `.venv` against `uv.lock`, Jupyter, `uvx`, pypi.org, with fixes per platform), and structure its decision-oriented, top-to-bottom re-runnable notebook with a prompt appendix.
  - `grain-check`: establish what one row represents and apply a decide, state, count pass on messy transactional rows before counting, summing, averaging or joining (`scripts/grain_report.py`).
  - `pandas-descriptive`: descriptive analysis in pandas with explicit types, filters, groupby, pivots, validated joins, ratios of sums and distributions.
  - `charts`: print the table behind a figure first, choose an honest chart type, label units and verify totals and plotted values, for static matplotlib PNGs and interactive Plotly HTML under `out/`, exporting Plotly PNGs via Kaleido only when Chrome is detected (`scripts/plotly_chart.py`).
  - `streamlit-app`: build single- and multi-page (`pages/`) Streamlit dashboards with mtime-keyed `@st.cache_data`, sidebar filters, KPI metrics, Plotly charts, theming in `.streamlit/config.toml`, and mandatory headless KPI checks via `streamlit.testing.v1.AppTest` (`scripts/verify_app.py`).
  - `tableau`: translate Tableau LOD expressions and table calculations into pandas, clean Tableau CSV/Excel exports, diagnose Table Across vs Table Down and reconcile a view number by number (`scripts/read_tableau_export.py`, `scripts/check_direction.py`, `references/patterns.md`).
  - `modelling`: supervised regression and classification against honest baselines with leakage checks, customer-level k-means clustering with silhouette and seed-stability checks, and monthly ETS forecasts on a chronological holdout with prediction intervals (`scripts/ets_holdout.py`).
  - `customer-analytics`: New vs Returning counts and acquisition cohort retention matrices, Profit and Sales Pareto concentration curves and RFM customer segments (`scripts/cohort_table.py`, `scripts/pareto_rfm.py`).
  - `excel`: choose between PanCode's `data` capability (`gateway(op="call", capability="data", args={op: ..., path: ...})`, xlsx sheets included), DuckDB SQL MCP, Excel workbook MCP and pandas, translate Excel formulas/PivotTables to pandas, handle Excel/pandas traps and read/write `.xlsx` workbooks.
- **4 PanCode agents** (`native/agents/`):
  - `data-analyst`: plans and executes reproducible analyses under `prompt -> code -> result -> check -> interpret`.
  - `dashboard-builder`: builds interactive Plotly charts and Streamlit dashboards, verifying every KPI headlessly through `AppTest` before shipping.
  - `dashboard-reviewer`: read-only visual and numerical reviewer of saved charts and Streamlit apps, running `AppTest` checks read-only via `verify`.
  - `data-quality`: read-only auditor of grain, nulls, duplicates, date completeness and join keys.
- **2 local MCP servers** (`mcp.json`):
  - `duckdb` (`mcp-server-motherduck==1.1.1`, in-memory `:memory:`): ad-hoc SQL over local CSV and Parquet files via `uvx`.
  - `excel` (`excel-mcp-server==2.3.7`, scoped to `${WORKSPACE_ROOT}`): read and write `.xlsx` workbooks with formulas, charts and PivotTables via `uvx`.
- **Network egress** (`plugin.json`): declares PanCode's built-in `pypi` egress preset (`pypi.org`, `files.pythonhosted.org`) for `uv sync` and the first `uvx` launch of each MCP server. A user-scope install asks before adding it to `safety.egress.main.presets`; a project-scope install never changes user settings.
- **Board facts**: when PanCode runs them, `grain-check`'s `scripts/grain_report.py` records dataset profiles and grain checks, and `modelling`'s run record step records model and baseline runs, as `pancode.board.fact/v1` files in the folder `PANCODE_BOARD_FACTS` names (in PanCode's state directory, never in the project) for PanCode's Data and Experiment board views. Run elsewhere, they record nothing.
