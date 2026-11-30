---
name: pandas-descriptive
description: "Summary tables by group: total sales, profit margin, share of total, average order and pivots, each checked against the grand total. Not for models or segments; use modelling or customer-analytics."
triggers:
  - breakdown by
  - summary table
  - total sales
  - profit margin
  - share of total
  - percentage of total
  - percent of total
  - average order
  - running total
  - pivot table
  - descriptive analysis
  - groupby
  - pandas
---

# Descriptive analysis with pandas

Use for tabular summaries, group breakdowns, totals, ratios or margins, shares of total, per-entity averages, pivots and validated joins. Every reported number must come from observed tool output or executed code in the current session, with explicit grain and checks.

## 1. Use the `data` tool first, then pandas

- PanCode's `data` tool gives most summaries exactly without Python on CSV, TSV, xlsx (sheet as `table`) and Parquet: `op="stats"` profiles columns; `where` filters; `group_by` with `aggregates` (`count`, `count_distinct:Order ID`, `sum:Sales`, `sum:Quantity*UnitPrice`) returns one row per group plus the grand `total` they must reconcile to. Margins and shares are ratios of those sums. Pass `date_format` when a date column is ambiguous.
- Move to pandas (`uv run python ...`) for joins, running totals, derived columns, distributions, notebooks and exports. Never run `pip install`; keep `data/` read-only and write outputs under `out/`.
- Establish grain and messy-row rules first (`grain-check`).

## 2. Working rhythm

One question, one concise step: compute the result with units (currency, orders, %, rows), verify row counts before/after every filter and join, that subtotals sum to the grand total (except non-additive distinct counts) and any reference figure within a stated tolerance, separate observed numbers from interpretation, and name one caveat. When editing a notebook, preserve user notes and re-run top to bottom (`uv run jupyter nbconvert --to notebook --execute <notebook.ipynb> --output-dir out`).

## 3. Common recipes

Load CSVs once with explicit dates and string IDs/codes:

```python
df = pd.read_csv(ROOT / "data" / "orders.csv", parse_dates=["Order Date", "Ship Date"], dtype={"Postal Code": "string"})
```

| Question | pandas | BI / Tableau equivalent | Trap |
|---|---|---|---|
| Row count | `len(df)` | Table `(Count)` | Counts rows/lines, not distinct orders |
| Distinct entities | `df["Order ID"].nunique()` | `COUNTD(Order ID)` | `count()` counts non-null rows, not distinct IDs |
| Total by dimension | `df.groupby("Category")["Sales"].sum()` | Dimension on Rows, `SUM(Sales)` | Sort and state units |
| Filter | `df[df["Discount"] > 0]` or `df.query(...)` | Filters shelf | Always print rows kept vs original |
| Cross-tab | `pd.pivot_table(df, index="Region", columns=df["Order Date"].dt.year, values="Sales", aggfunc="sum", margins=True)` | Rows x Columns with Grand Totals | `margins=True` adds Grand Totals |
| Per-entity average | `df.groupby("Order ID")["Sales"].sum().mean()` | `SUM([Sales]) / COUNTD([Order ID])` | `df["Sales"].mean()` is average per row/line |
| Ratio / margin | `g["Profit"].sum() / g["Sales"].sum()` | `SUM([Profit]) / SUM([Sales])` | Averaging row-level ratios weights small and large rows equally |
| Percent of total | `s / s.sum()` | Quick Table Calc -> Percent of Total | State the denominator (row, column or entire table) |
| Running total | `sort_values(...)` then `.cumsum()` | Quick Table Calc -> Running Total | Always sort explicitly before `.cumsum()` |
| Validated join | `df.merge(other, on="Order ID", how="left", validate="many_to_one")` | Relationship on key | Check `len()` before/after and inspect unmatched keys |
| Entity distribution | aggregate per entity first, then `pd.cut(values, bins=..., right=False)` | `{FIXED [Order ID] : SUM([Sales])}` + bins | Left-closed bins match Tableau; binning raw lines answers a different question |

Never quote an unprinted number. When a check disagrees, trace the cause (grain, filter, date part, join multiplicity, rounding) instead of tweaking outputs to force agreement. Make no causal claims the data cannot support; say what data would be needed.
