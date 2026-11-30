---
name: plotly-charts
description: "Builds and verifies interactive Plotly Express or Graph Objects charts on tabular data: prints the backing table first, matches chart type to question and grain, enforces sorted categories, units and zero baselines, saves interactive HTML under out/, and exports static PNG via kaleido only when Chrome is detected. Not for static matplotlib charts (use chart-check) or interactive web dashboards (use streamlit-app)."
triggers:
  - plotly chart
  - interactive chart
  - interactive plot
  - plotly express
  - plotly html
  - kaleido png
---

# Make and verify an interactive Plotly chart

An interactive chart is still a drawn table. Print and verify the backing numbers first, then build the Plotly figure. Never save a chart whose underlying table has not been printed and reconciled.

## 1. Establish question, grain, and backing table

1. State the analytical question in one sentence.
2. State the grain and measure: what one bar, point, or bin represents (category, month, order, customer) and which aggregation sets its value (`SUM`, distinct count, per-entity total).
3. Compute the table in pandas and print it (all rows up to 20; otherwise head, tail, and grand total).

## 2. Pick the chart type

| Question | Plotly chart | Rule |
|---|---|---|
| Compare categories | horizontal bar (`px.bar(..., orientation="h")`) | Sort by value unless categories have a natural order (time, tier, rank); value axis starts at zero |
| Change over time | line (`px.line`) | One point per complete period; flag any partial edge period |
| Distribution of a measure | histogram (`px.histogram`) | Aggregate to the question's grain first (order value is per order, not per line); fixed bin width |
| Two measures together | scatter (`px.scatter`) | Both measures at the same grain; report plotted point count |
| Share of a whole | sorted percentage bar | Avoid pie charts with more than three slices |

No dual axes, no 3D charts, and no stacked bars unless the question explicitly asks for parts of a whole. Bar axes must start at zero (`fig.update_xaxes(rangemode="tozero")` or `fig.update_yaxes(rangemode="tozero")`).

## 3. Build, save HTML, and handle static PNG export

Save interactive HTML files under `out/` so users can hover, zoom, and filter in any browser. Static PNG export via `kaleido` requires both the optional `kaleido` package (`uv sync --extra export`) and a local Chrome or Chromium installation: detect both before exporting, write the PNG when available, and otherwise state plainly why PNG export was skipped while keeping the HTML.

Use the bundled helper `<base_dir>/scripts/plotly_chart.py` directly on a CSV or on any figure saved with `fig.write_json(...)`:

```bash
# Check whether plotly, kaleido, and Chrome are available
uv run python <base_dir>/scripts/plotly_chart.py --check-env

# Build and verify a horizontal bar chart from a CSV (for example, a retail transactions table)
uv run python <base_dir>/scripts/plotly_chart.py data/transactions.csv \
  --chart bar --x Category --y Amount --agg sum \
  --title "Revenue by Category" --x-label "Revenue (currency)" \
  --out-html out/revenue_by_category.html --out-png out/revenue_by_category.png

# Export a custom Plotly figure saved from a script or notebook
uv run python <base_dir>/scripts/plotly_chart.py --fig-json out/custom_fig.json \
  --out-html out/custom_fig.html --out-png out/custom_fig.png
```

When writing custom Plotly code directly:

```python
import plotly.express as px

fig = px.bar(
    table.sort_values("Amount"),
    x="Amount",
    y="Category",
    orientation="h",
    title="Revenue by Category (all periods)",
    labels={"Amount": "Revenue (currency)", "Category": ""},
)
fig.update_xaxes(rangemode="tozero")
fig.update_layout(template="plotly_white", margin=dict(l=20, r=20, t=50, b=30))
fig.write_html("out/revenue_by_category.html", include_plotlyjs=True)
```

- Use `include_plotlyjs=True` for standalone offline HTML files; use `"cdn"` only when file size matters and viewers are online.
- Include explicit units in titles, axis labels, and hover templates (`hovertemplate`).
- Do not write custom chart JSON files to `PANCODE_BOARD_FACTS`: `pancode.board.fact/v1` only defines `dataset` and `experiment` kinds. When a static PNG is written under `out/`, PanCode records the figure automatically.

## 4. Check before interpreting

1. **Totals reconcile:** confirm plotted bar sums or histogram counts match the reference total from the backing table, and print both numbers side by side.
2. **Read two extremes aloud:** report the largest and smallest plotted values (or peak and trough periods) with exact figures from the table.
3. **Check common faults:** alphabetical sort instead of value sort, truncated bar axis above zero, partial final period plotted as complete, line-level histogram for an order-level question, or missing units in hover text.

Interpret with concrete numbers, a comparison, and at least one caveat. A chart shows what happened, not why.
