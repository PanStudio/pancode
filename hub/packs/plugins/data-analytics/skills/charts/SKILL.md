---
name: charts
description: "Makes and verifies bar, line, histogram and scatter charts from a CSV: interactive Plotly HTML through the bundled helper script (PNG via Kaleido only when Chrome is found) or static matplotlib PNGs. Prints the backing table first, matches chart type to question and grain, sorts categories, labels units, starts bars at zero, saves under out/ and reconciles totals and extremes. Not for Streamlit dashboards; use streamlit-app."
triggers:
  - chart
  - plot
  - histogram
  - bar chart
  - line chart
  - matplotlib
  - plotly
  - plotly express
  - kaleido png
  - visualize
---

# Make and verify a chart

A chart is a drawn table, static (matplotlib PNG) or interactive (Plotly HTML). Print and verify the table first, then
draw it. Never save a chart whose underlying numbers have not been printed and reconciled. Charts inside a dashboard
belong to `streamlit-app`.

## 1. Question, grain and backing table

1. State the analytical question the chart answers in one sentence.
2. State the grain and measure: what one bar, point or bin represents (category, month, order, customer) and which
   aggregation sets its value (`SUM`, distinct count, per-entity total in a bin).
3. Build the table in pandas and print it (all rows up to about 20; otherwise head, tail and total). For a first look
   at a raw file's columns, range or nulls, use PanCode's built-in `data` tool (`op="inspect"`, `op="stats"`).

## 2. Pick the chart

| Question | matplotlib / Plotly | Rule |
|---|---|---|
| Compare categories | `barh` / `px.bar(..., orientation="h")` | Sort by value unless naturally ordered (time, tier, rank) |
| Change over time | `plot` / `px.line` | One point per complete period; flag any partial edge period |
| Distribution of a measure | `hist` / `px.histogram` | Aggregate to the question's grain first (order value is per order, not per line); fixed, left-closed bins |
| Two measures together | `scatter` / `px.scatter` | Both at the same grain; report how many points are plotted |
| Share of a whole | sorted bar of percentages | Avoid pie charts with more than three slices |

No dual axes, no 3D and no stacked bars unless the question asks for parts of a whole. Bar axes start at zero. Titles,
axis labels and Plotly hover text carry explicit units (currency, orders, %, count). Use the libraries pinned in the
project; install nothing without approval.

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

Save PNGs under `out/` with short descriptive names. In scripts run via `uv run python`, set the `Agg` backend before
importing `pyplot` and never call `plt.show()`.

## 4. Interactive HTML with Plotly: the bundled helper first

For any single bar, line, histogram or scatter chart drawn from a CSV, run the bundled helper before writing any
Plotly code. It prints the backing table, the reconciliation and the extremes, sorts categories, starts bars at zero,
writes standalone HTML under `out/`, and writes a PNG only when Kaleido (`uv sync --extra export`) and a local Chrome
or Chromium are both found, otherwise saying why it kept only the HTML:

```bash
uv run python <base_dir>/scripts/plotly_chart.py --check-env   # plotly, kaleido and Chrome availability
uv run python <base_dir>/scripts/plotly_chart.py data/transactions.csv \
  --chart bar --x Category --y Amount --agg sum \
  --title "Revenue by Category" --x-label "Revenue (currency)" \
  --out-html out/revenue_by_category.html --out-png out/revenue_by_category.png
```

`--chart` is `bar`, `line`, `hist` or `scatter`; `--y-product Quantity UnitPrice` builds the measure,
`--group-by "Order ID"` aggregates to one row per entity before a histogram or scatter, `--time-freq MS` resamples a
line, and `--keep-order` keeps a natural order. Write Plotly code yourself only when the helper cannot express the
chart (a table computed in a notebook, several traces, facets, annotations), under the same rules, then export it
through the helper so the PNG rule holds:

```python
fig = px.bar(table.sort_values("Amount"), x="Amount", y="Category", orientation="h",
             title="Revenue by Category (all periods)", labels={"Amount": "Revenue (currency)", "Category": ""})
fig.update_xaxes(rangemode="tozero")
fig.write_json("out/custom_fig.json")  # then: plotly_chart.py --fig-json out/custom_fig.json --out-html ... --out-png ...
```

HTML embeds plotly.js by default for offline viewing (`--include-plotlyjs cdn` only when viewers are online and size
matters). Never write chart JSON to `PANCODE_BOARD_FACTS`: `pancode.board.fact/v1` defines only `dataset` and
`experiment`; PanCode records a PNG written under `out/` by itself.

## 5. Check before interpreting

1. **Totals reconcile:** bar sums or histogram counts match the reference total; print both side by side.
2. **External BI agreement (when matching a Tableau or spreadsheet view):** state the dimension, measure, aggregation,
   filter, sort and bin size, and verify the marks against it.
3. **Read two extremes aloud:** the largest and smallest bar (or peak bin, highest and lowest period) with exact values
   from the printed table.
4. **Common faults:** alphabetical instead of value sort; ordinal categories sorted by size; a partial final period
   drawn as complete; a line-level histogram for an order-level question; percentages not summing to 100%; a bar axis
   above zero; missing units in hover text.

Interpret with concrete numbers, a comparison and at least one caveat. A chart shows what happened, not why.
