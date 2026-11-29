---
name: time-series-forecast
description: "Builds a completed monthly series from transaction CSVs, checks moving-average smoothing and seasonal decomposition, and evaluates Holt-Winters / ETS with 95% prediction intervals on a chronological holdout against a seasonal-naive baseline and a linear trend line. Not for generic Tableau export checks; use tableau-reconcile."
triggers:
  - time series forecast
  - monthly sales forecast
  - holt winters ets forecast
  - seasonal decomposition and moving average
  - ets
  - holdout
  - seasonal naive
---

# Time-series smoothing, decomposition, and ETS holdout forecast

Evaluate a seasonal statistical forecast against plain baselines on chronological holdout periods the model never saw, keeping model specification, holdout split, error metrics, and 95% prediction intervals transparent.

## 1. Confirm grain and calendar rules

State before running code:

- The date column, additive measure (counts, sales or profit can be summed across rows; percentages, unit prices and balances cannot), frequency (`MS` monthly), and holdout length (default 12 months).
- **Consecutive completed months:** an absent calendar month is unknown, never silently zero. If the earliest or latest date does not span a full month, confirm before passing `--exclude-incomplete-edges`; a CSV alone cannot prove month completeness.
- **Minimum training history:** keep at least 24 completed training months (two full seasonal cycles) before the holdout window.

Done when column names, units, date span, and holdout split are stated.

## 2. Run the bundled analysis script

From the project folder, run `scripts/ets_holdout.py` relative to this skill's `base_dir`:

```bash
uv run python <base_dir>/scripts/ets_holdout.py data/orders.csv \
  --date-col "Order Date" --value-col Sales --holdout 12 --horizon 12 \
  --plot out/ts_forecast.png --decomp-plot out/ts_decomposition.png
```

Write plots or JSON only under `out/` inside the working folder.

Done when the script exits 0 and prints the JSON summary with calendar checks, decomposition summary, holdout metrics, and forward forecast.

## 3. Interpret smoothing, decomposition, and trend

Summarize the output before discussing the forecast:

1. **Moving averages (3-month and 12-month):** show how smoothing separates multi-month direction from monthly noise.
2. **Seasonal decomposition:** name the repeating peak and trough calendar months and report seasonal strength.
3. **Linear trend vs seasonality:** report OLS slope (units per month), R^2, and p-value. Note when a slope is statistically significant (p < 0.05) yet R^2 is modest because seasonality drives most monthly variance.

Done when trend, repeating seasonal peaks, and linear-trend limits are tied to printed numbers.

## 4. Judge the ETS holdout honestly

Compare all three models on the **exact same holdout months** (never fit or choose seasonality on holdout data; `--seasonal auto` selects additive vs multiplicative by training AICc only):

- **Seasonal naive:** same calendar month one year earlier (from training data).
- **Linear trend:** straight line fit on training months only.
- **Holt-Winters / ETS:** exponential smoothing with trend, 12-month seasonality and 95% prediction intervals.

Report for each model: **MAE** in original units, **MAPE** (%), **bias** (mean signed error), and for ETS the **95% interval coverage** (holdout months landing inside the band) plus the month-by-month table. A model that loses to seasonal naive is a valid result; never tune on the holdout to make it win.

Done when the holdout comparison table, worst miss month, and 95% coverage are reported.

## 5. Business interpretation and limits

Present the forward forecast only alongside its 95% prediction interval and total range, never as a guaranteed point estimate. State explicitly:

1. The worst holdout miss month and any observable factor behind it.
2. External factors the historical series cannot see (pricing changes, promotions, supply disruptions, macro shifts) that could push outcomes outside the 95% interval.
3. Whether the error reduction over seasonal naive justifies changing an operational decision.
