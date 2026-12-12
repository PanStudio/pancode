Turn an Excel workbook into a reconciled chart and a short plain-English report without handing your numbers to guesswork. PanCode checks the spreadsheet directly with its built-in `data` tool, runs pinned Python scripts for the chart, and reconciles every total before writing the report.

::: note Version scope
Written for PanCode 0.9.10 with `plugin:data-analytics` 0.2.2. Every command and prompt below ran in an isolated workspace with an invented two-sheet stationery workbook (`data/regional-orders.xlsx`) containing `orders` and `targets` sheets.
:::

::: needs
- PanCode installed with a working model connection.
- `uv` on your `PATH` for the pinned Python environment (`pandas`, `openpyxl`, `matplotlib`, `plotly` and `jupyter`).
- A folder with your spreadsheet saved under `data/`.
:::

## Install the data-analytics pack

The bundled `plugin:data-analytics` pack adds nine analytics skills (`analysis-project`, `grain-check`, `pandas-descriptive`, `charts`, `excel`, `streamlit-app`, `tableau`, `modelling` and `customer-analytics`) and four analytics agents. You do not need to trust the pack's optional `duckdb` or `excel` MCP servers just to read an `.xlsx` workbook, plot a chart and write a Markdown report.

::: steps
### Create a folder and install the pack for this project

```sh
mkdir quarterly-report
cd quarterly-report
pancode hub install plugin:data-analytics --project
```

Installing at project scope writes the pack under `.pancode/plugins/data-analytics` and approves it for this workspace on your first project install. PanCode prints a notice that project packs never edit your user settings, so the pack's `pypi` network egress preset is not added automatically.

### Confirm the skills are available

```sh
pancode hub components --kind skill --source package
```

All nine skills appear as `available` for this folder.
:::

::: capture cli-data-analytics-setup
:::

## Start the project and inspect the workbook

Place your workbook under `data/` (for example `data/regional-orders.xlsx`), then open `pancode` in the project folder. PanCode's built-in `data` tool reads CSV, TSV, `.xlsx` and Parquet files directly without Python, so your first look needs no virtual environment.

::: steps
### Scaffold the pinned project and check the sheets

::: prompt Set up the folder and inspect the workbook
Start an analysis project in this folder while keeping data/regional-orders.xlsx intact (do not run uv sync yet). Then inspect both sheets of data/regional-orders.xlsx using the built-in data tool, check the grain of the orders sheet, and count fulfilled vs returned orders.
:::

PanCode loads the `analysis-project` skill, copies the pinned `pyproject.toml`, `uv.lock`, `.python-version`, `PANCODE.md` and `data/README.md` into the folder, creates `out/`, and leaves your workbook untouched. Using the built-in `data` tool (`inspect`, `stats` and `select`), it lists both sheets, confirms that each `order_id` is unique, flags optional blank cells in `notes`, and separates fulfilled orders from returned orders.

### Sync the pinned Python environment

Because the project install did not add the `pypi` egress preset to your sandbox, run the locked sync once in your own terminal:

```sh
uv sync --frozen
```

`uv` creates `.venv` with the exact package versions pinned in `uv.lock`. To check that `uv`, Python, `.venv`, Jupyter and `uvx` are ready at any time, ask PanCode whether the workspace is ready.
:::

## Check grain, build the chart and write the report

With `.venv` ready, ask PanCode to check the table grain, reconcile fulfilled revenue against the `targets` sheet, cross-check the result with the built-in `data` tool, save a chart under `out/`, and write a short report.

::: steps
### Run the analysis, chart and report in the same session

::: prompt Reconcile revenue, draw the chart and write the report
I ran uv sync --frozen. Now run the grain check, reconcile fulfilled revenue (excluding returned orders) against the targets sheet by region and quarter, cross-check the fulfilled total with the built-in data tool, save a clear matplotlib bar chart PNG at out/revenue-vs-targets.png, and write a short plain-English report at out/quarterly-report.md quoting only printed numbers.
:::

PanCode loads the `grain-check` and `charts` skills. The bundled `grain_report.py` script currently reads CSV files rather than `.xlsx` directly, so PanCode exports a temporary `out/orders.csv` copy of the `orders` sheet to run the grain check, confirms one row per `order_id`, and flags the returned rows.

Next, PanCode joins fulfilled order revenue one-to-one against the `targets` sheet in pandas and prints the reconciliation table. It then checks the grand total and every quarter-region sum against the built-in `data` tool (`sum:units*unit_price` filtered to fulfilled orders).

With the totals matching, PanCode saves `out/revenue-vs-targets.png` with zero-based bars, explicit units, value labels and a subtitle stating the excluded returns. It reads the PNG back to verify legibility, then writes `out/quarterly-report.md` quoting only printed figures and caveats such as a partial final quarter.
:::

## Review on the Board and export your prompts

Inside an interactive session, press `Alt+4` or run `/board` to open the Board panel. The **Data** view shows the dataset fact recorded by `grain_report.py`, and the **Chart** view previews figures written under `out/`. In the desktop app (`pancode gui`), the same views appear in the task's Board drill-in.

To attach a reproducible prompt trail to your report, export only your prompts (with timestamps and models, and no tool dumps):

```sh
pancode session prompts --out out/prompts.md
```

Inside a live session, `/export --prompts out/prompts.md` writes the same file.

::: result What this workflow establishes
Your raw workbook in `data/` stays untouched, every headline total is cross-checked between pandas and PanCode's built-in `data` tool, the chart under `out/` matches the printed backing table, and `out/quarterly-report.md` states its scope, exclusions and caveats beside the numbers.
:::

::: limits
- The bundled `grain_report.py` script reads CSV files today and raises a decode error on `.xlsx` files directly, so Excel workbooks need a CSV copy of the sheet first, and the Board's dataset fact then points at that CSV copy.
- `pancode session prompts` lists files changed by PanCode's own file tools (such as `out/quarterly-report.md`), not files written inside Python scripts run through bash (such as `out/revenue-vs-targets.png`).
- Installing `plugin:data-analytics --project` does not grant the `pypi` egress preset in user settings; run `uv sync --frozen` in your own terminal or add the preset explicitly when you want sandboxed commands to reach PyPI.
- If you later want DuckDB SQL or formatted `.xlsx` workbook writing through the pack's optional MCP servers, trust them explicitly with `pancode mcp trust duckdb` and `pancode mcp trust excel`.
:::

::: next
- [Data analytics guide](/docs/guide/analytics.html)
- [Use panels, files and the Board](/tutorials/panels-files-and-the-board.html)
- [Add skills and plugins from PanHub](/tutorials/add-skills-and-plugins-deliberately.html)
- [PanHub guide](/docs/guide/panhub.html)
:::
