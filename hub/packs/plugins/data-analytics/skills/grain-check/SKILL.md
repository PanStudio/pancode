---
name: grain-check
description: "Establishes what one row of a table represents (order line, order, customer, product, month) before counting, summing, averaging or joining, and catches grain errors: counting lines as orders, adding distinct counts across groups, averaging ratios, fan-out joins, and partial periods. Not for matching a Tableau view number by number; use tableau-reconcile."
triggers:
  - what does one row represent
  - check the grain
  - grain
  - count orders not lines
  - double counting
  - join duplicated rows
---

# Establish what one row represents

Most analytical discrepancies start with a grain mistake. Before writing an aggregation, join, chart or model, establish and confirm what one row of each table represents.

## 1. Measure the grain

From the workspace root, run the bundled report relative to this skill's `base_dir` on the CSV in question:

```bash
uv run python <base_dir>/scripts/grain_report.py data/orders.csv
uv run python <base_dir>/scripts/grain_report.py out/joined.csv --key "Order ID" --rows-were 1000
```

For each identifier column (all columns ending in `ID`, or explicit `--key` columns), the script reports distinct value count, whether it is unique per row, multiplicity statistics, exact duplicate rows, constant columns, and which other columns never vary within one value of that key. Columns fixed within an identifier belong to that coarser entity and must not be summed across finer rows. Passing `--rows-were` with the pre-join row count immediately flags fan-out or unexpected row loss. When PanCode runs it, the script also records the table (rows, column types and null counts, and the grain its `--key` columns declare, or the first identifier unique on its own) in the folder `PANCODE_BOARD_FACTS` names, where PanCode's board shows it in the Data view, and the last line of the report names that file; run anywhere else, it records nothing.

## 2. Name the entity level of every metric

State the level of every requested number before computing it:

- **Rows / lines:** `len(df)` (BI `COUNT`). Never label line counts as order or customer counts when an ID repeats.
- **Distinct entities (orders, customers, products):** `df["Order ID"].nunique()` (BI `COUNTD`). Per-order metrics such as average order value require two-step aggregation (`df.groupby("Order ID")["Sales"].sum().mean()`), not `df["Sales"].mean()` (which is average per line).
- **Non-additive distinct counts:** distinct entities do not sum across groups when one entity appears in multiple groups (for example a customer ordering in two regions). Report both the per-group counts and the overall `nunique()`.
- **Ratios and margins:** compute `sum(numerator) / sum(denominator)` at the target group's level. Averaging row-level ratios weights a tiny row equally with a large one.
- **Time periods:** period totals are only comparable across complete periods; an absent period is unknown, not zero. Note week-start conventions when aggregating weekly (`resample("W")` vs locale-specific BI weeks).

## 3. Validate joins

Before merging two tables, state each side's grain and join key, and pass `validate=` (`"many_to_one"`, `"one_to_one"`, or `"one_to_many"` explicitly). Print `len()` before and after the merge and inspect unmatched keys. When joining a coarser table (such as returned orders) onto finer rows (order lines), count distinct coarse keys with `nunique()` rather than counting matched lines, or aggregate to the coarser grain first.

## 4. Models and charts

A model's row is its unit of prediction: every feature must exist at that grain and be known before the outcome occurs. A customer clustering table must be aggregated to one row per customer ID with explicit rules before fitting. Every chart mark must match the grain stated in its title and axis labels.

When two analyses or tools disagree, audit grain first; then use `tableau-reconcile` if reconciling against a Tableau export.
