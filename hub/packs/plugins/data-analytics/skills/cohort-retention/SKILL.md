---
name: cohort-retention
description: "Builds New vs Returning customer counts and acquisition cohort retention tables from transaction CSVs, enforcing distinct-customer grain, Table-Across denominators, and left-censoring checks. Not for customer value concentration or RFM segments; use pareto-rfm."
triggers:
  - cohort retention table
  - new vs returning customers
  - customer retention by cohort
  - cohort
---

# Acquisition cohorts and customer retention

Track how many buyers return in periods after their first purchase, without counting transaction lines as customers or dividing in the wrong direction.

## 1. Confirm grain and period

State before running code:

- The customer identifier (for example `Customer ID`, never a display name alone when names can collide), date column (`Order Date`), and period granularity (`year`, `quarter` or `month`).
- **One customer counts once per period:** every active count is `COUNTD(Customer ID)` (`nunique()`), never row count or order count.
- **First purchase is fixed per customer:** equivalent to Tableau `{FIXED [Customer ID] : MIN([Order Date])}` -> `df.groupby("Customer ID")["Order Date"].transform("min")`.

Done when identifier column, date column, and cohort period are stated.

## 2. Run the bundled cohort script

From the project folder, run `scripts/cohort_table.py` relative to this skill's `base_dir` (pass `--date-col`, `--customer-col`, `--order-col` when column names differ from the defaults):

```bash
uv run python <base_dir>/scripts/cohort_table.py data/orders.csv \
  --freq year --plot out/cohort_retention.png
```

Write plots or JSON only under `out/` inside the working folder.

Done when the script exits 0 and prints the New vs Returning table, cohort count matrix, retention % matrix, and invariant checks.

## 3. Verify the three mandatory checks

Check every invariant before interpreting the numbers:

1. **New + Returning == Active** in every period, and **sum of New across all periods == total distinct customers** in the dataset.
2. **Table Across denominator (never Table Down):** retention at `(cohort c, age k)` divides active customers in `(c, k)` by cohort size at `(c, 0)` (Tableau's `COUNTD([Customer ID]) / LOOKUP(COUNTD([Customer ID]), FIRST())` with `Compute Using: Table (Across)`). Column `age = 0` must equal `100.00%` for every cohort. If column percentages sum to 100% vertically, you computed Table Down by mistake.
3. **Trace one real customer:** pick one customer ID, print their order dates, first-order date, cohort period, and age per order to prove the formula matches by hand.

Done when all three checks pass and one customer trace is shown.

## 4. Interpret with left-censoring discipline

- **Left censoring:** the earliest dataset period includes pre-existing customers whose true first purchase occurred before the file began. Its cohort size is artificially large compared to later periods; always report its share of total customers.
- **Rising retention warning:** if retention climbs at a later age instead of decaying, flag it explicitly (common in fixed-pool B2B catalogs or synthetic datasets) and do not treat it as zero churn.
- Keep the final takeaway to concrete numbers: cohort size, period-1 retention %, and at least one business caveat.
