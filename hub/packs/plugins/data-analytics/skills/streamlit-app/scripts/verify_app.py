#!/usr/bin/env python3
"""Verify a Streamlit app headlessly with streamlit.testing.v1.AppTest.

Runs the app entrypoint (and optionally switches to pages under pages/), applies
widget filter selections, checks for uncaught exceptions or st.error banners,
and asserts that every displayed st.metric matches independently computed
expected values within tolerance.
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import math
import re
import sys
from pathlib import Path
from typing import Any

from streamlit.testing.v1 import AppTest

SUPPORTED_WIDGETS = (
    "multiselect",
    "selectbox",
    "slider",
    "select_slider",
    "checkbox",
    "radio",
    "toggle",
    "date_input",
    "number_input",
    "text_input",
)


def parse_metric_number(raw: str) -> tuple[float | None, bool]:
    """Parse a formatted st.metric string into a float and a percent flag.

    Handles currency symbols, thousands separators, leading signs, accounting
    parentheses like '($120.50)', and trailing '%'. Returns (None, False) when
    the text cannot be parsed cleanly (for example abbreviated '1.2M' values).
    """
    text = raw.strip()
    if not text:
        return None, False
    is_pct = text.endswith("%")
    if is_pct:
        text = text[:-1].strip()
    negative = False
    if text.startswith("(") and text.endswith(")"):
        negative = True
        text = text[1:-1].strip()
    if text.startswith("-"):
        negative = not negative
        text = text[1:].strip()
    elif text.startswith("+"):
        text = text[1:].strip()
    text = re.sub(r"^[$€£¥₹]\s*", "", text)
    text = re.sub(r"\s*[$€£¥₹]$", "", text)
    text = text.replace(",", "").replace(" ", "")
    if not re.fullmatch(r"\d+(?:\.\d+)?", text):
        return None, is_pct
    val = float(text)
    if negative:
        val = -val
    return val, is_pct


def _coerce_date(value: Any) -> Any:
    if isinstance(value, str):
        return dt.date.fromisoformat(value)
    if isinstance(value, list):
        return tuple(dt.date.fromisoformat(v) if isinstance(v, str) else v for v in value)
    return value


def _find_widget(at: AppTest, widget_type: str, target: str | int) -> Any:
    if widget_type not in SUPPORTED_WIDGETS:
        raise ValueError(f"Unsupported widget type {widget_type!r}; choose from {SUPPORTED_WIDGETS}")
    collection = getattr(at, widget_type)
    if isinstance(target, int):
        return collection[target]
    if isinstance(target, str) and target.isdigit():
        return collection[int(target)]
    try:
        return collection(key=target)
    except Exception:
        pass
    for item in collection:
        if getattr(item, "label", None) == target:
            return item
    available = [
        {"key": getattr(w, "key", None), "label": getattr(w, "label", None)}
        for w in collection
    ]
    raise KeyError(f"Widget {widget_type}:{target!r} not found. Available: {available}")


def _apply_widget(at: AppTest, spec: dict[str, Any], timeout: float) -> dict[str, Any]:
    wtype = str(spec["type"])
    target = spec["key"] if "key" in spec else spec.get("target", spec.get("index", 0))
    value = spec["value"]
    widget = _find_widget(at, wtype, target)
    if wtype == "slider" and isinstance(value, (list, tuple)) and len(value) == 2:
        widget.set_range(value[0], value[1])
    elif wtype == "date_input":
        widget.set_value(_coerce_date(value))
    else:
        widget.set_value(value)
    at.run(timeout=timeout)
    return {"type": wtype, "target": target, "value": value}


def _collect_metrics(at: AppTest) -> list[dict[str, Any]]:
    rows = []
    for m in at.metric:
        num, is_pct = parse_metric_number(str(m.value))
        rows.append(
            {
                "label": str(m.label),
                "raw": str(m.value),
                "numeric": num,
                "is_percent": is_pct,
                "delta": str(m.delta) if m.delta else None,
            }
        )
    return rows


def _collect_widgets(at: AppTest) -> dict[str, list[dict[str, Any]]]:
    summary: dict[str, list[dict[str, Any]]] = {}
    for wtype in SUPPORTED_WIDGETS:
        items = getattr(at, wtype)
        if len(items) > 0:
            summary[wtype] = [
                {
                    "index": idx,
                    "key": getattr(w, "key", None),
                    "label": getattr(w, "label", None),
                    "value": repr(getattr(w, "value", None)),
                }
                for idx, w in enumerate(items)
            ]
    return summary


def run_case(
    app_path: Path,
    case: dict[str, Any],
    default_tol: float,
    default_rel_tol: float,
    timeout: float,
    allow_errors: bool,
    include_widgets: bool,
) -> dict[str, Any]:
    at = AppTest.from_file(str(app_path.resolve()), default_timeout=timeout)
    at.run(timeout=timeout)

    page = case.get("page")
    if page:
        at.switch_page(str(page))
        at.run(timeout=timeout)

    applied: list[dict[str, Any]] = []
    widget_error: str | None = None
    for wspec in case.get("widgets", []):
        try:
            applied.append(_apply_widget(at, wspec, timeout))
        except Exception as exc:
            widget_error = str(exc)
            break

    exceptions = [
        {"type": getattr(e, "type", None), "message": str(getattr(e, "message", e))}
        for e in at.exception
    ]
    errors = [str(e.value) for e in at.error]
    metrics = _collect_metrics(at)
    by_label = {m["label"]: m for m in metrics}

    case_tol = float(case.get("tol", default_tol))
    case_rel_tol = float(case.get("rel_tol", default_rel_tol))
    checks: list[dict[str, Any]] = []
    expect_map: dict[str, Any] = case.get("expect", {})

    for label, expected in expect_map.items():
        observed = by_label.get(label)
        if observed is None:
            checks.append(
                {
                    "label": label,
                    "expected": expected,
                    "observed_raw": None,
                    "observed_numeric": None,
                    "diff": None,
                    "passed": False,
                    "reason": f"metric {label!r} not rendered; found {[m['label'] for m in metrics]}",
                }
            )
            continue

        if isinstance(expected, (int, float)) and not isinstance(expected, bool):
            obs_num = observed["numeric"]
            if obs_num is None:
                checks.append(
                    {
                        "label": label,
                        "expected": expected,
                        "observed_raw": observed["raw"],
                        "observed_numeric": None,
                        "diff": None,
                        "passed": False,
                        "reason": f"could not parse numeric value from {observed['raw']!r}",
                    }
                )
                continue
            diff = obs_num - float(expected)
            ok = math.isclose(obs_num, float(expected), rel_tol=case_rel_tol, abs_tol=case_tol)
            checks.append(
                {
                    "label": label,
                    "expected": expected,
                    "observed_raw": observed["raw"],
                    "observed_numeric": obs_num,
                    "diff": round(diff, 6),
                    "passed": ok,
                    "reason": None if ok else f"diff {diff:+.6f} exceeds abs_tol={case_tol} rel_tol={case_rel_tol}",
                }
            )
        else:
            exp_str = str(expected).strip()
            obs_str = str(observed["raw"]).strip()
            ok = obs_str == exp_str
            checks.append(
                {
                    "label": label,
                    "expected": exp_str,
                    "observed_raw": obs_str,
                    "observed_numeric": observed["numeric"],
                    "diff": None,
                    "passed": ok,
                    "reason": None if ok else f"expected {exp_str!r}, got {obs_str!r}",
                }
            )

    passed = (
        widget_error is None
        and len(exceptions) == 0
        and (allow_errors or len(errors) == 0)
        and all(c["passed"] for c in checks)
    )
    result: dict[str, Any] = {
        "name": case.get("name") or (f"page:{page}" if page else "default"),
        "page": page,
        "widgets_applied": applied,
        "widget_error": widget_error,
        "exceptions": exceptions,
        "errors": errors,
        "observed_metrics": metrics,
        "checks": checks,
        "passed": passed,
    }
    if include_widgets:
        result["widgets_found"] = _collect_widgets(at)
    return result


def parse_set_flag(raw: str) -> dict[str, Any]:
    if "=" not in raw or ":" not in raw.split("=", 1)[0]:
        raise SystemExit(f"Invalid --set {raw!r}; expected TYPE:KEY_OR_INDEX=JSON_VALUE")
    lhs, rhs = raw.split("=", 1)
    wtype, target = lhs.split(":", 1)
    try:
        value = json.loads(rhs)
    except json.JSONDecodeError:
        value = rhs
    return {"type": wtype.strip(), "key": target.strip(), "value": value}


def parse_expect_flag(raw: str) -> tuple[str, Any]:
    if "=" not in raw:
        raise SystemExit(f"Invalid --expect {raw!r}; expected LABEL=VALUE")
    label, rhs = raw.split("=", 1)
    text = rhs.strip()
    try:
        num = float(text)
        value: Any = int(text) if re.fullmatch(r"[+-]?\d+", text) else num
    except ValueError:
        value = text
    return label.strip(), value


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Headless Streamlit KPI verification via AppTest.")
    parser.add_argument("app", type=Path, help="Path to the Streamlit entrypoint script (for example app.py)")
    parser.add_argument("--page", default=None, help="Optional relative page path (for example pages/1_breakdown.py)")
    parser.add_argument(
        "--set",
        dest="sets",
        action="append",
        default=[],
        help="Set widget value as TYPE:KEY_OR_INDEX=JSON_VALUE (repeatable)",
    )
    parser.add_argument(
        "--expect",
        dest="expects",
        action="append",
        default=[],
        help="Assert displayed st.metric LABEL=VALUE (repeatable)",
    )
    parser.add_argument("--spec", type=Path, default=None, help="JSON file defining multiple test cases across pages/filters")
    parser.add_argument("--tol", type=float, default=0.01, help="Absolute numeric tolerance (default 0.01)")
    parser.add_argument("--rel-tol", type=float, default=0.0, help="Relative numeric tolerance (default 0.0)")
    parser.add_argument("--timeout", type=float, default=30.0, help="Seconds before AppTest times out (default 30)")
    parser.add_argument("--allow-errors", action="store_true", help="Do not fail on rendered st.error banners")
    parser.add_argument("--list", action="store_true", help="List rendered metrics and widgets without requiring --expect")
    return parser.parse_args()


def main() -> None:
    args = parse_args()
    if not args.app.exists():
        raise SystemExit(f"Streamlit app not found: {args.app}")

    cases: list[dict[str, Any]] = []
    default_tol = args.tol
    default_rel_tol = args.rel_tol
    timeout = args.timeout

    if args.spec is not None:
        if not args.spec.exists():
            raise SystemExit(f"Spec file not found: {args.spec}")
        spec_data = json.loads(args.spec.read_text(encoding="utf-8"))
        default_tol = float(spec_data.get("default_tol", default_tol))
        default_rel_tol = float(spec_data.get("default_rel_tol", default_rel_tol))
        timeout = float(spec_data.get("timeout", timeout))
        cases.extend(spec_data.get("cases", []))

    if args.expects or args.sets or args.page or not cases:
        expect_map = dict(parse_expect_flag(item) for item in args.expects)
        widgets = [parse_set_flag(item) for item in args.sets]
        if not args.list and not expect_map and not cases:
            raise SystemExit("Supply --expect, --spec, or --list.")
        if expect_map or widgets or args.page or args.list:
            cases.append(
                {
                    "name": f"cli:{args.page}" if args.page else "cli:default",
                    "page": args.page,
                    "widgets": widgets,
                    "expect": expect_map,
                }
            )

    results = [
        run_case(
            args.app,
            case,
            default_tol=default_tol,
            default_rel_tol=default_rel_tol,
            timeout=timeout,
            allow_errors=args.allow_errors,
            include_widgets=args.list,
        )
        for case in cases
    ]
    all_passed = all(r["passed"] for r in results)
    summary = {
        "app": str(args.app),
        "cases_total": len(results),
        "cases_passed": sum(1 for r in results if r["passed"]),
        "passed": all_passed,
        "cases": results,
    }
    sys.stdout.write(json.dumps(summary, indent=2, ensure_ascii=False) + "\n")
    if not all_passed:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
