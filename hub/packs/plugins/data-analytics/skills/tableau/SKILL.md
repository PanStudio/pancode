---
name: tableau
description: "Translates Tableau calculations (LODs, table calculations, Table Across vs Down) into pandas and reconciles Tableau views or CSV/Excel exports with pandas: FIXED/INCLUDE/EXCLUDE, running totals, percent of total, LOOKUP, moving averages, YoY, UTF-16 crosstabs with currency signs, decimal commas and Grand Total rows, explaining every difference by grain, filter, direction, join or rounding. Not for Tableau Server publishing or base table grain; use grain-check."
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

Reproduce a Tableau view or calculation in pandas from the same underlying files so both tools agree within an
explicit tolerance, or prove the exact structural reason they differ. Every Tableau calculation runs at a stage of
Tableau's order of operations: match its **grain**, **filters** and **Compute Using direction**. Write cleaned exports
and reports under `out/`; treat files in `data/` as read-only.

## 1. Pin down the view before writing code

- **Data source:** single CSV or several tables? Inspect each file with PanCode's built-in `data` tool first
  (`op="inspect"`: rows, column types, nulls, a sample); pandas is for the reproduction itself. A Tableau **relationship** (default "noodle") keeps each table's grain;
  a physical **join** repeats rows for every match. Confirm which one the workbook uses.
- **Shelves and filters:** every dimension on Rows, Columns, Marks and Filters is part of the view's grain. Mirror every
  filter (date range, Top N, context, exclude) in pandas in Tableau's order.
- **Aggregations and dates:** SUM, AVG, COUNT, COUNTD, MIN, MAX; discrete date parts (`YEAR`, `QUARTER`, `MONTH`) vs
  continuous dates (`DATETRUNC`); for table calculations, the sort key and Compute Using direction.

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

Copy-ready multi-line recipes for every row live in `<base_dir>/references/patterns.md`. Group by the view's exact
dimensions, apply its exact filters, and round only for the final comparison.

## 3. Clean Tableau exports

Transcribing fewer than about ten marks is fine. Larger exports (Tableau Public "Download > Crosstab", Desktop
"Worksheet > Export > Crosstab to Excel", "View Data") are often UTF-16 and tab-separated with currency signs,
thousands separators, decimal commas, `%` and Grand Total rows. Clean them with the bundled reader, not bare
`pd.read_csv`:

```bash
uv run python <base_dir>/scripts/read_tableau_export.py export.csv --out out/tableau_view.csv
uv run python <base_dir>/scripts/read_tableau_export.py export.csv --melt Region --name Year --value Sales --out out/tableau_view.csv
uv run python <base_dir>/scripts/read_tableau_export.py export.csv --total-label "Subtotal" --out out/tableau_view.csv
```

Read its stderr diagnostics (encoding, separator, decimal sign, dropped total rows). `--decimal ,` or `--decimal .`
overrides detection, repeatable `--total-label` adds renamed or localized total labels beyond `Grand Total` and `Total`,
and `--melt` unpivots wide crosstabs. If Tableau itself misreads a CSV (numbers shown as `Abc`, values scaled by 100x),
check its Text File Properties locale against the file's decimal separator and date format (ISO `YYYY-MM-DD`).

## 4. Diagnose Table Across vs Table Down

When a Tableau percentage, running total or cohort ratio disagrees with pandas, print all three directions side by side:

```bash
uv run python <base_dir>/scripts/check_direction.py data/orders.csv \
  --rows Category --cols Region --value Sales --agg sum --calc pct_of_total
```

`--agg`: `sum`, `countd`, `mean`, `count`. `--calc`: `pct_of_total`, `running_sum`, `lookup_first`. Match Tableau's
values against `table_across`, `table_down` and `table_entire` to name the direction Tableau used.

## 5. Compare and trace every difference

1. Combine pandas and Tableau with an **outer** one-to-one merge on the view's display keys (`validate="one_to_one"`,
   `indicator=True`) and report keys present on one side only first.
2. Compare integer counts exactly (`tol = 0`); compare currency and percentages within a declared tolerance (for
   example `0.005` for two-decimal currency, `0.01` percentage points).
3. Trace one mismatched key back to its raw rows and name the cause: filter or Context filter order, grain (`COUNT` vs
   `COUNTD`), fan-out join, date part vs continuous date, sort order, `min_periods`, Compute Using direction, rounding
   or locale parsing. Never edit source data or reference values to force agreement.

Done when every key matches within tolerance or the structural cause is proven on one key.
