---
name: modelling
description: "Supervised regression and classification, k-means customer clustering and monthly time-series forecasts on tabular data, each judged honestly: scikit-learn pipelines against Dummy and rule baselines with leakage audits and Experiment board records, scaled clusters checked by silhouette and seed stability, and ETS forecasts on a chronological holdout against seasonal naive with 95% intervals. Not for rule-based RFM, Pareto or cohort tables; use customer-analytics."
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

Every model must beat a simple baseline on data it never saw, without leaking target or future information. Use
section 1 for supervised prediction, 2 for customer clustering and 3 for time-series forecasts.

## Rules for every model

- Profile inputs with PanCode's built-in `data` tool first (`op="inspect"` for rows, types and nulls, `op="stats"` for a
  column's range); keep pandas, scikit-learn and statsmodels for building and scoring models.
- Quote only metrics, cluster sizes and forecasts printed by code executed in this session; never estimate or recall
  one. Treat suspiciously good scores (near-zero MAE, R^2 near 1, near-100% accuracy) as leakage until every feature is
  cleared.
- Fix `random_state` on every split and estimator. Re-run notebooks top to bottom
  (`uv run jupyter nbconvert --to notebook --execute <notebook.ipynb> --output-dir out`) before quoting final numbers.
- Describe coefficients, clusters and trends as associations in this dataset, never causes. Identify customers by ID,
  never by name.

## 1. Supervised prediction

1. **Decision, target, features.** State the decision the model informs and **when** it is made (before the order, at
   checkout, after fulfilment). Continuous target: regression; binary or categorical outcome: classification. Audit
   every feature for availability at decision time: exclude identifiers (row, order, customer, product IDs, names),
   anything derived from the target (a margin, ratio or flag built from it) and post-outcome columns (return status,
   ship date for a pre-shipment decision); flag columns tied to decisions already taken (price after discount) instead
   of including them silently.
2. **Split first, fit inside a Pipeline.** Split before any encoding, imputation or scaling:
   `train_test_split(..., test_size=0.2, random_state=42)`, with `stratify=y` for classification (a chronological split
   for future periods); report train and test rows and class balance. Put learned preprocessing in a `Pipeline` with a
   `ColumnTransformer` (`OneHotEncoder(handle_unknown="ignore")`, `SimpleImputer` where nulls exist, `StandardScaler`
   when scale matters) fit on the training split only. Never tune repeatedly on the test set.
3. **Baselines before the model.** Regression: `DummyRegressor(strategy="mean")` (`"median"` for a skewed target) with
   test MAE (RMSE if relevant). Classification: `DummyClassifier(strategy="most_frequent")` plus a one-line domain rule
   when one applies (for example `Discount > 0.2`), with accuracy, precision and recall for the positive class. Show
   baselines and model side by side with every score labelled `train` or `test` so overfitting gaps show; the model
   adds value only if it clearly beats the baselines on **test**.
4. **Explain metrics plainly.** MAE is the average error in the target's units; compare it with typical target size,
   not zero. With an imbalanced positive class accuracy flatters the majority baseline: show recall ("of true
   positives, how many we caught") and precision ("of flagged rows, how many were true"). Label the confusion matrix
   with Actual rows and Predicted columns using class names. Read a shallow tree (`max_depth=3`, `export_text`) as
   rules; linear coefficients are conditional associations per unit.
5. **Record the run for the board.** After the test metrics print, end the evaluation cell with this block so PanCode's Experiment view lists the run beside earlier ones (newest first, the best clean run per target and metric marked). Fill it from the variables the cell computed, never from typed numbers. List in `leakage` only target-leaking or post-outcome features that you kept; leave `leakage` as `[]` when every kept feature is cleanly available at decision time (note non-leakage pricing or context caveats in prose instead). A rerun with the same model, target and features replaces its row.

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

Names and numbers only: the record holds no rows of the data.

## 2. Customer clustering with k-means

1. **One row per customer.** Aggregate order lines by customer ID and state the grain: **Recency** (days from the last
   order to a fixed reference date, for example the day after the dataset's maximum date; print it), **Frequency**
   (`nunique` of order IDs; counting rows inflates buyers with many lines per order, so verify the difference on one
   customer), **Monetary** (total sales or revenue; keep profit for profiling unless chosen and justified as an input).
   Check that rows equal distinct customer IDs and that Monetary and distinct-order totals reconcile with the source.
2. **Scale, then choose k.** k-means uses Euclidean distance, so currency in thousands outweighs order counts: apply
   `StandardScaler` (after `np.log1p` on heavily right-skewed nonnegative columns; say whether you did). Fit
   `KMeans(n_clusters=k, n_init=10, random_state=42)` for k = 2..8 and print and plot inertia (elbow) and
   `silhouette_score`. When they disagree, profile each candidate and choose the smallest k whose groups are distinct
   and actionable; never pick k from one metric.
3. **Check stability.** Refit the chosen k with three or more seeds and compare assignments with
   `adjusted_rand_score` against the reference fit; IDs may permute, but sizes and profiles should hold. If the score is
   low or profiles drift, report it and revise k or the features before interpreting.
4. **Profile in plain words.** One table: per cluster the customer count, median and mean Recency, Frequency,
   Monetary and any secondary outcome (total profit), plus an **All customers** row. Name each group from its numbers
   ("recent, frequent, high spend"), tie any action to a measurable outcome, and cross-tabulate clusters against a
   median split of sales and profit, saying where they agree. Clusters summarize these features, this scaling and this
   k on this dataset; they are not intrinsic customer types.

## 3. Time-series forecast with an ETS holdout

1. **Grain and calendar.** State the date column, an additive measure (counts, sales or profit sum across rows;
   percentages, unit prices and balances do not), the frequency (`MS`) and the holdout (default 12 months). An absent
   month is unknown, never zero. If the first or last month is partial, confirm before passing
   `--exclude-incomplete-edges`; a CSV alone cannot prove completeness. Keep at least 24 training months (two seasonal
   cycles) before the holdout.
2. **Run the bundled script** from the project folder, writing plots and JSON only under `out/`:

   ```bash
   uv run python <base_dir>/scripts/ets_holdout.py data/orders.csv \
     --date-col "Order Date" --value-col Sales --holdout 12 --horizon 12 \
     --plot out/ts_forecast.png --decomp-plot out/ts_decomposition.png
   ```

   It prints a JSON summary with calendar checks, decomposition, holdout metrics and the forward forecast.
3. **Smoothing, seasonality, trend.** Use the 3- and 12-month moving averages to separate direction from noise, name
   the repeating peak and trough months and the seasonal strength, and report the OLS slope (units per month), R^2 and
   p-value; a significant slope with a modest R^2 means seasonality drives most monthly variance.
4. **Judge the holdout.** Compare seasonal naive (same month a year earlier), a linear trend fit on training months and
   Holt-Winters/ETS (trend, 12-month seasonality, 95% prediction intervals) on the same holdout months;
   `--seasonal auto` picks additive or multiplicative by training AICc only. Report MAE, MAPE and bias (mean signed
   error) per model, the ETS 95% interval coverage and the month-by-month table. Losing to seasonal naive is a valid
   result; never fit, choose or tune on the holdout.
5. **Interpret.** Give the forward forecast only with its 95% interval and total range, never as a guarantee. Name the
   worst holdout miss month and any visible factor behind it, outside factors the series cannot see (pricing,
   promotions, supply, macro shifts), and whether the gain over seasonal naive justifies changing a decision.
