#!/usr/bin/env python3
"""Profit and Sales Pareto concentration curves and RFM customer segmentation.

Aggregates order-line data to one row per Customer ID (using distinct Order ID for
Frequency), computes Profit and Sales Pareto curves with negative-profit overshoot
diagnostics, assigns deterministic rank-based RFM scores and plain business segments,
and optionally saves Pareto/RFM figures and customer-level CSV under out/.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
import pandas as pd


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Compute Profit/Sales Pareto and RFM customer segments.")
    parser.add_argument("csv_path", type=Path, help="Path to transaction CSV (for example data/orders.csv)")
    parser.add_argument("--customer-col", default="Customer ID", help="Customer identifier column")
    parser.add_argument("--customer-name-col", default="Customer Name", help="Customer display name column")
    parser.add_argument("--date-col", default="Order Date", help="Order date column")
    parser.add_argument("--order-col", default="Order ID", help="Order identifier column")
    parser.add_argument("--sales-col", default="Sales", help="Sales column")
    parser.add_argument("--profit-col", default="Profit", help="Profit column")
    parser.add_argument(
        "--as-of",
        default=None,
        help="ISO reference date YYYY-MM-DD for Recency; defaults to the day after max(Order Date)",
    )
    parser.add_argument("--bins", type=int, default=5, help="Number of quantile score bins (default 5)")
    parser.add_argument("--pareto-plot", type=Path, default=None, help="Optional PNG path for Profit & Sales Pareto plot")
    parser.add_argument("--rfm-plot", type=Path, default=None, help="Optional PNG path for RFM segment summary plot")
    parser.add_argument("--out-csv", type=Path, default=None, help="Optional CSV path for customer-level Pareto/RFM table")
    parser.add_argument("--out-json", type=Path, default=None, help="Optional JSON path to write results")
    return parser.parse_args()


def rank_score(series: pd.Series, bins: int, higher_is_better: bool) -> pd.Series:
    ranked = series.rank(method="first", ascending=higher_is_better)
    labels = list(range(1, bins + 1))
    return pd.qcut(ranked, q=bins, labels=labels).astype(int)


def assign_segment(row: pd.Series, bins: int) -> str:
    r, f, m = int(row["r_score"]), int(row["f_score"]), int(row["m_score"])
    hi = max(bins - 1, 2)
    mid = max(bins // 2 + 1, 2)
    lo = min(2, bins - 1)
    if r >= hi and f >= hi and m >= hi:
        return "Champions"
    if r >= mid and f >= hi:
        return "Loyal"
    if r >= hi and f >= lo:
        return "Potential Loyalists"
    if r <= lo and (f >= mid or m >= hi):
        return "At Risk"
    if r <= lo and f <= lo:
        return "Hibernating"
    return "Standard"


def compute_pareto(cust: pd.DataFrame, col: str) -> tuple[pd.DataFrame, dict]:
    ordered = cust.sort_values([col, "customer_id"], ascending=[False, True]).reset_index(drop=True)
    n = len(ordered)
    total = float(ordered[col].sum())
    ordered["rank"] = np.arange(1, n + 1)
    ordered["customer_share_pct"] = ordered["rank"] / n * 100.0
    ordered["cum_value"] = ordered[col].cumsum()
    ordered["cum_value_pct"] = (ordered["cum_value"] / total * 100.0) if total != 0 else np.nan

    top20_n = max(1, int(round(0.20 * n)))
    top10_n = max(1, int(round(0.10 * n)))
    reach80 = ordered.loc[ordered["cum_value_pct"] >= 80.0]
    cust_for_80 = int(reach80["rank"].iloc[0]) if len(reach80) else None
    peak_idx = int(ordered["cum_value_pct"].idxmax()) if total > 0 else 0

    neg = ordered.loc[ordered[col] < 0]
    summary = {
        "total": round(total, 2),
        "total_customers": int(n),
        "customers_for_80pct": cust_for_80,
        "pct_customers_for_80pct": round(cust_for_80 / n * 100.0, 2) if cust_for_80 is not None else None,
        "top_10pct_customers": int(top10_n),
        "top_10pct_share_pct": round(float(ordered.loc[top10_n - 1, "cum_value_pct"]), 2),
        "top_20pct_customers": int(top20_n),
        "top_20pct_share_pct": round(float(ordered.loc[top20_n - 1, "cum_value_pct"]), 2),
        "peak_cum_pct": round(float(ordered.loc[peak_idx, "cum_value_pct"]), 2),
        "customers_at_peak": int(ordered.loc[peak_idx, "rank"]),
        "negative_customers": int(len(neg)),
        "negative_total": round(float(neg[col].sum()), 2),
    }
    return ordered, summary


def save_pareto_plot(plot_path: Path, profit_curve: pd.DataFrame, sales_curve: pd.DataFrame) -> None:
    plot_path.parent.mkdir(parents=True, exist_ok=True)
    fig, ax = plt.subplots(figsize=(9.5, 5.5))
    ax.plot(
        profit_curve["customer_share_pct"],
        profit_curve["cum_value_pct"],
        label="Cumulative Profit (%)",
        color="#1f4e79",
        linewidth=2.2,
    )
    ax.plot(
        sales_curve["customer_share_pct"],
        sales_curve["cum_value_pct"],
        label="Cumulative Sales (%)",
        color="#27ae60",
        linewidth=2.0,
        linestyle="--",
    )
    ax.axvline(20.0, color="#c0392b", linestyle=":", linewidth=1.4, label="Top 20% customers")
    ax.axhline(80.0, color="#7f8c8d", linestyle=":", linewidth=1.3, label="80% reference")
    ax.axhline(100.0, color="#34495e", linestyle="-.", linewidth=1.0, alpha=0.7, label="100% net total")
    ax.set_xlabel("Share of customers ranked descending (%)")
    ax.set_ylabel("Cumulative share of total (%)")
    ax.set_title("Customer Pareto curves: Profit (with loss overshoot) vs Sales")
    ax.set_xlim(0, 100)
    ax.legend(loc="lower right", frameon=False)
    ax.grid(alpha=0.25)
    fig.tight_layout()
    fig.savefig(plot_path, dpi=150)
    plt.close(fig)


def save_rfm_plot(plot_path: Path, seg_df: pd.DataFrame) -> None:
    plot_path.parent.mkdir(parents=True, exist_ok=True)
    fig, axes = plt.subplots(1, 2, figsize=(11, 4.6), constrained_layout=True)

    ordered = seg_df.sort_values("total_profit", ascending=True)
    y = np.arange(len(ordered))
    axes[0].barh(y, ordered["customers"], color="#2980b9")
    axes[0].set_yticks(y, labels=ordered.index)
    axes[0].set_xlabel("Customers")
    axes[0].set_title("RFM segment size (customers)")
    axes[0].grid(axis="x", alpha=0.25)

    colors = ["#27ae60" if v >= 0 else "#c0392b" for v in ordered["total_profit"]]
    axes[1].barh(y, ordered["total_profit"], color=colors)
    axes[1].axvline(0, color="#111111", linewidth=0.9)
    axes[1].set_yticks(y, labels=ordered.index)
    axes[1].set_xlabel("Total Profit")
    axes[1].set_title("RFM segment total profit")
    axes[1].grid(axis="x", alpha=0.25)

    fig.savefig(plot_path, dpi=150)
    plt.close(fig)


def main() -> None:
    args = parse_args()
    if not args.csv_path.exists():
        raise SystemExit(f"Input CSV not found: {args.csv_path}")
    if args.bins < 3 or args.bins > 10:
        raise SystemExit("--bins must be between 3 and 10.")

    df = pd.read_csv(args.csv_path, encoding="utf-8")
    required = (args.customer_col, args.date_col, args.order_col, args.sales_col, args.profit_col)
    for col in required:
        if col not in df.columns:
            raise SystemExit(f"Missing column '{col}' in {args.csv_path}. Found: {list(df.columns)}")

    dates = pd.to_datetime(df[args.date_col], errors="coerce")
    if dates.isna().any():
        raise SystemExit(f"Found {int(dates.isna().sum())} unparseable dates in '{args.date_col}'.")

    as_of = pd.Timestamp(args.as_of) if args.as_of else dates.max() + pd.Timedelta(days=1)
    if as_of < dates.max():
        raise SystemExit(f"--as-of ({as_of.date()}) is earlier than max order date ({dates.max().date()}).")

    name_col = args.customer_name_col if args.customer_name_col in df.columns else args.customer_col
    work = pd.DataFrame(
        {
            "customer_id": df[args.customer_col].astype(str),
            "customer_name": df[name_col].astype(str),
            "date": dates,
            "order_id": df[args.order_col].astype(str),
            "sales": pd.to_numeric(df[args.sales_col], errors="coerce"),
            "profit": pd.to_numeric(df[args.profit_col], errors="coerce"),
        }
    )
    if work["sales"].isna().any() or work["profit"].isna().any():
        raise SystemExit("Non-numeric values found in Sales or Profit.")

    names_per_id = work.groupby("customer_id")["customer_name"].nunique()
    ids_per_name = work.groupby("customer_name")["customer_id"].nunique()
    name_id_one_to_one = bool((names_per_id <= 1).all() and (ids_per_name <= 1).all())

    cust = (
        work.groupby("customer_id", as_index=False)
        .agg(
            customer_name=("customer_name", "first"),
            last_order_date=("date", "max"),
            frequency=("order_id", "nunique"),
            lines=("order_id", "size"),
            sales=("sales", "sum"),
            profit=("profit", "sum"),
        )
    )
    cust["recency_days"] = (as_of - cust["last_order_date"]).dt.days.astype(int)
    cust["margin_pct"] = np.where(cust["sales"] != 0, cust["profit"] / cust["sales"] * 100.0, np.nan)

    profit_curve, profit_pareto = compute_pareto(cust, "profit")
    sales_curve, sales_pareto = compute_pareto(cust, "sales")

    cust["r_score"] = rank_score(cust["recency_days"], args.bins, higher_is_better=False)
    cust["f_score"] = rank_score(cust["frequency"], args.bins, higher_is_better=True)
    cust["m_score"] = rank_score(cust["sales"], args.bins, higher_is_better=True)
    cust["rfm_code"] = (
        cust["r_score"].astype(str) + cust["f_score"].astype(str) + cust["m_score"].astype(str)
    )
    cust["rfm_segment"] = cust.apply(assign_segment, axis=1, bins=args.bins)

    seg_df = (
        cust.groupby("rfm_segment")
        .agg(
            customers=("customer_id", "count"),
            median_recency_days=("recency_days", "median"),
            median_frequency=("frequency", "median"),
            median_sales=("sales", "median"),
            total_sales=("sales", "sum"),
            total_profit=("profit", "sum"),
            loss_making_customers=("profit", lambda s: int((s < 0).sum())),
        )
        .sort_values("total_profit", ascending=False)
    )
    seg_df["pct_customers"] = seg_df["customers"] / len(cust) * 100.0

    if args.pareto_plot is not None:
        save_pareto_plot(args.pareto_plot, profit_curve, sales_curve)
    if args.rfm_plot is not None:
        save_rfm_plot(args.rfm_plot, seg_df)
    if args.out_csv is not None:
        args.out_csv.parent.mkdir(parents=True, exist_ok=True)
        out_table = cust.sort_values(["profit", "customer_id"], ascending=[False, True]).copy()
        out_table["last_order_date"] = out_table["last_order_date"].dt.strftime("%Y-%m-%d")
        out_table.to_csv(args.out_csv, index=False, encoding="utf-8", lineterminator="\n")

    top_profit = [
        {
            "customer_id": r["customer_id"],
            "customer_name": r["customer_name"],
            "orders": int(r["frequency"]),
            "sales": round(float(r["sales"]), 2),
            "profit": round(float(r["profit"]), 2),
        }
        for _, r in profit_curve.head(5).iterrows()
    ]
    bottom_profit = [
        {
            "customer_id": r["customer_id"],
            "customer_name": r["customer_name"],
            "orders": int(r["frequency"]),
            "sales": round(float(r["sales"]), 2),
            "profit": round(float(r["profit"]), 2),
        }
        for _, r in profit_curve.tail(5).iloc[::-1].iterrows()
    ]

    segments_out = {}
    for seg_name, r in seg_df.iterrows():
        segments_out[str(seg_name)] = {
            "customers": int(r["customers"]),
            "pct_customers": round(float(r["pct_customers"]), 2),
            "median_recency_days": round(float(r["median_recency_days"]), 1),
            "median_frequency": round(float(r["median_frequency"]), 1),
            "median_sales": round(float(r["median_sales"]), 2),
            "total_sales": round(float(r["total_sales"]), 2),
            "total_profit": round(float(r["total_profit"]), 2),
            "loss_making_customers": int(r["loss_making_customers"]),
        }

    report = {
        "meta": {
            "source": str(args.csv_path),
            "rows": int(len(work)),
            "distinct_orders": int(work["order_id"].nunique()),
            "distinct_customers": int(len(cust)),
            "name_id_one_to_one": name_id_one_to_one,
            "as_of_date": as_of.strftime("%Y-%m-%d"),
            "rfm_bins": int(args.bins),
        },
        "profit_pareto": profit_pareto,
        "sales_pareto": sales_pareto,
        "top_5_profit_customers": top_profit,
        "bottom_5_profit_customers": bottom_profit,
        "rfm_medians": {
            "recency_days": round(float(cust["recency_days"].median()), 1),
            "frequency_orders": round(float(cust["frequency"].median()), 1),
            "monetary_sales": round(float(cust["sales"].median()), 2),
            "profit": round(float(cust["profit"].median()), 2),
        },
        "rfm_segments": segments_out,
    }

    text = json.dumps(report, indent=2, ensure_ascii=False)
    if args.out_json is not None:
        args.out_json.parent.mkdir(parents=True, exist_ok=True)
        args.out_json.write_text(text + "\n", encoding="utf-8")
    sys.stdout.write(text + "\n")


if __name__ == "__main__":
    main()
