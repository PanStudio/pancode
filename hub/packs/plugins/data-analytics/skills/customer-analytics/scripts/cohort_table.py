#!/usr/bin/env python3
"""New vs Returning customer counts and acquisition cohort retention matrices.

Computes Tableau-equivalent first-order LOD ({FIXED [Customer ID]: MIN([Order Date])}),
New vs Returning customer counts per period, cohort count and Table-Across retention
percentage matrices, invariant checks, and left-censoring diagnostics.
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
    parser = argparse.ArgumentParser(description="Compute New vs Returning and cohort retention tables.")
    parser.add_argument("csv_path", type=Path, help="Path to transaction CSV (for example data/orders.csv)")
    parser.add_argument("--date-col", default="Order Date", help="Date column name")
    parser.add_argument("--customer-col", default="Customer ID", help="Customer identifier column name")
    parser.add_argument("--order-col", default="Order ID", help="Order identifier column name")
    parser.add_argument("--freq", choices=("year", "quarter", "month"), default="year", help="Cohort period granularity")
    parser.add_argument("--plot", type=Path, default=None, help="Optional PNG path for retention heatmap")
    parser.add_argument("--out-json", type=Path, default=None, help="Optional JSON path to write results")
    return parser.parse_args()


def period_index(dates: pd.Series, freq: str) -> tuple[pd.Series, pd.Series]:
    if freq == "year":
        p = dates.dt.year
        return p.astype(str), p.astype(int)
    if freq == "quarter":
        per = dates.dt.to_period("Q")
        return per.astype(str), per.astype("int64")
    per = dates.dt.to_period("M")
    return per.astype(str), per.astype("int64")


def save_heatmap(plot_path: Path, retention_pct: pd.DataFrame, counts: pd.DataFrame, freq: str) -> None:
    plot_path.parent.mkdir(parents=True, exist_ok=True)
    data = retention_pct.to_numpy(dtype=float)
    fig_h = max(3.6, 0.7 * len(retention_pct) + 1.8)
    fig_w = max(6.2, 1.15 * len(retention_pct.columns) + 2.2)
    fig, ax = plt.subplots(figsize=(fig_w, fig_h))
    masked = np.ma.masked_invalid(data)
    cmap = plt.cm.YlGnBu.copy()
    cmap.set_bad(color="#f4f4f4")
    im = ax.imshow(masked, cmap=cmap, vmin=0, vmax=100, aspect="auto")

    row_labels = [f"{c} (n={int(counts.loc[c, 0])})" for c in retention_pct.index]
    col_labels = [f"+{int(age)}" for age in retention_pct.columns]
    ax.set_xticks(range(len(col_labels)), labels=col_labels)
    ax.set_yticks(range(len(row_labels)), labels=row_labels)
    ax.set_xlabel(f"Periods ({freq}s) since first order")
    ax.set_ylabel("Acquisition cohort")
    ax.set_title(f"Customer cohort retention (%) by {freq} (Table Across)")

    for i in range(data.shape[0]):
        for j in range(data.shape[1]):
            val = data[i, j]
            if np.isnan(val):
                continue
            cnt = int(counts.iloc[i, j])
            txt_color = "white" if val >= 60 else "#111111"
            ax.text(j, i, f"{val:.1f}%\n({cnt})", ha="center", va="center", color=txt_color, fontsize=9)

    fig.colorbar(im, ax=ax, label="Retention (%)")
    fig.tight_layout()
    fig.savefig(plot_path, dpi=150)
    plt.close(fig)


def main() -> None:
    args = parse_args()
    if not args.csv_path.exists():
        raise SystemExit(f"Input CSV not found: {args.csv_path}")

    df = pd.read_csv(args.csv_path, encoding="utf-8")
    for col in (args.date_col, args.customer_col):
        if col not in df.columns:
            raise SystemExit(f"Missing column '{col}' in {args.csv_path}. Found: {list(df.columns)}")

    dates = pd.to_datetime(df[args.date_col], errors="coerce")
    if dates.isna().any():
        raise SystemExit(f"Found {int(dates.isna().sum())} unparseable dates in '{args.date_col}'.")

    work = pd.DataFrame(
        {
            "customer": df[args.customer_col].astype(str),
            "date": dates,
            "order": df[args.order_col].astype(str) if args.order_col in df.columns else df.index.astype(str),
        }
    )
    # Tableau equivalent: {FIXED [Customer ID] : MIN([Order Date])}
    work["first_date"] = work.groupby("customer")["date"].transform("min")
    work["order_period"], work["order_ord"] = period_index(work["date"], args.freq)
    work["cohort_period"], work["cohort_ord"] = period_index(work["first_date"], args.freq)
    work["age"] = work["order_ord"] - work["cohort_ord"]
    work["customer_type"] = np.where(work["age"] == 0, "New", "Returning")

    # New vs Returning customers per period
    nvr = (
        work.groupby(["order_period", "customer_type"])["customer"]
        .nunique()
        .unstack(fill_value=0)
        .reindex(columns=["New", "Returning"], fill_value=0)
        .sort_index()
    )
    nvr["Active"] = nvr["New"] + nvr["Returning"]

    # Cohort count matrix (rows = cohort, cols = age)
    counts = (
        work.groupby(["cohort_period", "age"])["customer"]
        .nunique()
        .unstack()
        .sort_index()
    )
    # Table Across retention: divide each cohort row by its age-0 size
    cohort_sizes = counts[0]
    retention_pct = counts.div(cohort_sizes, axis=0) * 100.0

    # Diagnostics & invariants
    total_customers = int(work["customer"].nunique())
    sum_new = int(nvr["New"].sum())
    first_cohort = str(counts.index[0])
    first_cohort_share_pct = round(float(cohort_sizes.iloc[0]) / total_customers * 100.0, 2) if total_customers else 0.0

    rising_notes: list[str] = []
    for cohort_label, row in retention_pct.iterrows():
        non_null = row.dropna()
        # Check ages >= 1 for increasing retention (common in fixed-pool datasets)
        later = non_null.loc[non_null.index >= 1]
        if len(later) >= 2 and (later.diff().dropna() > 0).any():
            rising_notes.append(f"Cohort {cohort_label} retention increases at a later age ({later.round(2).to_dict()}).")

    # Deterministic example customer trace (first customer with >= 2 distinct periods)
    cust_periods = work.groupby("customer")["order_period"].nunique()
    multi = sorted(cust_periods[cust_periods >= 2].index.tolist())
    sample_id = multi[0] if multi else sorted(work["customer"].unique())[0]
    sample_rows = work.loc[work["customer"] == sample_id].sort_values("date")
    sample_trace = {
        "customer_id": sample_id,
        "first_order_date": sample_rows["first_date"].iloc[0].strftime("%Y-%m-%d"),
        "cohort_period": str(sample_rows["cohort_period"].iloc[0]),
        "active_periods": sorted(sample_rows["order_period"].unique().tolist()),
        "ages": sorted(int(a) for a in sample_rows["age"].unique()),
        "distinct_orders": int(sample_rows["order"].nunique()),
    }

    if args.plot is not None:
        save_heatmap(args.plot, retention_pct, counts, args.freq)

    def frame_to_clean_dict(frame: pd.DataFrame, is_int: bool) -> dict:
        out = {}
        for idx, row in frame.iterrows():
            out[str(idx)] = {
                str(int(col)): (None if pd.isna(val) else (int(val) if is_int else round(float(val), 2)))
                for col, val in row.items()
            }
        return out

    report = {
        "meta": {
            "source": str(args.csv_path),
            "freq": args.freq,
            "rows": int(len(work)),
            "distinct_orders": int(work["order"].nunique()),
            "distinct_customers": total_customers,
            "min_date": work["date"].min().strftime("%Y-%m-%d"),
            "max_date": work["date"].max().strftime("%Y-%m-%d"),
        },
        "invariants": {
            "sum_new_equals_total_customers": bool(sum_new == total_customers),
            "age_0_all_100_pct": bool(np.allclose(retention_pct[0].to_numpy(dtype=float), 100.0)),
            "denominator_direction": "Table (Across): cohort row divided by age 0",
        },
        "new_vs_returning": {
            str(period): {
                "new": int(row["New"]),
                "returning": int(row["Returning"]),
                "active": int(row["Active"]),
            }
            for period, row in nvr.iterrows()
        },
        "cohort_counts": frame_to_clean_dict(counts, is_int=True),
        "cohort_retention_pct": frame_to_clean_dict(retention_pct, is_int=False),
        "diagnostics": {
            "left_censoring_note": (
                f"Earliest cohort {first_cohort} holds {int(cohort_sizes.iloc[0])} customers "
                f"({first_cohort_share_pct}% of all customers) and includes pre-existing buyers."
            ),
            "rising_retention_notes": rising_notes,
        },
        "sample_customer_trace": sample_trace,
    }

    text = json.dumps(report, indent=2, ensure_ascii=False)
    if args.out_json is not None:
        args.out_json.parent.mkdir(parents=True, exist_ok=True)
        args.out_json.write_text(text + "\n", encoding="utf-8")
    sys.stdout.write(text + "\n")


if __name__ == "__main__":
    main()
