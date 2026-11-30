# Changelog

## 0.9.5 - 2026-11-30

### Data tool and data analytics

- The built-in `data` tool runs one streaming tabular query engine across CSV, TSV, `.xlsx` and Parquet. `op: "stats"` profiles every selected column (present counts, nulls, missing-value sentinels `NA`, `N/A`, `n/a`, `#N/A`, `NaN`, `nan`, `null`, `NULL`, `None`, `<NA>`, `-` and `.xlsx` error cells counted apart with a note, `distinct` exact up to 100,000 per column or group and 4,000,000 across one call and then a flagged HyperLogLog estimate with ~0.8% standard error and up to ~2.5% error, top 5 values, numeric `min`, `max`, `mean`, `sum` and population `std`, and earliest and latest dates). With `aggregates` (`count`, `count:col`, `count_distinct:col`, `sum:col`, `mean:col`, `min:col`, `max:col`, including `A*B` per-row products) and optional `group_by` (up to 100,000 groups, sorted by `order_by` with groups whose ordering aggregate is null last), `op: "stats"` returns grouped rows plus a reconciled `total` row, or `total` alone when `group_by` is omitted (so `aggregates: ["count"]` gives an exact filtered count).
- `data` `op: "select"` accepts `where` and `date_format` on CSV, TSV, `.xlsx` and Parquet (`eq`, `ne`, `in`, `lt`, `lte`, `gt`, `gte`, `is_null`, `starts_with`, `contains`; a bare value means `eq`, an array means `in`, `null` means `is_null`, and string operators test the original cell text before normalization). A filtered `select` that stops early at `limit` sets `complete: false` and `rowsMatched: null` and points to `op: "stats"` with `aggregates: ["count"]` for the exact match count.
- Tabular sums, means and standard deviations use exact decimal arithmetic, including Parquet `DECIMAL` columns. Pure numbers compare and group by value (`17850.0` equals `17850`, while leading-zero strings like `00123` stay text); in columns that also hold text, values key as text so exponent-shaped identifiers (`15E02`) are not coerced, while `sum`, `mean` and numeric `where` bounds still read plain numbers. `stats` flags a day/month date column whose values never settle which field is the day, and `where` or `min`/`max` on it is refused, showing both date orders, until `date_format` is passed. An all-numeric first row read as data under `header: "auto"` adds a note.
- `.xlsx` joins the `data` tool's formats (`table` or `sheet` selects the sheet, defaulting to the first) through a streaming zip64 reader in bounded memory. `op: "inspect"` keeps Excel date serials as stored, while `op: "stats"` and `op: "select"` convert date-styled serials to ISO dates (`view.converted: true`), read elapsed duration formats (`[h]`, `[mm]`, `[ss]`) as durations ordered by elapsed time, skip all-empty rows anywhere in a sheet, and skip error cells as missing with a note.
- Parquet `op: "stats"` and `where`-filtered `op: "select"` format `TIME` columns as readable times for all units, skip nested columns with a note on default queries (refusing with an actionable message if named explicitly), and enforce `max_bytes` in batches inside single row groups. Parquet `op: "stats"` uses the tabular query engine rather than returning `argmin`, `argmax` or a row window.
- `plugin:data-analytics` 0.2.0 consolidates into nine skills (`analysis-project` with read-only `check_workspace.py` and notebook layout, `grain-check`, `pandas-descriptive`, `excel`, `charts` with `plotly_chart.py`, `streamlit-app` with headless `AppTest` verification through `verify_app.py`, `tableau` with GBP export support, `modelling`, and `customer-analytics`), four agents (`data-analyst`, `dashboard-builder`, `dashboard-reviewer`, `data-quality`), a data-tool-first rule across its skills and agents, and the `pypi` egress preset in `plugin.json`.

### Onboarding, models and workers

- Screen one of first-run onboarding passively detects installed vendor CLIs with existing logins (`copilot`, `claude`, `codex` and Antigravity `agy`), honoring `PANCODE_INTEROP_HOME`, never starting a login or OAuth flow and never launching `agy`. Detected `copilot` and `claude` routes appear before their SDK components are installed and install `copilot-sdk` or `claude-sdk` on one confirmation (`Install and connect` or `Not now`); `codex` configures a `codex-cli` worker connection; and `agy` offers only to register `antigravity` as an ACP delegation peer (`integrations.externalAgents.entries`), never Panos chat or fleet. In the desktop app's hosted setup wizard, GitHub Copilot sign-in prompts for `copilot login` (or `gh auth login`) and offers `Check again` without cancelling setup.
- When onboarding or adding a subscription connection (`anthropic-max`, `claude-sdk`, `claude-code`, `openai-codex`, `codex-cli`, `copilot-sdk`), PanCode resolves all seven roles (Panos chat, critical verdicts, harness mechanics, proactive memory, portable compaction, workers, and architect) from live CLI or SDK models or the shipped per-tier tables, falls back within the primary seat's family first, keeps other connected subscriptions as optional proposals rather than silent cross-account routes, previews the settings diff (`chat`, `fleet.default`, `fleet.profiles`, `fleet.agentProfiles`, `context.memory`, and `context.compaction.model` with `context.compaction.provider: off` when it was `native`) through `configure_pancode` in both the terminal and desktop app wizard, and applies all changes in one atomic batch.
- First-run onboarding adds a checklist of adoptable user-scope resources found in other coding agents' directories on disk (skills and agents stay text-only and source directories are untouched). When started from your home directory or a system folder, post-setup onboarding lets you pick a discovered project folder in your home directory, enter a path, create a new folder and open PanCode there, open the current folder anyway, or exit.
- New bundled `skill:pancode-tour` runs a read-only hands-on tour of your workspace (repo inspection, parallel read-only `scout` dispatch, `/view` and `/rewind`, a `configure_pancode` preview, and bundled packs). It appears on the first-boot TUI welcome dashboard (`Try: "Take a 2-minute tour with Panos"`), the desktop app's Home page and chat starters, and in attended prompts in place of the separate demo-guidance block.
- Post-turn capability tips (`interface.demo`) now also fire on attended ACP and desktop app sessions as `session_info_update` notices (skipping TUI-only keybinding tips), and YOLO tips reflect whether `safety.yoloConfinement` is `contained` or `unconfined` and note the `configure_pancode` approval card.
- User-declared `claude-code` and `codex-cli` connections trust write-capable dispatched workers by default; set `trustedUnmediated: false` on the connection in user `settings.yaml` to opt out. `opencode-cli`, `pi-cli` and other unmediated runtimes still require `trustedUnmediated: true`, and project-declared connections never grant unmediated write trust. `pancode connections`, `pancode configure` and `pancode doctor` report each unmediated CLI connection's trust posture.
- Antigravity's interop user root is `~/.gemini/antigravity-cli` (overridden by `ANTIGRAVITY_HOME`). `pancode interop adopt` and `pancode configure --section workspace` discover adoptable resources on disk even when the host CLI binary is absent, avoid duplicating user-root items as project items when started from home, and list `hook` and `instructions` in `pancode interop adopt --help` and the CLI spec.

### Settings and cost limits

- `pancode config export [--name <name>] [--description <text>] [--out <file>] [--json]` exports an allowlisted subset of portable user settings to YAML (never connections, credentials, paths, proxies, nodes, trust grants or acceptance records). `pancode config import <file-or-preset> [--json]` validates a YAML file or one of three bundled presets (`minimal`, `everyday`, `fleet` under `hub/settings/`), prints a unified diff against current user settings, and writes user `settings.yaml` only after explicit attended operator approval (there is no `--yes` flag, and unattended runs auto-deny in both `default` and `yolo`).
- `configure_pancode` accepts an atomic batch of up to 25 changes (`changes: [{path, value}, ...]`) approved on one card, adds `action: "rollback"` (with optional `changeId`, defaulting to the most recent non-rolled-back entry in `<state>/settings-changes.jsonl`) to restore recorded `before` and `absentBefore` snapshots after approval, and adds `safety.judge.connection`, `safety.judge.model` and `context.compaction.*` to its eligible paths.
- `safety.limits.sessionCostUsd` and `context.memory.sideShare` apply only to pay-per-token routes; subscription-funded routes (`anthropic-max`, `claude-code`, `claude-sdk`, `openai-codex`, `codex-cli`, `copilot-sdk`, or routes backed by an OAuth or recurring-fee funding pool) and local or free routes carry no USD spend ceiling, including compaction overrides, zero-rate connections and enqueued runs. On subscription routes, rolling rate-limit and quota windows retry and honor provider reset times and `Retry-After` headers (including `x-ratelimit-reset`, `quotaResetTimeStamp`, and `resets in` or `resets at` messages) while keeping content filters and OS disk or storage quota errors excluded.
- `chat.cacheKeepalive` now defaults to `false`.
- `fleet.default.node` is removed; placement never read it. A `settings.yaml` that still sets it fails validation with an unknown key until you delete the key. Use `fleet.defaultNode` or `fleet.profiles.<name>.node`.
- The connection and model pickers in `pancode configure` save the entry you chose; a model list that hid some models could save a different one.

### Safety

- Operator-only settings confirmations (`configure_pancode` apply and rollback, `fleet-routing-settings`, `project-settings-confirm` for `.pancode/{settings.yaml,settings.local.yaml,mcp.yaml,hooks.yaml,hooks.local.yaml}`, `hub-confirm`, and MCP skill approval) hold across both `default` and `yolo` (including unconfined yolo, even when chained behind a non-held hit), always present an approval card to an attended operator, auto-deny when unattended, and are hard-denied for dispatched workers.
- Settings-change permission cards and any permission card at `yolo` never wait forever: `safety.unattendedAfterMs: 0` uses the 300-second default floor so an absent operator is auto-denied in both `default` and `yolo`. Once any card lapses unanswered, an away latch caps later cards at 30 seconds until operator presence or an answer on a card clears it.
- Direct mutations to user `mcp.yaml`, `hooks.yaml` and user `PANCODE.md` in `<configDir>` are blocked on the operator-owned floor alongside `settings.yaml` and workspace trust records.
- The `settings-authority` floor blocks tool shell calls running `pancode interop adopt --yes` or `-y` (without `--dry-run`), `pancode fleet nodes` mutations (`add`, `remove`, `setup`, `install`, `programs`, `test --record`), `pancode verifiers` mutations with `--yes` or `-y`, `pancode doctor --fix`, `pancode programs install|remove|reset-profile`, `pancode upgrade` (without `--dry-run`), and `pancode semantic qualify` or `inbox add|remove`, including after leading global flags or reordered `--scope` flags, and without exempting project-scoped mutations when `PANCODE_*` environment variables are relocated.
- Headless `pancode run --answers <file>` keeps `configure_pancode` preview-only, does not register `restart_session`, and denies permission asks per request rather than treating the run as interactive.

### Install and uninstall

