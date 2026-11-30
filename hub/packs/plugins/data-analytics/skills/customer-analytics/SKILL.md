---
name: customer-analytics
description: "Cohort retention, top-customer share and RFM (cohort_table.py, pareto_rfm.py) for repeat and best customers, counting customers and orders, not lines. Not for k-means clusters; use modelling."
triggers:
  - cohort retention table
  - new vs returning customers
  - repeat customers
  - customer retention
  - top customers
  - best customers
  - customer revenue concentration
  - profit pareto 80 20
  - rfm customer segmentation
  - recency frequency monetary
  - cohort
  - pareto
  - rfm
  - champions
---

# Customer analytics: cohorts, Pareto and RFM

Count distinct customers, not transaction lines, divide Table Across, and never hide loss-making accounts. Section 1
applies to both workflows; section 2 builds cohort retention, section 3 Pareto concentration and RFM segments.

## 1. Confirm customer grain first

- **Columns:** profile the file with PanCode's built-in `data` tool first (`op="stats"` for types, exact null customer-ID counts via `where={"CustomerID": {"is_null": true}}` and `aggregates=["count"]`, distinct customers/orders checking `complete: true` and `distinctEstimated`, and earliest/latest dates passing `date_format` if ambiguous; never take counts from early-stopping `op="select"`) and name the customer ID (never a display name alone when names collide), order ID, date, sales and profit columns. Pass `--customer-col`, `--order-col`, `--date-col`, `--sales-col` and `--profit-col` when they differ from defaults.
- **Prepared copy when needed:** if rows lack a customer ID or sales/profit must be derived, write a prepared copy under `out/` (count dropped null-ID rows, compute revenue as quantity times unit price, state the cancellation rule) and report what changed. Never edit `data/`; write all outputs under `out/`.
- **Distinct counts and first purchase:** count active customers with `COUNTD(Customer ID)` (`nunique()`) and Frequency as distinct orders (`COUNTD(Order ID)`), never lines. First purchase is fixed per customer: Tableau `{FIXED [Customer ID] : MIN([Order Date])}` -> `df.groupby("Customer ID")["Order Date"].transform("min")`.

## 2. Cohort retention

```bash
uv run python <base_dir>/scripts/cohort_table.py data/orders.csv --freq year --plot out/cohort_retention.png
```

`--freq` is `year`, `quarter` or `month`. Verify all three invariants before interpreting:

1. **New + Returning == Active** in every period, and sum of New across periods equals total distinct customers.
2. **Table Across, never Table Down:** retention at `(cohort c, age k)` divides active customers in `(c, k)` by cohort size at `(c, 0)` (`COUNTD([Customer ID]) / LOOKUP(COUNTD([Customer ID]), FIRST())` Table Across). Age 0 must be `100.00%` for every cohort; columns summing to 100% indicate Table Down.
3. **Trace one real customer:** print their order dates, first-order date, cohort and age per order to prove the formula by hand.

Account for left censoring (earliest cohort includes pre-existing buyers; report its share of all customers) and flag
rising late-age retention (common in fixed-pool B2B catalogs or synthetic data; not zero churn). Close with cohort size,
period-1 retention % and one business caveat.

## 3. Pareto concentration and RFM segments

Recency is days from last order to `--as-of` (default: day after max date so latest buyer has Recency 1; print the date used).

```bash
uv run python <base_dir>/scripts/pareto_rfm.py data/orders.csv \
  --pareto-plot out/pareto_profit_sales.png --rfm-plot out/rfm_segments.png --out-csv out/customer_rfm.csv
```

Pareto assumes non-negative values. Sales rises monotonically from 0% to 100%; **profit does not** when loss-making
customers exist (cumulative profit overshoots 100% of net profit, peaks where profit turns negative, then falls back to
100%). Report side by side: (1) customers and % reaching **80%** of net profit, (2) **top 20%** customers' share of net
profit vs sales, (3) peak cumulative profit % and profitable account count at the peak, and (4) **loss-making customer**
count and combined loss.

RFM uses rank-based 1-5 quantiles (higher R = more recent, F = more distinct orders, M = higher sales). Show per
segment: customer count, median R/F/Sales, total Sales, **total Profit** and loss-making count. Flag any high-sales
segment carrying heavy losses (e.g. from discounting) and propose one retention or margin action grounded in the table.
