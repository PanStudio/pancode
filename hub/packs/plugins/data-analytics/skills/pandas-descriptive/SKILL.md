---
name: pandas-descriptive
description: "Descriptive analysis of tabular datasets with pandas: load with explicit dtypes and date parsing, filter with row counts, groupby, pivot tables, validated joins, percent of total, running totals, aggregate margins and per-entity distributions. Not for models, forecasts or segments (use ml-baseline, time-series-forecast, cohort-retention, pareto-rfm or customer-clustering) or diagnosing BI discrepancies (use tableau-reconcile)."
triggers:
  - pandas
  - groupby
  - pivot
  - pivot table
  - descriptive analysis
  - percent of total
  - running total
---

# Descriptive analysis with pandas

Keep code short, readable and reproducible. Every reported number must come from code executed in the current session, with explicit grain and checks.

## Before writing code

- Run Python through the pinned environment (`uv run python ...`). Never run `pip install`; if a dependency is missing, run `uv sync` or ask before adding packages.
- Treat raw input files under `data/` as read-only. Write derived tables, charts and executed notebooks under `out/`.
- State what one row represents before any count, sum, average or join (use `grain-check` when uncertain).

## Working rhythm

One question, one concise step or notebook cell, one verified result:

1. Show the computed result with units (currency, orders, %, rows).
2. Explain what the step filtered, grouped or joined, and note the BI/Tableau equivalent where helpful (`nunique` <-> `COUNTD`, `groupby(...).sum()` <-> dimension on Rows with `SUM`).
3. Verify the result: report row counts before and after every filter and join, check that subtotals sum to the grand total (except non-additive distinct counts), and compare against any external BI or reference table with an explicit tolerance.
4. Separate observed numbers from interpretation, and name one caveat or data limit.

When editing a notebook, preserve existing headings and user notes; re-run top to bottom (`uv run jupyter nbconvert --to notebook --execute <notebook.ipynb> --output-dir out`) before declaring it finished.

## Common recipes (pandas and BI equivalents)

Load CSVs once at the top with explicit dates and string IDs/codes:

```python
df = pd.read_csv(
    ROOT / "data" / "orders.csv",
    parse_dates=["Order Date", "Ship Date"],
    dtype={"Postal Code": "string"},
)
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

## Discipline

- Never quote a number not printed by executed code. When a check disagrees, trace the cause (grain, filter, date part, join multiplicity, rounding) instead of tweaking outputs to force agreement.
- Do not answer causal or demographic questions absent from the dataset; state what additional data would be required.
- Avoid unnecessary abstractions, monolithic scripts or unapproved dependencies.
