#!/usr/bin/env python3
"""Build, verify, and export interactive Plotly charts with honest defaults.

Prints the backing table and reconciliation checks before writing standalone
interactive HTML under out/. Exports static PNG via kaleido only when both
kaleido and a local Chrome or Chromium binary are detected; otherwise explains
plainly why PNG export was skipped and keeps the HTML.
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import os
import shutil
import sys
from pathlib import Path

import numpy as np
import pandas as pd


def detect_chrome() -> dict[str, str | bool | None]:
    """Detect a local Chrome or Chromium binary without downloading anything."""
    for env_key in ("BROWSER_PATH", "CHROME_PATH", "GOOGLE_CHROME_BIN"):
        candidate = os.environ.get(env_key)
        if candidate and Path(candidate).is_file():
            return {"found": True, "path": candidate, "source": f"env:{env_key}"}

    for name in ("google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "msedge", "brave-browser"):
        hit = shutil.which(name)
        if hit:
            return {"found": True, "path": hit, "source": f"PATH:{name}"}

    common_paths = (
        Path("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
        Path("/Applications/Chromium.app/Contents/MacOS/Chromium"),
        # Skip an unset variable: it would turn into a path relative to the current folder.
        *(Path(os.environ[key]) / "Google/Chrome/Application/chrome.exe"
          for key in ("PROGRAMFILES", "PROGRAMFILES(X86)") if os.environ.get(key)),
    )
    for path in common_paths:
        if path.is_file():
            return {"found": True, "path": str(path), "source": "standard_path"}

    try:
        from choreographer.browsers.chromium import Chromium  # type: ignore[import-not-found]

        found = Chromium.find_browser()
        if found:
            return {"found": True, "path": str(found), "source": "choreographer"}
    except Exception:
        pass

    return {"found": False, "path": None, "source": None}


def check_environment() -> dict[str, object]:
    """Report availability of plotly, kaleido, and local Chrome/Chromium."""
    plotly_ok = importlib.util.find_spec("plotly") is not None
    kaleido_ok = importlib.util.find_spec("kaleido") is not None
    chrome = detect_chrome()
    return {
        "plotly_installed": plotly_ok,
        "kaleido_installed": kaleido_ok,
        "chrome": chrome,
        "static_png_ready": bool(plotly_ok and kaleido_ok and chrome["found"]),
    }


def export_static_png(fig: object, out_png: Path) -> dict[str, object]:
    """Export a Plotly figure to PNG when kaleido and Chrome are both available."""
    chrome = detect_chrome()
    reason = None
    if importlib.util.find_spec("kaleido") is None:
        reason = "kaleido is not installed (run `uv sync --extra export`); kept interactive HTML."
    elif not chrome["found"]:
        reason = "no local Chrome or Chromium binary was detected; kept interactive HTML."
    else:
        out_png.parent.mkdir(parents=True, exist_ok=True)
        try:
            fig.write_image(str(out_png), scale=2.0)  # type: ignore[attr-defined]
        except Exception as exc:
            reason = f"kaleido PNG export failed ({exc}); kept interactive HTML."
    return {"written": reason is None, "path": None if reason else str(out_png), "chrome": chrome, "reason": reason}


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Build and verify an interactive Plotly chart.")
    parser.add_argument("csv_path", type=Path, nargs="?", help="Path to input CSV (omit with --check-env or --fig-json)")
    parser.add_argument("--check-env", action="store_true", help="Print plotly, kaleido, and Chrome availability as JSON")
    parser.add_argument("--fig-json", type=Path, default=None, help="Export an existing Plotly figure JSON file")
    parser.add_argument("--chart", choices=("bar", "line", "hist", "scatter"), default="bar", help="Chart type for CSV mode")
    parser.add_argument("--x", dest="x_col", default=None, help="Category, date, or x-axis column")
    parser.add_argument("--y", dest="y_col", default=None, help="Measure or y-axis column")
    parser.add_argument("--y-product", nargs=2, metavar=("COL_A", "COL_B"), default=None,
                        help="Compute measure as COL_A * COL_B (for example Quantity UnitPrice)")
    parser.add_argument("--agg", choices=("sum", "mean", "count", "nunique", "none"), default=None,
                        help="Aggregation for bar/line/entity-hist (default: sum for bar/line, none for hist/scatter)")
    parser.add_argument("--group-by", default=None, help="Entity column to aggregate to before hist/scatter")
    parser.add_argument("--time-freq", choices=("D", "W", "MS", "QS", "YS"), default=None, help="Date resample frequency for line")
    parser.add_argument("--top", type=int, default=None, help="Keep top N categories by value for bar charts")
    parser.add_argument("--keep-order", action="store_true", help="Preserve natural x order instead of sorting by value")
    parser.add_argument("--title", default=None, help="Chart title")
    parser.add_argument("--x-label", default=None, help="Explicit x-axis label with units")
    parser.add_argument("--y-label", default=None, help="Explicit y-axis label with units")
    parser.add_argument("--out-html", type=Path, default=None, help="Output HTML path (for example out/chart.html)")
    parser.add_argument("--out-png", type=Path, default=None, help="Optional static PNG path (requires kaleido + Chrome)")
    parser.add_argument("--include-plotlyjs", choices=("true", "cdn"), default="true",
                        help="Embed plotly.js for offline viewing (true) or reference CDN (cdn)")
    return parser.parse_args()


def _preview_rows(frame: pd.DataFrame) -> list[dict[str, object]]:
    if len(frame) <= 20:
        subset = frame
    else:
        subset = pd.concat([frame.head(10), frame.tail(5)], ignore_index=True)
    rows: list[dict[str, object]] = []
    for _, row in subset.iterrows():
        clean: dict[str, object] = {}
        for col, val in row.items():
            if pd.isna(val):
                clean[str(col)] = None
            elif isinstance(val, (np.floating, float)):
                clean[str(col)] = round(float(val), 4)
            elif isinstance(val, (np.integer, int)):
                clean[str(col)] = int(val)
            else:
                clean[str(col)] = str(val)
        rows.append(clean)
    return rows


def _category_labels(values: pd.Series) -> pd.Series:
    """Label categories as text, showing an ID column read as float (13694.0) as 13694."""
    if pd.api.types.is_float_dtype(values) and (values.dropna() % 1 == 0).all():
        values = values.astype("Int64")
    return values.astype("string").fillna("(Missing)")


def _extremes(table: pd.DataFrame, key: str, val_col: str, key_name: str) -> dict[str, object]:
    picks = {"max": int(table[val_col].idxmax()), "min": int(table[val_col].idxmin())}
    return {
        name: {key_name: str(table.loc[idx, key]), "value": round(float(table.loc[idx, val_col]), 4)}
        for name, idx in picks.items()
    }


def _run_fig_json_mode(args: argparse.Namespace) -> tuple[object, dict[str, object]]:
    if not args.fig_json.exists():
        raise SystemExit(f"Figure JSON not found: {args.fig_json}")
    if args.out_html is None:
        raise SystemExit("--out-html is required with --fig-json.")

    import plotly.io as pio

    fig = pio.from_json(args.fig_json.read_text(encoding="utf-8"))
    return fig, {
        "mode": "fig_json",
        "source": str(args.fig_json),
        "trace_count": len(fig.data),
        "title": fig.layout.title.text if fig.layout.title else None,
        "html_path": str(args.out_html),
    }


def _build_csv_chart(args: argparse.Namespace) -> tuple[object, dict[str, object]]:
    if args.csv_path is None or not args.csv_path.exists():
        raise SystemExit(f"Input CSV not found: {args.csv_path}")
    if args.out_html is None:
        raise SystemExit("--out-html is required.")
    hist_on_measure = args.chart == "hist" and (args.y_col or args.y_product)
    if not args.x_col and not hist_on_measure:
        raise SystemExit("--x is required in CSV mode (a histogram may use --y or --y-product instead).")
    if hist_on_measure and args.x_col:
        raise SystemExit("A histogram plots one column: pass --x, or --y/--y-product for a measure, not both.")
    if args.top is not None and args.top < 1:
        raise SystemExit("--top must be at least 1.")

    import plotly.express as px

    df = pd.read_csv(args.csv_path, encoding="utf-8", low_memory=False)
    if args.x_col and args.x_col not in df.columns:
        raise SystemExit(f"Missing column '{args.x_col}'. Found: {list(df.columns)}")

    measure_name = args.y_col
    if args.y_product is not None:
        col_a, col_b = args.y_product
        for col in (col_a, col_b):
            if col not in df.columns:
                raise SystemExit(f"Missing column '{col}'. Found: {list(df.columns)}")
        measure_name = args.y_col or f"{col_a} * {col_b}"
        df[measure_name] = pd.to_numeric(df[col_a], errors="coerce") * pd.to_numeric(df[col_b], errors="coerce")
    elif measure_name is not None:
        if measure_name not in df.columns:
            raise SystemExit(f"Missing column '{measure_name}'. Found: {list(df.columns)}")
        if args.agg not in ("count", "nunique"):
            df[measure_name] = pd.to_numeric(df[measure_name], errors="coerce")

    agg = args.agg or ("sum" if args.chart in ("bar", "line") else "none")
    source_rows = int(len(df))
    date_range: list[str] | None = None

    if args.chart in ("bar", "line"):
        if not measure_name and agg != "count":
            raise SystemExit(f"--y or --y-product is required for {args.chart} charts unless --agg count.")
        val_col = measure_name or "_rows"
        if val_col == args.x_col:
            raise SystemExit(f"--x and --y both name '{args.x_col}'; plot a measure against a different category or date column.")
        x_key = args.x_col
        if args.chart == "line" and args.time_freq is not None:
            parsed = pd.to_datetime(df[args.x_col], errors="coerce")
            if parsed.isna().any():
                raise SystemExit(f"Found {int(parsed.isna().sum())} unparseable dates in '{args.x_col}'.")
            date_range = [str(parsed.min().date()), str(parsed.max().date())]
            df["_period"] = parsed.dt.to_period(args.time_freq[0]).dt.to_timestamp()
            x_key = "_period"
        # Bars keep missing categories as "(Missing)"; lines drop rows without an x value.
        groups = df.groupby(x_key, dropna=args.chart == "line")
        if agg == "count":
            table = groups.size().reset_index(name=val_col)
            source_total = float(source_rows)
        elif agg == "nunique":
            table = groups[val_col].nunique().reset_index(name=val_col)
            source_total = float(df[val_col].nunique())
        else:
            table = groups[val_col].agg(agg).reset_index(name=val_col)
            source_total = float(df[val_col].sum()) if agg == "sum" else None
    else:
        if args.chart == "scatter" and not measure_name:
            raise SystemExit("--y or --y-product is required for scatter charts.")
        # A histogram plots the measure when one is given (for example order value per --group-by order), else --x.
        cols = [measure_name if hist_on_measure else args.x_col] if args.chart == "hist" else [args.x_col, measure_name]
        if len(set(cols)) < len(cols):
            raise SystemExit(f"--x and --y both name '{args.x_col}'; a scatter needs two different measures.")
        if args.group_by in cols:
            raise SystemExit(f"--group-by '{args.group_by}' is also the plotted column; group by an entity ID and plot a measure.")
        if args.group_by and args.group_by not in df.columns:
            raise SystemExit(f"Missing --group-by column '{args.group_by}'. Found: {list(df.columns)}")
        numeric = df[cols].apply(pd.to_numeric, errors="coerce")
        bad = {col: {"missing": int(df[col].isna().sum())} for col in cols}
        if not (args.group_by and agg in ("count", "nunique")):  # grouped counts tally raw text values
            for col in cols:
                bad[col]["not_numeric"] = int((numeric[col].isna() & df[col].notna()).sum())
        if args.group_by:
            # min_count=1 keeps an entity whose values are all missing as missing rather than 0.
            # Rows without an entity key cannot belong to an entity; they are counted, not pooled into one.
            groups = (df[cols] if agg in ("count", "nunique") else numeric).groupby(df[args.group_by], dropna=True)
            table = groups.sum(min_count=1) if agg in ("sum", "none") else groups.agg(agg)
            table = table.reset_index()
        else:
            table = numeric
        source_total = float(len(table))
        table = table.dropna(subset=cols).reset_index(drop=True)
        plotted_total = float(len(table))
        if not len(table):
            raise SystemExit(f"No numeric values to plot in {cols}: {bad}.")

    if args.chart == "bar":
        table[args.x_col] = _category_labels(table[args.x_col])
        if not args.keep_order:
            table = table.sort_values(val_col, ascending=False).reset_index(drop=True)
        table_total = plotted_total = float(table[val_col].sum())
        if args.top is not None:
            categories = int(len(table))
            table = table.head(args.top).reset_index(drop=True)
            plotted_total = float(table[val_col].sum())
            share = round(100 * plotted_total / table_total, 2) if table_total and agg in ("sum", "count") else None
            top = {"n": args.top, "of_categories": categories, "plotted_share_pct": share}

        plot_df = table.iloc[::-1] if not args.keep_order else table
        x_lbl = args.x_label or val_col
        y_lbl = args.y_label if args.y_label is not None else args.x_col
        title = args.title or f"{val_col} by {args.x_col}"
        fig = px.bar(
            plot_df,
            x=val_col,
            y=args.x_col,
            orientation="h",
            title=title,
            labels={val_col: x_lbl, args.x_col: y_lbl},
        )
        fig.update_xaxes(rangemode="tozero")
        extremes = _extremes(table, args.x_col, val_col, "category")

    elif args.chart == "line":
        table = table.sort_values(x_key).reset_index(drop=True)
        plotted_total = float(table[val_col].sum())
        title = args.title or f"{val_col} over {args.x_col}"
        labels = {x_key: args.x_label or args.x_col, val_col: args.y_label or val_col}
        fig = px.line(table, x=x_key, y=val_col, markers=True, title=title, labels=labels)
        extremes = _extremes(table, x_key, val_col, "x")

    elif args.chart == "hist":
        hist_col = cols[0]
        title = args.title or f"Distribution of {hist_col}" + (f" per {args.group_by}" if args.group_by else "")
        fig = px.histogram(table, x=hist_col, title=title, labels={hist_col: args.x_label or hist_col})
        fig.update_yaxes(title_text=args.y_label or "Count", rangemode="tozero")
        extremes = {stat: round(float(getattr(table[hist_col], stat)()), 4) for stat in ("max", "min", "median")}

    else:  # scatter
        title = args.title or f"{measure_name} vs {args.x_col}"
        labels = {args.x_col: args.x_label or args.x_col, measure_name: args.y_label or measure_name}
        fig = px.scatter(table, x=args.x_col, y=measure_name, title=title, labels=labels)
        extremes = {
            "points_plotted": int(len(table)),
            "x_range": [round(float(table[args.x_col].min()), 4), round(float(table[args.x_col].max()), 4)],
            "y_range": [round(float(table[measure_name].min()), 4), round(float(table[measure_name].max()), 4)],
        }

    fig.update_layout(template="plotly_white", margin=dict(l=20, r=20, t=55, b=35))

    diff = None
    matches = None
    if source_total is not None and agg != "nunique":
        diff = round((table_total if args.chart == "bar" else plotted_total) - source_total, 6)
        matches = abs(diff) <= 1e-4

    return fig, {
        "mode": "csv",
        "meta": {
            "source": str(args.csv_path),
            "source_rows": source_rows,
            "chart": args.chart,
            "x": args.x_col,
            "y": measure_name,
            "agg": agg,
            "group_by": args.group_by,
            "table_rows": int(len(table)),
            **({"date_range": date_range} if date_range is not None else {}),
        },
        "table_preview": _preview_rows(table),
        "reconciliation": {
            "source_total": round(source_total, 4) if source_total is not None else None,
            # With --top the full table reconciles with the source; the bars show plotted_total of it.
            **({"table_total": round(table_total, 4)} if args.chart == "bar" and args.top is not None else {}),
            "plotted_total": round(plotted_total, 4),
            "difference": diff,
            "matches": matches,
            **({"top": top} if args.chart == "bar" and args.top is not None else {}),
            **({"unit": "entities" if args.group_by else "rows", "bad_source_rows": bad} if args.chart in ("hist", "scatter") else {}),
            **({"rows_without_group_key": int(df[args.group_by].isna().sum())} if args.group_by and args.chart in ("hist", "scatter") else {}),
        },
        "extremes": extremes,
        "html_path": str(args.out_html),
    }


def main() -> None:
    args = parse_args()
    if args.check_env:
        sys.stdout.write(json.dumps(check_environment(), indent=2, ensure_ascii=False) + "\n")
        return
    if importlib.util.find_spec("plotly") is None:
        raise SystemExit("plotly is not installed in this environment (run `uv sync`).")
    fig, report = _run_fig_json_mode(args) if args.fig_json is not None else _build_csv_chart(args)
    args.out_html.parent.mkdir(parents=True, exist_ok=True)
    include_js: bool | str = True if args.include_plotlyjs == "true" else "cdn"
    fig.write_html(str(args.out_html), include_plotlyjs=include_js)  # type: ignore[attr-defined]
    report["png"] = export_static_png(fig, args.out_png) if args.out_png is not None else None
    sys.stdout.write(json.dumps(report, indent=2, ensure_ascii=False) + "\n")


if __name__ == "__main__":
    main()
