"""Say what one row of a table is, flag messy transactional lines, and map columns to levels.

For every identifier column (names ending in ID/No, or explicit --key columns)
it prints distinct counts, missing key rows, whether the identifier is unique,
and which other columns never vary within one value. It also flags exact
duplicates, missing values, cancellation/return markers, and negative or zero
values in numeric measures so every total states what it includes.

    uv run python <this script> data/orders.csv
    uv run python <this script> data/orders.csv --key "Order ID" "Customer ID"
    uv run python <this script> out/joined.csv --key "Order ID" --rows-were 1000
"""

import argparse
import json
import os
import re
import sys
from datetime import datetime, timezone
from pathlib import Path

import pandas as pd

KEY_COL = re.compile(r"(?i:(?:^|[\s_-])(?:id|no)$)|[a-z](?:ID|No)$|^[A-Z]{2,}(?:ID|NO)$")
ZERO_COL = re.compile(r"qty|quant|price|cost|amount|sales|rev", re.I)
STATUS_COL = re.compile(r"invoice|order|trans|receipt|return|cancel|status|type", re.I)
FLAG_COL = re.compile(r"return|cancel", re.I)
CANCEL_TEXT = re.compile(r"\b(?:cancel\w*|return\w*|refund\w*|credit\s*memo)\b", re.I)


def describe(frame, key):
    nulls = int(frame[key].isna().sum())
    non_null = frame.dropna(subset=[key])
    distinct = int(non_null[key].nunique())
    unique = nulls == 0 and distinct == len(frame)
    label = f"{distinct} distinct non-null values ({nulls} rows missing)" if nulls else f"{distinct} distinct values"
    lines = [f"{key!r}: {label}"]
    if unique:
        lines.append(f"  unique: every row has its own {key}, so one row is one {key}")
    elif distinct:
        per_value = len(non_null) / distinct
        max_rows = int(non_null[key].value_counts().max())
        lines.append(f"  not unique: {per_value:.2f} rows per value on average, up to {max_rows}")
        others = [c for c in frame.columns if c != key and non_null[c].nunique(dropna=False) > 1]
        if others:
            constant = non_null.groupby(key)[others].nunique(dropna=False).max()
            level = sorted(constant[constant <= 1].index, key=list(frame.columns).index)
            if level:
                lines.append(f"  fixed within one {key}: {', '.join(level)}")
                lines.append(f"  so count {key} with nunique(), and do not sum or average these over rows")
    return lines


def messy_lines(frame):
    lines = []
    missing = [(c, int(n)) for c, n in frame.isna().sum().items() if n > 0]
    if missing:
        parts = [f"{c}={n} ({n / len(frame) * 100:.1f}%)" for c, n in missing]
        lines.append(f"  missing values: {', '.join(parts)}")
    markers = []
    for col in frame.columns:
        if not STATUS_COL.search(col):
            continue
        series = frame[col]
        if pd.api.types.is_bool_dtype(series):
            count = int(series.fillna(False).sum()) if FLAG_COL.search(col) else 0
        elif not pd.api.types.is_numeric_dtype(series):
            text = series.dropna().astype(str).str.strip()
            mask = text.str.match(r"^[Cc]\d") | text.str.contains(CANCEL_TEXT)
            if FLAG_COL.search(col):
                mask = mask | text.str.fullmatch(r"(?i)y|yes|true|1")
            count = int(mask.sum())
        else:
            count = 0
        if count:
            markers.append(f"{col}={count}")
    if markers:
        lines.append(f"  cancellation/return markers: {', '.join(markers)}")
    sign_notes = []
    for col in frame.columns:
        series = frame[col]
        if pd.api.types.is_bool_dtype(series) or not pd.api.types.is_numeric_dtype(series):
            continue
        neg = int((series < 0).sum())
        zero = int((series == 0).sum()) if ZERO_COL.search(col) else 0
        bits = [*(["%d negative" % neg] if neg else []), *(["%d zero" % zero] if zero else [])]
        if bits:
            sign_notes.append(f"{col}={' and '.join(bits)}")
    if sign_notes:
        lines.append(f"  non-positive values: {'; '.join(sign_notes)}")
    return lines


def column_type(dtype):
    kind = dtype.kind
    return {"i": "integer", "u": "integer", "f": "float", "b": "boolean", "M": "date"}.get(kind, "string")


def write_dataset_fact(folder, path, frame, keys):
    """Record this table for PanCode's Data view as a pancode.board.fact/v1 file in folder: rows, columns with
    type and null count, and the grain the keys declare. Column names and counts only, never cell values."""
    dataset = {
        "name": path.stem,
        "rows": len(frame),
        "columns": [{"name": str(column)[:200], "type": column_type(frame[column].dtype), "nulls": int(frame[column].isna().sum())}
                    for column in frame.columns[:512]],
    }
    # Absolute, so it names the file wherever the script ran; a path too long for the record is left out.
    shown = os.path.abspath(path)
    if len(shown) <= 200:
        dataset["path"] = shown
    if keys:
        duplicates = int(frame.duplicated(subset=keys).sum())
        dataset["grain"] = {"keys": keys, "holds": duplicates == 0, "duplicates": duplicates}
    fact_id = re.sub(r"[^A-Za-z0-9._-]", "-", path.stem)[:80] or "dataset"
    fact = {"schema": "pancode.board.fact/v1", "kind": "dataset", "id": fact_id,
            "at": datetime.now(timezone.utc).isoformat(timespec="seconds"), "dataset": dataset}
    folder.mkdir(parents=True, exist_ok=True)
    written = folder / f"dataset-{fact_id}.json"
    temporary = written.with_suffix(".json.tmp")
    temporary.write_text(json.dumps(fact), encoding="utf-8")
    temporary.replace(written)
    return written


def main():
    sys.stdout.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("csv", type=Path)
    parser.add_argument("--key", nargs="+", help="identifier columns to test (default: columns ending in ID or No)")
    parser.add_argument("--rows-were", type=int, help="row count before a join or filter, to show fan-out or loss")
    args = parser.parse_args()
    frame = pd.read_csv(args.csv)
    keys = args.key or [column for column in frame.columns if KEY_COL.search(column)]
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
    for line in messy_lines(frame):
        print(line)
    if not keys:
        print("  no identifier column; ask what one row represents before aggregating")
    for key in keys:
        print("\n".join(describe(frame, key)))
    # PanCode sets PANCODE_BOARD_FACTS for the commands its session runs; anywhere else nothing is recorded.
    facts = os.environ.get("PANCODE_BOARD_FACTS")
    if facts:
        # The declared grain is the --key columns together; without them, the first identifier unique on its own.
        grain = args.key or next(([key] for key in keys if frame[key].notna().all() and frame[key].nunique() == len(frame)), [])
        print(f"board fact: {write_dataset_fact(Path(facts), args.csv, frame, grain)}")


if __name__ == "__main__":
    main()
