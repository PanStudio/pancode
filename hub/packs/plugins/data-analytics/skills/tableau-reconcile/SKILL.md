---
name: tableau-reconcile
description: "Reproduces a Tableau view (Tableau Public or Desktop) in pandas on local tabular files, reads Tableau CSV and Excel exports (UTF-16, tabs, currency signs, decimal commas, Grand Total rows, wide crosstabs), and explains every difference by grain, filter, aggregation, join or rounding. Not for Tableau Server publishing, and not for establishing base table grain; use grain-check."
triggers:
  - reconcile with tableau
  - compare tableau and pandas
  - check against tableau
  - tableau numbers do not match
  - tableau export
---

# Reconcile a Tableau view with pandas

Reproduce a Tableau view in pandas from the exact same underlying files so both tools agree within an explicit tolerance, or identify the exact structural reason they differ. Write cleaned exports and reports under `out/`; treat files in `data/` as read-only.

## 1. Pin down the Tableau view before writing code

Record explicitly before aggregating:

- **Data source and table combination:** single CSV or multiple tables? In Tableau, a **relationship** (default "noodle") preserves each table's grain; a physical **join** repeats rows for every match. Confirm which one the Tableau workbook uses.
- **Shelves and filters:** every dimension on Rows, Columns, Marks and Filters is part of the view's grain. Every filter (date range, Top N, context filter, exclude filter) must be mirrored in pandas in the right order.
- **Measure aggregations and date parts:** SUM, AVG, COUNT, COUNTD, MIN, MAX, and discrete date parts (`YEAR`, `QUARTER`, `MONTH`) vs continuous dates (`DATETRUNC`).

## 2. Clean Tableau CSV and Excel exports

For fewer than about ten marks, transcribing values directly is fine. For larger views exported via Tableau Public ("Download > Crosstab"), Desktop ("Worksheet > Export > Crosstab to Excel"), or "View Data", files are often UTF-16 tab-separated with currency symbols, thousands separators, locale decimal commas, `%`, and Grand Total rows. Clean them with the bundled reader relative to this skill's `base_dir` instead of bare `pd.read_csv`:

```bash
uv run python <base_dir>/scripts/read_tableau_export.py export.csv --out out/tableau_view.csv
uv run python <base_dir>/scripts/read_tableau_export.py export.csv --melt Region --name Year --value Sales --out out/tableau_view.csv
uv run python <base_dir>/scripts/read_tableau_export.py export.csv --total-label "Subtotal" --out out/tableau_view.csv
```

Inspect its stderr diagnostics (encoding, separator, detected decimal sign, dropped total rows). Pass `--decimal ,` or `--decimal .` to override auto-detection, repeatable `--total-label <text>` when a workbook uses renamed or localized total-row labels beyond the English defaults (`Grand Total`, `Total`), and `--melt` to unpivot wide crosstabs.

If Tableau itself misreads a CSV (numeric columns shown as text `Abc`, or values scaled by 100x), check Tableau's Text File Properties locale against the file's decimal separator and date format (ISO `YYYY-MM-DD`).

## 3. Map Tableau expressions to pandas

| Tableau | pandas |
| --- | --- |
| `SUM([Sales])` | `df["Sales"].sum()` |
| `COUNTD([Order ID])` | `df["Order ID"].nunique()` |
| `COUNT([Order ID])`, Number of Records | `len(df)` (rows/lines, not distinct orders) |
| `AVG([Discount])` | `df["Discount"].mean()` (unweighted per row) |
| `SUM([Profit]) / SUM([Sales])` | `df["Profit"].sum() / df["Sales"].sum()`, never mean of row ratios |
| `YEAR([Order Date])`, discrete `MONTH` | `df["Order Date"].dt.year`, `.dt.month` |
| Continuous `MONTH([Order Date])` | `df["Order Date"].dt.to_period("M")` |
| `{FIXED [Customer ID] : SUM([Sales])}` | `df.groupby("Customer ID")["Sales"].transform("sum")` |
| Matched entities via relationship | `df.loc[df["Order ID"].isin(other["Order ID"]), "Order ID"].nunique()` |

Group by the view's exact dimensions, apply its exact filters, and round only for final comparison/display.

## 4. Compare with an outer merge and trace differences

Combine both tables with an **outer** one-to-one merge on the view's keys (`validate="one_to_one"`, `indicator=True`):

1. Report any keys present on only one side first.
2. Compare integer counts exactly (`tol = 0`) and continuous values within an explicit tolerance (for example `0.005` for two-decimal currency).
3. For any mismatch, trace one concrete key back to its raw rows and identify the cause: filter mismatch, grain mismatch (`COUNT` vs `COUNTD`), fan-out join, date part vs continuous date, rounding, or locale parsing. Never edit source data to force agreement.
