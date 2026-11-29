#!/usr/bin/env python3
"""Monthly time-series smoothing, seasonal decomposition, and ETS holdout evaluation.

Builds a consecutive monthly series from transaction-level CSV data, runs 3-month and
12-month moving averages plus seasonal decomposition, compares an OLS linear trend line,
a seasonal-naive baseline, and Holt-Winters / ETS with prediction intervals on a
chronological holdout, and produces a forward forecast refitted on the full series.
"""

from __future__ import annotations

import argparse
import calendar
import json
import sys
import warnings
from pathlib import Path

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
import pandas as pd
import statsmodels.api as sm
from statsmodels.tsa.exponential_smoothing.ets import ETSModel
from statsmodels.tsa.seasonal import seasonal_decompose


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Evaluate monthly ETS forecast on a chronological holdout.")
    parser.add_argument("csv_path", type=Path, help="Path to transaction CSV (for example data/orders.csv)")
    parser.add_argument("--date-col", default="Order Date", help="Date column name")
    parser.add_argument("--value-col", default="Sales", help="Additive numeric column name")
    parser.add_argument("--holdout", type=int, default=12, help="Number of final months held out for evaluation")
    parser.add_argument("--horizon", type=int, default=12, help="Number of future months to forecast")
    parser.add_argument(
        "--seasonal",
        choices=("auto", "add", "mul"),
        default="auto",
        help="ETS seasonal component; auto selects on training AICc only",
    )
    parser.add_argument("--alpha", type=float, default=0.05, help="Significance level for prediction intervals (0.05 = 95%%)")
    parser.add_argument("--seed", type=int, default=42, help="Random seed for multiplicative ETS prediction intervals")
    parser.add_argument(
        "--exclude-incomplete-edges",
        action="store_true",
        help="Drop the first or last month if raw order dates do not span the full calendar month",
    )
    parser.add_argument("--plot", type=Path, default=None, help="Optional PNG path for series, holdout, and forecast chart")
    parser.add_argument("--decomp-plot", type=Path, default=None, help="Optional PNG path for seasonal decomposition chart")
    parser.add_argument("--out-json", type=Path, default=None, help="Optional JSON path to write the full report")
    return parser.parse_args()


def load_monthly_series(
    csv_path: Path,
    date_col: str,
    value_col: str,
    exclude_incomplete_edges: bool,
) -> tuple[pd.Series, dict]:
    if not csv_path.exists():
        raise SystemExit(f"Input CSV not found: {csv_path}")
    df = pd.read_csv(csv_path, encoding="utf-8")
    for col in (date_col, value_col):
        if col not in df.columns:
            raise SystemExit(f"Missing column '{col}' in {csv_path}. Found: {list(df.columns)}")

    dates = pd.to_datetime(df[date_col], errors="coerce")
    bad_dates = int(dates.isna().sum())
    values = pd.to_numeric(df[value_col], errors="coerce")
    bad_values = int(values.isna().sum())
    if bad_dates > 0 or bad_values > 0:
        raise SystemExit(f"Found {bad_dates} unparseable dates and {bad_values} non-numeric values; clean before forecasting.")

    work = pd.DataFrame({"date": dates, "value": values})
    min_date = work["date"].min()
    max_date = work["date"].max()

    monthly = work.set_index("date")["value"].resample("MS").sum()
    raw_months = work["date"].dt.to_period("M").unique()
    expected_periods = pd.period_range(min_date.to_period("M"), max_date.to_period("M"), freq="M")
    missing_months = [str(p) for p in expected_periods if p not in set(raw_months)]
    if missing_months:
        raise SystemExit(
            f"Missing calendar months detected ({missing_months[:6]}). An absent month is unknown, not zero; resolve gaps first."
        )

    last_dom = calendar.monthrange(max_date.year, max_date.month)[1]
    warnings_list: list[str] = []
    dropped_edges: list[str] = []

    if min_date.day > 1:
        msg = f"First month {min_date.strftime('%Y-%m')} starts on day {min_date.day} (may be incomplete)."
        warnings_list.append(msg)
        if exclude_incomplete_edges:
            dropped_edges.append(monthly.index[0].strftime("%Y-%m"))
            monthly = monthly.iloc[1:]

    if max_date.day < last_dom - 2:
        msg = f"Last month {max_date.strftime('%Y-%m')} ends on day {max_date.day} of {last_dom} (may be incomplete)."
        warnings_list.append(msg)
        if exclude_incomplete_edges:
            dropped_edges.append(monthly.index[-1].strftime("%Y-%m"))
            monthly = monthly.iloc[:-1]

    monthly.index.freq = "MS"
    monthly.name = value_col
    meta = {
        "source": str(csv_path),
        "rows": int(len(work)),
        "min_date": min_date.strftime("%Y-%m-%d"),
        "max_date": max_date.strftime("%Y-%m-%d"),
        "months": int(len(monthly)),
        "first_month": monthly.index[0].strftime("%Y-%m"),
        "last_month": monthly.index[-1].strftime("%Y-%m"),
        "dropped_edge_months": dropped_edges,
        "warnings": warnings_list,
    }
    return monthly, meta


