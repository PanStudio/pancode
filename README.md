<p align="center">
  <a href="https://pancode.dev"><img src="https://raw.githubusercontent.com/PanStudio/pancode/main/assets/banner.webp" alt="PanCode: systems software for coding agents" width="100%" /></a>
</p>

# PanCode

**PanCode is a terminal coding agent for local and cloud models.**

Start with a local model and switch to a hosted one mid-task without starting a
new session. PanCode can fix a failing test itself or hand the job to Claude Code
or Codex as a worker. Review the diff and see which tests ran before you keep the
change.

PanCode is [source-available](LICENSE) from PanStudio.

<p align="center">
  <a href="LICENSE"><img alt="PanCode License 1.0" src="https://img.shields.io/badge/license-PanCode%201.0-07e4b4?labelColor=000000&amp;style=flat-square" /></a>
  <a href="https://pancode.dev"><img alt="Website: pancode.dev" src="https://img.shields.io/badge/docs-pancode.dev-4aa8ff?labelColor=000000&amp;style=flat-square" /></a>
</p>

<p align="center">
  <a href="#get-started"><strong>Get started</strong></a> ·
  <a href="#your-first-task">First task</a> ·
  <a href="#what-you-get">What you get</a> ·
  <a href="#documentation">Docs</a> ·
  <a href="https://pancode.dev">Website</a>
</p>

## Get started

You need a model that supports tool calling. The installer downloads one
verified archive that holds PanCode and the Node.js it runs on, and needs no
root:

```bash
curl -fsSL https://pancode.dev/install.sh | sh
```

On Windows, run `irm https://pancode.dev/install.ps1 | iex` in PowerShell. On an
interactive desktop Windows x64 fresh install, the installer offers Linux
(WSL 2, recommended) for the Linux toolchain, bubblewrap OS sandbox and native
workers (with the native PanCode window on WSL x64), while keeping Plain Windows
one choice away. Pass `-PlainWindows` to install directly on native Windows (no
administrator rights, Windows paths, no local OS sandbox), or run the
`install.sh` command above inside an existing WSL 2 distribution.

The installer puts the launcher at `~/.local/bin/pancode` and adds it to
`PATH` by default on interactive installs (pass `--no-modify-path` or
`-NoModifyPath` to skip). On an interactive desktop session it also attempts to
add a PanCode entry to your app launcher, the Start Menu on Windows and WSL, or
`~/Applications/PanCode.app` on macOS, and to set up the background web service
(on Linux and WSL, the background service also requires a running systemd user
session; pass `--no-gui` or `-NoGui` to skip both). The entry opens PanCode in
its own window when available, which the installer places beside PanCode.

The installer covers Linux x64 with glibc 2.28 or newer (WSL x64 included),
Apple Silicon Macs and Windows x64. On any other system, install with npm as
shown below; PanCode then runs in your terminal.

If your shell cannot find `pancode`, open a new shell or follow the
installer's `PATH` instruction, then run
`command -v pancode` to see which file the bare name reaches.

<details>
<summary><strong>npm, building from source, HPC login nodes</strong></summary>

With Node.js `>=24.7.0 <26 || >=26.15.1` (Node 24.7 or newer, excluding Node 26.0.0 through 26.15.0) already installed:

```bash
npm install -g @panstudio/pancode
```

From source, build the v0.9.12 release:

```bash
git clone --branch v0.9.12 https://github.com/PanStudio/pancode.git
cd pancode
corepack enable pnpm
pnpm run install:local
export PATH="$HOME/.local/bin:$PATH"
hash -r
"$HOME/.local/bin/pancode" --version
command -v pancode
```

The installer supports x64 Linux with glibc 2.28 or newer, including HPC
login nodes. [HPC clusters](docs/guide/hpc-clusters.md) covers proxies,
mirrors and air-gapped sites, and
[installation and lifecycle](docs/guide/installation-and-lifecycle.md) covers
upgrade, rollback, reset and uninstall.

</details>

## Your first task

