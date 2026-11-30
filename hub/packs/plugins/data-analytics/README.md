# PanCode · Data Analytics Pack

General-purpose tabular data analytics pack for PanCode.

## What this pack includes

- **12 skills** (`skills/`):
  - `grain-check`: establish what one row represents before counting, summing, averaging or joining (`scripts/grain_report.py`).
  - `pandas-descriptive`: descriptive analysis in pandas with explicit types, filters, groupby, pivots, validated joins, ratios of sums and distributions.
  - `chart-check`: print the table behind a figure first, choose an honest chart type, label units, save under `out/` and verify totals and plotted values.
  - `tableau-reconcile`: reproduce a Tableau view in pandas and clean Tableau CSV/Excel exports (`scripts/read_tableau_export.py`).
  - `tableau-calcs`: translate Tableau LOD expressions and table calculations into pandas and diagnose Table Across vs Table Down (`scripts/check_direction.py`, `references/patterns.md`).
  - `ml-baseline`: supervised regression and classification with train/test split, honest baselines, pipelines and leakage checks.
  - `customer-clustering`: customer-level k-means segmentation with scaling, elbow and silhouette checks, seed stability and plain profiles.
  - `project-notebook`: structure a decision-oriented, top-to-bottom re-runnable analysis notebook with a prompt appendix.
  - `time-series-forecast`: monthly smoothing, seasonal decomposition and ETS holdout evaluation with prediction intervals (`scripts/ets_holdout.py`).
  - `cohort-retention`: New vs Returning counts and acquisition cohort retention matrices (`scripts/cohort_table.py`).
  - `pareto-rfm`: Profit and Sales Pareto concentration curves and RFM customer segments (`scripts/pareto_rfm.py`).
  - `sql-excel`: choose between local DuckDB SQL MCP, Excel workbook MCP and pandas notebooks.
- **3 PanCode agents** (`native/agents/`):
  - `data-analyst`: plans and executes reproducible analyses under `prompt -> code -> result -> check -> interpret`.
  - `chart-reviewer`: read-only visual and numerical reviewer of saved charts against their underlying tables.
  - `data-quality`: read-only auditor of grain, nulls, duplicates, date completeness and join keys.
- **2 local MCP servers** (`mcp.json`):
  - `duckdb` (`mcp-server-motherduck==1.1.1`, in-memory `:memory:`): ad-hoc SQL over local CSV and Parquet files via `uvx`.
  - `excel` (`excel-mcp-server==2.3.7`, scoped to `${WORKSPACE_ROOT}`): read and write `.xlsx` workbooks with formulas, charts and PivotTables via `uvx`.
- **Board facts**: when PanCode runs them, `grain-check`'s `scripts/grain_report.py` records dataset profiles and grain checks, and `ml-baseline` records model and baseline runs, as `pancode.board.fact/v1` files in the folder `PANCODE_BOARD_FACTS` names (in PanCode's state directory, never in the project) for PanCode's Data and Experiment board views. Run elsewhere, they record nothing.
- **Neutral starter project** (`starter/`): scaffold a new project with `pancode hub new plugin:data-analytics <dir>`. It ships a pinned `pyproject.toml`, `uv.lock`, `.python-version`, `PANCODE.md`, project settings/safety templates and an empty `data/` folder with instructions. No dataset is bundled.