def error_metrics(actual: np.ndarray, predicted: np.ndarray) -> dict:
    err = predicted - actual
    abs_err = np.abs(err)
    mae = float(np.mean(abs_err))
    rmse = float(np.sqrt(np.mean(err**2)))
    bias = float(np.mean(err))
    nonzero = actual != 0
    mape = float(np.mean(abs_err[nonzero] / np.abs(actual[nonzero])) * 100.0) if np.any(nonzero) else None
    return {
        "mae": round(mae, 2),
        "mape_pct": round(mape, 2) if mape is not None else None,
        "rmse": round(rmse, 2),
        "bias": round(bias, 2),
    }


def fit_ols_trend(series: pd.Series) -> tuple[sm.regression.linear_model.RegressionResultsWrapper, dict]:
    x = sm.add_constant(np.arange(len(series), dtype=float))
    model = sm.OLS(series.to_numpy(dtype=float), x).fit()
    return model, {
        "intercept": round(float(model.params[0]), 2),
        "slope_per_month": round(float(model.params[1]), 2),
        "r_squared": round(float(model.rsquared), 4),
        "p_value": round(float(model.pvalues[1]), 6),
    }


def fit_ets(train: pd.Series, seasonal_choice: str) -> tuple[object, str, list[dict]]:
    candidates = ["add", "mul"] if seasonal_choice == "auto" else [seasonal_choice]
    if float(train.min()) <= 0 and "mul" in candidates:
        candidates = [c for c in candidates if c != "mul"] or ["add"]

    fitted: list[tuple[float, str, object]] = []
    comparison: list[dict] = []
    for seasonal in candidates:
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            try:
                res = ETSModel(
                    train.astype(float),
                    error="add",
                    trend="add",
                    seasonal=seasonal,
                    seasonal_periods=12,
                ).fit(disp=False, maxiter=1000)
                aicc = float(res.aicc) if np.isfinite(res.aicc) else float(res.aic)
                comparison.append({"seasonal": seasonal, "aicc": round(aicc, 2), "aic": round(float(res.aic), 2)})
                fitted.append((aicc, seasonal, res))
            except Exception as exc:
                comparison.append({"seasonal": seasonal, "error": str(exc)})

    if not fitted:
        raise SystemExit(f"ETS failed to converge for candidates {candidates}: {comparison}")
    fitted.sort(key=lambda item: item[0])
    _, best_seasonal, best_res = fitted[0]
    return best_res, best_seasonal, comparison