Start PanCode in a project. The first launch connects a model: it offers what
it found on this machine (environment keys, stored logins, installed vendor
CLIs, or local model servers), or you pick an API key, a subscription, a model
server or a setup file from your lab. From inside a session, ask
`Show me around PanCode` and PanCode walks you through what you want to see
([Show me around](docs/guide/show-me-around.md)).

```bash
cd /path/to/your/project
pancode
```

Ask a read-only question first:

> Explain how this repository builds and runs its tests. Do not change files.

Then ask for one change with a finish line, such as the test that must pass:

> The test in tests/test_solver.py fails. Make the smallest fix, run the
> tests, show me the diff, and tell me anything you could not verify.

`/views` shows the evidence for the change, `/usage` what it cost, and
`/rewind` restores your files from the snapshot taken before it. The same
task runs from a script with `pancode run`, which prints the answer and exits
with a status your CI can read:

```bash
pancode run --read-only "Summarize this repository and how to run its tests."
```

## What you get

- **Terminal and desktop.** The terminal is the primary interface: bare
  `pancode` runs in the terminal you start it from, or opens in the PanCode
  window from your app launcher when available, with a native sidebar
  (`Ctrl+Shift+B`), optional session restore on launch (`window.restoreOnLaunch`),
  and one set of keys for Agents, Tasks, the Board and Views. Panos manages tabs
  and panes in the PanCode window or in attended `herdr`, `tmux` and `zellij`
  multiplexer sessions. File edits render as structured diffs,
  appearance adjusts through themes, contrast levels and window fonts, the
  scrollable prompt editor offers inline next-prompt suggestions alongside
  `/preview` and `/template`, and `Alt+~` opens a quick shell pane inside the
  PanCode window. `pancode --persist` keeps a full terminal running across
  disconnects on Linux with `herdr` (`pancode session reattach <id>`), and
  `--attach` opens a local attach socket on interactive, headless (`pancode
  run`) and ACP (`pancode acp`) hosts. `pancode gui` serves a desktop app
  (alpha) from your machine on the same runtime, settings and sessions, with
  background login services on Linux, macOS and Windows. `pancode gui background
  install --tailnet` serves it over HTTPS inside your Tailscale network, so your
  phone can sign in and install it. [Commands and modes](docs/guide/commands-and-modes.md) · [PanCode window](docs/guide/panes-and-files.md) · [Desktop](docs/guide/gui.md)
- **Panos and fleets of workers.** Panos dispatches bounded workers on this
  machine or on another machine over SSH after `pancode fleet hosts setup`, and
  `pancode fleet run` runs a saved playbook as a fleet. In the PanCode window,
  interactive worker view tabs follow live diffs and command output with in-tab
  steer and cancel controls. [Fleet dispatch](docs/guide/fleet-dispatch.md)
