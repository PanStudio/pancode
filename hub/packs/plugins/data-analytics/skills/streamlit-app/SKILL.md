---
name: streamlit-app
description: "Builds and verifies single-page and multi-page (pages/) Streamlit analytics dashboards with cached data loading, sidebar filters, KPI metrics, Plotly charts, and .streamlit/config.toml theming, enforcing headless KPI verification via streamlit.testing.v1.AppTest against independent pandas calculations. Not for standalone HTML charts (use plotly-charts) or static matplotlib figures (use chart-check)."
triggers:
  - streamlit
  - streamlit dashboard
  - analytics dashboard
  - interactive dashboard
  - multipage streamlit
  - apptest
---

# Build and verify a Streamlit analytics dashboard

Every KPI displayed in a Streamlit dashboard must match an independent pandas calculation for the exact same filters, verified headlessly with `streamlit.testing.v1.AppTest` before shipping.

## 1. Project structure and theming

Use one file (`app.py`) for a focused single-view dashboard, or a `pages/` layout when views answer distinct questions:

```text
app.py                  # entrypoint (overview page)
pages/
  1_breakdown.py        # secondary view
data_helpers.py         # shared cached loader, filter helper, and grain rules
.streamlit/
  config.toml           # light theme, accent color, font
```

Put shared theme settings in `.streamlit/config.toml` so styling stays out of Python code:

```toml
[theme]
primaryColor = "#1f4e79"
backgroundColor = "#ffffff"
secondaryBackgroundColor = "#f4f6f9"
textColor = "#1a1a1a"
font = "sans serif"
```

## 2. Cache data safely and filter once

Always pass the file's modification timestamp into `@st.cache_data` so replacing or updating the CSV invalidates the cache automatically:

```python
from pathlib import Path
import pandas as pd
import streamlit as st

@st.cache_data
def load_table(path_str: str, mtime_ns: int) -> pd.DataFrame:
    return pd.read_csv(path_str, encoding="utf-8")

def get_data(path: Path) -> pd.DataFrame:
    return load_table(str(path), path.stat().st_mtime_ns)
```

Compute sidebar filters once, produce a single `filtered` DataFrame, and drive **every** `st.metric`, table, and `st.plotly_chart(fig, width="stretch")` from `filtered`. Show the active row count and entity count (for example distinct orders) beside the KPIs so grain stays visible.

For multi-page apps (`pages/`), keep filter selections alive across page switches by mirroring them into non-widget `st.session_state` keys (for example `state_region`) inside a shared `render_sidebar(df)` helper called on every page, because Streamlit clears widget keys that are not rendered on the current page.

## 3. Verify every KPI headlessly with AppTest (mandatory)

Never ship a dashboard without running `<base_dir>/scripts/verify_app.py`, which drives `streamlit.testing.v1.AppTest` headlessly, catches uncaught exceptions and `st.error` banners, applies filter widgets, switches pages, and asserts every displayed `st.metric` equals your independently computed pandas value:

```bash
# Inspect rendered metrics and widgets on a page
uv run python <base_dir>/scripts/verify_app.py app.py --list

# Verify default and filtered KPIs from the CLI
uv run python <base_dir>/scripts/verify_app.py app.py \
  --set multiselect:region='["West"]' \
  --expect "Total Revenue=725457.82" \
  --expect "Distinct Orders=1611" \
  --tol 0.01

# Verify multiple pages and filter states with a JSON spec
uv run python <base_dir>/scripts/verify_app.py app.py --spec out/dashboard_checks.json
```

Compute the expected numbers in a separate pandas snippet directly from the raw CSV (never by importing calculation helpers from the app), verify both the default view and at least one filtered state per page, and report the exact command and results.

## 4. Run the app for the user

Once AppTest passes, hand the user the exact launch command to run in their own terminal:

```bash
uv run streamlit run app.py --server.headless true --server.port 8501
```

A server started inside a sandboxed agent shell cannot be reached from the host browser, so verify with `AppTest` instead of leaving a background server running.

## 5. Common traps to audit

- **KPIs computed on the unfiltered frame:** `st.metric` stays frozen when sidebar filters change. Always test at least one narrowed filter in `verify_app.py`.
- **Stale `@st.cache_data` after data edits:** caching only on the filename returns old rows when the file changes on disk. Always include `stat().st_mtime_ns` in the cache key.
- **Lost widget state across pages:** raw widget `key=` values reset when navigating between `pages/` files. Mirror them into separate persistent `st.session_state` keys.
- **Lossy KPI abbreviations:** displaying `$1.2M` hides material discrepancies during reconciliation. Show full formatted figures (with commas and two decimals for currency) on verified KPI cards.
