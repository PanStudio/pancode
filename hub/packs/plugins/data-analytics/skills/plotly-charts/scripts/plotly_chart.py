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

    names = (
        "google-chrome",
        "google-chrome-stable",
        "chromium",
        "chromium-browser",
        "msedge",
        "brave-browser",
    )
    for name in names:
        hit = shutil.which(name)
        if hit:
            return {"found": True, "path": hit, "source": f"PATH:{name}"}

    common_paths = (
        Path("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
        Path("/Applications/Chromium.app/Contents/MacOS/Chromium"),
        Path(os.environ.get("PROGRAMFILES", "")) / "Google/Chrome/Application/chrome.exe",
        Path(os.environ.get("PROGRAMFILES(X86)", "")) / "Google/Chrome/Application/chrome.exe",
    )
    for path in common_paths:
        if str(path) and path.is_file():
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


def export_static_png(fig: object, out_png: Path, scale: float = 2.0) -> dict[str, object]:
    """Export a Plotly figure to PNG when kaleido and Chrome are both available."""
    chrome = detect_chrome()
    kaleido_ok = importlib.util.find_spec("kaleido") is not None
    if not kaleido_ok:
        return {
            "written": False,
            "path": None,
            "chrome": chrome,
            "reason": "kaleido is not installed (run `uv sync --extra export`); kept interactive HTML.",
        }
    if not chrome["found"]:
        return {
            "written": False,
            "path": None,
            "chrome": chrome,
            "reason": "no local Chrome or Chromium binary was detected; kept interactive HTML.",
        }
    out_png.parent.mkdir(parents=True, exist_ok=True)
    try:
        fig.write_image(str(out_png), scale=scale)  # type: ignore[attr-defined]
    except Exception as exc:
        return {
            "written": False,
            "path": None,
            "chrome": chrome,
            "reason": f"kaleido PNG export failed ({exc}); kept interactive HTML.",
        }
    return {
        "written": True,
        "path": str(out_png),
        "chrome": chrome,
        "reason": None,
    }


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Build and verify an interactive Plotly chart.")
    parser.add_argument("csv_path", type=Path, nargs="?", help="Path to input CSV (omit with --check-env or --fig-json)")
    parser.add_argument("--check-env", action="store_true", help="Print plotly, kaleido, and Chrome availability as JSON")
    parser.add_argument("--fig-json", type=Path, default=None, help="Export an existing Plotly figure JSON file")
    parser.add_argument("--chart", choices=("bar", "line", "hist", "scatter"), default="bar", help="Chart type for CSV mode")
    parser.add_argument("--x", dest="x_col", default=None, help="Category, date, or x-axis column")
    parser.add_argument("--y", dest="y_col", default=None, help="Measure or y-axis column")
    parser.add_argument(
        "--y-product",
        nargs=2,
        metavar=("COL_A", "COL_B"),
        default=None,
        help="Compute measure as COL_A * COL_B (for example Quantity UnitPrice)",
    )
    parser.add_argument(
        "--agg",
        choices=("sum", "mean", "count", "nunique", "none"),
        default=None,
        help="Aggregation for bar/line/entity-hist (default: sum for bar/line, none for hist/scatter)",
    )
    parser.add_argument("--group-by", default=None, help="Entity column to aggregate to before hist/scatter")
    parser.add_argument("--time-freq", choices=("D", "W", "MS", "QS", "YS"), default=None, help="Date resample frequency for line")
    parser.add_argument("--top", type=int, default=None, help="Keep top N categories by value for bar charts")
    parser.add_argument("--keep-order", action="store_true", help="Preserve natural x order instead of sorting by value")
    parser.add_argument("--title", default=None, help="Chart title")
    parser.add_argument("--x-label", default=None, help="Explicit x-axis label with units")
    parser.add_argument("--y-label", default=None, help="Explicit y-axis label with units")
    parser.add_argument("--out-html", type=Path, default=None, help="Output HTML path (for example out/chart.html)")
    parser.add_argument("--out-png", type=Path, default=None, help="Optional static PNG path (requires kaleido + Chrome)")
    parser.add_argument(
        "--include-plotlyjs",
        choices=("true", "cdn"),
        default="true",
        help="Embed plotly.js for offline viewing (true) or reference CDN (cdn)",
    )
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


def _run_fig_json_mode(args: argparse.Namespace) -> None:
    if not args.fig_json.exists():
        raise SystemExit(f"Figure JSON not found: {args.fig_json}")
    if args.out_html is None:
        raise SystemExit("--out-html is required with --fig-json.")

    import plotly.io as pio

    fig = pio.from_json(args.fig_json.read_text(encoding="utf-8"))
    args.out_html.parent.mkdir(parents=True, exist_ok=True)
    include_js: bool | str = True if args.include_plotlyjs == "true" else "cdn"
    fig.write_html(str(args.out_html), include_plotlyjs=include_js)

    png_status = export_static_png(fig, args.out_png) if args.out_png is not None else None
    report = {
        "mode": "fig_json",
        "source": str(args.fig_json),
        "trace_count": len(fig.data),
        "title": fig.layout.title.text if fig.layout.title else None,
        "html_path": str(args.out_html),
        "png": png_status,
    }
    sys.stdout.write(json.dumps(report, indent=2, ensure_ascii=False) + "\n")


def _build_csv_chart(args: argparse.Namespace) -> None:
    if args.csv_path is None or not args.csv_path.exists():
        raise SystemExit(f"Input CSV not found: {args.csv_path}")
    if args.out_html is None:
        raise SystemExit("--out-html is required.")
    if not args.x_col:
        raise SystemExit("--x is required in CSV mode.")

    import plotly.express as px

    df = pd.read_csv(args.csv_path, encoding="utf-8")
    if args.x_col not in df.columns:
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
    source_total: float | None = None
    plotted_total: float | None = None
    extremes: dict[str, object] = {}

    if args.chart == "bar":
        if not measure_name and agg != "count":
            raise SystemExit("--y or --y-product is required for bar charts unless --agg count.")
        val_col = measure_name or "_rows"
        if agg == "count":
            table = df.groupby(args.x_col, dropna=False).size().reset_index(name=val_col)
            source_total = float(source_rows)
        elif agg == "nunique":
            table = df.groupby(args.x_col, dropna=False)[val_col].nunique().reset_index(name=val_col)
            source_total = float(df[val_col].nunique())
        else:
            table = df.groupby(args.x_col, dropna=False)[val_col].agg(agg).reset_index(name=val_col)
            source_total = float(df[val_col].sum()) if agg == "sum" else None

        table[args.x_col] = table[args.x_col].fillna("(Missing)").astype(str)
        if not args.keep_order:
            table = table.sort_values(val_col, ascending=False).reset_index(drop=True)
        full_total = float(table[val_col].sum())
        if args.top is not None and args.top > 0:
            table = table.head(args.top).reset_index(drop=True)
        plotted_total = float(table[val_col].sum())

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
        idx_max = int(table[val_col].idxmax())
        idx_min = int(table[val_col].idxmin())
        extremes = {
            "max": {"category": str(table.loc[idx_max, args.x_col]), "value": round(float(table.loc[idx_max, val_col]), 4)},
            "min": {"category": str(table.loc[idx_min, args.x_col]), "value": round(float(table.loc[idx_min, val_col]), 4)},
            "table_total_before_top": round(full_total, 4),
        }

    elif args.chart == "line":
        if not measure_name and agg != "count":
            raise SystemExit("--y or --y-product is required for line charts unless --agg count.")
        val_col = measure_name or "_rows"
        work = df.copy()
        if args.time_freq is not None:
            parsed = pd.to_datetime(work[args.x_col], errors="coerce")
            if parsed.isna().any():
                raise SystemExit(f"Found {int(parsed.isna().sum())} unparseable dates in '{args.x_col}'.")
            work["_period"] = parsed.dt.to_period(args.time_freq[0]).dt.to_timestamp()
            x_key = "_period"
        else:
            x_key = args.x_col

        if agg == "count":
            table = work.groupby(x_key).size().reset_index(name=val_col)
            source_total = float(source_rows)
        elif agg == "nunique":
            table = work.groupby(x_key)[val_col].nunique().reset_index(name=val_col)
            source_total = float(work[val_col].nunique())
        else:
            table = work.groupby(x_key)[val_col].agg(agg).reset_index(name=val_col)
            source_total = float(work[val_col].sum()) if agg == "sum" else None

        table = table.sort_values(x_key).reset_index(drop=True)
        plotted_total = float(table[val_col].sum())
        title = args.title or f"{val_col} over {args.x_col}"
        fig = px.line(
            table,
            x=x_key,
            y=val_col,
            markers=True,
            title=title,
            labels={x_key: args.x_label or args.x_col, val_col: args.y_label or val_col},
        )
        idx_max = int(table[val_col].idxmax())
        idx_min = int(table[val_col].idxmin())
        extremes = {
            "max": {"x": str(table.loc[idx_max, x_key]), "value": round(float(table.loc[idx_max, val_col]), 4)},
            "min": {"x": str(table.loc[idx_min, x_key]), "value": round(float(table.loc[idx_min, val_col]), 4)},
        }

    elif args.chart == "hist":
        if args.group_by:
            if args.group_by not in df.columns:
                raise SystemExit(f"Missing --group-by column '{args.group_by}'. Found: {list(df.columns)}")
            hist_agg = agg if agg != "none" else "sum"
            table = df.groupby(args.group_by, dropna=False)[args.x_col].agg(hist_agg).reset_index(name=args.x_col)
        else:
            table = df[[args.x_col]].copy()
        table[args.x_col] = pd.to_numeric(table[args.x_col], errors="coerce").dropna()
        table = table.dropna(subset=[args.x_col]).reset_index(drop=True)
        source_total = float(len(table))
        plotted_total = float(len(table))
        title = args.title or f"Distribution of {args.x_col}"
        fig = px.histogram(
            table,
            x=args.x_col,
            title=title,
            labels={args.x_col: args.x_label or args.x_col},
        )
        fig.update_yaxes(title_text=args.y_label or "Count", rangemode="tozero")
        extremes = {
            "max": round(float(table[args.x_col].max()), 4),
            "min": round(float(table[args.x_col].min()), 4),
            "median": round(float(table[args.x_col].median()), 4),
        }

    else:  # scatter
        if not measure_name:
            raise SystemExit("--y or --y-product is required for scatter charts.")
        if args.group_by:
            if args.group_by not in df.columns:
                raise SystemExit(f"Missing --group-by column '{args.group_by}'. Found: {list(df.columns)}")
            scat_agg = agg if agg != "none" else "sum"
            table = df.groupby(args.group_by, dropna=False)[[args.x_col, measure_name]].agg(scat_agg).reset_index()
        else:
            table = df[[args.x_col, measure_name]].copy()
        table[args.x_col] = pd.to_numeric(table[args.x_col], errors="coerce")
        table[measure_name] = pd.to_numeric(table[measure_name], errors="coerce")
        table = table.dropna(subset=[args.x_col, measure_name]).reset_index(drop=True)
        source_total = float(len(table))
        plotted_total = float(len(table))
        title = args.title or f"{measure_name} vs {args.x_col}"
        fig = px.scatter(
            table,
            x=args.x_col,
            y=measure_name,
            title=title,
            labels={args.x_col: args.x_label or args.x_col, measure_name: args.y_label or measure_name},
        )
        extremes = {
            "points_plotted": int(len(table)),
            "x_range": [round(float(table[args.x_col].min()), 4), round(float(table[args.x_col].max()), 4)],
            "y_range": [round(float(table[measure_name].min()), 4), round(float(table[measure_name].max()), 4)],
        }

    fig.update_layout(template="plotly_white", margin=dict(l=20, r=20, t=55, b=35))
    args.out_html.parent.mkdir(parents=True, exist_ok=True)
    include_js: bool | str = True if args.include_plotlyjs == "true" else "cdn"
    fig.write_html(str(args.out_html), include_plotlyjs=include_js)
    png_status = export_static_png(fig, args.out_png) if args.out_png is not None else None

    diff = None
    matches = None
    if source_total is not None and plotted_total is not None and args.top is None and agg != "nunique":
        diff = round(plotted_total - source_total, 6)
        matches = abs(diff) <= 1e-4

    report = {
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
        },
        "table_preview": _preview_rows(table),
        "reconciliation": {
            "source_total": round(source_total, 4) if source_total is not None else None,
            "plotted_total": round(plotted_total, 4) if plotted_total is not None else None,
            "difference": diff,
            "matches": matches,
        },
        "extremes": extremes,
        "html_path": str(args.out_html),
        "png": png_status,
    }
    sys.stdout.write(json.dumps(report, indent=2, ensure_ascii=False) + "\n")


def main() -> None:
    args = parse_args()
    if args.check_env:
        sys.stdout.write(json.dumps(check_environment(), indent=2, ensure_ascii=False) + "\n")
        return
    if importlib.util.find_spec("plotly") is None:
        raise SystemExit("plotly is not installed in this environment (run `uv sync`).")
    if args.fig_json is not None:
        _run_fig_json_mode(args)
        return
    _build_csv_chart(args)


if __name__ == "__main__":
    main()
