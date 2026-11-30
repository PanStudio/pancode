---
name: modelling
description: "Forecasts, predicts and clusters tabular data honestly: monthly sales forecasts with ETS on a chronological holdout against seasonal naive with 95% intervals, regression and classification pipelines against Dummy and rule baselines with leakage audits and Experiment board records, and k-means customer clusters checked by silhouette and seed stability. Not for rule-based RFM, Pareto or cohort tables; use customer-analytics."
triggers:
  - predict profit
  - regression model
  - classification model
  - loss-making lines
  - train test split
  - beat the baseline
  - confusion matrix
  - data leakage
  - accuracy
  - recall
  - precision
  - customer segmentation
  - cluster customers
  - segment customers into groups
  - clustering
  - kmeans
  - k-means
  - elbow method
  - silhouette score
  - time series forecast
  - monthly sales forecast
  - holt winters ets forecast
  - seasonal decomposition and moving average
  - ets
  - holdout
  - seasonal naive
---

# Modelling: prediction, clustering and forecasting

Every model must beat a simple baseline on unseen data without leaking target or future information. Section 1 covers
supervised prediction, section 2 customer clustering and section 3 time-series forecasts.

## Rules for every model

- Profile inputs with PanCode's built-in `data` tool first (`op="inspect"` for rows, types, nulls; `op="stats"` for column ranges); use pandas, scikit-learn and statsmodels for modelling.
- Quote only printed outputs from code executed in this session. Treat suspiciously high scores (near-zero MAE, R^2 near 1, near-100% accuracy) as leakage until every feature is cleared.
- Fix `random_state` on every split and estimator, and re-run notebooks top to bottom (`uv run jupyter nbconvert --to notebook --execute <notebook.ipynb> --output-dir out`) before quoting final numbers.
- Describe coefficients, clusters and trends as associations, never causes. Identify customers by ID, never by name.

## 1. Supervised prediction

1. **Decision, target, features.** State the decision and **when** it is made (before order, at checkout, after fulfilment). Continuous target -> regression; binary/categorical -> classification. Exclude IDs/names, target-derived fields (margins, ratios, flags) and post-outcome columns (return status, ship date for pre-shipment decisions); flag columns tied to prior decisions (price after discount) rather than including them silently.
2. **Split first, fit inside a Pipeline.** Split before any encoding, imputation or scaling (`train_test_split(..., test_size=0.2, random_state=42)`, `stratify=y` for classification, chronological split for future periods); report train/test rows and class balance. Fit `Pipeline` + `ColumnTransformer` (`OneHotEncoder(handle_unknown="ignore")`, `SimpleImputer`, `StandardScaler`) on training data only; never tune repeatedly on test.
3. **Baselines before the model.** Regression: `DummyRegressor(strategy="mean")` (`"median"` when skewed) with test MAE (and RMSE if relevant). Classification: `DummyClassifier(strategy="most_frequent")` plus a one-line domain rule (for example `Discount > 0.2`) with accuracy, precision and recall for the positive class. Show baselines and model side by side with `train` and `test` labelled; the model adds value only if it clearly beats baselines on **test**.
4. **Explain metrics plainly.** Compare MAE in target units against typical target magnitude, not zero. On imbalanced classes show recall ("of true positives, how many we caught") and precision ("of flagged rows, how many were true"). Label the confusion matrix with Actual rows and Predicted columns using class names. Read a shallow tree (`max_depth=3`, `export_text`) as rules; treat linear coefficients as conditional associations per unit.
5. **Record the run for the board.** End the evaluation cell with this block so PanCode's Experiment view lists the run (fill from computed variables, never typed numbers; list only kept target-leaking or post-outcome features in `leakage`, leaving `[]` when clean; a rerun with the same model, target and features replaces its row; names and numbers only, no data rows):

