---
name: excel
description: "Read/write .xlsx and convert spreadsheet formulas or pivots to Python safely. Catches merged headers, text numbers, hidden rows, VLOOKUP/SUMIFS traps and grand-total errors, and routes between PanCode's data tool, DuckDB SQL MCP, Excel MCP and pandas. Not for Tableau exports; use tableau-reconcile."
triggers:
  - excel to pandas
  - vlookup in pandas
  - xlookup in pandas
  - sumifs in pandas
  - excel formula to pandas
  - read or create excel xlsx workbook
  - export summary to excel
  - query csv with duckdb sql
  - run sql on csv
  - excel
  - xlsx
  - duckdb
  - sql
---

# Excel, DuckDB SQL and pandas

Use when reading or writing `.xlsx` workbooks, translating spreadsheet formulas or PivotTables into Python, or choosing between PanCode's `data` tool, DuckDB SQL MCP, Excel MCP and pandas. Keep `data/` read-only, write outputs under `out/`, and enforce the same grain rules (`COUNT(DISTINCT ...)`, `SUM(Profit) / SUM(Sales)`) across every tool.

## 1. Choose the right tool (`data` tool first)

| Task | Best tool | Why |
|---|---|---|
| Inspect columns, row count, nulls, sentinels, numeric ranges or sample rows on CSV, TSV, Parquet, SQLite or JSON | **PanCode `data` tool** (`inspect`, `select`, `validate`) | Built-in, read-only, needs no Python (CSV/TSV/SQLite/JSON run locally; the Parquet reader downloads from npm once on first use and may prompt for egress approval). Pass `max_rows=null` to `inspect` on files over 100,000 rows for exact counts. Does not read `.xlsx`. |
| Ad-hoc SQL join, filter, `GROUP BY` or window function over local CSV or Parquet | **`duckdb` MCP** (`execute_query`) | One query over `read_csv_auto('data/file.csv')` or `read_parquet(...)` without writing a script; double-quote column names with spaces. |
| Inspect `.xlsx` structure/formulas (`describe_workbook`, `read_range`, `trace_formula`) or deliver a formatted `.xlsx` with live formulas, charts or PivotTables | **`excel` MCP** (`create_workbook`, `import_csv`, `write_range`, `create_pivot_table`) | Preserves Excel formulas, merged cells, formatting and PivotTables; `pd.read_excel` reads cached values only and drops formatting. |
| Reproducible cleaning, transformations, charts, statistical models, ML, or bulk `.xlsx` processing | **pandas (`uv run python`)** with `openpyxl` | Versioned and re-runnable offline via `uv run`; also the fallback if `uvx` cannot reach PyPI on first MCP launch. |

State the tool choice before running. When `duckdb` or `excel` MCP tools are not attached directly, locate them via `gateway(op="find", query="duckdb"|"excel")` and invoke via `gateway(op="call", ...)`. Both servers launch locally via `uvx` (`mcp-server-motherduck==1.1.1` in-memory `:memory:`, `excel-mcp-server==2.3.7` scoped to `${WORKSPACE_ROOT}`).

## 2. Translate Excel formulas and views to pandas

| Excel | pandas | Watch out |
|---|---|---|
| `VLOOKUP` / `XLOOKUP` | `df.merge(lookup, on="Key", how="left", validate="many_to_one")` | Excel silently takes the first match; `merge` fans out on duplicate keys unless `validate=` catches it |
| `SUMIFS` / `COUNTIFS` / `AVERAGEIFS` | `df.loc[mask].groupby("Category")["Sales"].sum()` (or `.size()`, `.nunique()`, `.mean()`) | State whether `COUNTIFS` counts lines (`size`) or distinct entities (`nunique`) |
| `PivotTable` | `pd.pivot_table(df, index="Region", columns="Year", values="Sales", aggfunc="sum", margins=True)` | Check `margins=True` denominator for averages and ratios |
| AutoFilter | `df.loc[(df["Region"] == "East") & (df["Sales"] > 0)]` | Print rows kept vs original |
| `IF` / `IFS` conditional column | `np.where(cond, a, b)` or `np.select(conds, choices, default=...)` | Check null handling (`NaN` evaluates False in comparisons) |
| `YEAR`, `MONTH`, `EOMONTH`, `DATEDIF` | `pd.to_datetime(...)`, `.dt.year`, `.dt.month`, `.dt.to_period("M").dt.to_timestamp("M")`, `(end - start).dt.days` | Parse dates explicitly and count `NaT`s |
| Number formats (`$#,##0.00`, `0.0%`) | Keep raw float/int in pandas; format on display or export (`cell.number_format`) | Formatting inside pandas turns numbers into strings and breaks arithmetic |

## 3. Traps where Excel and pandas disagree

- **Blank vs zero:** Excel `AVERAGE` skips blanks (matching pandas `.mean()`), while Excel `+` and `SUM` treat blanks as `0`; pandas `a + b` produces `NaN` unless `.fillna(0)` is explicit.
- **Text-typed numbers:** currency signs, commas, spaces or leading apostrophes (`'00123`) load as text in pandas; Excel coerces text in `+` yet skips it in `SUM`/`AVERAGE`. Clean numeric columns with `pd.to_numeric(..., errors="coerce")` and count new `NaN`s; keep IDs and postal codes as `dtype="string"`.
- **Merged headers and title banners:** `pd.read_excel` puts a merged label only in the top-left cell and leaves the rest `NaN`. Inspect the sheet first (`excel` MCP `describe_workbook`/`read_range`), then pass explicit `header=` (0-indexed header row) or forward-fill multi-row headers.
- **Hidden and filtered rows:** Excel `SUBTOTAL` skips hidden rows; `pd.read_excel` reads every row including hidden ones. Check `ws.row_dimensions[r].hidden` in `openpyxl` whenever a sheet uses AutoFilter or hidden rows.
- **Mixed date formats and serial dates:** Excel stores dates as serial numbers (1900 epoch; 1904 on legacy Mac files) and exports often mix `MM/DD/YYYY` with `DD/MM/YYYY`. Inspect raw values before `pd.to_datetime(..., format=..., dayfirst=...)` and report `NaT` counts.
- **Pivot grand total vs mean of means:** an Excel PivotTable Grand Total of Average or Calculated Field (`SUM(Profit)/SUM(Sales)`) recomputes over all underlying rows. Never average group averages or row ratios in pandas; recompute from raw sums and counts.

## 4. Read and write real `.xlsx` files

Inspect sheets before reading (`pd.ExcelFile(path).sheet_names` or `excel` MCP `describe_workbook`), pass explicit `sheet_name`, `header` and string `dtype` for codes/IDs, and remember `pd.read_excel` reads cached formula values only:

```python
df = pd.read_excel(
    "data/workbook.xlsx",
    sheet_name="Transactions",
    header=2,
    dtype={"Postal Code": "string", "CustomerID": "string"},
)
```

For colleague-ready `.xlsx` exports under `out/`, use `pd.ExcelWriter("out/summary.xlsx", engine="openpyxl")` with named sheets (`index=False`), set `number_format` (`#,##0.00`, `0.0%`) and column widths, or use the `excel` MCP server when colleagues need live formulas, charts or PivotTables.
