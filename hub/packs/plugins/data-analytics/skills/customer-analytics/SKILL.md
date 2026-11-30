---
name: customer-analytics
description: "Customer analytics on transaction CSVs: acquisition cohort retention with New vs Returning counts, Profit and Sales Pareto (80/20) concentration, and RFM segments, guarding distinct-customer and distinct-order grain, Table-Across denominators, left censoring and the negative-profit Pareto overshoot. Not for k-means clusters; use modelling."
triggers:
  - cohort retention table
  - new vs returning customers
  - customer retention by cohort
  - cohort
  - profit pareto 80 20
  - sales pareto customer concentration
  - customer revenue concentration
  - rfm customer segmentation
  - recency frequency monetary
  - pareto
  - rfm
  - champions
---

# Customer analytics: cohorts, Pareto and RFM

Count customers, not transaction lines, divide in the right direction, and never hide loss-making accounts. Section 1
applies to everything; section 2 builds cohort retention, section 3 Pareto concentration and RFM segments.

## 1. Confirm customer grain first

State before running code:

- **Columns:** inspect the file with PanCode's built-in `data` tool first (`op="inspect"`: rows, types, nulls) and name
  the customer ID (never a display name alone when names can collide), order ID, date, sales and profit columns. Pass
  `--customer-col`, `--order-col`, `--date-col`, `--sales-col` and `--profit-col` when they differ from the defaults.
- **Prepared copy when needed:** if rows lack a customer ID or the table has no sales or profit column, write a prepared
  copy under `out/` (rows without an ID dropped and counted, revenue as quantity times unit price, cancellations kept
  or removed by an explicit rule) and say exactly what changed. Never edit `data/`.
- **Distinct counts:** an active customer counts once per period (`COUNTD(Customer ID)`, `nunique()`), and Frequency is
  distinct orders (`COUNTD(Order ID)`), never the number of lines.
- **First purchase is fixed per customer:** Tableau `{FIXED [Customer ID] : MIN([Order Date])}` is
  `df.groupby("Customer ID")["Order Date"].transform("min")`.

Write plots, CSVs and JSON only under `out/`.

## 2. Cohort retention

```bash
uv run python <base_dir>/scripts/cohort_table.py data/orders.csv --freq year --plot out/cohort_retention.png
```

`--freq` is `year`, `quarter` or `month`. The script prints the New vs Returning table, the cohort count matrix, the
retention % matrix and its invariant checks. Verify all three before interpreting:

1. **New + Returning == Active** in every period, and the sum of New over all periods equals the total distinct customers.
2. **Table Across, never Table Down:** retention at (cohort c, age k) divides active customers in (c, k) by the cohort
   size at (c, 0), Tableau's `COUNTD([Customer ID]) / LOOKUP(COUNTD([Customer ID]), FIRST())` computed Table (Across).
   Age 0 must be `100.00%` for every cohort; columns summing to 100% mean you computed Table Down.
3. **Trace one real customer:** print their order dates, first-order date, cohort and age per order to prove the
   formula by hand.

Interpret with left censoring in mind: the earliest cohort includes customers whose true first purchase predates the
file, so it is inflated; report its share of all customers. If retention climbs at a later age instead of decaying,
flag it (common in fixed-pool B2B catalogs or synthetic data) and do not read it as zero churn. Close with the cohort
size, period-1 retention % and at least one business caveat.

## 3. Pareto concentration and RFM segments

Recency is days from a customer's last order to `--as-of`, by default the day after the dataset's maximum date so the
latest buyer has Recency 1; print the date used.

```bash
uv run python <base_dir>/scripts/pareto_rfm.py data/orders.csv \
  --pareto-plot out/pareto_profit_sales.png --rfm-plot out/rfm_segments.png --out-csv out/customer_rfm.csv
```

Pareto assumes non-negative values. Sales rises monotonically from 0% to 100%; **profit does not** when loss-making
customers exist: cumulative profit climbs above 100% of net profit across profitable accounts, peaks where profit turns
negative, and falls back to 100% across loss-makers. Report side by side:

1. How many customers (and % of all) reach **80%** of net profit.
2. The share of net profit from the **top 20%** of customers, against their share of sales.
3. The peak cumulative profit % and how many profitable accounts reach it.
4. The count of **loss-making customers** and their combined loss.

RFM scores are rank-based 1-5 quantiles: higher R means fewer days since the last order, higher F more distinct orders,
higher M more total sales. Show each segment's customer count, median Recency, Frequency and Sales, total Sales,
**total Profit** and loss-making customers inside it. Flag any high-sales segment that still carries heavy losses (for
example from discounting) and propose one concrete retention or margin action grounded in the table.