```python
import hashlib, json, os, pathlib
from datetime import datetime, timezone

run = {
    "model": type(model[-1]).__name__,  # the Pipeline's estimator
    "target": "Profit",
    "features": list(X_train.columns),
    "split": "80/20, random_state=42",
    "metric": {"name": "MAE", "value": float(test_mae), "better": "lower"},  # "higher" for accuracy, recall, R^2
    "baseline": {"name": "mean", "value": float(baseline_mae)},
    "leakage": [],
}
if os.environ.get("PANCODE_BOARD_FACTS"):  # set only for commands a PanCode session runs
    key = hashlib.sha1(json.dumps([run["model"], run["target"], sorted(run["features"])]).encode()).hexdigest()[:10]
    fact = {"schema": "pancode.board.fact/v1", "kind": "experiment", "id": f"{run['model'][:40]}-{key}",
            "at": datetime.now(timezone.utc).isoformat(timespec="seconds"), "experiment": run}
    folder = pathlib.Path(os.environ["PANCODE_BOARD_FACTS"])
    folder.mkdir(parents=True, exist_ok=True)
    (folder / "experiment.tmp").write_text(json.dumps(fact), encoding="utf-8")
    (folder / "experiment.tmp").replace(folder / f"experiment-{fact['id']}.json")
```

## 2. Customer clustering with k-means

1. **One row per customer.** Aggregate lines by customer ID: **Recency** (days from last order to a printed reference date, e.g. day after max date), **Frequency** (`nunique` of order IDs, verified against line count on one customer), **Monetary** (total sales; keep profit for profiling unless justified as input). Verify row count equals distinct customer IDs and Monetary and order totals reconcile.
2. **Scale, then choose k.** Apply `StandardScaler` (after `np.log1p` on right-skewed nonnegative columns; state whether used) so currency does not swamp order counts. Fit `KMeans(n_clusters=k, n_init=10, random_state=42)` for k = 2..8, print and plot inertia (elbow) and `silhouette_score`, and when they disagree profile candidates to pick the smallest distinct, actionable k (never from one metric).
3. **Check stability.** Refit the chosen k across 3+ seeds and compare via `adjusted_rand_score` against the reference fit; if low or profiles drift, report it and revise k or features before interpreting.
4. **Profile in plain words.** Print one table with customer count, median and mean Recency, Frequency, Monetary, secondary outcome (total profit) and an **All customers** row. Name clusters from numbers ("recent, frequent, high spend"), tie actions to measurable outcomes, and cross-tabulate against a median split of sales and profit. Clusters depend on these features, scaling and k; they are not intrinsic types.

## 3. Time-series forecast with an ETS holdout

1. **Grain and calendar.** State the date column, additive measure (counts, sales or profit; not percentages, prices or balances), frequency (`MS`) and holdout (default 12 months). An absent month is unknown, never zero; confirm before `--exclude-incomplete-edges` (a CSV alone cannot prove completeness); keep at least 24 training months before the holdout.
2. **Run the bundled script** from the project folder, writing outputs only under `out/`:

   ```bash
   uv run python <base_dir>/scripts/ets_holdout.py data/orders.csv \
     --date-col "Order Date" --value-col Sales --holdout 12 --horizon 12 \
     --plot out/ts_forecast.png --decomp-plot out/ts_decomposition.png
   ```

3. **Smoothing, seasonality, trend.** Summarize 3- and 12-month moving averages, repeating peak/trough months, seasonal strength, and OLS slope (units/month), R^2 and p-value (a significant slope with modest R^2 means seasonality drives most variance).
4. **Judge the holdout.** Compare seasonal naive (same month a year earlier), linear trend on training months, and Holt-Winters/ETS (12-month seasonality, 95% prediction intervals; `--seasonal auto` picks by training AICc only) on the same holdout. Report MAE, MAPE, bias (mean signed error), ETS 95% coverage and the month-by-month table. Losing to seasonal naive is valid; never fit, choose or tune on the holdout.
5. **Interpret.** Present the forward forecast only with its 95% interval and total range, naming the worst holdout miss month and visible factor, outside factors the series cannot see (pricing, promotions, supply, macro shifts), and whether beating seasonal naive justifies changing a decision.
