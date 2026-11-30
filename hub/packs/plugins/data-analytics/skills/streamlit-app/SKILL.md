---
name: streamlit-app
description: "Build a Streamlit dashboard and verify every KPI headlessly (verify_app.py): cached loading, sidebar filters, KPI cards, Plotly charts, multipage state and branding. Not for single charts; use charts."
triggers:
  - streamlit
  - streamlit dashboard
  - build a dashboard
  - kpi dashboard
  - analytics dashboard
  - interactive dashboard
  - multipage streamlit
  - multipage dashboard
  - dashboard branding
  - streamlit theme
  - apptest
---

# Build and verify a Streamlit analytics dashboard

Profile raw inputs and check baseline/filtered KPIs with PanCode's built-in `data` tool first (`op="inspect"` for `.xlsx` sheets; `op="stats"` with `where`, `group_by` and `aggregates` such as `sum:Quantity*UnitPrice` and `count_distinct:InvoiceNo`, checking `complete: true` and `distinctEstimated`, passing `date_format` if dates are ambiguous; never take counts from early-stopping `op="select"`). Every KPI displayed in a Streamlit dashboard must match an independent calculation for the exact same filters, verified headlessly with `streamlit.testing.v1.AppTest` before shipping.

## 1. Project structure, theming and branding

Use one file (`app.py`) for a focused single-view dashboard, or a `pages/` layout when views answer distinct questions:

```text
app.py                  # entrypoint (overview page)
pages/
  1_breakdown.py        # secondary view
data_helpers.py         # cached loader, grain/metric rules, sidebar, brand palette & formatters
logo.png                # optional brand mark for st.logo()
.streamlit/config.toml  # theme tokens (colors, font)
```

Put shared theme tokens in `.streamlit/config.toml` with accessible contrast, and keep custom CSS hacks out:

```toml
[theme]
base = "light"
primaryColor = "#1f4e79"
backgroundColor = "#ffffff"
secondaryBackgroundColor = "#f4f6f9"
textColor = "#1a1a1a"
font = "sans serif"
```

Apply one consistent brand across every page from `data_helpers.py`: call `st.set_page_config(page_title=..., page_icon=..., layout="wide")` first on every page; show `st.logo("logo.png")` when a logo file exists; open each page with a title and `st.caption(...)` stating scope, currency and date span; group KPIs inside `st.columns` / `st.container(border=True)`; share one `BRAND_COLORS` palette, `apply_brand_layout(fig)` helper (`template="plotly_white"`, matching `primaryColor`, units on axes/hover) and number formatters so charts and KPIs never clash; close with a short methodology/caveat footer (grain, cancellations, partial periods).

## 2. Cache data safely, filter once and persist state across pages

Pass the file's modification timestamp into `@st.cache_data` so replacing the CSV invalidates the cache, and parse dates and IDs explicitly:

```python
from pathlib import Path
import pandas as pd
import streamlit as st

@st.cache_data
def load_table(path_str: str, mtime_ns: int) -> pd.DataFrame:
    return pd.read_csv(path_str, encoding="utf-8", dtype={"InvoiceNo": "string", "StockCode": "string", "CustomerID": "Int64"}, parse_dates=["InvoiceDate"])

def get_data(path: Path) -> pd.DataFrame:
    return load_table(str(path), path.stat().st_mtime_ns)
```

Compute sidebar filters once (`multiselect`, `date_input`, `checkbox`/`toggle`), guard empty filter results (`if filtered.empty: st.warning("No rows match these filters."); st.stop()`), and drive **every** `st.metric`, `st.plotly_chart(fig, width="stretch")`, and backing `st.expander("Data table")` / `st.download_button` from `filtered`. Show active row and distinct entity counts beside KPIs so grain stays visible, and format KPI values in full (thousands separators, two decimals, currency symbol or ISO code such as `GBP`/`EUR` — never abbreviated `$1.2M`, which hides discrepancies).

For multi-page apps (`pages/`), keep filters alive across page switches by mirroring selections into non-widget `st.session_state` keys inside `render_sidebar(df)` (seed the widget from `st.session_state["state_country"]` and update it via `on_change`), because Streamlit clears widget keys not rendered on the current page.

## 3. Verify every KPI headlessly with AppTest (mandatory)

Never ship a dashboard without running `<base_dir>/scripts/verify_app.py`, which drives `streamlit.testing.v1.AppTest` headlessly, catches uncaught exceptions and `st.error` banners, applies filter widgets, switches pages (`--page` or `{"type": "switch_page", "value": "pages/1_breakdown.py"}` inside `--spec` `widgets` to prove cross-page state persists), parses currency symbols and ISO codes (`GBP`, `EUR`, `USD`), and asserts every `st.metric` equals your independently computed value:

```bash
uv run python <base_dir>/scripts/verify_app.py app.py --list
uv run python <base_dir>/scripts/verify_app.py app.py \
  --set multiselect:region='["North"]' \
  --expect "Total Revenue=123456.78" --expect "Distinct Orders=789" --tol 0.01
uv run python <base_dir>/scripts/verify_app.py app.py --spec out/dashboard_checks.json
```

Compute expected numbers independently from the raw file (via `data(op="stats")` when `complete: true` and filters map to `where`, or a standalone pandas snippet — never importing app helpers), verify the default view and at least one filtered state per page (plus a cross-page switch on multi-page apps), and report the command and results.

## 4. Run the app for the user

Once AppTest passes, hand the user the exact launch command to run in their own terminal:

```bash
uv run streamlit run app.py --server.headless true --server.port 8501
```

A server started inside a sandboxed agent shell cannot be reached from the host browser, so verify with `AppTest` instead of leaving a background server running.
