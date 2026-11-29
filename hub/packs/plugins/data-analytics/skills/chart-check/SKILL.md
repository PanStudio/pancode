---
name: chart-check
description: "Make and verify a matplotlib chart on tabular data: print the table behind the chart first, pick the chart type that fits the question and grain, label axes with units, save under out/, and check totals, extremes and any external BI view before interpreting. Not for computing descriptive tables; use pandas-descriptive."
triggers:
  - chart
  - plot
  - histogram
  - bar chart
  - line chart
  - matplotlib
---

# Make and verify a chart

A chart is a drawn table. Print and verify the table first, then draw it. Never draw a chart whose underlying numbers have not been printed.

## Before drawing

1. State the analytical question the chart answers in one sentence.
2. State the grain and measure: what one bar, point or bin represents (category, month, order, customer) and which aggregation sets its height (`SUM`, distinct count, per-entity total in a bin).
3. Build the table in pandas and print it (all rows up to about 20; otherwise head, tail and total).

## Pick the chart

| Question | Chart | Rule |
|---|---|---|
| Compare categories | horizontal bar | Sort by value unless categories have a natural order (time, shipping tier, rank) |
| Change over time | line | One point per complete period; flag any partial edge period |
| Distribution of a measure | histogram | Aggregate to the question's grain first (order value is per order, not per line); fixed bin width, left-closed |
| Two measures together | scatter | Both at the same grain; report how many points are plotted |
| Share of a whole | sorted bar of percentages | Avoid pie charts with more than three slices |

No dual axes, no 3D charts, and no stacked bars unless the question explicitly asks for parts of a whole. Bar axes start at zero.

## Draw and save

```python
import matplotlib
matplotlib.use("Agg")  # in scripts; omit in notebooks if inline display is wanted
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

- Use clear titles and axis labels with explicit units (currency, orders, %, count).
- Save PNG files under `out/` with short descriptive filenames. In scripts run via `uv run python`, set `matplotlib.use("Agg")` before importing `pyplot` and do not call `plt.show()`.
- Use `matplotlib` from the project environment; do not install extra plotting libraries without approval.

## Check before interpreting

1. **Totals reconcile.** Confirm bar sums or histogram bin counts add up to the expected total, and print the sum beside the reference total.
2. **External BI agreement (when applicable).** If matching a Tableau or spreadsheet view, state the dimension, measure, aggregation, filter, sort and bin size and verify marks against it.
3. **Read two extremes aloud.** Name the largest and smallest bar (or peak bin, or highest and lowest period) with exact values from the printed table so the chart can be cross-checked visually.
4. **Inspect for common faults:** alphabetical sort instead of value sort; ordinal categories sorted by size; a line chart plotting a partial final period; a histogram at line grain when the question is per order; percentages not summing to 100%; a bar chart axis not starting at zero.

Interpret with concrete numbers, a comparison and at least one caveat. A chart shows what happened, not why; do not invent causes the data cannot support.
