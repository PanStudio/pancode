::: needs
- PanCode installed with a working model connection.
- `uv` on your `PATH` for the pinned Python environment (`pandas`, `openpyxl`, `matplotlib`, `plotly` and `jupyter`).
- An orders workbook with sheets named `orders` and `targets`. Adapt the paths, column names and status values below to your own data.
:::

## Install the data-analytics pack

The built-in `data` tool can read a workbook without a plugin. Install `plugin:data-analytics` for the project template, charting and checks. You do not need the optional MCP servers for this task.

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

Check that `analysis-project` and `grain-check` are available in this folder.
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

Check for `pyproject.toml`, `uv.lock`, `.python-version` and `out/`. Confirm what one row represents. If an `order_id` appears on several lines, counting rows will overstate the number of orders.

### Install the pinned dependencies

Because the project install did not add the `pypi` egress preset to your sandbox, run the locked sync once in your own terminal:

```sh
uv sync --frozen
```

`uv` creates `.venv` with the exact package versions pinned in `uv.lock`. To check that `uv`, Python, `.venv`, Jupyter and `uvx` are ready at any time, ask PanCode whether the workspace is ready.
:::

## Check grain, build the chart and write the report

::: prompt Reconcile revenue, draw the chart and write the report
I ran uv sync --frozen. Now run the grain check, reconcile fulfilled revenue (excluding returned orders) against the targets sheet by region and quarter, cross-check the fulfilled total with the built-in data tool, save a clear matplotlib bar chart PNG at out/revenue-vs-targets.png, and write a short plain-English report at out/quarterly-report.md quoting only printed numbers.
:::

Before sharing the report, compare the regional totals with the grand total and verify that returns were excluded. Check `complete: true` on the `data` result. If PanCode stopped partway through the workbook, do not report those totals.

## Review on the Board and export your prompts

Inside an interactive session, press `Alt+4` or run `/board` to open the Board panel. The **Data** view shows the dataset fact recorded by `grain_report.py`, and the **Chart** view previews figures written under `out/`. In the web app (`pancode gui`), the same views appear in the task's Board drill-in.

To attach a reproducible prompt trail to your report, export only your prompts (with timestamps and models, and no tool dumps):

```sh
pancode session prompts --out out/prompts.md
```

Inside a live session, `/export --prompts out/prompts.md` writes the same file.

::: limits
- `pancode session prompts` lists files changed by PanCode's own file tools (such as `out/quarterly-report.md`), not files written inside Python scripts run through bash (such as `out/revenue-vs-targets.png`).
- Installing `plugin:data-analytics --project` does not grant the `pypi` egress preset in user settings; run `uv sync --frozen` in your own terminal or add the preset explicitly when you want sandboxed commands to reach PyPI.
- If you later want DuckDB SQL or formatted `.xlsx` workbook writing through the pack's optional MCP servers, trust them explicitly with `pancode mcp trust duckdb` and `pancode mcp trust excel`.
:::
