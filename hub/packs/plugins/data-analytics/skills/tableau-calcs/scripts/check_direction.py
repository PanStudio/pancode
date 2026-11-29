#!/usr/bin/env python3
"""Compare Tableau Compute Using directions (Table Across, Table Down, Table Entire).

Builds a 2D pivot table from a transaction CSV and computes pct_of_total, running_sum,
or lookup_first along Table (Across), Table (Down), and (where defined) Table (Entire),
so discrepancies between Tableau Web Authoring and pandas are diagnosed immediately.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import numpy as np
import pandas as pd


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Compute Table Across, Table Down, and Table Entire matrices.")
    parser.add_argument("csv_path", type=Path, help="Path to transaction CSV")
    parser.add_argument("--rows", required=True, help="Row dimension column name")
    parser.add_argument("--cols", required=True, help="Column dimension column name")
    parser.add_argument("--value", required=True, help="Measure or ID column to aggregate")
    parser.add_argument("--agg", choices=("sum", "countd", "mean", "count"), default="sum", help="Aggregation function")
    parser.add_argument(
        "--calc",
        choices=("pct_of_total", "running_sum", "lookup_first"),
        default="pct_of_total",
        help="Table calculation to compare across directions",
    )
    parser.add_argument("--decimals", type=int, default=2, help="Rounding decimals for output")
    return parser.parse_args()


def to_dict(frame: pd.DataFrame, decimals: int) -> dict:
    out = {}
    for idx, row in frame.iterrows():
        out[str(idx)] = {
            str(col): (None if pd.isna(val) else round(float(val), decimals))
            for col, val in row.items()
        }
    return out


def main() -> None:
    args = parse_args()
    if not args.csv_path.exists():
        raise SystemExit(f"Input CSV not found: {args.csv_path}")

    df = pd.read_csv(args.csv_path, encoding="utf-8")
    for col in (args.rows, args.cols, args.value):
        if col not in df.columns:
            raise SystemExit(f"Missing column '{col}' in {args.csv_path}. Found: {list(df.columns)}")

    agg_map = {"sum": "sum", "countd": "nunique", "mean": "mean", "count": "count"}
    piv = df.pivot_table(
        index=args.rows,
        columns=args.cols,
        values=args.value,
        aggfunc=agg_map[args.agg],
    ).sort_index(axis=0).sort_index(axis=1)

    result: dict = {
        "meta": {
            "source": str(args.csv_path),
            "rows": args.rows,
            "cols": args.cols,
            "value": args.value,
            "agg": args.agg,
            "calc": args.calc,
        },
        "base_table": to_dict(piv, args.decimals),
    }

    if args.calc == "pct_of_total":
        row_sums = piv.sum(axis=1).replace(0, np.nan)
        col_sums = piv.sum(axis=0).replace(0, np.nan)
        grand = float(piv.to_numpy(dtype=float)[~np.isnan(piv.to_numpy(dtype=float))].sum())
        result["table_across_pct"] = to_dict(piv.div(row_sums, axis=0) * 100.0, args.decimals)
        result["table_down_pct"] = to_dict(piv.div(col_sums, axis=1) * 100.0, args.decimals)
        result["table_entire_pct"] = to_dict((piv / grand * 100.0) if grand != 0 else piv * np.nan, args.decimals)
    elif args.calc == "running_sum":
        result["table_across"] = to_dict(piv.cumsum(axis=1), args.decimals)
        result["table_down"] = to_dict(piv.cumsum(axis=0), args.decimals)
    elif args.calc == "lookup_first":
        first_col = piv.iloc[:, 0].replace(0, np.nan)
        first_row = piv.iloc[0, :].replace(0, np.nan)
        result["table_across_pct"] = to_dict(piv.div(first_col, axis=0) * 100.0, args.decimals)
        result["table_down_pct"] = to_dict(piv.div(first_row, axis=1) * 100.0, args.decimals)

    sys.stdout.write(json.dumps(result, indent=2, ensure_ascii=False) + "\n")


if __name__ == "__main__":
    main()