def save_forecast_plot(
    plot_path: Path,
    series: pd.Series,
    ma3: pd.Series,
    ma12: pd.Series,
    full_trend: np.ndarray,
    holdout_df: pd.DataFrame,
    future_df: pd.DataFrame,
    value_col: str,
    seasonal_spec: str,
    pi_label: str,
) -> None:
    plot_path.parent.mkdir(parents=True, exist_ok=True)
    fig, axes = plt.subplots(3, 1, figsize=(11, 11), constrained_layout=True)

    # Panel 1: Series, moving averages, and linear trend
    ax = axes[0]
    ax.plot(series.index, series.values, label="Monthly actual", color="#1f4e79", linewidth=1.8)
    ax.plot(ma3.index, ma3.values, label="3-month MA", color="#e67e22", linewidth=1.3, linestyle="--")
    ax.plot(ma12.index, ma12.values, label="12-month MA", color="#27ae60", linewidth=2.0)
    ax.plot(series.index, full_trend, label="Linear trend (OLS)", color="#7f8c8d", linewidth=1.3, linestyle=":")
    ax.set_title(f"Monthly {value_col}: actual, moving averages, and linear trend")
    ax.set_ylabel(value_col)
    ax.legend(loc="upper left", ncol=2, frameon=False)
    ax.grid(alpha=0.25)

    # Panel 2: Chronological holdout comparison
    ax = axes[1]
    h_dates = pd.to_datetime(holdout_df["month"])
    ax.plot(h_dates, holdout_df["actual"], label="Actual (holdout)", color="#111111", marker="o", linewidth=2.0)
    ax.plot(h_dates, holdout_df["seasonal_naive"], label="Seasonal naive (t-12)", color="#c0392b", linestyle="--", marker="s", markersize=4)
    ax.plot(h_dates, holdout_df["linear_trend"], label="Linear trend", color="#7f8c8d", linestyle=":")
    ax.plot(h_dates, holdout_df["ets"], label=f"ETS (add/add/{seasonal_spec})", color="#2980b9", marker="^", linewidth=2.0)
    ax.fill_between(
        h_dates,
        holdout_df["pi_lower"],
        holdout_df["pi_upper"],
        color="#2980b9",
        alpha=0.18,
        label=f"ETS {pi_label} PI",
    )
    ax.set_title("Chronological holdout: ETS vs seasonal naive and linear trend")
    ax.set_ylabel(value_col)
    ax.legend(loc="upper left", ncol=2, frameon=False)
    ax.grid(alpha=0.25)

    # Panel 3: Forward forecast refitted on all completed months
    ax = axes[2]
    f_dates = pd.to_datetime(future_df["month"])
    ax.plot(series.index, series.values, label="Historical", color="#1f4e79", linewidth=1.6)
    ax.plot(f_dates, future_df["forecast"], label=f"ETS forecast ({seasonal_spec})", color="#2980b9", marker="o", linewidth=2.0)
    ax.fill_between(
        f_dates,
        future_df["pi_lower"],
        future_df["pi_upper"],
        color="#2980b9",
        alpha=0.2,
        label=f"{pi_label} PI",
    )
    ax.set_title(f"Forward {len(future_df)}-month forecast with {pi_label} prediction interval")
    ax.set_ylabel(value_col)
    ax.legend(loc="upper left", frameon=False)
    ax.grid(alpha=0.25)

    fig.savefig(plot_path, dpi=150)
    plt.close(fig)


def save_decomp_plot(plot_path: Path, decomp: object, value_col: str, model_kind: str) -> None:
    plot_path.parent.mkdir(parents=True, exist_ok=True)
    fig = decomp.plot()
    fig.set_size_inches(10, 8)
    fig.suptitle(f"Seasonal decomposition ({model_kind}) of monthly {value_col}", y=0.995)
    fig.tight_layout()
    fig.savefig(plot_path, dpi=150)
    plt.close(fig)