- **Routing across any provider.** `pancode configure` connects local servers,
  lab model routers, cloud API keys and subscriptions such as ChatGPT, Claude and
  GitHub Copilot, and a small local model gets the same tools and checks as a
  frontier API. Scoped `routes` tables map every role to an ordered target chain,
  from `main` and agents to `memory`, `compaction`, `judge`, `triage`, `title`,
  `vision` and `comms`, with `/routes` and `pancode routes` to inspect or edit
  them and `pancode routes plan --apply` to fill defaults from configured
  connections. Named route sets (`routeSets`) switch roles together with
  `pancode routes use <set>`, or for one launch with `pancode --routes <set>`,
  `pancode run --routes <set>`, or `--route <role=target>`. [Connect a model](docs/guide/configuration-and-connections.md) · [Routes](docs/guide/configuration-and-connections.md#routes)
- **Safety.** Commands run in an OS sandbox (bubblewrap on Linux,
  `sandbox-exec` on macOS) that only your approval lets them leave, a floor
  that no autonomy level removes refuses wiping your home directory or
  rewriting PanCode's own settings, and a metered-call guard
  (`safety.meteredCalls`, default `ask`) prompts before the first pay-per-token
  call on a metered connection in a session. [Sandbox and safety](docs/guide/sandbox-and-safety.md)
- **Verification.** A finished task is a claim that PanCode checks against
  the commands that ran, and `pancode run --verify "<cmd>" --fail-on-verify`
  exits 1 when the check fails. [Quality policies](docs/guide/quality-policy.md)
- **Memory.** PanCode keeps requirements, failed attempts and diagnoses in
  session memory, Panos maintains a per-repository working scratchpad for
  confirmed Git repositories separate from operator memory, and `pancode memory`
  reviews the notes that outlive a session. [Proactive memory](docs/guide/proactive-memory.md)
- **Codemap and PanWiki.** PanCode builds a structural codemap for symbol and
  dependency navigation through `code_nav`, and `pancode context wiki` (or
  `/context wiki`) generates and refreshes a source-grounded architecture wiki
  (PanWiki) under `.pancode/wiki/` with preflight previews, out-of-date tracking
  and optional idle updates. [Project context](docs/architecture/project-context.md) · [Context engine](docs/architecture/context-engine.md#codemap-and-architecture-wiki)
- **PanHub packages.** `pancode hub` installs skills, plugins and
  extensions, each pinned by a SHA-256 of its whole tree, with `/hub` or Alt+L in the terminal. [The hub](hub/README.md)
- **HPC and science plugins.** The hub's `hpc` plugin carries an MCP server for
  node facts, software modules, Spack and Darshan I/O traces, and the
  `science-data` plugin one for dataset catalogs. `pancode hub install
  plugin:hpc` adds it, and Claude Code and Codex can run the same servers.
  [Science plugins](docs/guide/panhub.md#science-plugins)
- **Data analytics.** PanCode's built-in `data` tool computes exact column
  profiles, filtered counts, group-by aggregates and exact decimal sums across
  CSV, TSV, `.xlsx` and Parquet without a script.
  `pancode hub install plugin:data-analytics --project` adds nine skills for
  pandas, matplotlib and interactive Plotly charts, AppTest-verified Streamlit
  dashboards, Tableau, scikit-learn and time series, DuckDB and Excel MCP
  servers, four analytics agents, a `pypi` egress preset, and a skill that
  starts and checks a pinned uv Python project on request. `Alt+4` opens the
  board, where PanCode shows the session's data, charts and model runs, and in
  VS Code's terminal PanCode draws charts inline when the terminal's image
  setting is on and opens files in the editor. [Data analytics](docs/guide/analytics.md)
- **ACP beside other agents.** `pancode acp` serves PanCode to ACP editors, and
  Panos can delegate a task to an installed coding agent, and
  `pancode interop adopt` brings that agent's skills, agents and prompts in
  after review. [Interoperability](docs/guide/interop.md)

> **Pre-1.0.** Commands and settings can change between minor releases.

**Your data, your call.** PanCode masks the credentials it recognizes in shell
and script output before a model reads it, runs on local AI when you want
privacy, and lets you choose any model from any provider. A hosted provider
sees what you send it, and a free hosted model often exists to keep it, so
PanCode marks every connection as *Yours*, *Hosted, nothing kept* or *Hosted*.
Your prompts go to the models and agents you set up, and background memory
stays on your session's connection or one that is *Yours* or *Hosted, nothing
kept* until you route it elsewhere.

PanCode needs no account and sends no usage data home. It is source-available
and free for individuals, small organizations, and noncommercial research and
teaching. See [License](#license).

## For AI agents: installing PanCode

If a user asked you to install or drive PanCode, every step here is
non-interactive.

```bash
curl -fsSL https://pancode.dev/install.sh | sh -s -- --no-gui
export PATH="$HOME/.local/bin:$PATH"
"$HOME/.local/bin/pancode" --version
pancode configure --list
pancode configure --id local --runtime ollama \
  --url http://127.0.0.1:11434 --model <model>
pancode routes set main local/<model>
pancode doctor
pancode run --read-only "Summarize this repository and how to run its tests."
```

`pancode configure --list` names every runtime and what it needs, and
`--api-key-env <VAR>` names a key variable so no key is written down. Run
`pancode routes plan --apply` to fill every remaining role from configured
connections. For GitHub Copilot, the user signs in with `copilot login` or
`gh auth login`, then `pancode programs install copilot-sdk`,
`pancode configure --id copilot --runtime copilot-sdk --model <model>`, and
`pancode routes set main copilot/<model>`.
Subscription sign-ins, the interactive terminal, project trust and sending a
report are the user's to do. [Exit codes and output](docs/guide/exit-codes-and-output.md)
documents every `pancode run` flag, exit code and JSON field.

## Documentation

| You want to | Start here |
| --- | --- |
| Get productive in the first hour | [Documentation map](docs/README.md) |
| Install, connect, troubleshoot | [Installation](docs/guide/installation-and-lifecycle.md) · [Connect a model](docs/guide/configuration-and-connections.md) · [Troubleshooting](docs/guide/troubleshooting.md) |
| Run on a cluster | [HPC clusters](docs/guide/hpc-clusters.md) · [The store](docs/guide/panstore.md) · [Science plugins](docs/guide/panhub.md#science-plugins) |
| Find a command or setting | [Commands and modes](docs/guide/commands-and-modes.md) · [Configuration reference](docs/guide/configuration-reference.md) · [Environment variables](docs/guide/environment-variables.md) |
| Script it | [Exit codes and output](docs/guide/exit-codes-and-output.md) · [Tool usage](docs/guide/tool-usage.md) |
| Define checks or coordinate workers | [Quality policies](docs/guide/quality-policy.md) · [Fleet dispatch](docs/guide/fleet-dispatch.md) |
| Extend PanCode | [The hub](docs/guide/panhub.md) · [Plugins](docs/guide/plugins.md) · [Extensions](docs/guide/harness-extensions.md) · [Extension API](docs/guide/sdk.md) · [Interop](docs/guide/interop.md) |
| Understand what PanCode may touch | [Sandbox and safety](docs/guide/sandbox-and-safety.md) · [Safety model](docs/architecture/safety-model.md) |
| Learn a word | [Glossary](docs/guide/glossary.md) |
| Explore the implementation | [Architecture](docs/architecture/architecture.md) |

The same guides, with tutorials and research pages, are on
[pancode.dev](https://pancode.dev/docs.html), and PanCode searches them for
you from inside a session.

## Contribute and get help

Questions are welcome as
[issues](https://github.com/PanStudio/pancode/issues/new?template=question.yml). To ask one or
report a bug, run `/report` inside PanCode or `pancode report` in a shell: it
fills in your version and setup, masks private details, and shows you the
text before it is sent. Multiple issues can be drafted in one turn and reviewed
or sent together with `/report send --all` or `pancode report send --all`.

[Issues](https://github.com/PanStudio/pancode/issues) ·
[Contributing and conduct](CONTRIBUTING.md) ·
[Changelog](CHANGELOG.md) ·
[Security](CONTRIBUTING.md#reporting-a-vulnerability)

## License

PanCode is source-available under the PanCode License 1.0. In plain words:

- PanCode is free to use for individuals, for small organizations (fewer than
  100 people and under 1,000,000 USD in yearly revenue), and for
  noncommercial research and teaching.
- Larger organizations need a commercial license from PanStudio. One person
  may evaluate PanCode for such an organization for up to 32 days.
- Nobody may sell PanCode or offer it as a paid hosted service. Using PanCode
  to produce your own work, paid work included, is not selling it.

This summary is not the license. The full terms are in [LICENSE](LICENSE).

## Author

PanCode is written and maintained by [PanStudio](https://github.com/PanStudio).
For a commercial license, write to `contact@pancode.dev`.

PanCode speaks [ACP](https://agentclientprotocol.com) and [MCP](https://modelcontextprotocol.io).
It uses two [Pi libraries](https://github.com/earendil-works/pi): `pi-ai` for
provider adapters and `pi-tui` for terminal rendering. See [NOTICE](NOTICE) and
[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md) for dependency and component notices.

Copyright 2026 Anthony Kougkas.
