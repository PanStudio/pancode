---
name: tableau-calcs
description: "Translates Tableau FIXED/INCLUDE/EXCLUDE LOD expressions, Running Totals, Percent of Total, Moving Average, YoY Growth, LOOKUP/FIRST, and Table Across vs Table Down calculations into exact pandas code and reconciles the result. Not for raw export grain audits without table calculations; use tableau-reconcile."
triggers:
  - translate tableau calculation to pandas
  - fixed lod in pandas
  - lod
  - table calculation
  - running total and percent of total in pandas
  - table across
  - table down
  - compute using
  - quick table calculation
---

# Translate Tableau LOD and table calculations to pandas

Every Tableau calculation executes at a specific stage of Tableau's order of operations. Match both the **grain** and the **Compute Using direction**, then reconcile against Tableau's numbers.

## 1. Classify the Tableau expression

Identify which layer the formula belongs to before writing pandas:

| Tableau feature | Pandas equivalent | Hidden trap |
| --- | --- | --- |
| `{FIXED [D]: AGG([M])}` | `df.groupby("D")["M"].transform("agg")` | Ignores ordinary Tableau dimension filters (respects Context filters only); apply Context filters before `transform`, regular filters after. |
| `{INCLUDE [D]: AGG([M])}` | Group by view dims + `D`, then re-aggregate to view dims | Inner aggregation happens at finer grain before outer mean/sum. |
| `{EXCLUDE [D]: AGG([M])}` | Group by view dims minus `D`, broadcast back via `merge`/`transform` | Used to compare a slice against its parent subtotal. |
| `RUNNING_SUM(SUM([M]))` | Explicit `sort_values(...)` then `.cumsum()` | Pandas has no implicit Tableau pill sort; always sort first. |
| `% of Total` | `s / s.sum()` (1D) or `pivot.div(pivot.sum(axis=1), axis=0)` (Across) vs `axis=0`/`axis=1` (Down) | Flipping `axis=1` and `axis=0` swaps Table Across and Table Down. |
| `LOOKUP(agg, FIRST())` | `pivot.div(pivot.iloc[:, 0], axis=0)` (Across) or `pivot.div(pivot.iloc[0, :], axis=1)` (Down) | Cohort retention uses Table Across; Table Down gives cohort share of column. |
| `WINDOW_AVG(SUM([M]), -k, 0)` | `.rolling(window=k+1, min_periods=1).mean()` | Tableau includes partial edge windows unless "Null if not enough values" is checked. |
| `YoY Growth` | Complete monthly index then `.pct_change(12)` (or Year x Month pivot `.pct_change(axis=1)`) | Missing calendar months silently shift `pct_change(12)` to the wrong month. |
| `INDEX() / SIZE()` | `np.arange(1, len(s) + 1) / len(s)` after matching Tableau's sort | Tie-breaking order changes rank when two keys share the exact same metric. |

When you need copy-ready multi-line pandas recipes for any row above, read `references/patterns.md` under this skill's `base_dir`.

Done when the Tableau formula is classified and its filter order and sort key are stated.

## 2. Diagnose Table Across vs Table Down mismatches

When a Tableau percentage, running total, or cohort ratio disagrees with pandas, run `scripts/check_direction.py` relative to `base_dir` to print `table_across`, `table_down`, and `table_entire` side by side:

```bash
uv run python <base_dir>/scripts/check_direction.py data/orders.csv \
  --rows Category --cols Region --value Sales --agg sum --calc pct_of_total
```

Supported `--agg`: `sum`, `countd`, `mean`, `count`. Supported `--calc`: `pct_of_total`, `running_sum`, `lookup_first`. Match Tableau's displayed values against the three matrices to pinpoint which `Compute Using` direction Tableau selected.

Done when the matching direction is identified or all three matrices are compared against the Tableau output.

## 3. Reconcile the pandas result against Tableau

Verify the translated pandas table before answering the business question:

1. Check grain first: distinct orders (`nunique()`) vs order lines (`size`/`count`), and ratio of sums (`SUM(Profit)/SUM(Sales)`) vs mean of line ratios.
2. Join the pandas summary and Tableau reference/export with an **outer**, one-to-one merge on the exact display keys; report any unmatched keys before comparing numbers.
3. Compare integer counts exactly (`tol = 0`); compare currency and percentages with explicit rounding tolerance (typically `0.01` currency units or `0.01` percentage points).
4. Never edit the source CSV or reference values to force a match; explain whether a gap comes from Context filter order, sort order, `min_periods`, or `Compute Using` direction.

Done when every key matches within the declared tolerance or the exact structural cause of the discrepancy is proven on one key.
