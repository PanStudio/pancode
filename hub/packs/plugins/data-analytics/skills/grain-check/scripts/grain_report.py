"""Say what one row of a table is, and which columns belong to which level.

For every identifier column (a name ending in "ID", or the --key columns you
name) it prints how many distinct values there are, whether the identifier is
unique per row, and which other columns never change within one value of it:
those columns describe that level (the order, the customer, the product), so
summing them over rows counts the same thing several times.

    uv run python <this script> data/orders.csv
    uv run python <this script> data/orders.csv --key "Order ID" "Customer ID"
    uv run python <this script> out/joined.csv --key "Order ID" --rows-were 1000
"""

import argparse
import sys
from pathlib import Path

import pandas as pd


def describe(frame, key):
    distinct = frame[key].nunique(dropna=False)
    unique = distinct == len(frame)
    per_value = len(frame) / distinct if distinct else 0
    others = [column for column in frame.columns if column != key and frame[column].nunique(dropna=False) > 1]
    constant = frame.groupby(key, dropna=False)[others].nunique(dropna=False).max()
    level = sorted(constant[constant <= 1].index, key=list(frame.columns).index)
    lines = [f"{key!r}: {distinct} distinct values"]
    if unique:
        lines.append(f"  unique: every row has its own {key}, so one row is one {key}")
    else:
        lines.append(f"  not unique: {per_value:.2f} rows per value on average, "
                     f"up to {frame[key].value_counts(dropna=False).max()}")
        if level:
            lines.append(f"  fixed within one {key}: {', '.join(level)}")
            lines.append(f"  so count {key} with nunique(), and do not sum or average these over rows")
    return lines


def main():
    sys.stdout.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("csv", type=Path)
    parser.add_argument("--key", nargs="+", help="identifier columns to test (default: every column ending in ID)")
    parser.add_argument("--rows-were", type=int, help="row count before a join or filter, to show fan-out or loss")
    args = parser.parse_args()
    frame = pd.read_csv(args.csv)
    keys = args.key or [column for column in frame.columns if column.upper().endswith("ID")]
    missing = [key for key in keys if key not in frame.columns]
    if missing:
        parser.exit(2, f"no column {missing[0]!r}; columns are {list(frame.columns)}\n")
    print(f"{args.csv.name}: {len(frame)} rows, {len(frame.columns)} columns")
    if args.rows_were is not None and args.rows_were != len(frame):
        change = len(frame) - args.rows_were
        print(f"  {abs(change)} rows {'more' if change > 0 else 'fewer'} than the {args.rows_were} before: "
              f"{'a join matched some rows more than once' if change > 0 else 'rows were dropped'}")
    duplicates = int(frame.duplicated().sum())
    if duplicates:
        print(f"  {duplicates} rows are exact copies of an earlier row")
    same = [column for column in frame.columns if frame[column].nunique(dropna=False) == 1]
    if same:
        print(f"  the same value on every row: {', '.join(same)}")
    if not keys:
        print("  no identifier column; ask what one row represents before aggregating")
    for key in keys:
        print("\n".join(describe(frame, key)))


if __name__ == "__main__":
    main()
