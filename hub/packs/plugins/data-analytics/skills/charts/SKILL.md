---
name: charts
description: "Make and check bar, line, histogram or scatter charts (plotly_chart.py, matplotlib): backing table printed, sorted, labelled, bars from zero. Not for dashboards; use streamlit-app."
triggers:
  - bar chart
  - line chart
  - pie chart
  - scatter plot
  - histogram
  - make a chart
  - draw a graph
  - interactive chart
  - chart of sales
  - visualize the data
  - plotly
  - matplotlib
  - kaleido png
---

# Make and verify a chart

A chart is a drawn table, static (matplotlib PNG) or interactive (Plotly HTML). Print and reconcile the backing table
before saving any chart. Dashboard charts belong to `streamlit-app`.

## 1. Question, grain and backing table

1. State the analytical question in one sentence, plus the grain (what one bar, point or bin represents) and measure (`SUM`, distinct count, per-entity total).
2. Profile raw columns with PanCode's built-in `data` tool first (`op="stats"` for types, nulls and earliest/latest dates to catch partial periods; `where`, `group_by` — nulls sort last — and `aggregates` such as `sum:Quantity*UnitPrice` with `complete: true` as an exact check on the chart's backing table, passing `date_format` if dates are ambiguous and never taking counts from early-stopping `op="select"`). Build and print the backing table in pandas (all rows up to ~20; otherwise head, tail and total) before plotting.

## 2. Pick the chart

| Question | matplotlib / Plotly | Rule |
|---|---|---|
| Compare categories | `barh` / `px.bar(..., orientation="h")` | Sort by value unless naturally ordered (time, tier, rank) |
| Change over time | `plot` / `px.line` | One point per complete period; flag any partial edge period |
| Distribution of a measure | `hist` / `px.histogram` | Aggregate to the question's grain first (order value is per order, not per line); fixed, left-closed bins |
| Two measures together | `scatter` / `px.scatter` | Both at the same grain; report how many points are plotted |
| Share of a whole | sorted bar of percentages | Avoid pie charts with more than three slices |

No dual axes, no 3D and no stacked bars unless showing parts of a whole. Bar axes start at zero. Titles, axis labels
and Plotly hover text carry explicit units (currency, orders, %, count). Group items by stable ID/code (attaching the
most frequent description only as a label), state any excluded dominant outlier's share in the title/prose, and check
active days before calling a partial final period a drop. Use pinned libraries; install nothing without approval.

## 3. Static PNG with matplotlib

```python
import matplotlib
matplotlib.use("Agg")  # in scripts; omit in notebooks for inline display
import matplotlib.pyplot as plt

fig, ax = plt.subplots(figsize=(8, 4.5))
table.plot.barh(ax=ax)
ax.set_title("Sales by Sub-Category (all years)")
ax.set_xlabel("Sales (currency)")
ax.set_ylabel("")
fig.tight_layout()
OUT.mkdir(parents=True, exist_ok=True)
fig.savefig(OUT / "sales-by-subcategory.png", dpi=150)
```

Save PNGs under `out/` with short names; in `uv run python` scripts set `Agg` before importing `pyplot` and never call `plt.show()`.

## 4. Interactive HTML with Plotly: the bundled helper first

Standalone interactive HTML (`include_plotlyjs=True`, the default) is the primary Plotly output and needs neither
Kaleido nor Chrome; do not ask to install them unless static PNG export was requested. For any single CSV bar, line,
histogram or scatter chart, run the bundled helper before writing Plotly code. It prints the backing table,
reconciliation and extremes (plus `date_range` for `--time-freq` line charts), enforces section 2 rules, writes HTML
under `out/`, and writes a PNG only when Kaleido (`uv sync --extra export`) and Chrome/Chromium are both found:

```bash
uv run python <base_dir>/scripts/plotly_chart.py --check-env   # plotly, kaleido and Chrome availability
uv run python <base_dir>/scripts/plotly_chart.py data/transactions.csv \
  --chart bar --x Category --y Amount --agg sum \
  --title "Revenue by Category" --x-label "Revenue (currency)" \
  --out-html out/revenue_by_category.html
```

Flags: `--chart bar|line|hist|scatter`, `--y-product Quantity UnitPrice`, `--group-by "Order ID"` (per-entity grain
before hist/scatter), `--time-freq MS` (line resample), `--top N`, `--keep-order` (natural order), `--out-png`,
`--include-plotlyjs cdn` (only online when file size matters). A histogram plots `--x`, or a measure without `--x`:
`--chart hist --y-product Quantity UnitPrice --group-by InvoiceNo` gives one value per order. Quote the report's
`reconciliation`: `source_total`, `plotted_total` and `difference`; with `--top` also `table_total` and
`top.plotted_share_pct`; for hist and scatter `bad_source_rows` and `rows_without_group_key`. Write Plotly code
directly when the helper cannot express the chart (computed notebook table, multi-series `color=...` with legend
toggle, facets, or partial-period annotations); save standalone HTML directly (`fig.write_html(OUT / "name.html",
include_plotlyjs=True)`), or pass `--fig-json` to the helper when exporting a PNG too:

```python
fig = px.line(monthly, x="Month", y="Revenue", color="Country", markers=True,
              title="Monthly net revenue (GBP)", labels={"Revenue": "Net revenue (GBP)"})
fig.add_annotation(x="2011-12", y=dec_val, text="partial month (1-9 Dec)", showarrow=True, ay=-40)
fig.update_yaxes(rangemode="tozero")
fig.write_html(OUT / "monthly_revenue.html", include_plotlyjs=True)
```

Never write chart JSON to `PANCODE_BOARD_FACTS` (`pancode.board.fact/v1` defines only `dataset` and `experiment`; PanCode records PNGs written under `out/` automatically).

## 5. Check before interpreting

1. **Totals reconcile:** bar sums or histogram counts match the reference total printed side by side.
2. **External BI agreement (when matching Tableau/spreadsheet):** state dimension, measure, aggregation, filter, sort and bin size, and verify marks against it.
3. **Read two extremes aloud:** largest and smallest bar (or peak bin, highest and lowest period) with exact printed values.
4. **Common faults:** alphabetical vs value sort, ordinal categories sorted by size, partial final period drawn as complete, line-level histogram for an order-level question, percentages not summing to 100%, non-zero bar baseline, missing hover units.

Interpret with concrete numbers, a comparison and at least one caveat. A chart shows what happened, not why.