def main() -> None:
    args = parse_args()
    if args.holdout < 1:
        raise SystemExit("--holdout must be at least 1 month.")
    if args.horizon < 1:
        raise SystemExit("--horizon must be at least 1 month.")

    series, meta = load_monthly_series(args.csv_path, args.date_col, args.value_col, args.exclude_incomplete_edges)
    train_len = len(series) - args.holdout
    if train_len < 24:
        raise SystemExit(
            f"Need at least 24 training months for 12-month seasonality; got {len(series)} total months with holdout={args.holdout}."
        )

    ma3 = series.rolling(3, min_periods=3).mean()
    ma12 = series.rolling(12, min_periods=12).mean()
    yoy = series.pct_change(12) * 100.0

    # Seasonal profile by calendar month
    cal_means = series.groupby(series.index.month).mean()
    peak_month_num = int(cal_means.idxmax())
    trough_month_num = int(cal_means.idxmin())

    # Full-series OLS trend (for direct comparison with Tableau Analytics Trend Line)
    full_ols, full_trend_stats = fit_ols_trend(series)
    full_trend_hat = full_ols.predict(sm.add_constant(np.arange(len(series), dtype=float)))

    # Chronological holdout split
    train = series.iloc[:train_len]
    test = series.iloc[train_len:]

    # 1. Seasonal naive: repeat the last 12 training months so holdout > 12 never leaks test data
    last_train_season = train.iloc[-12:].to_numpy(dtype=float)
    naive_vals = np.array([float(last_train_season[i % 12]) for i in range(args.holdout)], dtype=float)

    # 2. Linear trend fit on training window only
    train_ols, train_trend_stats = fit_ols_trend(train)
    test_x = sm.add_constant(np.arange(train_len, len(series), dtype=float), has_constant="add")
    trend_vals = np.asarray(train_ols.predict(test_x), dtype=float)

    # 3. Holt-Winters / ETS fit on training window only
    ets_res, seasonal_spec, model_selection = fit_ets(train, args.seasonal)
    pred_kwargs = {"simulate_repetitions": 2000, "rng": np.random.default_rng(args.seed)} if seasonal_spec == "mul" else {}
    pred_frame = ets_res.get_prediction(start=train_len, end=len(series) - 1, **pred_kwargs).summary_frame(alpha=args.alpha)
    ets_vals = pred_frame["mean"].to_numpy(dtype=float)
    pi_lower = pred_frame["pi_lower"].to_numpy(dtype=float)
    pi_upper = pred_frame["pi_upper"].to_numpy(dtype=float)

    actual_vals = test.to_numpy(dtype=float)
    in_pi = (actual_vals >= pi_lower) & (actual_vals <= pi_upper)

    naive_metrics = error_metrics(actual_vals, naive_vals)
    trend_metrics = error_metrics(actual_vals, trend_vals)
    ets_metrics = error_metrics(actual_vals, ets_vals)
    ets_metrics["pi_coverage_pct"] = round(float(np.mean(in_pi) * 100.0), 1)
    ets_metrics["months_in_pi"] = int(np.sum(in_pi))
    ets_metrics["holdout_months"] = int(args.holdout)
    improvement_mae_pct = (
        round((naive_metrics["mae"] - ets_metrics["mae"]) / naive_metrics["mae"] * 100.0, 2)
        if naive_metrics["mae"] > 0
        else 0.0
    )

    holdout_rows = []
    for idx, dt in enumerate(test.index):
        holdout_rows.append(
            {
                "month": dt.strftime("%Y-%m"),
                "actual": round(float(actual_vals[idx]), 2),
                "seasonal_naive": round(float(naive_vals[idx]), 2),
                "linear_trend": round(float(trend_vals[idx]), 2),
                "ets": round(float(ets_vals[idx]), 2),
                "pi_lower": round(float(pi_lower[idx]), 2),
                "pi_upper": round(float(pi_upper[idx]), 2),
                "ets_error": round(float(ets_vals[idx] - actual_vals[idx]), 2),
                "in_pi": bool(in_pi[idx]),
            }
        )
    holdout_df = pd.DataFrame(holdout_rows)
    worst_idx = int(np.argmax(np.abs(ets_vals - actual_vals)))

    # Seasonal decomposition on full series using the chosen seasonal kind
    decomp_kind = "multiplicative" if seasonal_spec == "mul" and float(series.min()) > 0 else "additive"
    decomp = seasonal_decompose(series, model=decomp_kind, period=12)
    resid = decomp.resid.dropna()
    seasonal_comp = decomp.seasonal.loc[resid.index]
    if decomp_kind == "additive":
        denom = float(np.var(seasonal_comp + resid))
        seasonal_strength = max(0.0, 1.0 - float(np.var(resid)) / denom) if denom > 0 else 0.0
    else:
        log_s = np.log(seasonal_comp)
        log_r = np.log(resid)
        denom = float(np.var(log_s + log_r))
        seasonal_strength = max(0.0, 1.0 - float(np.var(log_r)) / denom) if denom > 0 else 0.0

    # Refit chosen ETS spec on full completed series for forward forecast
    full_ets_res, _, _ = fit_ets(series, seasonal_spec)
    fut_kwargs = {"simulate_repetitions": 2000, "rng": np.random.default_rng(args.seed + 1)} if seasonal_spec == "mul" else {}
    future_frame = full_ets_res.get_prediction(
        start=len(series), end=len(series) + args.horizon - 1, **fut_kwargs
    ).summary_frame(alpha=args.alpha)
    future_rows = []
    for dt, row in future_frame.iterrows():
        future_rows.append(
            {
                "month": dt.strftime("%Y-%m"),
                "forecast": round(float(row["mean"]), 2),
                "pi_lower": round(float(row["pi_lower"]), 2),
                "pi_upper": round(float(row["pi_upper"]), 2),
            }
        )
    future_df = pd.DataFrame(future_rows)

    pi_pct = int(round((1.0 - args.alpha) * 100))
    if args.plot is not None:
        save_forecast_plot(
            args.plot,
            series,
            ma3,
            ma12,
            full_trend_hat,
            holdout_df,
            future_df,
            args.value_col,
            seasonal_spec,
            f"{pi_pct}%",
        )
    if args.decomp_plot is not None:
        save_decomp_plot(args.decomp_plot, decomp, args.value_col, decomp_kind)

    annual_totals = {str(int(year)): round(float(val), 2) for year, val in series.groupby(series.index.year).sum().items()}
    report = {
        "meta": meta,
        "annual_totals": annual_totals,
        "smoothing_and_seasonality": {
            "decomposition_model": decomp_kind,
            "seasonal_strength": round(seasonal_strength, 4),
            "peak_calendar_month": calendar.month_name[peak_month_num],
            "peak_calendar_month_avg": round(float(cal_means.loc[peak_month_num]), 2),
            "trough_calendar_month": calendar.month_name[trough_month_num],
            "trough_calendar_month_avg": round(float(cal_means.loc[trough_month_num]), 2),
            "last_12m_ma": round(float(ma12.iloc[-1]), 2),
            "last_month_yoy_pct": round(float(yoy.iloc[-1]), 2) if pd.notna(yoy.iloc[-1]) else None,
        },
        "full_series_linear_trend": full_trend_stats,
        "holdout": {
            "train_range": f"{train.index[0].strftime('%Y-%m')}..{train.index[-1].strftime('%Y-%m')}",
            "test_range": f"{test.index[0].strftime('%Y-%m')}..{test.index[-1].strftime('%Y-%m')}",
            "ets_spec": f"ETS(error=add, trend=add, seasonal={seasonal_spec}, period=12)",
            "ets_model_selection": model_selection,
            "train_linear_trend": train_trend_stats,
            "metrics": {
                "seasonal_naive": naive_metrics,
                "linear_trend": trend_metrics,
                "ets": ets_metrics,
                "ets_mae_improvement_vs_naive_pct": improvement_mae_pct,
                "ets_beats_naive_on_mae": bool(ets_metrics["mae"] < naive_metrics["mae"]),
            },
            "worst_ets_miss": holdout_rows[worst_idx],
            "months": holdout_rows,
        },
        "forward_forecast": {
            "horizon_months": int(args.horizon),
            "pi_level_pct": pi_pct,
            "total_forecast": round(float(future_df["forecast"].sum()), 2),
            "total_pi_lower": round(float(future_df["pi_lower"].sum()), 2),
            "total_pi_upper": round(float(future_df["pi_upper"].sum()), 2),
            "peak_month": max(future_rows, key=lambda r: r["forecast"]),
            "trough_month": min(future_rows, key=lambda r: r["forecast"]),
            "months": future_rows,
        },
    }

    text = json.dumps(report, indent=2, ensure_ascii=False)
    if args.out_json is not None:
        args.out_json.parent.mkdir(parents=True, exist_ok=True)
        args.out_json.write_text(text + "\n", encoding="utf-8")
    sys.stdout.write(text + "\n")


if __name__ == "__main__":
    main()
