---
name: tableau
description: "Match Tableau in pandas (read_tableau_export.py, check_direction.py): exports, LODs, table calculations, Across vs Down, each difference traced. Not for base grain; use grain-check."
triggers:
  - translate tableau calculation to pandas
  - fixed lod in pandas
  - lod
  - table calculation
  - quick table calculation
  - running total and percent of total in pandas
  - table across
  - table down
  - compute using
  - reconcile with tableau
  - compare tableau and pandas
  - tableau numbers do not match
  - tableau export
---

# Tableau calculations and reconciliation in pandas

Reproduce a Tableau view or calculation in pandas from the same raw files so both tools agree within an explicit
tolerance, or prove the structural reason they differ. Match **grain**, **filters** (in Tableau's order of operations)
and **Compute Using direction**. Write outputs under `out/`; keep `data/` read-only.

## 1. Pin down the view before writing code

- **Data source:** profile each file with PanCode's built-in `data` tool (`op="inspect"` for `.xlsx` sheets; `op="stats"` for types, nulls and date span); for a simple view, `group_by` the view's dimensions (nulls sort last) with `sum:`, `sum:A*B`, `count` or `count_distinct:` aggregates under the same `where` (exact decimals including Parquet when `complete: true`; check `distinctEstimated` past 100,000; pass `date_format` for ambiguous dates; never take counts from early-stopping `op="select"`) reproduces its marks and grand total without Python. Confirm whether a multi-table workbook uses a Tableau **relationship** ("noodle", preserves each table's grain) or a physical **join** (repeats rows per match).
- **Shelves, filters and dates:** every dimension on Rows, Columns, Marks and Filters is part of the view's grain. Mirror every filter (date range, Top N, context, exclude) in order, plus aggregations (`SUM`, `AVG`, `COUNT`, `COUNTD`, `MIN`, `MAX`), discrete (`YEAR`, `QUARTER`, `MONTH`) vs continuous (`DATETRUNC`) dates, sort key and Compute Using direction.

## 2. Translate each expression

| Tableau | pandas | Trap |
| --- | --- | --- |
| `SUM([Sales])`, `AVG([Discount])` | `df["Sales"].sum()`, `df["Discount"].mean()` | `AVG` is unweighted per row |
| `COUNTD([Order ID])` | `df["Order ID"].nunique()` | `COUNT` / Number of Records is `len(df)`: lines, not orders |
| `SUM([Profit]) / SUM([Sales])` | `df["Profit"].sum() / df["Sales"].sum()` | Never the mean of row ratios |
| `YEAR([Order Date])`, continuous `MONTH` | `.dt.year`, `.dt.to_period("M")` | Discrete month parts merge years |
| Matched entities via relationship | `df.loc[df["Order ID"].isin(other["Order ID"]), "Order ID"].nunique()` | A merge fans out lines |
| `{FIXED [D]: AGG([M])}` | `df.groupby("D")["M"].transform("agg")` | Ignores regular dimension filters, respects Context filters: apply Context filters before `transform`, regular filters after |
| `{INCLUDE [D]: AGG([M])}` | Group by view dims + `D`, then re-aggregate to view dims | Inner aggregation runs at the finer grain |
| `{EXCLUDE [D]: AGG([M])}` | Group by view dims minus `D`, broadcast back via `merge`/`transform` | Compares a slice with its parent subtotal |
| `RUNNING_SUM(SUM([M]))` | `sort_values(...)` then `.cumsum()` | pandas has no implicit pill sort; sort first |
| `% of Total` | `s / s.sum()`; `pivot.div(pivot.sum(axis=1), axis=0)` (Across) | Flipping `axis=0`/`axis=1` swaps Across and Down |
| `LOOKUP(agg, FIRST())` | `pivot.div(pivot.iloc[:, 0], axis=0)` (Across), `pivot.div(pivot.iloc[0, :], axis=1)` (Down) | Cohort retention is Table Across |
| `WINDOW_AVG(SUM([M]), -k, 0)` | `.rolling(window=k+1, min_periods=1).mean()` | Partial edge windows count unless "Null if not enough values" is set |
| YoY Growth | complete monthly index, then `.pct_change(12)` | A missing month shifts `pct_change(12)` to the wrong month |
| `INDEX() / SIZE()` | `np.arange(1, len(s) + 1) / len(s)` after Tableau's sort | Ties change rank |

Multi-line recipes live in `<base_dir>/references/patterns.md`. Round only for the final comparison.

## 3. Clean Tableau exports

Transcribe fewer than ~10 marks directly; clean larger exports (Tableau Public "Download > Crosstab", Desktop
"Worksheet > Export > Crosstab to Excel", "View Data", often UTF-16 tab-separated with currency signs, thousands
separators, decimal commas, `%` and Grand Total rows) with the bundled reader, not bare `pd.read_csv`:

```bash
uv run python <base_dir>/scripts/read_tableau_export.py export.csv --out out/tableau_view.csv
uv run python <base_dir>/scripts/read_tableau_export.py export.csv --melt Region --name Year --value Sales --out out/tableau_view.csv
uv run python <base_dir>/scripts/read_tableau_export.py export.csv --total-label "Subtotal" --out out/tableau_view.csv
```

Check stderr diagnostics (encoding, separator, decimal sign, dropped total rows). Flags: `--decimal ,|.`, repeatable
`--total-label` (beyond `Grand Total`, `Total`), `--melt` (unpivot wide crosstabs). If Tableau itself misreads a CSV
(`Abc` text or 100x scaling), check Text File Properties locale against decimal separator and ISO dates (`YYYY-MM-DD`).

## 4. Diagnose Table Across vs Table Down

When a percentage, running total or cohort ratio disagrees, compare `table_across`, `table_down` and `table_entire`
(`--agg`: `sum`, `countd`, `mean`, `count`; `--calc`: `pct_of_total`, `running_sum`, `lookup_first`):

```bash
uv run python <base_dir>/scripts/check_direction.py data/orders.csv \
  --rows Category --cols Region --value Sales --agg sum --calc pct_of_total
```

## 5. Compare and trace every difference

1. Outer merge pandas and Tableau on display keys (`validate="one_to_one"`, `indicator=True`) and report one-sided keys first.
2. Compare integer counts exactly (`tol = 0`); compare currency and percentages within a declared tolerance (e.g. `0.005` currency, `0.01` percentage points).
3. Trace one mismatched key to raw rows and name the cause (filter/Context order, `COUNT` vs `COUNTD`, fan-out join, date part vs continuous date, sort order, `min_periods`, Compute Using direction, rounding or locale parsing). Never edit source data or reference values to force agreement.
