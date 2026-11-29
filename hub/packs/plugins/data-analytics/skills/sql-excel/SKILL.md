---
name: sql-excel
description: "Guides when to use the bundled DuckDB SQL and Excel workbook MCP tools instead of pandas: ad-hoc SQL queries over local CSV/Parquet files without writing a script, or reading and writing formatted .xlsx workbooks with formulas, charts, or PivotTables. Not for time-series forecasting; use time-series-forecast."
triggers:
  - query csv with duckdb sql
  - run sql on csv
  - read or create excel xlsx workbook
  - export summary to excel with formulas or pivot
  - sql
  - duckdb
  - xlsx
---

# When to use DuckDB SQL or Excel MCP instead of pandas

The `data-analytics` plugin ships two local-first MCP servers launched through `uvx` (no cloud account required; the first invocation downloads each pinned package once and caches it locally):

- **`duckdb`** (`mcp-server-motherduck==1.1.1`, local in-memory `:memory:`): executes SQL directly over local CSV and Parquet files via `read_csv_auto('data/file.csv')` or `read_parquet('data/file.parquet')`.
- **`excel`** (`excel-mcp-server==2.3.7`, stdio scoped to `${WORKSPACE_ROOT}`): reads, writes, and inspects `.xlsx` workbooks including formulas, formatting, charts, and PivotTables without Microsoft Excel installed.

## 1. Choose the right tool for the task

| Task | Best tool | Why |
| --- | --- | --- |
| Quick multi-table join, filter, `GROUP BY`, window function, or sanity check across local CSV or Parquet files | **`duckdb` (`execute_query`)** | One SQL query answers immediately without writing a script, with full SQL window functions (`SUM() OVER`, `ROW_NUMBER()`, `LAG()`). |
| Reading a multi-sheet `.xlsx` workbook (formulas, merged cells, named ranges) or delivering a styled `.xlsx` report with formulas/PivotTables under `out/` | **`excel` (`describe_workbook`, `read_range`, `create_workbook`, `import_csv`, `write_range`, `create_pivot_table`)** | Preserves Excel formulas, sheet structure, cell formatting, and PivotTables directly; `pd.read_excel` flattens formulas to cached values and drops formatting. |
| Reproducible notebook workflow, charts (`matplotlib`), statistical models (`statsmodels` ETS), or ML (`scikit-learn`) | **pandas / Python via `uv run`** | Scripts, charts, statistical intervals and notebooks belong in versioned Python/notebook cells re-runnable offline via `uv run`. |

State the choice between DuckDB SQL, Excel MCP, and pandas before running.

## 2. Discover and call the MCP tools

When `duckdb` or `excel` tools are not attached directly, locate them via `gateway(op="find", query="duckdb")` or `gateway(op="find", query="excel")`, then invoke through `gateway(op="call", ...)`:

- **DuckDB CSV query:** double-quote column names containing spaces or hyphens (`"Order ID"`, `"Order Date"`, `"Sub-Category"`):
  ```sql
  SELECT Category, COUNT(DISTINCT "Order ID") AS orders, ROUND(SUM(Sales), 2) AS sales
  FROM read_csv_auto('data/orders.csv')
  GROUP BY Category ORDER BY sales DESC;
  ```
- **Excel workbook inspection:** call `describe_workbook(path=...)` first to inspect sheet names and used ranges before calling `read_range(path=..., sheet=..., range=...)`.
- **Excel workbook creation:** write new workbooks only under `out/` (for example `out/summary.xlsx`); never overwrite files in `data/`.

## 3. Reconcile and handle offline fallback

- Enforce the same grain rules in SQL and Excel as in pandas: use `COUNT(DISTINCT "Order ID")` for distinct entities and `SUM(Profit) / SUM(Sales)` for aggregate ratios.
- If `uvx` cannot reach PyPI on first run (offline environment without cached servers), report it plainly and fall back to local `uv run python` with `pandas` and `openpyxl`, which are pinned in `uv.lock`.
