---
name: pareto-rfm
description: "Computes Profit and Sales Pareto (80/20) concentration curves and Recency-Frequency-Monetary (RFM) customer segments from transaction CSVs, guarding distinct-order Frequency and negative-profit Pareto overshoot. Not for cohort retention tables; use cohort-retention."
triggers:
  - profit pareto 80 20
  - sales pareto customer concentration
  - rfm customer segmentation
  - recency frequency monetary
  - pareto
  - rfm
  - champions
---

# Profit Pareto and RFM customer segmentation

Measure how concentrated profit and sales are across customers, and segment customers by Recency, Frequency, and Monetary value without confusing transaction lines for orders or hiding loss-making accounts.

## 1. Confirm customer grain and reference date

State before running code:

- **One row per customer:** aggregate by customer ID (flag if display names are not one-to-one with customer IDs).
- **Frequency is distinct orders:** `COUNTD(Order ID)` (`nunique()`), never the count of order lines.
- **Reference date for Recency:** `DATEDIFF('day', MAX([Order Date]), as_of)`. Default `--as-of` is the day after the dataset's maximum order date so the latest buyer has Recency 1; print the exact date used.

Done when customer key, order key, units, and `--as-of` date are stated.

## 2. Run the bundled Pareto and RFM script

From the project folder, run `scripts/pareto_rfm.py` relative to this skill's `base_dir` (pass `--customer-col`, `--date-col`, `--order-col`, `--sales-col`, `--profit-col` when column names differ from the defaults):

```bash
uv run python <base_dir>/scripts/pareto_rfm.py data/orders.csv \
  --pareto-plot out/pareto_profit_sales.png --rfm-plot out/rfm_segments.png \
  --out-csv out/customer_rfm.csv
```

Write plots, CSVs, or JSON only under `out/` inside the working folder.

Done when the script exits 0 and prints the Profit Pareto, Sales Pareto, and RFM segment summaries.

## 3. Read the Profit Pareto curve without falling for the 100% trap

Pareto assumes non-negative values. Sales obeys that rule (monotonic curve from 0% to 100%). **Profit does not** when loss-making customers exist:

- Cumulative profit rises **above 100%** of net total profit across profitable accounts, peaks where profit turns negative, and falls back to 100% across loss-making accounts.
- Report all four figures side by side:
  1. How many customers (and % of all customers) reach **80%** of net total profit.
  2. What share of net profit the **top 20%** of customers bring (contrasted with the top 20% share of Sales).
  3. Peak cumulative profit % and how many profitable accounts reach it.
  4. Count of **loss-making customers** and their combined total loss.

Done when both Profit and Sales Pareto figures and the loss-making customer count are reported.

## 4. Interpret RFM segments in plain business words

- Explain the rank-based 1-5 quantile scores (higher R means fewer days since last order; higher F means more distinct orders; higher M means higher total sales).
- Show each segment's customer count, median Recency/Frequency/Sales, total Sales, **total Profit**, and count of loss-making customers inside the segment.
- Highlight any high-sales segment that still carries heavy losses (for example driven by discounting), and propose one concrete retention or margin action grounded in the table.
