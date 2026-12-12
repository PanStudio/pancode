"""Say what one row of a table is, flag messy transactional lines, and map columns to levels.

For every identifier column (names ending in ID/No, or explicit --key columns)
it prints distinct counts, missing key rows, whether the identifier is unique,
and which other columns never vary within one value. It also flags exact
duplicates, missing values, cancellation/return markers, and negative or zero
values in numeric measures so every total states what it includes.

    uv run python <this script> data/orders.csv
    uv run python <this script> data/orders.xlsx --sheet orders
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
MEASURE_COL = re.compile(r"qty|quant|price|cost|amount|sales|rev|profit|total|net|gross", re.I)
ZERO_COL = re.compile(r"qty|quant|price|cost|amount|sales|rev", re.I)
STATUS_COL = re.compile(r"invoice|order|trans|receipt|return|cancel|status|type", re.I)
FLAG_COL = re.compile(r"return|cancel", re.I)
CANCEL_TEXT = re.compile(r"\b(?:cancel(?:led|ed|lation)?|return(?:ed|s)?|refund(?:ed|s)?|credit\s*memo)\b", re.I)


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


def messy_lines(frame, cancel_cols=None, measure_cols=None):
    lines = []
    missing = [f"{c}={n} ({n / len(frame) * 100:.1f}%)" for c, n in frame.isna().sum().items() if n > 0]
    if missing:
        lines.append(f"  missing values: {', '.join(missing)}")
    markers = []
    for col in (cancel_cols if cancel_cols is not None else filter(STATUS_COL.search, frame.columns)):
        series = frame[col]
        # bool is also a numeric dtype, so test it first.
        if pd.api.types.is_bool_dtype(series):
            count = int(series.fillna(False).sum()) if (cancel_cols is not None or FLAG_COL.search(col)) else 0
        elif pd.api.types.is_numeric_dtype(series):
            continue
        else:
            text = series.dropna().astype(str).str.strip()
            mask = text.str.contains(CANCEL_TEXT)
            c_prefix = text.str.match(r"^[Cc]\d")
            # A C-digit prefix is only a cancellation candidate when not every row shares it, unless named.
            if cancel_cols is not None or 0 < int(c_prefix.sum()) < len(text):
                mask = mask | c_prefix
            if cancel_cols is not None or FLAG_COL.search(col):
                mask = mask | text.str.fullmatch(r"(?i)y|yes|true|1")
            count = int(mask.sum())
        if count:
            markers.append(f"{col}={count}")
    if markers:
        lines.append(f"  cancellation/return candidates (confirm): {', '.join(markers)}")
    sign_notes = []
    for col in (measure_cols if measure_cols is not None else filter(MEASURE_COL.search, frame.columns)):
        series = frame[col]
        if pd.api.types.is_bool_dtype(series) or not pd.api.types.is_numeric_dtype(series):
            continue
        neg = int((series < 0).sum())
        zero = int((series == 0).sum()) if (measure_cols is not None or ZERO_COL.search(col)) else 0
        bits = [f"{n} {word}" for n, word in ((neg, "negative"), (zero, "zero")) if n]
        if bits:
            sign_notes.append(f"{col}={' and '.join(bits)}")
    if sign_notes:
        lines.append(f"  non-positive measures: {'; '.join(sign_notes)}")
    return lines


def column_type(dtype):
    kind = dtype.kind
    return {"i": "integer", "u": "integer", "f": "float", "b": "boolean", "M": "date"}.get(kind, "string")


def load_table(path, sheet, parser):
    """Read a CSV file or one sheet of an Excel (.xlsx/.xlsm) workbook."""
    if path.suffix.lower() in {".xlsx", ".xlsm"}:
        with pd.ExcelFile(path, engine="openpyxl") as excel:
            sheets = excel.sheet_names
            if sheet is not None:
                if sheet not in sheets:
                    parser.exit(2, f"{path.name}: no sheet {sheet!r}; sheets are {sheets}\n")
                selected = sheet
            elif len(sheets) == 1:
                selected = sheets[0]
            elif len(sheets) == 0:
                parser.exit(2, f"{path.name}: workbook has no sheets\n")
            else:
                parser.exit(2, f"{path.name} has {len(sheets)} sheets ({', '.join(sheets)}); pass --sheet <name>\n")
            return pd.read_excel(excel, sheet_name=selected), selected
    if sheet is not None:
        parser.exit(2, f"--sheet applies to Excel workbooks, not {path.name}\n")
    return pd.read_csv(path, low_memory=False), None


def write_dataset_fact(folder, path, frame, keys, sheet=None):
    """Record this table for PanCode's Data view as a pancode.board.fact/v1 file in folder: rows, columns with
    type and null count, and the grain the keys declare. Column names and counts only, never cell values."""
    name = f"{path.stem} ({sheet})"[:200] if sheet else path.stem[:200]
    dataset = {
        "name": name,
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
    raw_id = f"{path.stem}-{sheet}" if sheet else path.stem
    fact_id = re.sub(r"[^A-Za-z0-9._-]", "-", raw_id).lstrip("._-")[:80] or "dataset"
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
    parser.add_argument("path", type=Path, help="CSV file or Excel (.xlsx/.xlsm) workbook")
    parser.add_argument("--sheet", help="Excel sheet name (required when a workbook has more than one sheet)")
    parser.add_argument("--key", nargs="+", help="identifier columns to test (default: columns ending in ID or No)")
    parser.add_argument("--cancel-col", nargs="+", help="columns to scan for cancellation/return candidates")
    parser.add_argument("--measure", nargs="+", help="numeric quantity/price/amount columns to check for negatives or zeros")
    parser.add_argument("--rows-were", type=int, help="row count before a join or filter, to show fan-out or loss")
    args = parser.parse_args()
    frame, sheet = load_table(args.path, args.sheet, parser)
    keys = args.key or [column for column in frame.columns if KEY_COL.search(column)]
    checked = [*(keys or []), *(args.cancel_col or []), *(args.measure or [])]
    missing = [col for col in checked if col not in frame.columns]
    if missing:
        parser.exit(2, f"no column {missing[0]!r}; columns are {list(frame.columns)}\n")
    label = f"{args.path.name} [{sheet}]" if sheet else args.path.name
    print(f"{label}: {len(frame)} rows, {len(frame.columns)} columns")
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
    for line in messy_lines(frame, args.cancel_col, args.measure):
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
        print(f"board fact: {write_dataset_fact(Path(facts), args.path, frame, grain, sheet=sheet)}")


if __name__ == "__main__":
    main()
