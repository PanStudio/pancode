"""Read a CSV or Excel file exported from Tableau into a clean table.

Tableau's exports are not plain CSV: a crosstab or "View Data" export from
Tableau Desktop or Tableau Public is often UTF-16 and tab separated; numbers can
carry a currency sign, thousands separators, a decimal comma (European locale) or
a percent sign; a crosstab can be wide (one column per year or month) and can
hold Grand Total rows. This script detects all of that, says what it found,
and prints (or writes with --out) a UTF-8, comma separated table with plain
numbers that pandas reads with no options.

    uv run python <this script> export.csv
    uv run python <this script> export.csv --out out/tableau_sales_by_region.csv
    uv run python <this script> export.xlsx --decimal ,
    uv run python <this script> export.csv --total-label "Subtotal" --total-label "All"
    uv run python <this script> export.csv --melt Region --name Year --value Sales
"""

import argparse
import csv
import io
import re
import sys
from pathlib import Path

TOTAL_WORDS = {"grand total", "total"}
CURRENCY = re.compile(r"[€$£]|\b(?:EUR|USD|GBP)\b", re.IGNORECASE)
SPACES = re.compile(r"[\s\u00a0\u202f']")


def decode(raw):
    if raw.startswith((b"\xff\xfe", b"\xfe\xff")):
        return raw.decode("utf-16"), "UTF-16"
    if raw.startswith(b"\xef\xbb\xbf"):
        return raw[3:].decode("utf-8"), "UTF-8 with BOM"
    if len(raw) > 1 and raw[1:2] == b"\x00":
        return raw.decode("utf-16-le"), "UTF-16 LE without BOM"
    try:
        return raw.decode("utf-8"), "UTF-8"
    except UnicodeDecodeError:
        return raw.decode("cp1253"), "cp1253"


def read_rows(path):
    if path.suffix.lower() in {".xlsx", ".xlsm"}:
        from openpyxl import load_workbook

        sheet = load_workbook(path, read_only=True, data_only=True).active
        rows = [["" if cell is None else cell for cell in row] for row in sheet.iter_rows(values_only=True)]
        return rows, f"Excel sheet '{sheet.title}'"
    text, encoding = decode(path.read_bytes())
    sample = "\n".join(text.splitlines()[:20])
    delimiter = max(["\t", ",", ";"], key=sample.count)
    names = {"\t": "tab", ",": "comma", ";": "semicolon"}
    return list(csv.reader(io.StringIO(text), delimiter=delimiter)), f"{encoding}, {names[delimiter]} separated"


def bare(cell):
    return SPACES.sub("", CURRENCY.sub("", str(cell))).rstrip("%")


def number(cell, decimal):
    """The cell as a float, or None when it is not a number; decimal is '.' or ','."""
    if isinstance(cell, (int, float)):
        return float(cell)
    percent = str(cell).strip().endswith("%")
    text = bare(cell).replace("\u2212", "-")
    if text.startswith("(") and text.endswith(")"):
        text = "-" + text[1:-1]
    text = text.replace("," if decimal == "." else ".", "").replace(decimal, ".")
    try:
        value = float(text)
    except ValueError:
        return None
    return value / 100 if percent else value


def guess_decimal(cells):
    """',' when the column's numbers use a decimal comma, else '.'."""
    comma = dot = 0
    for cell in cells:
        text = bare(cell)
        if re.fullmatch(r"-?[\d.]*\d,\d+", text) and not re.fullmatch(r"-?\d{1,3}(,\d{3})+", text):
            comma += 1
        elif re.fullmatch(r"-?[\d,]*\d\.\d+", text) and not re.fullmatch(r"-?\d{1,3}(\.\d{3})+", text):
            dot += 1
    return "," if comma > dot else "."


def clean(rows, decimal_override, total_words=TOTAL_WORDS):
    rows = [row for row in rows if any(str(cell).strip() for cell in row)]
    header, body = [str(cell).strip() for cell in rows[0]], rows[1:]
    notes, kept = [], []
    for row in body:
        if any(str(cell).strip().lower() in total_words for cell in row):
            notes.append(f"dropped a total row: {[str(cell) for cell in row]}")
        else:
            kept.append(list(row) + [""] * (len(header) - len(row)))
    columns = []
    for index, name in enumerate(header):
        cells = [row[index] for row in kept if str(row[index]).strip() != ""]
        decimal = decimal_override or guess_decimal(cells)
        numeric = bool(cells) and all(number(cell, decimal) is not None for cell in cells)
        columns.append((name, numeric, decimal))
        if numeric and any(CURRENCY.search(str(cell)) or "%" in str(cell) for cell in cells):
            notes.append(f"{name}: removed currency or percent signs")
        if numeric and decimal == ",":
            notes.append(f"{name}: read with a decimal comma")
    table = []
    for row in kept:
        out = []
        for index, (_, numeric, decimal) in enumerate(columns):
            cell = row[index]
            if numeric and str(cell).strip() != "":
                out.append(format(number(cell, decimal), ".12g"))
            else:
                out.append(str(cell).strip())
        table.append(out)
    return header, table, columns, notes


def melt(header, table, keep, name, value):
    keep_index = [header.index(column) for column in keep]
    rows = []
    for row in table:
        for index, column in enumerate(header):
            if index not in keep_index:
                rows.append([row[i] for i in keep_index] + [column, row[index]])
    return keep + [name, value], rows


def main():
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("export", type=Path, help="the file Tableau exported (.csv, .txt or .xlsx)")
    parser.add_argument("--out", type=Path, help="write the clean table here (UTF-8 CSV) instead of printing it")
    parser.add_argument("--decimal", choices=[".", ","], help="decimal separator, when the guess is wrong")
    parser.add_argument(
        "--total-label",
        action="append",
        default=[],
        metavar="TEXT",
        help="extra case-insensitive total-row label to drop (repeatable)",
    )
    parser.add_argument("--melt", nargs="+", metavar="COLUMN",
                        help="wide crosstab: keep these columns, turn every other column into rows")
    parser.add_argument("--name", default="Column", help="with --melt: the name for the former column headers")
    parser.add_argument("--value", default="Value", help="with --melt: the name for the values")
    args = parser.parse_args()
    rows, source = read_rows(args.export)
    if not rows:
        parser.exit(2, f"{args.export}: empty file\n")
    total_words = TOTAL_WORDS | {label.strip().lower() for label in args.total_label if label.strip()}
    header, table, columns, notes = clean(rows, args.decimal, total_words)
    print(f"read {args.export.name}: {source}; {len(table)} rows, {len(header)} columns", file=sys.stderr)
    for name, numeric, _ in columns:
        print(f"  {name!r}: {'number' if numeric else 'text'}", file=sys.stderr)
    for note in notes:
        print(f"  note: {note}", file=sys.stderr)
    if args.melt:
        missing = [column for column in args.melt if column not in header]
        if missing:
            parser.exit(2, f"--melt: no column {missing[0]!r}; columns are {header}\n")
        header, table = melt(header, table, args.melt, args.name, args.value)
        print(f"  melted to {len(table)} rows: {header}", file=sys.stderr)
    if args.out:
        args.out.parent.mkdir(parents=True, exist_ok=True)
        with open(args.out, "w", encoding="utf-8", newline="") as handle:
            csv.writer(handle, lineterminator="\n").writerows([header] + table)
        print(f"wrote {args.out}", file=sys.stderr)
    else:
        csv.writer(sys.stdout, lineterminator="\n").writerows([header] + table)


if __name__ == "__main__":
    main()
