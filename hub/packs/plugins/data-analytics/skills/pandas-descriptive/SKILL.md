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

- PanCode's `data` tool gives most summaries exactly without Python on CSV, TSV, xlsx (list sheets with `op="inspect"`, then pass `table`) and Parquet (SQLite uses `op="inspect"` and `op="select"` with `sql`): `op="stats"` profiles columns (all-empty xlsx rows are skipped; Excel error cells and NA markers count as missing with a note; leading-zero and exponent-looking IDs stay text); `where` filters (`starts_with`/`contains` test original cell text; date filters refuse ambiguous or undetected dates until `date_format` is passed); `group_by` (nulls sort last) with `aggregates` (`count`, `count_distinct:Order ID`, `sum:Sales`, `sum:Quantity*UnitPrice`, exact decimals including Parquet) returns one row per group plus the grand `total` they reconcile to. Check `complete: true` and `distinctEstimated` past 100,000; use `op="select"` with `where` only to inspect sample rows (it stops early at `limit` with `rowsMatched: null`, never for counts). Margins and shares are ratios of those sums.
- Move to pandas (`uv run python ...`) for joins, running totals, derived columns, distributions, notebooks and exports. Never run `pip install`; keep `data/` read-only and write outputs under `out/`.
- Establish grain and messy-row rules first (`grain-check`).

## 2. Working rhythm

One question, one concise step: compute the result with units (currency, orders, %, rows), verify row counts before/after every filter and join, that subtotals sum to the grand total (except non-additive distinct counts) and any reference figure within a stated tolerance, separate observed numbers from interpretation, and name one caveat. When editing a notebook, preserve user notes and re-run top to bottom (`uv run jupyter nbconvert --to notebook --execute <notebook.ipynb> --output-dir out`).

## 3. Common recipes

Load CSVs once with explicit dates, string codes and nullable integer IDs (numeric IDs with blanks become `float64` like `17850.0` without `Int64` or `string`):

```python
df = pd.read_csv(
    ROOT / "data" / "transactions.csv",
    parse_dates=["InvoiceDate"],
    dtype={"InvoiceNo": "string", "StockCode": "string", "CustomerID": "Int64"},
)
```

| Question | pandas | BI / Tableau equivalent | Trap |
|---|---|---|---|
| Row count | `len(df)` | Table `(Count)` | Counts rows/lines, not distinct orders |
| Distinct entities | `df["Order ID"].nunique()` | `COUNTD(Order ID)` | `count()` counts non-null rows; `len(df["ID"].unique())` counts `NaN` as one extra entity |
| Prefix / scope split | `cancel = df["InvoiceNo"].str.startswith("C")`; compute gross (`~cancel`), cancelled (`cancel`), net (all) | Conditional filter / set | Verify `gross + cancelled == net`; never report net as bare "sales" |
| Total by dimension | `df.groupby("Category")["Sales"].sum()` | Dimension on Rows, `SUM(Sales)` | Sort and state units; group by stable ID/code (`StockCode`), attaching the most frequent description only as a label |
| Filter | `df[df["Discount"] > 0]` or `df["StockCode"].str.match(r"^\d")` | Filters shelf | Always print rows kept vs original; state excluded dominant categories and their share |
| Cross-tab | `pd.pivot_table(df, index="Region", columns=df["Order Date"].dt.year, values="Sales", aggfunc="sum", margins=True)` | Rows x Columns with Grand Totals | `margins=True` adds Grand Totals |
| Per-entity average | `df.groupby("Order ID")["Sales"].sum().mean()` | `SUM([Sales]) / COUNTD([Order ID])` | `df["Sales"].mean()` is average per row/line |
| Ratio / margin | `g["Profit"].sum() / g["Sales"].sum()` | `SUM([Profit]) / SUM([Sales])` | Averaging row-level ratios weights small and large rows equally |
| Percent of total | `s / s.sum()` | Quick Table Calc -> Percent of Total | State the denominator (row, column or entire table) |
| Partial period rate | `days = df.groupby(month)["Date"].agg(lambda s: s.dt.normalize().nunique()); monthly / days` | Active days per period | Check `min()`/`max()` dates; compare an incomplete edge month per active day, never as a full month |
| Running total | `sort_values(...)` then `.cumsum()` | Quick Table Calc -> Running Total | Always sort explicitly before `.cumsum()` |
| Validated join | `df.merge(other, on="Order ID", how="left", validate="many_to_one")` | Relationship on key | Check `len()` before/after and inspect unmatched keys |
| Entity distribution | aggregate per entity first, then `pd.cut(values, bins=..., right=False)` | `{FIXED [Order ID] : SUM([Sales])}` + bins | Left-closed bins match Tableau; binning raw lines answers a different question |

Never quote an unprinted number. When a check disagrees, trace the cause (grain, filter, date part, join multiplicity, rounding) instead of tweaking outputs to force agreement. Make no causal claims the data cannot support; say what data would be needed.
