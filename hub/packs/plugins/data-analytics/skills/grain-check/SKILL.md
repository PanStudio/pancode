---
name: grain-check
description: "Check messy rows and double counts before totals (grain_report.py): row meaning, cancellations, negative quantities, missing IDs, duplicates. Not for Tableau exports; use tableau."
metadata:
  pancode-triggers: "what does one row represent; check the grain; grain; count orders not lines; double counting; join duplicated rows; cancellations or returns; cancelled orders; negative quantities; missing customer id; repeated lines; messy rows; orders on multiple lines"
---

# Establish what one row represents

Use before counting, summing, averaging, joining, plotting or modeling any table, especially when orders span multiple rows or transactions contain cancellations, negative quantities, missing IDs, zero or negative prices, or duplicates.

## 1. Use `data` via `gateway` first, then measure grain

Call PanCode's read-only `data` capability through `gateway(op="call", capability="data", args={op: "inspect"|"stats"|"select", path: "<file>", ...})` without Python on CSV, TSV, xlsx (sheet as `table`) and Parquet. `args={op: "stats", path: "<file>"}` profiles every column; `args={op: "stats", path: "<file>", where: {...}, aggregates: ["count"]}` counts each messy class (`{"InvoiceNo": {"starts_with": "C"}}`, `{"Quantity": {"lt": 0}}`, `{"UnitPrice": {"lte": 0}}`, `{"CustomerID": {"is_null": true}}`; `is_null` matches empty cells only, and NA markers show as the column's `sentinels`). `args={op: "stats", path: "<file>", aggregates: ["count", "count_distinct:Order ID"]}` gives lines versus orders, and adding `group_by: ["Order ID"]` lists the orders with the most lines first. A figure is exact only with `complete: true`; `args={op: "select", path: "<file>", where: {...}}` shows sample rows, never counts.

When you need exact duplicate rows, fixed-within-key level mapping, join fan-out (`--rows-were`), or a Data board fact in `PANCODE_BOARD_FACTS`, run the bundled report relative to `<base_dir>`:

```bash
uv run python <base_dir>/scripts/grain_report.py data/transactions.csv
uv run python <base_dir>/scripts/grain_report.py data/orders.xlsx --sheet orders
uv run python <base_dir>/scripts/grain_report.py out/joined.csv --key "Order ID" --rows-were 1000
```

Columns fixed within an identifier belong to that coarser entity and must not be summed across finer rows.

## 2. Decide, state, count on messy transactions

Transactional tables often mix sales with cancellations, adjustments and incomplete rows. Whenever inspection or `grain_report.py` flags any of these five classes, apply **decide, state, count** before quoting a total:

| Messy class | What to check | Decision to make |
|---|---|---|
| **Cancellations or returns** | Prefixed invoice numbers (such as `C...`), return flags or credit memos | Report gross sales (excluding cancellations/returns) or net sales (keeping them), and check if cancellations pair with earlier sales |
| **Negative quantities** | Whether every negative quantity has a cancellation flag or unflagged negatives (stock write-offs) also exist | Keep in net totals, exclude, or split into an adjustments bucket; never drop silently |
| **Missing customer keys** | Guest checkouts, unlinked POS rows or adjustments with null customer IDs | Keep valid sales in store-wide totals; exclude null keys only from customer-level metrics (distinct customers, cohorts, RFM) |
| **Zero or negative prices** | Free samples, promos or accounting adjustments (such as bad-debt entries) | Inspect descriptions; exclude accounting adjustments from product revenue unless computing accounting net |
| **Duplicate lines** | Exact copies of all columns vs legitimate repeat scans on one invoice | Confirm export repeats before calling `drop_duplicates()` |

1. **Decide** whether each flagged class stays in, is excluded, or moves to its own line item for the question.
2. **State** the active scope on every total (never print a bare "Total revenue"; write e.g. "Gross sales revenue: positive-quantity, positive-price lines, including guest checkouts").
3. **Count** every step in a reconciliation table: raw rows and total, each rule's excluded row count and value impact, and final rows and total.

## 3. Name the entity level of every metric

- **Rows / lines:** `len(df)` (BI `COUNT`). Never label line counts as order or customer counts when an ID repeats.
- **Distinct entities (orders, customers, products):** `df["Order ID"].nunique()` (BI `COUNTD`). Per-order averages need two steps (`df.groupby("Order ID")["Sales"].sum().mean()`), not `df["Sales"].mean()`.
- **Non-additive distinct counts:** distinct entities do not sum across groups when one entity appears in multiple groups; report per-group counts alongside overall `nunique()`.
- **Ratios and margins:** compute `sum(numerator) / sum(denominator)` at the group level, never the mean of row ratios.
- **Time periods:** compare only complete periods; an absent period is unknown, not zero. Note week-start rules (`resample("W")` vs BI locale weeks).

## 4. Validate joins, models and charts

- **Joins:** state both sides' grain and key, pass `validate=` (`"many_to_one"`, `"one_to_one"`, `"one_to_many"`), print `len()` before and after, and inspect unmatched keys. Count matched coarse keys with `nunique()` or aggregate before joining.
- **Models and charts:** a model's row is its unit of prediction (every feature exists at that grain before the outcome); customer clustering aggregates to one row per customer ID first; every chart mark matches the grain in its title and labels.

When two tools disagree, audit grain and messy-row scope first; use `tableau` to match a Tableau export.