- Interactive `install.sh` and `install.ps1` runs edit `PATH` by default (appending `# added by pancode install.sh` to the shell startup file on Linux and macOS, or adding the bin directory to the Windows user `PATH` registry value and current PowerShell session); pass `--no-modify-path` (`-NoModifyPath`) or `PANCODE_MODIFY_PATH=0` to skip. Non-interactive installs (CI, background updates, or no terminal) leave `PATH` unchanged unless `--modify-path` (`-ModifyPath`) or `PANCODE_MODIFY_PATH=1` is passed. `install.ps1` no longer accepts `-AddToPath`. Trailing slashes are normalized in `PATH` checks on POSIX and Windows.
- `install.sh` and `install.ps1` set up the graphical background service and platform launcher automatically on interactive desktop sessions (or with `--gui`/`-Gui` or `PANCODE_INSTALL_GUI=1`; `--no-gui`/`-NoGui` or `PANCODE_INSTALL_GUI=0` skips it), verify that an existing service's `server.json` points inside this install root's `versions/` directory before treating it as ready, never pass `--handover` (leaving another installation's app untouched and naming `gui background install --handover`), report the Windows Start Menu under WSL only when the Windows shortcut succeeded, and ask `How would you like to start PanCode?` (`1) Graphical app (default)`, `2) Terminal`, `3) Later`) unless `--yes`/`-y` (`-Yes` in PowerShell) or `--no-gui`/`-NoGui` is passed.
- `pancode uninstall` matches both lexical and canonical bin directories when removing the `# added by pancode install.sh` `PATH` block, deduplicates symlinked shell startup files, checks both `~/.config/fish/config.fish` and `$XDG_CONFIG_HOME/fish/config.fish`, removes the Windows user `PATH` entry with trailing-slash normalization, and keeps `PATH` unchanged when another program shares the bin directory (ignoring PanCode's own launcher files) or when an earlier removal failed.
- `pancode upgrade --rollback` to an older version no longer records an accepted downgrade in `home.json`, so the older version asks before opening a home the newer one used, and headless runs and ACP need `PANCODE_ALLOW_OLDER=1`. An install no longer removes the `pankit` launcher a 0.9.1 install left.

### Desktop app and GUI lifecycle

- On macOS, `pancode gui background install` and `pancode gui launcher install` create `~/Applications/PanCode.app` (or `<prefix>/PanCode.app` with `--prefix`), packed with `Contents/Info.plist` (`dev.pancode.PanCode`), `Contents/Resources/PanCode.icns` built from the shipped brand PNGs, and `Contents/MacOS/PanCode` invoking the stable launcher, verified by SHA-256 hashes in `<state>/gui/background/macos-app.json`. The LaunchAgent plist adds `AssociatedBundleIdentifiers` for `dev.pancode.PanCode`.
- On macOS, `pancode gui` and `pancode gui background open` open a chromeless `--app=<url>` window in Google Chrome, Microsoft Edge or Chromium (checked in `/Applications` and `~/Applications`) before falling back to the default browser.
- `pancode gui background install` checks platform launchers for conflicts before mutating the service, installs the native Windows Start Menu `PanCode.lnk` shortcut and content-hashed icon under `%LOCALAPPDATA%\pancode\gui\`, waits on restart until the Windows logon task has stopped, waits for macOS `launchctl bootout` completion, and unifies background service and launcher removal across Linux, macOS and Windows in `pancode uninstall` and `pancode reset --state`/`--all` (on macOS, `reset --state` removes an owned standalone `~/Applications/PanCode.app` or refuses if foreign or modified rather than orphaning it).
- Native version pruning, `pancode uninstall --inactive`, and new `GUI orphan` warnings in `pancode doctor` scan desktop service and launcher files across Linux, macOS and Windows (`<state>/gui/background/*.{json,service,plist}`, Linux systemd units and `.desktop` entries, macOS `~/Library/LaunchAgents/dev.pancode.gui.*.plist` and `~/Applications/PanCode.app/Contents/MacOS/PanCode`, and Windows Start Menu `PanCode.lnk` and `%LOCALAPPDATA%\pancode\gui`).

### Hub, egress and skills

- Clean installs no longer auto-install specialist packs (`hub/defaults.yaml` is empty: `extension:music`, `extension:arena`, `extension:research` and `extension:campaign` remain bundled and install on request through `/hub` or `pancode hub install`). Packs an earlier release installed by default stay installed, and `pancode upgrade --post-install` no longer installs or updates them. In attended sessions with `pancode_hub` reachable, Panos sees uninstalled bundled packs in `# Catalogs` and proposes installing one only when a task clearly benefits, never installing on its own.
- Plugin and skill manifests may declare built-in network egress presets (`npm`, `pypi`, `github`, `crates`, `go`) in `extensions["dev.pancode"].egressPresets`, shown by `pancode hub inspect`. User-scope `install`, active-copy `update`, `enable`, `disable` and `remove` surface missing or removable presets with their exact origins on the review plan and edit `safety.egress.main.presets` only on attended approval (`[y/N]` in CLI; `Enter` to apply or `k` to skip or keep presets in the TUI review overlay; unattended runs, `hub update --all` and project-scope packs never edit user settings, and workers' egress is never modified). Pack-added presets record provenance in the install record, transfer ownership to surviving enabled declaring user packs on disable or remove, and leave operator-set presets untouched.
- Ungranted shell egress refusals and approval cards name any matching built-in preset (and any installed pack in the main session workspace declaring it) together with where to grant it permanently (`Settings -> Safety -> Sandbox`, `pancode configure --settings`, or user `settings.yaml`).
- Skill reminders filter matching skills before applying the top-5 cap, fold English suffixes and tolerate one-character typos on alphabetic words of 5 or more letters (adjacent transpositions only on 5-letter equal-length words so pairs like `chat` and `chart` stay distinct), rank typo-only matches behind lexical hits, and keep the lexical floor for triggerless skills. The reminder now reads `[Skills] Matching workflows for this task. Respect tool and task restrictions.`, catalog purpose lines allow up to 140 characters (up from 80), and the harness prompt instructs loading a matching skill before starting the task.

### ACP

- `pancode acp` answers the first binding session request (such as `session/new`, `session/load`, `session/resume` or `session/list`) before loading the dispatch engine, starts loading the dispatch engine right after writing that answer, queues subsequent requests at the transport gate in arrival order until the load finishes, answers `{stopReason: "cancelled"}` for held prompts cancelled by a plain `session/cancel`, cancels pending startup and waiters cleanly when the transport closes, and fails closed with `dispatch_engine_failed` (or `incomplete_installation`) if engine loading fails.

## 0.9.4 - 2026-11-30

### Notebooks and Python

- `edit` changes Jupyter notebooks cell by cell. On an `.ipynb` file its `oldText` matches cell sources, and a new `cells` argument replaces, inserts or deletes cells by number or cell id; one of `edits` and `cells` is required. The result is valid nbformat 4: new cells get ids, a changed code cell loses its outputs and execution count, and the file keeps its other bytes, indentation, BOM and line endings. `read` headings name each cell's id.
- The approval card, the live diff, the safety judge and hooks see notebook edits as cell changes. A Claude Code hook receives `NotebookEdit` for a cell operation, and a Codex hook sees the cell sources as added lines of its patch.
- A turn that runs every file it changed after its last edit, and gets exit 0 from each run, counts those runs as its check. A here-document fed to a program such as `python - <<PY` is read as that program's input, so a file its body only mentions does not count as run; one fed to a shell (`bash <<EOF`) is still read as commands. Running a notebook with `jupyter nbconvert --execute`, `jupyter execute` or `papermill`, also through `python -m` or `uv run`, runs the notebooks it names. A partial run still names the files that ran and leaves the change unverified.
- In a Python project, the main session's workspace facts and a worker's `# Workspace` message name how to run Python there: `uv run` for a uv project (`pyproject.toml` and `uv.lock`), else the project's `.venv` interpreter, found in the working directory or its project root. The model no longer starts with a bare `python3` that lacks the project's packages.
- An `edit` whose `oldText` holds the heading `read` shows above a notebook cell is refused with the `cells` call that would do it, `read` says cell numbers count from 1 and the id is the safer handle, and the result names every cell the edit touched.
- A finished notebook edit in the TUI shows its diff, not the raw `cells` argument; a failed one still shows the arguments.
- `code_nav` `outline`, `deps` and `dependents` on a notebook point to `read`, since the code map does not index notebooks.
- `run_script` with `python` or `python3` runs the workspace's `.venv` interpreter before the one on `PATH`, so a uv or venv project's packages import without `uv run`.
- The `data` tool classifies a column value as a date only when it is a real calendar date, so `2024-02-30` reads as text, and checks the time and offset of a timestamp the same way.
- The `data` tool reads CSV and JSON files in steps that hand control back between them, so reading a large file no longer holds up the terminal.
- Inside the main-session sandbox, Jupyter, IPython and matplotlib get their own directories in the sandbox cache (`JUPYTER_CONFIG_DIR`, `IPYTHONDIR`, `MPLCONFIGDIR`), so a contained `jupyter nbconvert --execute` no longer exits 1 trying to create `~/.jupyter`, and matplotlib keeps its font cache between runs.

### Sessions and the CLI

- `/export --prompts [path]` and `pancode session prompts [<session>] [--out <path>] [--all-projects] [--json]` write only your prompts as Markdown, numbered P1, P2 and on across sessions, each with its local time, the model that answered and the files its turn changed. Without a session, `pancode session prompts` takes every session of this directory, oldest first. The default file is `.pancode/exports/<session>-<date>-prompts.md`, or `prompts-<date>.md` for several sessions.
- Outside a Git repository, a session started in a subfolder of a folder that holds `.pancode/` or `PANCODE.md` uses that folder's settings, safety policy, plugins and handbooks. The walk stops below the home directory, stays inside the user profile on Windows, and on Linux and macOS passes over a marked folder another user owns or can write. `pancode doctor --verbose` shows a `project root` row and the TUI launchpad a `project` line when the root is not the working directory.
- The project trust card says `This project has its own PanCode configuration.`, so a configured folder outside Git is no longer called a repository.
- The notice for untrusted project plugins names `/trust` in a session as well as `pancode config trust plugins` in a shell.
- `chat.replyLanguage` sets the language of the main session's prose replies as a BCP 47 tag such as `de`, `en` or `pt-BR`. The attended and headless prompts name it, such as `German (de)`, and keep code, commands, file names, column names, identifiers and quoted output as written. A change applies from the next turn of the same session; unset, the reply follows the language you write in. Workers are not told. It is Reply language in `/settings` under Chat and display.
- `pancode gui --token-stdin` exits on SIGTERM instead of staying alive on its open stdin.
- `verify` in a workspace with no declared or derived check shows `no checks declared` in the TUI and `No checks declared` in the desktop app, instead of a failure.
- While `fleet.permissions.mode` is `deny`, the TUI footer's tips and Capabilities list stop suggesting `/run`, `/loop` and `/tasks`.
- A `/rewind` preview or restore that fails no longer leaves rewind stuck on its preview.
- Code highlighting in the desktop app tries a grammar again after it failed to load, instead of leaving code plain until the page reloads.

### Install and upgrade

- An install, `pancode upgrade` and `pancode upgrade --post-install` restore the `copilot-sdk` and `claude-sdk` components that configured connections use, also when PanCode is already current. A download that fails, or a `PANCODE_CLAUDE_SDK_DIR` prefix that lacks the SDK, warns with the command to run and leaves the install in place. `--include-claude-sdk` still provisions the Claude Agent SDK before any connection uses it.
- A bare `pancode` whose chat route needs a component that is missing or broken exits 2 with the connection, the component and `pancode programs install <component>`, keeps the saved route and uses no other connection. A start without a terminal prints the same sentence on stderr. The `chat` and `connection <id>` rows of `pancode doctor` report it, and the installer's next steps name every configured connection whose component is missing.
- `pancode doctor`, `doctor --json` and `pancode auth status` report a broken `copilot-sdk` component with the reinstall command instead of exiting 1 on it.
- `pancode programs install` replaces a broken `browser`, `copilot-sdk` or `claude-sdk` component in your own component folder instead of failing on it.

### Security

- Through the desktop app's machine switcher, `/api/auth/launch-ticket` is refused with 404 like the other credential routes, so a window can no longer mint a launch ticket on another machine through this machine's node proxy.
- The desktop app's file previews, board pictures and launcher files, the TUI's tool screenshots, browser screenshots and board fact files are opened without following a symbolic link or waiting on a FIFO, and are read only up to their size limit. `vision` and `@file` references check that the file they opened is a regular file within its limit, so a file swapped for a FIFO cannot hang them.
- `read` on a zip or tar archive replaces terminal control bytes in entry names and checks a zip's central directory against the file's bounds.
- An image whose WebP or TIFF metadata is malformed no longer hangs the image reader.

### Models and providers

- A provider's daily, monthly or credit limit stops the turn at once. OpenRouter's `free-models-per-day`, a Gemini free-tier daily quota, `insufficient_quota`, exhausted credits and similar answers are no longer retried and never switch to another connection, in a session, `pancode run` or a dispatched worker. PanCode says the route's quota is used up, when it resets if the provider says so, and that you can keep working locally or pick another route with `/model`. A per-minute rate limit is still retried.
- An OpenRouter error relayed from the provider behind it shows that provider's name and message, redacted and clipped, instead of OpenRouter's generic `Provider returned error`.

### Data analytics packs

- New first-party pack `plugin:data-analytics` for tabular data analysis in Python, English only and without a dataset: thirteen skills (starting an analysis project, grain checks, descriptive pandas, honest charts, Tableau reconciliation and calculations, machine-learning baselines, customer clustering, a rerunnable project notebook, time-series forecasts, cohort retention, Pareto and RFM, and choosing between SQL, a workbook and pandas) with tested helper scripts, the DuckDB and Excel MCP servers started through `uvx`, the agents `data-analyst`, `chart-reviewer` and `data-quality` (the last two read-only). Its `analysis-project` skill copies a pinned uv project (pandas, scikit-learn, statsmodels, matplotlib, openpyxl and Jupyter), a `PANCODE.md` with the working rule and an empty `data/` into a folder you name, running `uv sync` only when you say so.
- `grain_report.py` writes a dataset fact for the board (rows, columns with types and null counts, the grain it tested and its duplicate keys), and the `ml-baseline` skill ends an evaluation by writing an experiment fact (model, target, features, split, metric, baseline and leakage notes). `read_tableau_export.py` takes a repeatable `--total-label` for grand-total rows a workbook renamed.

### The board

- A board dock beside the session shows analysis views. `Alt+K` or `/board` shows or parks it, two quick taps or `/board close` close it, `/board <view>` opens it on one view, and `interface.panes.layout: board` opens it at boot. It shares the right-hand column with the workers dock, so `Alt+W` and `Alt+K` swap them. In the pane, `Tab` cycles views, `1` to `9` jump, `Enter` opens a row one level down and `Left` goes back, `r` runs the view again and `q` parks it. The shown view runs again after a turn that may have changed files. `interface.panes.board.ratio` sets its share of the width.
- The board has three views: Data lists the datasets the session touched with their shape and grain and opens to their columns, Chart shows the newest figure and lists the others, and Experiment lists the project's model runs against their baselines, marking the best per target and metric among runs without leakage flags and failing a run that does not beat its baseline or carries leakage flags.
- `/board <view>` also takes a view's title, in any case.
- A table row in a board view can open one level down, as a status row can.
- The board's core views refresh as soon as PanCode has stored a turn's facts, so they show the turn that just ended. A dataset a script builds from quoted parts, such as `ROOT / "data" / "orders.csv"`, counts as touched, and so does a workbook or data file an MCP call names through its server's declared path arguments, such as the Excel server's `read_range`.
- The board pane draws image sections as pictures: Kitty graphics where the terminal around it draws them, half-block cells otherwise, with the path as the caption.
- The desktop app shows the board as the Board drill-in of a task: the same views as tabs, rows that open, tables, pictures with a full-size view, and the first 50 rows of a dataset under its Data entry. The figures a turn produced appear under its answer. Views refresh when the session's board facts change or after a turn that may have changed files.
- `/view board` lists every board view, previews it with the same layout, and lists each row that opens below the opened view, so every level stays reachable without panes.
- Once a session's board has opened, PanCode records the figures a turn produced (an image and the script that made it, or a notebook's image output by cell), the datasets it read, wrote or queried, with rows, columns, types and null counts for CSV, TSV and `.xlsx` files (the first sheet; date cells stay Excel serial numbers), and the last DuckDB query, in `board-facts.json` beside the transcript. It records names and counts, never cell values, and a fork copies it; figures a dispatched worker wrote count too. Analysis scripts add dataset and experiment facts as `pancode.board.fact/v1` files in the folder `PANCODE_BOARD_FACTS` names, which PanCode sets for the commands its main session runs, keeps per project in its state directory and leaves writable in the main session's sandbox.

### Editor terminals and VS Code

- A bare `pancode` in the integrated terminal of VS Code and its family, JetBrains IDEs or Zed runs the plain terminal interface with no pane host. `/view` keeps the board's views reachable, the pane keys and commands say why panes are off, and `interface.panes.inEditorTerminal: true` opens the pane host there from the next start. `pancode doctor` names the editor in its `panes mode` row.
- In VS Code's terminal with `terminal.integrated.enableImages` on and the WebGL renderer, PanCode draws images in tool results and `/view` previews. With images off, an image-bearing card shows one line naming the setting.
- In a VS Code family terminal, `o` in `/view` opens the selected artifact's file in the running editor window (`code`, `code-insiders`, `cursor`, `windsurf` or `codium` with `--reuse-window`), and only on that key press. With neither `VISUAL` nor `EDITOR` set, external edits such as `Alt+G` use that editor's command with `--wait --reuse-window` before `nano` or `vi`.

### Workers

- A custom agent whose optional tools name ones a worker never has, such as `vision`, `ask_user` or `dispatch`, starts as a worker; those tools leave its envelope instead of failing its tool-surface check.
- Under bubblewrap a worker's tool caches (`XDG_CACHE_HOME`, `UV_CACHE_DIR`, `PIP_CACHE_DIR`, `npm_config_cache`, `MPLCONFIGDIR`, `JUPYTER_CONFIG_DIR`, `IPYTHONDIR`) point into its private `/tmp`, so `uv run python`, Jupyter and matplotlib work inside a worker sandbox instead of failing on the read-only `~/.cache`.

### Skills, hub and MCP

- Skill triggers and marketplace offers match regardless of accents and of a word-final sigma, so `résumé` and `resume` match the same trigger.
- `pancode hub install` installs every pack the named pack requires (`extensions["dev.pancode"].requires`) first, in the same scope, after the same pin and digest checks, and name the pack that required each (`; required by plugin:x`, and Required by in the TUI review and the desktop app's plan). A requirement no index holds, a cycle or a pin mismatch refuses the whole install before anything is written. The install record keeps `requiredBy`, and the project trust card and `pancode config trust plugins` show it. `--with-requirements` and the desktop app's re-plan button are gone. `pnpm hub:check` refuses a requirement the index does not hold, and the site catalog shows a pack's requirements.
- `pancode hub components` and `hub list` queries typed without accents or in capitals match accented triggers.
- A catalog install records its catalog reference, not the directory it resolved to, so a project's plugin state holds no path of the machine that installed it.
- `${WORKSPACE_ROOT}`, the session's project root, expands in a plugin `mcp.json` server's `args`, `env` values and `cwd`, beside `${PLUGIN_ROOT}` and `${PLUGIN_DATA}`. The marketplace `.mcp.json` writes it as `.`.
- New first-party pack `plugin:ts-simplify`: the `ts-simplify` skill for behavior-preserving TypeScript and JavaScript simplification (dead code, single-use abstractions, duplicate helpers and needless indirection go; features, exact types and speed stay) and the `ts-simplifier` worker agent, which applies it one checked step at a time and reports the candidates it declined.
- `pnpm hub:pin` refuses a pack that holds a directory with no file under it, because Git does not carry it and a clean clone would not match the pin.

### Windows

- Commands run by `bash`, `run_script` and other tool launches get `PYTHONUTF8=1` unless `PYTHONUTF8` or `PYTHONIOENCODING` is set, so Python prints non-ASCII text instead of failing on the ANSI code page.
- Program lookup honors `PATHEXT` and skips the Microsoft Store `python*.exe` redirects under `WindowsApps`; other App Execution Aliases there, such as `winget.exe`, still resolve. `run_script` and `pancode doctor` resolve `python3` to `python.exe` or the Python Launcher (`py -3`) when no real `python3` is on `PATH`.
- The external editor opens a file whose path holds spaces whole, without Node's shell-argument deprecation warning, so `Alt+G` and Edit settings file work on Windows paths such as `C:\Users\First Last\...`.
- The installer's next step reads `cd <your project>; pancode`, which Windows PowerShell 5.1 accepts.
- A cold launch whose first pane-host ping timed out while plugins and skills were still loading, as happens on NTFS, pings once more before running without panes.
- The desktop launcher's icon file is named after its content hash, so the Start Menu and Explorer show a new icon after an update; a reinstall deletes the old file.
- `install.ps1` no longer ends the console host of the shell that ran it, which made the next command in that window fail after `irm https://pancode.dev/install.ps1 | iex`.

## 0.9.3 - 2026-11-29

PanCode 0.9.3 fixes a Linux sandbox failure in 0.9.2, makes `pancode doctor --fix` say what it repaired, and moves the signed hub index to pancode.dev. A stable release now also moves the npm `beta` tag.

### Sandbox and safety

- On Linux, a sandboxed command no longer fails with `Can't remount readonly` when a path PanCode hides from it is deleted between the secret scan and the launch. A hidden path that no longer exists has nothing left to hide, so the launch skips it; a path that still exists is hidden exactly as before.
- The secret scan reads shallow directories before deep ones and skips directories that are already masked, so one large tree under `/tmp` no longer uses up its budget.
- `pancode doctor` reports a secret-scan limit reached only inside a scratch root (`/tmp`, `/var/tmp`, `safety.scratchRoots`) as information instead of a warning. A limit reached in the workspace, or the mask limit, still warns.

### Headless runs and the CLI

- `pancode doctor --fix` marks each row it repaired and ends with one line: how many rows it repaired, or that it changed nothing and which local state it can repair. The rows it cannot repair keep the command that fixes each one. `--json` findings carry `repaired: true`.

### Prompts and MCP

- Inside a double-quoted prompt-template argument, `\\` now reads as one backslash, as `\"` already read as a quote. Single-quoted arguments keep backslashes as written, so `'\\server\share'` stays a UNC path, and `"C:\dir\file"` keeps its backslashes.
- An MCP argument completion that ends in a backslash or holds a quote is quoted so it arrives as one value; before, a trailing backslash could split it into extra named arguments.
- A remote MCP server's cached catalog is tied to the identity and save time of its stored header credentials, never to their values; the cache misses once after the upgrade.

### Context

- Project metadata read from a README strips nested HTML comments and markup completely before it enters the prompt.
- The stub that replaces an evicted tool result escapes backslashes as well as quotes in its preview, so a preview ending in a backslash no longer runs past its quoted field.

### Hub, extensions and the store

- The `hpc` plugin 0.5.1 parses `darshan-parser --version` output in linear time; a malformed version line could stall 0.5.0.
- `integrations.hub.index` defaults to `https://pancode.dev/hub-index/`, and the GitHub release URL is gone. No signed index is published there until hub signing is turned on.

### Releases

- A stable release moves npm's `beta` dist-tag to the same version as `latest`, so `npm install -g @panstudio/pancode@beta` installs the newest release of either kind.
- Releases are published by PanCode's GitHub App, the same identity that signs PanCode's commit attribution.

## 0.9.2 - 2026-11-29

PanCode 0.9.2 changes what a model endpoint is called, turns fleet work into one shared record, and moves four commands out of the core into first-party packs. A configured endpoint is now a connection on every surface. Workers talk to each other, plans can be edited while they run, and the main agent can start a playbook. MCP servers can be remote and ask you for input. On Linux, sandboxed commands reach the network only through PanCode. PanKit is removed. Nothing reads the 0.9.1 spellings, so read Upgrading from 0.9.1 before your first run.

### Highlights

- **Connections.** PanCode calls a configured model endpoint a connection everywhere: `connections:` and `chat.connection` in `settings.yaml`, `pancode connections` and `--connection` on the command line, every `--json` output and headless result, playbooks, ACP and the desktop app.
- **Collectives.** Every dependency plan, batch, detached batch, compete, council, review gate and playbook run is now a collective in the session's agent ledger. A collective records the task graph, which agent held each seat and on which model, how every attempt ended, the verdicts, the directives and the workers' board. `/fleet collectives` (or `c` in Fleet Runs) shows them in the terminal. `pancode fleet view <ledgerId> --collective` prints or follows them from any shell. The desktop app's Fleet page and Agents graph list them read only, and ACP clients read them through `_pancode/collectives/*`.
- **Workers that talk, plans that change while they run.** A worker sends a message to another seat or to `main` with the `ledger` tool. The recipient gets it at its next turn boundary as a `<peer-data>` block labelled as peer data, and a message never starts a turn. Workers can propose new tasks, and the main agent admits or refuses each one. While a dependency plan or detached batch runs, the main agent can add tasks with `dispatch(collective=...)` and revise, rewire or cancel tasks with `steer`. Edits never widen a started task's sandbox, and edits that add writing work ask for your approval.
- **Playbooks the model can start.** `dispatch(playbook={name, vars})` starts a playbook behind the same fleet run card `/fleet run` shows, with each step's connection and model on it. One launcher per session serves the terminal, the main agent and ACP, so every surface sees every run. The builtin library grows from 4 to 16 playbooks, including `tdd`, whose first step must hand on a test PanCode itself saw fail, and `debug-fix`.
- **Remote MCP servers, and MCP beyond tools.** An MCP server can be a `url`, reached over Streamable HTTP, with header credentials or an OAuth 2.1 sign-in (`pancode mcp add <id> --url <url>`, `pancode mcp login <id>`). A trusted server's resources (`@<id>:<uri>`), prompts (`/<id>:<prompt>`), questions (MCP elicitation, in the terminal and the desktop app), events (`mcp_event` jobs) and skills reach you. `/reload mcp` swaps changed servers in a running session.
- **Shell network goes through PanCode (Linux).** A sandboxed command reaches the network only through a per-launch egress proxy. Hosts you list are reached without asking, and any other host asks you once for the session. Workers get no network unless `safety.egress.workers` grants it. `safety.homeReads.main: listed` hides your home from sandboxed commands, and `safety.workerIsolation: process` runs a local native worker in bubblewrap with no network and no provider credential.
- **Commands as packs.** `pancode campaign`, `pancode research`, `pancode arena` and the music pane now ship as the first-party packs `extension:campaign`, `extension:research`, `extension:arena` and `extension:music`. Installers give them once, and you update or remove them like any other pack. Any installed extension can now declare its own `pancode <verb>`, and extension API 2 gains host services for headless runs, worktrees, checks, claims, pinned programs, a dock pane and global keys.
- **One store across hosts.** The store can live in a folder several hosts mount (`store.backend: shared`, Linux) or in an S3-compatible bucket (`store.backend: s3`, key saved with `pancode store login`). Every change goes through one change log guarded by leases.

### Upgrading from 0.9.1

PanCode reads no 0.9.1 spelling and converts nothing. Before your first run:

- **Rename `targets` to `connections` in settings.** Rename `targets:` to `connections:` and every route key that named one to `connection`: `chat.connection`, `chat.steering.triage.connection`, `fleet.default.connection`, `fleet.profiles.<name>.connection`, each roster member's `connection`, `context.memory.connection`, `context.semantic.connection`, `systemOne.engines.<name>.connection`, `safety.judge.connection` and `safety.review.connection`. Also rename `safety.liveCheckTargets` to `safety.liveCheckConnections`. Until you do, `settings.yaml` (user or project) fails validation with `targets: unknown key`. A lab setup file for `pancode configure --import` lists `connections:` too. Then run `pancode doctor`. If `pancode upgrade` stopped at its post-install step on these settings, run `pancode upgrade --post-install` again so the default packs install.
- **Rename the other settings keys.** `integrations.runtimePlugins` is `integrations.providerPackages`, `turnControl.workflows` is `turnControl.hooks`, and `integrations.projectResources.trustProjectImports` is `integrations.hub.trustProjectImports`. PanCode's own timeouts are in milliseconds: `safety.unattendedAfterMs` (was `unattendedAfterSeconds`), `safety.limits.workerResponseTimeoutMs` (was `workerResponseSeconds`) and `safety.limits.bashIdleTimeoutMs` (was `bashIdleSeconds`); convert the values. `safety.sandboxNetwork` and `integrations.music` are removed.
- **Rename information-flow rules.** In `.pancode/safety.yaml`, `informationFlow.targets` is `informationFlow.connections`, and a `target:<id>` recipient is `connection:<id>`. A file you approved under 0.9.1 with the old key, and the information-flow snapshot 0.9.1 approved with it, fail closed: PanCode refuses the request to the model and every tool the information-flow policy governs, and the reason names the file and says to edit it, re-approve with `pancode config trust safety`, and restart. Rename both, approve the new file, and start a new session.
- **Approve your projects again.** Workspace trust records are read and written as version 2 only, so most projects you trusted under 0.9.1 report their settings, safety, hooks, extensions, plugins or handbook as untrusted until you approve them again with `pancode config trust <surface>`.
- **Run `pancode doctor --fix` before dispatching to SSH nodes.** This build reads only fleet-preflight records it wrote itself and discards the rest. Until `pancode doctor --fix` checks each node again, dispatch to an SSH node is refused with `node '<id>' has not passed the fleet preflight`.
- **Reinstall extensions that had a model assigned.** A 0.9.1 install record that holds a model assignment is refused (`services.model needs connection, model, endpoint and assignedAt`), and the extension does not load. Run `pancode doctor --fix`, reinstall the extension (`pancode hub install extension:<id>` for a hub pack, `pancode extensions install <path>` for a local one), then `pancode extensions services <id> --model <connection>/<model>`.
- **Collect detached work before you upgrade.** Runs dispatched under 0.9.1 are not listed by `pancode fleet status` and `pancode fleet view <runId>` does not find them. `pancode fleet list` and `pancode fleet view <fleetRootId>` still show a 0.9.1 playbook run, but its step runs cannot be opened. 0.9.1 detached batches and worker boards cannot be collected. `assignments.json`, `batches.json` and `agent-ledgers.json` in the state directory are no longer read; delete them when you are done.
- **Some sessions do not reopen.** A 0.9.1 session that switched model or connection partway through, or that holds a context-eviction anchor, cannot be opened. `/resume`, `pancode session history`, the desktop app's session list and ACP (under `_meta["pancode/unreadableSessions"]`) list it as unreadable with its path and reason, and opening it refuses with `session ledger contains an unreadable entry` and the command that removes it. Remove it with `pancode session remove <id>`, and start a new session for that work.
- **Workspace snapshots from 0.9.1 are not listed.** `/rewind` does not list snapshots taken by 0.9.1. Their refs stay under `refs/pancode/snapshots/` in each repository, and their trees can hold untracked files. Remove them in each repository with `git for-each-ref --format="delete %(refname)" refs/pancode/snapshots | git update-ref --stdin` before your first 0.9.2 session there, since the command also removes snapshots 0.9.2 takes.
- **Usage before the upgrade is left out.** Call records written by earlier builds no longer match the call schema, so `pancode usage` and cost reports skip them and count them as coverage gaps.
- **Research and arena data move.** Research campaigns live in `.pancode/data/research/<id>/` and arena matches in `.pancode/data/arena/`. To keep a 0.9.1 campaign, move `.pancode/research/<id>` into `.pancode/data/research/`. A science-data catalog file moves from the old PanKit path to `$XDG_CONFIG_HOME/science-data/catalog.json` (or `~/.config/science-data/catalog.json`).
- **A 0.9.1 desktop app that is running or crashed blocks the next start.** Stop the 0.9.1 app (`pancode gui background stop`) before upgrading. Otherwise `pancode gui` refuses to start, names the state file it cannot read and the processes recorded in it, and says what to stop and which file to delete before starting again.
- **Old desktop links.** The setup link for one connection is `/setup?connection=<id>`; an old `/setup?target=<id>` link opens setup in add mode. `/settings/targets`, `/toolchain` and `/machines` bookmarks open the not-found page.
- **Model caches are rebuilt.** Cached model lists and connection checks move to `provider-connection-models` and `provider-connection-checks` in the cache directory, so PanCode probes each connection again. The old `provider-target-*` directories can be deleted.

### Breaking changes

- **Connections on every surface.** `pancode targets` is `pancode connections` (same subcommands), `--target` is `--connection` on `pancode`, `pancode run`, `pancode models`, `context init`, `context wiki` and `semantic configure`, and `connections use --fleet-target` is `--fleet-connection`. `pancode auth login|logout|status` take a connection id. JSON output uses the new names: `connections --json` prints `{ "connections": [...] }`, `models --json` and `playbook graph --json` rows carry `connectionId`, `fleet view <run> --json` carries `connection`, and the `run_end` envelope, the `stream-json` session frame and the `--dry-run` plan carry `route.connection` (`schemaVersion` stays 3). A playbook step pins its route with `connection:`; a step with `target:` fails validation. `dispatch` refuses a `target` field as an unknown field. The `monitor` status line reads `connection=`.
- **ACP.** The session config option is `connection`, session rows carry `connection` under `_meta["pancode/session"]`, the methods are `_pancode/connections/list` and `_pancode/connections/probe`, and the capability is `_meta["pancode/connections"]`. `pancode/memory-capture` and `pancode/run-result` are now `pancode/memoryCapture` and `pancode/runResult`.
- **Desktop app.** Connections are served at `/settings/connections` and `/api/connections`, `/api/workspaces/{id}/connections` and `/api/sessions/{id}/connections`. Programs are at `/programs` and `/api/programs`, and nodes at `/nodes`.
- **PanKit is removed.** The `pankit` command, its seven built-in MCP servers, the `builtin` MCP scope, the `server` pack kind, the `pankit` plugin in the Claude Code marketplace, `/hub servers` and the desktop app's Servers collection are gone. The hub has three pack kinds, `plugin`, `skill` and `extension`; agents, prompts and playbooks are components a plugin carries. The node, module, Spack and Darshan tools now come with the `hpc` plugin as its MCP server `hpc` (`mcp_hpc__<tool>`), and the dataset catalog with the `science-data` plugin as its server `catalog`. The `scidata` and `store` MCP servers are removed; use the built-in `data` and `store` tools. Recipes and tool limits that named the old servers' capabilities need the new names. Installing or upgrading to 0.9.2 removes the `pankit` launcher a 0.9.1 install left, and a rollback to 0.9.1 does not restore it.
- **Commands and the music pane move into packs.** `pancode campaign`, `pancode research` and `pancode arena` keep their subcommands, flags and exit codes, but run from `extension:campaign`, `extension:research` and `extension:arena`. When a pack is missing, disabled or failed to load, its verb exits 2 and names the fix (for example `pancode hub install extension:campaign`), and with `--json` prints a `pack-absent` error. The music pane ships as `extension:music`: `/music` and `Alt+A` work as before, `/music agent on|off` replaces `integrations.music.agentControl`, `/music station` remembers the station, and the model's tool is `extension_music__music`. Campaign roster entries name a `connection`.
- **Playbooks load only version 5.** A playbook at version 1 to 4 fails with `playbook <path>: version must be 5`; change its `version:` line. Write boundaries are opt-in per playbook: once any step, or either half of a loop, declares `writes`, or the playbook has a gate or plan step, every writing step must declare `writes`, and a step without it is refused by name. A playbook that declares none runs without a write-allowlist check, and its `readonly` steps stay read-only. The builtin playbooks declare none.
- **`.pancode/verifiers.yaml` loads only version 2.** A version 1 catalog fails with `.pancode/verifiers.yaml: version must be 2`. Change its `version:` line; a check without `kind` is still a `command` check.
- **Extension runtime API 1 is removed.** A manifest that declares `runtime.api: 1` stays listed and inactive with `runtime.api 1 is no longer supported; declare runtime.api: 2`.
- **Renamed commands and flags.** `pancode tools` is `pancode programs` (and `fleet nodes tools install` is `fleet nodes programs install`, `PANCODE_TOOLCHAIN_MIRROR` is `PANCODE_PROGRAMS_MIRROR`). `pancode share` is `pancode archive`. `pancode extensions init` takes `--out` instead of `--dir`. `pancode store ls|rm|rm-tag` are `list|remove|remove-tag`, `pancode session rm` is `remove`, and `pancode tasks drop` and `/tasks drop` are `remove`. `pancode telemetry consent` takes `--project` instead of `--workspace`. `pancode fleet events` and `pancode fleet view` no longer accept `-f`; use `--follow`.
- **Durations.** Every time flag takes a duration such as `500ms`, `30s`, `5m` or `1h`; a bare number keeps the flag's old unit. Flags ending in `-ms` are gone: `pancode verifiers` takes `--timeout` and `--budget`, and a bare number on either is seconds.
- **Stop and cancel.** `pancode fleet stop <fleetRootId>` stops a playbook run and leaves it resumable with `fleet run --resume`; `pancode fleet cancel` takes worker run ids only and exits 2 for a fleet root, naming `fleet stop`. A fleet result's stop reason reads `stopped`. Loops and jobs have no `stop`: `/loop cancel <id>` lets the current run finish and starts no new one, `--now` also aborts it, and the `job` tool takes `action: "cancel"` with an optional `now: true`.
- **No route exits 2.** `pancode run` with no saved connection and no `--connection` exits 2 under every output format, naming `pancode configure`.
- **Antigravity print mode is removed.** The `antigravity-code` runtime and the Antigravity quota reading are gone. Antigravity works through ACP delegation (`agy acp`) and the pane handoff; remove any connection whose `runtime` is `antigravity-code`.
- **Sandbox escapes need a reason and you.** `unsandboxed: true` on `bash`, `run_script`, `verify` and harness extension tools needs `unsandboxed_reason`, one sentence on what the sandbox blocked, shown on the card as `agent says`. Only you approve an escape, on its card or for the session; the safety judge, your messages and an `ask_user` answer no longer do. Where no card can be shown, the escape is refused.
- **Native workers need a sandbox.** A native worker on a host with no usable OS sandbox (Windows, WSL1, Linux without working bubblewrap, or such an SSH node) is refused at admission. `safety.sandboxUnconfinedLocalWorkers: true`, or `allowUnsandboxed: true` on a `fleet.nodes` entry, in your user settings lets those workers run unconfined, and the worker says so. A project cannot set `allowUnsandboxed`.
- **Startup files are read-only to sandboxed commands.** Editor, agent and git startup files (`.vscode`, `.idea`, `.cursor`, `.zed`, `.devcontainer`, `.husky`, `.claude`, `.codex`, `.gemini`, `.envrc`, `.mcp.json`, `.gitmodules`, `.gitconfig`, `.ripgreprc`, and shell profiles when your home is writable) stay read-only in every writable root, present or not. A typed `write`, `edit` or `artifact` to one goes to your approval card; headless runs and workers are refused.

### Terminal

- When PanCode runs directly in a terminal tab, it reports `working`, `blocked` (on an approval) or `idle` there through OSC 7501, labelled with the session name, after asking the terminal whether it supports it. It stays silent under herdr, tmux, screen or Zellij, over SSH, and in the full-screen fleet and extension viewers. `PANCODE_PROGRAM_STATUS=1` reports without asking and `0` turns it off.
- A resumed session whose working directory is gone offers **Fork here** beside Continue here: it copies the session into this directory and leaves the original unchanged. Continue here runs the session in this terminal's directory for the rest of the process, and the footer, `/resume` list, forks and workspace facts follow it. `/resume <id>` and `pancode --resume <id>` reach such a session by its exact id.
- `/reload [settings|hub|extensions|prompts|mcp|all]` runs in the terminal, over ACP and from a `pancode run --steer-channel` line, with the same report everywhere. Settings, hub and prompts reload at once, and changed settings take effect from the next turn. An extensions or MCP reload requested during a turn waits for the turn to settle.
- Session facts (settings that need a restart, changed git hooks, an extension that failed to load, a failed middleware hook, a reload that waited) reach every surface as notices: the terminal's footer or transcript, ACP `session_info_update` with `_meta["pancode/notice"]`, and `[pancode:notice] <level>: <text>` on a headless run's stderr.
- Branch summaries, and compaction summaries opened in `/view`, draw their Mermaid blocks as diagrams.
- On Linux and macOS an external `SIGTSTP` suspends PanCode the way `Ctrl+Z` does, and `fg` restores the terminal.
- The `/model` picker shows a model's display name beside its id when the name says more.
- The sign-in dialog copies its URL on `Ctrl+X`, and for a device-code sign-in `Enter` opens the browser, copies the code, or both, as its hint row says. Closing the Connect dialog cancels the sign-in and releases its callback port, so another sign-in can start straight away.
- Session picker search matches each field on its own, so characters scattered across an id no longer match, and a hit in the session name ranks first.
- `PgUp` and `PgDn` in overlays follow your `tui.select.pageUp` and `tui.select.pageDown` keybindings.
- Rows of a code block still streaming in the fullscreen interface carry copy marks. The exit summary puts `pancode --resume <id>` on a line of its own. `Alt+S` with an autocomplete menu open applies the suggestion instead of interrupting.
- `/export` HTML keeps `http` and `https` OSC 8 links from tool output as links.
- `PANCODE_CLIPBOARD_OSC52=1` also sends every copy as OSC 52. On Linux, `wl-copy` receives copies as `text/plain`.

### Desktop (alpha)

- The desktop app uses the terminal's words: Programs, Nodes, Connections, sessions instead of tasks, projects instead of workspaces, and Cancel for a running turn.
- The autonomy menu offers **Save as default** when the session's mode differs from your default. Saving YOLO as the default asks a second press, as switching to YOLO does, and says new sessions start in YOLO until you save Default again.
- The session Timeline opens with **Why it stopped** in words and lists provider calls by disposition. Usage adds a cost breakdown by model, connection, role or turn. The Fleet page lists run journals and a read-only Collectives section, and Settings, General has Support & problem reports.
- The Research page follows a campaign's progress, and the Research and Arena pages name the command that fixes a missing, disabled or failed pack.
- The app redacts as the engine does: session names and previews lose URL credentials, settings inspection hides secret-named keys and credential shapes, and file previews withhold what the agent's `read` refuses.
- `pancode gui` never opens a browser in an SSH session, even with `--open`, and prints the URL. On native Windows and WSL2 it opens the PanCode desktop app instead of a browser tab. `BROWSER` replaces only the tab fallback.

### ACP

- `pancode acp` advertises Streamable HTTP MCP servers and accepts `type: "http"` servers in `session/new`; `type: "sse"` is refused. A client that opts in with `pancode/elicitation` receives MCP input requests through `_pancode/elicitation/request`.
- `_pancode/collectives/snapshot`, `deltas` and `follow` serve collectives, with `_pancode/collectives/updated` notices. The desktop app reads the operator view; other clients read a view without board contents, directives, grants or evidence.
- `_pancode/fleet/run` starts a playbook through the session's launcher. The client approves the plan by sending the `planHash` that `_pancode/fleet/preview` returned, and a plan that changed since the preview is refused. When the model starts a playbook with `dispatch(playbook)`, the permission ask carries the fleet run card under `_meta["pancode/fleet"]`.
- `_pancode/connections/list` reports `contextWindow: null` when nothing measured the window. A model listing that arrives after `session/new` and adds models sends one `config_option_update`. Commands are announced again after every `/reload`.
- Antigravity (`agy acp`) delegations turn off agy's self-update, sign in with `oauth-personal` when agy offers it, read quota exhaustion as the usage limit, and settle a Google account verification request as `acp_account_verification_required` with its verification URL.

### Headless runs and the CLI

- `--no-mcp` starts an interactive session, `pancode run` or `pancode acp` with no MCP servers, for its workers too.
- `--allow-tools`, `--delegate-tools` and `--deny-tools` accept `*` globs (`--deny-tools 'mcp_radius__*'`) on `pancode run`, interactive sessions and `pancode acp`, and in a template's `allowed-tools` and `delegated-tools`. A glob also covers an MCP tool that registers after the session starts.
- `pancode version --sandbox` prints this host's sandbox as one JSON line, and `pancode doctor` adds `OS sandbox`, `resource limits`, `home reads`, `host launchers` and `store backend` rows.
- Help, usage and `pancode help --json` name only the verbs and flags each command accepts, for example `pancode session remove`, `pancode models [<search>]`, `pancode fleet nodes programs install`, `pancode fleet view --collective` and `pancode store login|logout|reclaim`.
- `pancode telemetry insights` no longer prints a `facets not recorded` note.
- Running `pancode` from a deleted working directory prints one line and exits 1. PanCode flushes stdout before it exits, so piped output is not cut short.

### Fleet and dispatch

- `dispatch` with `tasks` that name `id` and `depends_on` runs as one dependency plan that asks for approval once; each task starts after its dependencies succeed and receives their handoffs. `dispatch` refuses a field it does not know and dispatches nothing.
- `dispatch(playbook=...)` with `preview: true` returns the fleet run card without starting anything, and `detach: true` runs it in the background. A playbook that changed since you approved its card is refused. `monitor`, `pancode fleet wait` and `pancode fleet stop` reach a run whichever surface started it.
- The approval card, the run card and `pancode playbook graph` show each agent step's resolved connection and model, or why it could not be resolved. `/fleet run <playbook> <task words>` fills the playbook's `{{task}}`.
- New builtin playbooks: `build-test-review`, `build-verify`, `build-verify-review-fix`, `debug-fix`, `docs-review`, `plan-build`, `plan-build-review`, `review-fix`, `scout-build-review`, `tdd`, `test-fix` and `tests-add`. The builtin `reviewer` fails a hunk the task did not ask for (`necessity: <path> <hunk header>`), and `build-review` now checks with `reviewer`.
- A loop's agent check takes `instructions`. An agent step can declare `expect: red`: it passes only when PanCode saw a check fail on its tree.
- Every `steer` guide sent to a seated worker is recorded as a directive, without its text. Proposals still undecided when a collective closes lapse. Claude SDK workers get the `ledger` tool.
- Compete, council and review-gate results say `isolation: unenforced` when members shared the workspace without an OS sandbox, and a council that lost members closes `partial`.
- `integrations.externalAgents.entries[].roles` routes agent roles to an ACP peer. Delegation to consumer Antigravity is refused outside attended sessions (headless runs, `fleet run`, workers, jobs).
- `pancode fleet run --resume` resumes a run that was stopped before it changed anything, keeping its idle task worktree. `pancode fleet status` lists a run whose owner was killed as `orphaned`, and a fleet root whose owner died closes `failed` (`pancode fleet wait` reports `owner_gone`).
- Each running fleet step holds its own capacity slot, so a step is no longer stopped with `capacity lost` when a sibling settles.
- Deleting a session removes its agent ledgers, except those a surviving fork still reads.
- The watchdog review names changed paths relative to the workspace, and the transcript says when dispatch refused the review.

### Sandbox and safety

The OS sandbox backends are unchanged: bubblewrap on Linux (WSL2 included) and `sandbox-exec` on macOS, whose profile is not verified on a real macOS build. Windows and WSL1 have no backend. Most of what follows needs bubblewrap on Linux, as each item says.

- **Seccomp baseline (Linux).** Every bubblewrap launch refuses `ptrace`, reading or writing another process's memory, `io_uring`, vsock sockets and namespace creation. Where the baseline cannot load the sandbox is partial: `auto` still runs and says what is missing, and `required` treats it as no sandbox. On WSL2 contained commands can no longer start Windows programs.
- **Egress proxy (Linux).** `safety.egress.main.mode` (default `proxied`) and `safety.egress.workers.mode` (default `off`) set what network sandboxed commands get; `open` restores the unmonitored network. Under `proxied`, hosts in `allow` (`host:port`) and `presets` (`npm`, `pypi`, `github`, `crates`, `go`) are reached without asking. Any other host asks you once on a card that grants it for the session; headless runs, contained YOLO and workers are refused. The proxy refuses names that resolve to private, loopback or metadata addresses unless you grant the address. `safety.egress.upstreamProxy` chains through your own proxy and is shown redacted everywhere. Each command's result names the origins it reached and the ones refused. `allow`, `presets` and `upstreamProxy` are read only from user settings. The setup helper ships for Linux x64 and arm64. On macOS `proxied` runs as `open`.
- **`safety.homeReads` (Linux; macOS rules unverified).** `listed` hides your home (and on WSL2 the Windows drives) from sandboxed commands and shows back read only the workspace, PanCode's own files, `safety.homeReads.roots` and named toolchains (`nvm`, `pyenv`, `rustup`, `cargo`, `go`, `uv`). Sandboxes also hide PanCode's credential store at its default location when `PANCODE_CONFIG_DIR` or `PANCODE_HOME` relocates the config.
- **Resource ceilings (Linux with a systemd user manager).** `safety.resources.main` and `.workers` take `memoryMiB`, `tasks` and `cpuPercent`; a set ceiling runs each command in its own `systemd-run --user --scope` unit, and a ceiling the host cannot enforce refuses the command (exit 126). A project may only set or lower a ceiling.
- **Process-isolated workers (Linux).** `safety.workerIsolation: process` (user settings only) runs a local native worker inside bubblewrap with no network and no provider credential; its model calls go through a route on this host, and its `web_fetch` reaches only public addresses. Launches that cannot work this way are refused with the reason.
- **Native workers on SSH nodes** run their commands in the node's own sandbox, and `pancode fleet nodes test <id>` prints which one.
- **Opt-in confinement.** `safety.confine` runs the integrations you list (`hooks`, `git`, `jobs`, `mcp:<id>`, `extension:<id>`) in the OS sandbox, and `pancode mcp trust <id> --allow <host:port>` lets a confined server reach only those origins. Every sandbox-decided launch, host launchers included, records how it ran in the tool result and the session journal.
- PanCode's own git operations (worktrees, checkout, merge, commit, fetch, push) run no repository hook. After you approve a typed write into a hooks directory such as `.husky`, the next `git commit` does not ask again.
- A `for` loop over literal words, globs or one read-only `find`, whose body only reads, is recognized as read-only. The model cannot write `.pancode/playbooks/commands.yaml`.
- On Windows, stopping a `bash`, `run_script` or `verify` command ends its whole process tree, and `Ctrl+Break` shuts PanCode down and restores the terminal. The `bash` tool finds Git Bash outside the standard locations through `git var GIT_SHELL_PATH`. On macOS, stopping a command freezes its process group first, so a child forked mid-kill cannot escape.

### MCP

- PanCode's MCP client speaks `2026-07-28` and `2025-11-25`, for local and remote servers. A structured result that does not match the tool's `outputSchema` is withheld and reported. Running calls show the server's progress, and a server's `instructions` are shown, labelled as its own words, in `find`, `describe`, `pancode mcp test` and `pancode mcp list`.
- **Remote servers.** A declaration may name `url` (https, or http on loopback). `headers` maps a header to a stored credential key, and `pancode mcp login <id>` stores each value bound to the url's origin. A server that answers with a Bearer challenge signs in with OAuth 2.1 in your browser. PanCode identifies itself with its client metadata document at `https://pancode.dev/oauth/client.json` where the authorization server accepts one, else registers dynamically; an `oauth` block sets `issuer`, `clientId`, `scopes`, `redirectPort`, `authServerMetadataUrl` and `clientRegistration`. New commands: `pancode mcp add`, `remove`, `login` and `logout`, and `/mcp login|logout <id>`. `pancode mcp remove` also removes the server's trust record. `pancode mcp list --refresh` and `/mcp` mark each server `connected`, `failed` or `needs-auth` with the command to run; a session or worker never starts a sign-in itself.
- **Resources and prompts.** `@<id>:<uri>` in the composer, ACP or `pancode run` puts a resource in the turn, and the model reads resources through `mcp_<id>__:list_resources` and `:read_resource`. A server's prompts run as `/<id>:<prompt>`.
- **Elicitation.** A server can ask for input during a call, by form or by link, in the terminal and the desktop app. A form that asks for a password, token or key is declined without asking, a link shows its full URL and domain and opens only on your consent, and headless runs and workers never offer elicitation.
- **Events and skills.** A `job` with `runner: "mcp_event"` waits on a server's MCP Events and wakes the main turn when one arrives. Skills a server serves join the skill catalog as `<id>:<name>` once you approve that exact version (`pancode mcp trust <id> --skill <name>`).
- **Files (experimental).** A server offering the MCP files extension can take files from a call (a host path or `store:<tag>:<blob>`, judged as a read) and return files, saved under the session's `mcp-files/` directory.
- `/reload mcp` re-reads the declarations and swaps only what changed, between calls. `enabled: false` turns a server off without deleting it, and a project can switch one of your servers off for that project. A catalog past its `ttlMs` is kept and labelled stale.
- A plugin's `mcp.json` expands `${PLUGIN_ROOT}` and `${PLUGIN_DATA}` (a writable directory kept across updates), can pass named `envVars` from PanCode's environment, and runs `node` on the Node that runs PanCode. A plugin from PanCode's own index at tier `core`, still matching its pin, runs its servers without `pancode mcp trust`.
- `pancode/sdk/mcp-server` serves `2026-07-28` without a handshake beside `initialize`, which now also serves `2025-11-25`. `defineTool` takes `title`, `output` and `openWorld`, `defineServer` takes `instructions`, and a tool can report `progress`.

### Hub, extensions and the store

- `pancode upgrade --post-install` installs the default packs (`extension:music`, `extension:arena`, `extension:research`, `extension:campaign`) once, only when each matches the reviewed digest and capabilities, and prints how to remove it. A default pack you remove stays removed, and a later update that asks for more leaves your copy and names `pancode hub update <ref>`. Updating a disabled extension keeps it disabled.
- `pancode hub update` ends with the pack's changelog since the version it replaced.
- An installed extension can declare top-level verbs: `pancode <verb> [arguments]` runs its command headlessly, passes every argument through, and opens path flags the command declares for that invocation only. Built-in command names always win, and a verb two extensions declare runs from neither.
- Extension API 2 adds host services, each granted only when declared and approved: `ctx.runs` (headless runs, and other extensions' commands), `ctx.worktrees`, `ctx.verify`, `ctx.claims`, long commands with `ctx.progress`, pinned programs (`runtime.binaries`, never a program from `PATH`), a dock pane (`ctx.pane`), global `alt+<letter>` keys, bare `/<alias>` commands and a project data directory. `/extensions` shows each key an extension holds and why a declared key was refused. Extension status shows on the footer's second row.
- An unhandled promise rejection in a running extension no longer stops it; PanCode reports it once as a diagnostic.
- `pancode campaign run --grader <dir>` grades each entry by hidden checks, `--arm <label>` records the configuration a campaign ran under, and each entry records what the context engine did. Fixture copies hold secret files as empty files.
- **Store backends.** `store.backend: shared` with `store.shared.root` keeps the store in a folder several hosts mount (Linux only, on a local file system or NFS with `lookupcache=positive` or `none`). `store.backend: s3` with `store.s3.endpoint`, `bucket`, `accessKeyId` and optional `region`, `prefix` and `pathStyle` keeps it in an S3-compatible bucket. `pancode store login` checks and saves the bucket's secret key, and `pancode store logout` removes it. Locks on these backends are leases any host can take over once they stop being renewed, and `pancode store locks` shows them `live` or `dead`. `pancode store reclaim` deletes bytes no project names any more.

### Models and providers

- PanCode runs on Pi 1.7.0. Each reply records the thinking effort the provider was sent, and on Codex, Responses and Anthropic models that support it, a thinking-level change mid-conversation keeps the cached prompt.
- On OpenAI Responses and Codex routes, PanCode sets each turn's output cap from `chat.maxOutputTokens` and the room left in the window, and refuses a request that cannot fit before it is sent; a context overflow found this way gets a forced fit and one retry.
- An OpenRouter connection with a key lists only the chat models that key may use, with the key's own windows, limits and prices, for sessions and workers alike. Other model types stay listed without the key's limits or prices.
- Model listings read the served context window from `max_model_len` and a bare `context_length`.
- Worker rounds and side calls stop a stream that goes quiet after `chat.retry.streamStallMs`, as the main turn does. A tool call whose arguments keep streaming past a complete JSON value is stopped without running.
- PanCode warns when a provider drops earlier reasoning from a request, and keeps the provider's own stop reason (`stop.detail` in `pancode telemetry calls --json`).
- Qwen Token Plan connections read per-plan keys (`QWEN_TOKEN_PLAN_TEAM_API_KEY` and the rest) first. Ollama no longer receives another model's thinking blocks. A content-filter refusal is final.

### Tools, context and memory

- Part of every observation pool is held back for reading the workspace's source and test files, and a limited note says so. In headless runs, a refusal from a pool that refills at the next batch is never escalated.
- `find` patterns with a `/` and `grep` `glob` filters match relative to the search path.
- `read` of an image on a model without image input keeps the image in the session and sends it once you switch to a vision model.
- A truncation notice says why the full output could not be saved. A `bash` timeout whose shell had already exited says so.
- When the latest tool batch alone is too large for the room the window leaves, an overflow cuts that batch before it pays for a summary, on every window; the cut lines stay readable by offset and limit. A clipped `read` result names the lines it cut and says nothing was refused.
- On small windows, automatic compaction triggers before the next request would stop fitting, and a summary leaves the room the provider's output clamp keeps. A failed overflow summary counts toward the automatic compaction pause. Summaries no longer include the assistant's thinking.
- Prompt template and MCP prompt arguments keep apostrophes and unclosed quotes.

### Install and release

- A `credentials.yaml` that is a symlink is locked and written at the real file. Replacing a connection's stored key overwrites its own entry.
- Messages that named a nonexistent command now name `pancode configure`, and the installer's hint reads `pancode auth login <connection>`.
- A release no longer rebuilds: the publish job takes the `release` artifact of the green push run for the same commit, checks it against `SHA256SUMS`, and publishes those files. Build provenance covers every release asset, `SHA256SUMS` included (`gh attestation verify <file> --repo PanStudio/pancode`).

## 0.9.1 - 2026-11-26

PanCode 0.9.1 is the first release published by PanStudio, as `@panstudio/pancode`. It gives PanCode one identity on every surface, rebuilds pancode.dev around what the harness does, lists PanKit's servers in PanHub, and fixes what testing 0.9.0 found in installing, upgrading, authentication and the desktop app.

### Highlights

- **A new mark.** The facet mark, a stone of four facets whose channel is the for-all sign ∀, replaces the P tile on the website, in the desktop app and its icons, and on the sign-in page. In the terminal the three-cell tile carries ∀ (`[V]` in ASCII) and the welcome wordmark draws the A of PAN as the sign. The brand green moves to teal, and success takes a leaf green so it never reads as the brand. The sign-in page, session export and transcript use the same palette. On the website and in the desktop app the dark theme moves from true black to graphite and the light theme from warm paper to cream, and code and terminal surfaces follow the theme.
- **A new website.** pancode.dev opens on "The model is a choice. The harness is what you keep." and shows PanCode in three steps: install, connect a model or an agent you already use, give it work. Five numbered sections follow, one for each thing PanCode holds around an agent: routing work across models and agents, checking "done" against what ran, working inside limits you set, handing bounded tasks to a graded fleet, and keeping what long tasks need. Each shows a recorded session, and a section on cost says who may use PanCode free. Tutorials sit in eight groups that follow those five, the tutorial, pack and research listings lead with a short featured set, articles share one reading rhythm, and the research page opens with the thesis "The harness is a systems problem.", poses an open question for each subsystem and says how to run an experiment, change the system, evaluate it for a team or work with PanStudio. PanCode is presented as one platform: the PanStore, PanKit and extension API pages are gone. pancode.dev now counts visits with Google Analytics. It sets analytics cookies only after you choose Accept in its banner; until then it sends cookieless pings, and the privacy page (pancode.dev/privacy.html) says what it records and how to change your choice.
- **PanKit servers in PanHub.** PanHub has a seventh kind, `server`, for the seven PanKit servers PanCode carries (`node`, `modules`, `darshan`, `spack`, `scidata`, `catalog`, `store`). Each is a core row of the bundled index, and its pack under `hub/packs/servers/` holds the server's shipped policy. `pancode hub list --kind server` shows them as `built in`, `pancode hub inspect server:<id>` lists each tool with its action class and the environment variables the server passes through, `install` and `update` answer that the server is built in and write nothing, and `enable`, `disable` and `remove` exit 1. In the terminal, `/hub servers` opens PanHub's Servers tab, and the desktop app's Hub page lists them in a Servers collection. pancode.dev/hub.html shows them in a Servers group, each with the `npx -y -p @panstudio/pancode pankit serve <id>` command that starts it for another MCP host.

### Added

- The Claude Code marketplace gains `pankit`: `claude plugin install pankit@pancode` gives Claude Code six PanKit servers (all but `store`), each started as `npx -y -p @panstudio/pancode pankit serve <id>`.

### Changed

- PanCode is published by PanStudio. The repository is github.com/PanStudio/pancode and the npm package is `@panstudio/pancode` (`npm install -g @panstudio/pancode`). The installers download from the new repository's releases, `pancode report` files issues there, PanHub's default index URL points there, and the Claude Code marketplace is added with `claude plugin marketplace add PanStudio/pancode`.
- The five community packs PanHub listed under the publisher `akougkas` (the `autotldr`, `cite-nexus`, `wtfp` and `zulipchat` plugins and the `wtfp` extension) are now published by `panstudio`, from the same source commits. A copy installed under 0.9.0 keeps its publisher, and `pancode hub list` marks it `installed from akougkas`; `pancode hub install` and `pancode hub update` refuse that pack with `hub_publisher_collision` until `pancode hub remove` deletes the old copy.
- The `panstore` command is removed; the project store's commands are `pancode store <command>`. `pancode store where` now ends with the `pankit serve store` line that serves the project's store over MCP from any directory, and `PANSTORE_PROJECT_ID` is gone: a project's `store.projectId` keys its store.
- The SDK is documented as PanCode's extension API, unstable until PanCode defines it; its `pancode/sdk/<subpath>` imports are unchanged.
- Token counts read one way everywhere in the terminal (13.0k, 142k, 5.0M), compaction lines included.
- An approval card states what a command reaches only when PanCode established it from the command's steps and typed paths, and the allow-once button names the workspace only then. An effect PanCode could not read says to read the command.
- The autonomy modes an ACP client or the desktop app lists describe themselves in plain words built from this host's sandbox and safety check.

### Fixes

- Installing: a second install leaves another installation's desktop app where it is and prints the command that moves it; a failed install removes the root it created; `install.sh` and `install.ps1` say a version is not published when the release server says so; reinstalling the same bundle reuses its version directory.
- Upgrading: after a native upgrade or a rollback, the desktop app's background service restarts on the active version instead of refusing with "belongs to another installation"; under `--no-gui` the upgrade names `pancode gui background restart --if-idle` for this installation's app; a package-manager install already on the channel's version is reported as current; pnpm 11+ global installs are recognised; hand-run commands on the beta channel name the version it resolves to, not a missing `beta` dist-tag.
- `pancode doctor` names `pancode auth login <target>` for a connection with no stored credential, keeps the trust review command on an untrusted project row, and leaves `credentials.yaml` to the first saved key.
- A project settings file that redeclares a target your user settings give a credential, an API key or a sign-in, no longer makes PanCode send a placeholder key: PanCode refuses the turn before any request and names the file, and `pancode doctor` says the same. A project `targets` list that replaces yours is reported at start and in doctor, and a 401 from a target whose runtime sends no credential points to `/model`.
- Headless runs count each call a `--max-tool-calls` cap refuses as refused, and a review's failing verdict counts as a finished run.
- `pancode hub install --dry-run` of a pack missing its requirements says the install would be refused and names `--with-requirements`.
- `write` and `edit` say "Nothing was published" once when a publish fails.
- Redaction no longer hides values named by `author` or `authority`: `?author=Austen`, `GIT_AUTHOR_NAME=Jane` and an `author` argument keep their values on an approval card, while `auth`, `authorization` and `oauth` names still mask theirs.
- The compaction card counts the same conversation messages as its notice, and a reopened session no longer shows a thinking-level line for each compaction that left the level unchanged.
- Desktop app: a steer or follow-up appears at its place in the turn; live refusals read as refused; the session approval for a sandbox escape is offered; a turn's token line leaves the coverage gap to its breakdown, and tools that share a phrase share one tally; an interview question's markdown renders on the review page; a desktop entry clash names the command that clears it; setup and queue wording, focus rings and layout fixes; the new-task page fits a 713 px window.

## 0.9.0 - 2026-11-26

PanCode 0.9.0 is the first release under the PanCode name: one npm package, `@akougkas/pancode`, that carries the harness and its family (PanHub, PanKit, PanStore and PanSDK). Panos, the orchestrator agent, works with you in the terminal, in the desktop app (alpha) or over ACP, and dispatches bounded workers whose results it checks before trusting them. Headless runs gain one versioned result, typed exit causes and per-run limits, so a script or another agent can depend on PanCode the way a person does. This release starts fresh: it reads no home, settings file or command spelling from earlier releases. See Breaking changes before you upgrade.

### Highlights

- **One package, three commands.** The installer (or `npm install -g @akougkas/pancode`) puts `pancode`, `panstore` and `pankit` on your `PATH`. PanSDK ships inside the same package as `pancode/sdk/extension`, `pack`, `testing`, `tool` and `mcp-server`.
- **PanHub.** `pancode hub`, `/hub` and `Alt+L` browse, install, pin and remove packs (plugins, extensions, skills, agents, prompts and playbooks) from the index bundled in the package, which records each pack's digest, publisher, tier and licence. Installs record their publisher, and revoked digests stop loading. Signed remote refresh of the index is planned: the verification code ships, but this build has no root key, so `hub refresh` refuses with `no-root-key` and `hub status` reads `root key: none in this build`.
- **PanKit.** Seven MCP servers for HPC and scientific work (node facts, environment modules, Spack, Darshan, scientific data, a data catalog and the project store) run as PanCode's `builtin` MCP scope, and `pankit serve <id>` offers each one to any other MCP host.
- **PanStore.** The project store keeps files as blobs in named tags outside the working tree, with provenance for each put. It gains several roots with frozen tag placement (`store.roots`, `store.placement`), a stable `store.projectId`, locks, reflink puts and the standalone `panstore` command.
- **One result for headless runs.** `pancode run --output-format json` prints one `run_end` envelope (`schemaVersion: 3`) with the answer, exit code, outcome, typed `causes[]`, timings, checks and usage. `stream-json` ends with the same envelope, and `pancode schema run-result` prints its JSON Schema.
- **Runs that state how they ended.** The `finish` tool declares `done`, `partly_done` or `not_done` with limitations. PanCode seals the claim beside its own assessment, lowers a `done` that left unvalidated changes or a failing check, and `run --exit-code` turns anything short of done into exit 1.
- **Limits and previews per run.** `--max-requests`, `--max-tool-calls`, `--max-cost-usd`, `--timeout 15m`, `--sandbox required`, `--require-priced`, `--deny-tools` and `--on-permission fail` bound one run; `--dry-run` prints the route, tools, sandbox and limits without calling a model; `--output-schema` makes the answer one host-validated JSON object.
- **Dispatch by job, graded by role.** Each job goes to the agent whose job it is (`scout`, `reviewer`, `verifier`, `debugger`, `tester`, `coder`, `documenter`), every role owes a kind of evidence, and reviewers judge an evidence packet of the builder's diff and checks.
- **Fleet runs off your checkout.** A playbook step with scope `worktree` runs in a kept task worktree, and `pancode fleet land` previews and lands the result, or with `--discard` removes it.
- **Cost that says who pays.** A `funding` block declares who pays for each target. Every call keeps the provider's charge, your extra cost, seat credits, local energy and the public API price as separate facts, and an amount nothing measured reads `not measured`, never zero.
- **MCP surfaces you approved.** A project or plugin MCP server needs a second approval of the exact tools it serves (`pancode mcp trust <id> --surface`); a changed surface blocks its calls until you approve it again.
- **More ways in.** A `browser` tool in the same sandbox as `bash`, a second terminal on a running session (`/attach observe|approve|pair`, `pancode session attach <id>`), the Antigravity CLI as an ACP delegation target, and `pancode interop adopt` for the hooks, MCP servers and instructions you set up for Claude Code or Codex.

### Breaking changes

- **One npm package.** Only `@akougkas/pancode` is published. `@pancode/kit`, `@pancode/store`, `@pancode/sdk` and `@pancode/scidata` are private workspace packages bundled into it. Extensions import `pancode/sdk/extension` and `pancode/sdk/testing`; there is no `pancode/extensions` export.
- **No compatibility readers for older homes.** PanCode 0.9.0 has no migration steps, retired-key tables or legacy readers. Configuration, data, state and cache directories written by earlier releases are not read or converted. A version 1 `settings.yaml` or credentials file fails validation, a key outside the current schema is reported as unknown, and `pancode doctor --fix` never renames or removes it. Set up again with `pancode configure`; a new home's `settings.yaml` is a short scaffold that sets no keys.
- **License.** PanCode is source-available under the PanCode License 1.0: free for individuals, small organizations, and noncommercial research and teaching; larger organizations need a commercial license. PanSDK stays Apache-2.0. Read [LICENSE](LICENSE) for the terms.
- **Release channels.** Channels are `latest` and `beta`. `--channel dev` and `pancode upgrade --skip-migrations` are gone.

Changed behaviour:

- `pancode run` reads stdin only when `-` is passed: `run -` takes the task from stdin and `run "<task>" -` appends it as a `<stdin>` block. With neither a task nor `-` it exits 2 `empty_task`. The printed answer is every reply of the final user turn, joined; stdout, `-o` and `result.text` agree.
- `playbook validate` and `playbook graph` exit 2 for an invalid playbook. `fleet verify` and `pancode tasks` print text unless `--json`.
- Command hooks receive their event as one JSON object on stdin, and exit code 2 blocks: at `before_tool` it refuses the call, at `turn_start` the turn.
- `fleet.adaptiveRouting.roles` and `agentRoles` name the roles `explorer`, `seat`, `checker`, `reviewer` and `judge` (and `builder` in `agentRoles`).
- Every dispatched worker run has a wall clock, `fleet.limits.runTimeoutMs` (default 30 minutes, queue time included). At 85% the run hands back; at the limit it seals `timed_out`.
- Reviewing earlier sessions for memory is off unless `context.memory.surfaces.history: on`; observation memory is `context.memory.surfaces.observe`.
- `pancode context index` writes `.pancode/codemap.json`, and playbooks live in `.pancode/playbooks/`.
- A turn on a cloud or subscription target is refused when the live model list lacks the requested model (`model_unavailable`) or another model answered (`served_model_mismatch`).
- An unknown or peer-incompatible agent profile refuses the dispatch instead of falling back to another target.

### Terminal

- A new look: the Pan/Code palette and wordmark, a `>P_` mark, and yolo mode painting its own composer rails. `PANCODE_ASCII=1`, `TERM=dumb` and `TERM=unknown` draw all chrome, diagram line art and the turn receipt in ASCII.
- `pancode --resume [<id|prefix>]` reopens a session (bare opens the picker) and `--continue` opens the project's latest. `pancode --target <id> --model <ref>` opens a session on another chat route without changing `settings.yaml`.
- `/view` opens on Diffs & checks. A cut transcript card says how to see the rest.
- `/help` finds commands by alias, and `/help <plugin>` lists a plugin's prompts beside its extension commands.
- Turn receipts split fresh and cached input and state cache writes. The exit summary covers the whole visit and names the parts nothing measured.
- `/context` shows the autocompact threshold and output reserve, including after `/compact`. `/usage` names the quota window that binds first.
- Approval cards take the dock width. A verify card prints the argv and the command its policy resolved, and a pure sandbox-escape card offers `Alt+P` to approve that exact escape for the session.
- A lowered completion claim reads `declared done, assessed partly done: ...` and names the tasks still open.
- The Fleet band lists live workers first, and a resumed session lists its helper runs.
- Browser screenshots draw inline on Kitty and iTerm2 graphics terminals.

### Desktop (alpha)

- `pancode gui` opens in dark by default; light and system stay under Settings, General.
- A first run can choose Explore without a model, which opens every page that needs no connection. PanHub, Machines, Usage, Connections and Models work with no workspace open.
- The background service runs as a systemd user unit, a launchd agent on macOS or a logon task on Windows.
- The slash palette lists PanCode commands, prompt templates and extension commands. A typed `/name` the open session cannot serve is never sent.
- Approval cards name what a dispatch plan starts in the terminal's words and state their deadline.
- The Usage page shows the 30-day `usage report` with its Economics section. Resumed turns keep their usage, and unmeasured figures read `not measured`.
- The Evidence page names the check that decided a compromised run.
- A copilot-sdk or claude-sdk target missing its component names it and the `pancode tools install <id>` that adds it.
- Layouts fit 390 px phone screens, and unknown addresses get a not-found page with a link home.

### ACP

- `pancode acp` follows the current ACP schema: PanCode's own data (models, thinking levels, notices, fork parents) rides under `_meta`, model selection is `_pancode/session/set_model`, and `session/new` requires `mcpServers`.
- `session/resume` and `session/load` replay a session, compaction included, and `session/resume` sends `usage_update`.
- `$/cancel_request` is honoured: a prompt ends with stop reason `cancelled`, other requests answer `-32800`. One session runs per process; a second opener gets `-32010 session_limit`.
- `usage_update` carries `cost` only for a measured personal charge. `_meta["pancode/usage"]` is compact unless the client asks for the full form with `clientCapabilities._meta["pancode/usage"] = {version: 1}`.
- `_pancode/commands/list` returns the catalog, the loaded prompt templates and the extension commands. Extension commands run in the extension runtime, not as model turns, over ACP and `pancode run`.
- Delegations to external ACP agents report their usage and model, settle typed causes (`acp_auth_required`, `acp_model_unavailable`, `acp_transport_error`, `usage_limit_reached`) and can continue in the peer's session (`run --agent <id> --continue <runId>`).

### Headless runs and the CLI

- `pancode run` JSON usage is compact by default (facts and economy displays per scope); `--full-usage` writes the full fold. `run_end` carries the main agent's tools and safety and counts dispatched workers' usage.
- A text run ends with one stderr line: `pancode run: session <id> · <outcome> · <N> requests · <in>/<out> tokens · <cost>`.
- `--output <path>` names a file the run must write (else exit 1 `missing_output`), `-o` writes the final answer, `--task-file` carries a whole task envelope, and `--fail-on-verify` fails on any red check.
- Typed exits: 3 `permission_required`; 4 `max_requests`, `max_tool_calls` or `max_cost_usd`; 2 for usage errors, `schema_unsupported` and `session_live`; 1 with a cause such as `context_overflow` or `verify_failed`.
- `pancode schema <name>` prints `run-result`, `run-events`, `task`, `help` and `fleet-result`. `help --json` prints the command manifest and `--help --all` every path, `dev` and `systemone` included.
- Unknown subcommands and flag typos suggest the closest name. An ambiguous session prefix lists the matches.
- `pancode session history|show|export|fork|compact|rm`, `run --resume` with `--fork`, and `pancode config get|set|unset` work from the shell.
- `pancode doctor` lists only rows that need attention (`--verbose` for all), exits 1 when a configured chat route cannot run (a home with no route yet exits 0 and names `pancode configure`), and warns when another `pancode` comes first on `PATH`.
- `pancode usage` with no subcommand prints the report.
- `pancode extensions services <id> --model <target>/<model>` gives an extension that declares the model service its model.

### Fleet and dispatch

- `fleet run <playbook> "<task>"` fills the playbook's `{{task}}`. `fleet run` takes `--output-format`, `--cwd`, `--timeout`, `--max-cost-usd` and `--detach`, with `fleet wait`, `fleet cancel`, `fleet list` and `fleet admission status|drain|open`. A drained gate refuses `fleet run` before it creates anything.
- Builtin playbooks `build-review` and `seat-stretch`; `pancode playbook new <name> --from <builtin>` copies one.
- `pancode fleet land --discard` previews removing a kept run's branch, worktree and claim, and `--discard --yes` removes them. A failed review loop prints each failed check inline.
- A reviewer that finds issues settles `done` with `review found N issues` and records one finding per failed check. A check name such as `test coverage` reports what the reviewer read and claims no run.
- A worker whose own report or final tree shows a failing check reads `failed validation: <checks>`. A run whose evidence is missing is retried once on another model.
- `compete` runs host checks on every candidate before judging. A plan wider than a concurrency limit runs in waves.
- `fleet status` shows running code steps and cached tokens; batch headers count cancelled runs apart from failed ones.
- SSH dispatch carries store grants (project id, roots, tag paths) that the node verifies before it runs.

### Safety

- New settings: `safety.liveCheckTargets`, `safety.sandboxCacheMaxGiB` (default 4), `safety.limits.bashIdleSeconds` (default off) and `safety.validationWrappers`.
- MCP tool calls are judged on their declared path arguments like file access, and a path may name a PanStore blob as `store:<tag>:<blob>`. `pancode mcp trust <builtin id> --network` lets one shipped PanKit server reach the network in workers.
- Deleting the workspace's `.git` is a hard block, and `rm-rf-root` matches only root, top-level and home deletions. Operator-only changes (trust, settings, PanCode's own state) go to the operator.
- An `ask_user` answer approves a sandbox escape only when its question names leaving the sandbox.
- Redaction covers more credentials (`DB_PASS`, `PGPASS`, `*_PASSPHRASE`, `MYSQL_PWD`, `AccountKey`, `Authorization: ApiKey`) and any value assigned to a secret-looking variable name in command output.
- Shell command classification reads hex dumps, checksums and `file` as inspection, treats print-only text and quoted heredocs as data, and does not count `$TMPDIR` redirects as changes. A project check script run by its interpreter counts as validation.
- A blocked-tool finding names each blocked tool and the rule that refused it.

### Memory and context

- `memory_note` records a note bound to evidence: a command that succeeded or a file that was read. `context.memory.surfaces.lessons` and `.delivery` set who writes lessons and how they arrive.
- `context.memory.sideShare` (default `0.15`) caps automatic memory spend. `pancode memory consolidate` merges and demotes with no model call.
- `pancode memory list` and `/memory` name lessons the checkout withholds, and `memory prune --stale` says why it keeps one.
- A stated memory keeps every labelled, bulleted or numbered item after it.
- Compaction prices context at the route's measured characters per token, keeps the session when a fold would save nothing, and enters long code reads as signatures. Small windows scale their reserve and refuse a window below the request floor.
- `/fork` carries a compaction written on the fork message.

### Usage and cost

- `/usage`, the exit summary, `telemetry cost`, `usage report` and the desktop Usage page show the economy per call: extra cost, provider charge, seat credits, energy and API equivalent. Partial sums name the calls they cover.
- Seat routes such as GitHub Copilot show measured credits as the cost. `$0.00 local` is for local-native targets only; other free amounts read `$0.00 free` or `$0.00 free (mixed)`.
- Usage windows count a project's task worktree runs under the project and add a safety judge line. `telemetry surfaces` lists what each side surface cost.
- Retried worker runs count toward the turn that dispatched them.

### PanHub, PanKit, PanStore, PanSDK

- **PanHub.** `hub list` and `hub search` print a table that fits the terminal. Core and verified packs install trusted, listed packs install as foreign, and an install refuses an id another publisher holds. `integrations.hub.index` names the base URL for the planned signed index refresh; this build never reads it. The hpc and science-data packs use the PanKit servers, and every bundled skill declares the requests it serves.
- **PanKit.** `pankit serve|list|doctor|manifest|catalog`; `pankit catalog --example` prints a valid catalog file. `pancode doctor` reports each builtin server and the paths it launches.
- **PanStore.** `panstore --root <dir>` runs the store without the harness. New: `store locks` and `store locks break`, `store put --link`, `store usage` and `store verify --record-unrecorded`.
- **PanSDK.** `defineTool`, `defineServer` and `serveStdio` build MCP servers with no runtime dependencies. Extensions that declare model or store services get `ctx.complete` and `ctx.blobs`. `pancode extensions init|validate|test` scaffold and check an extension.
- **Data.** The `data` tool and PanKit's scidata server read Zarr v2 and v3 stores and inspect ADIOS2 BP4 and BP5 directories.

### Install and upgrade

- Install with the installer (`curl -fsSL https://pancode.dev/install.sh | sh`) or `npm install -g @akougkas/pancode`. The installer downloads one bundle for your platform from the GitHub release, verifies its SHA-256 against the release's `SHA256SUMS` and unpacks it. A bundle holds PanCode, the Node.js it runs on and the dependency tree the release was tested with, so nothing is resolved from a package registry at install time.
- The installer writes a launcher for every packaged command, so `panstore` and `pankit` are on `PATH`, and uninstall removes them.
- After a package-manager update, run `pancode upgrade --post-install`, then `pancode doctor`. `pancode upgrade --rollback` switches back to the previous installed version.
- `pancode doctor --fix` drops plugin or extension install records this build does not accept.
- `pancode tools install browser` adds the browser runtime, and a `browser` verifier kind gates a page on console errors, failed requests or accessibility checks.
- The documentation and pancode.dev describe current behaviour only, with guides for PanHub, PanKit, PanStore and PanSDK and a PanHub catalog page built from the bundled index.
