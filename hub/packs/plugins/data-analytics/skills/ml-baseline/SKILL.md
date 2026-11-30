---
name: ml-baseline
description: "Guides a first supervised tabular model with scikit-learn: regression or classification, fixed train/test split, leakage audit, honest baselines (DummyRegressor, DummyClassifier, simple business rule), MAE/accuracy/precision/recall/confusion matrix explained plainly, and strict train vs test reporting. Not for time-series forecasting (use time-series-forecast) or customer clustering (use customer-clustering)."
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
---

# Supervised baseline modeling on tabular data

Every model must beat a simple baseline on held-out test data without leaking target or post-outcome information.

## 1. Define decision, target and allowed features

1. State what decision the model informs and **when** it is made (before order placement, at checkout, after fulfillment).
2. Match problem type to target scale: continuous numeric target -> regression; binary or categorical outcome -> classification.
3. Audit every candidate feature for availability at decision time. Exclude unique identifiers (row, order, customer, product IDs, names), anything derived from the target (margin, ratio or flag built from the target), and post-outcome columns (return status, ship date for a pre-shipment decision). Flag columns correlated with decisions already taken (such as price after discount) rather than including them silently.

## 2. Split first, fit inside a Pipeline

- Split before any encoding, imputation or scaling: `train_test_split(..., test_size=0.2, random_state=42)`, adding `stratify=y` for classification (or chronological split when predicting future periods). Report train and test row counts and class balance.
- Put all learned preprocessing inside a `Pipeline` + `ColumnTransformer` (`OneHotEncoder(handle_unknown="ignore")` for categoricals, `SimpleImputer` where nulls exist, `StandardScaler` when scale matters) fit on the training split only.
- Fix `random_state` on split and estimators for reproducibility.

## 3. Compute baselines before the model

- **Regression:** `DummyRegressor(strategy="mean")` (or `"median"` for skewed targets). Report test MAE (and RMSE if relevant).
- **Classification:** `DummyClassifier(strategy="most_frequent")` plus a transparent one-line domain rule when one applies (for example `Discount > 0.2`). Report accuracy, precision and recall for the positive class on test data.
- Present baseline and model test metrics side by side in one table. A model adds value only if it meaningfully improves on the baselines on the **test** set.

## 4. Report metrics in plain operational terms

- **MAE:** average error in the target's original units; compare it against typical target magnitude, not zero.
- **Accuracy, precision and recall:** when the positive class is imbalanced, accuracy alone flatters the majority baseline; always show recall ("of true positives, how many did we catch") and precision ("of flagged rows, how many were true positives").
- **Confusion matrix:** label rows as Actual and columns as Predicted with domain class names, and read cell counts directly.
- **Interpretability:** inspect a shallow tree (`max_depth=3`) with `export_text` as readable rules; describe linear coefficients as conditional associations per unit, never causal effects.

## 5. Mandatory honesty checks

- Quote only metrics printed by executed code in this session; never estimate or fill in uncomputed metrics.
- Label every score explicitly as `train` or `test`. Report train and test together so overfitting gaps are visible.
- Treat suspiciously high scores (near-zero MAE, R^2 near 1, near-100% accuracy) as data leakage until every feature is audited and cleared.
- Never fit encoders/scalers on the full table before splitting, never tune hyperparameters repeatedly on the test set, and never claim a feature causes the target from observational data alone.
- Re-run notebooks top to bottom (`uv run jupyter nbconvert --to notebook --execute <notebook.ipynb> --output-dir out`) before reporting final numbers.

## 6. Record the run for the board

After the test metrics print, end the evaluation cell with this block so PanCode's Experiment view lists the run beside earlier ones (newest first, the best clean run per target and metric marked). Fill it from the variables the cell computed, never from typed numbers. List in `leakage` only target-leaking or post-outcome features that you kept; leave `leakage` as `[]` when every kept feature is cleanly available at decision time (note non-leakage pricing or context caveats in prose instead). A rerun with the same model, target and features replaces its row.

```python
import hashlib, json, pathlib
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
here = pathlib.Path.cwd().resolve()
root = next((d for test in (lambda d: (d / ".pancode-board").is_dir(), lambda d: (d / ".git").exists(),
                            lambda d: (d / ".pancode").is_dir() or (d / "PANCODE.md").is_file(),
                            lambda d: (d / "pyproject.toml").is_file())
             for d in [here, *here.parents] if test(d)), here)
key = hashlib.sha1(json.dumps([run["model"], run["target"], sorted(run["features"])]).encode()).hexdigest()[:10]
fact = {"schema": "pancode.board.fact/v1", "kind": "experiment", "id": f"{run['model'][:40]}-{key}",
        "at": datetime.now(timezone.utc).isoformat(timespec="seconds"), "experiment": run}
folder = root / ".pancode-board" / "facts"
folder.mkdir(parents=True, exist_ok=True)
if not (folder.parent / ".gitignore").exists():  # the folder keeps itself out of Git
    (folder.parent / ".gitignore").write_text("*\n", encoding="utf-8")
(folder / "experiment.tmp").write_text(json.dumps(fact), encoding="utf-8")
(folder / "experiment.tmp").replace(folder / f"experiment-{fact['id']}.json")
```

Names and numbers only: the record holds no rows of the data.
