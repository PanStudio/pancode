# Configuration, Connections, Runtimes, and Auth

PanCode talks to models through connections. A connection is saved model access: a provider API, a subscription sign-in, a model server on your machine or a compute node, or a lab gateway, with its address, credential and default model. Use this guide to connect a model, choose which connections answer chat and run workers, and change saved settings. It also lists every setting with its default and when a change takes effect.

The exact contracts live in source: [settings](../../src/core/defaults.ts), [validation](../../src/core/settings-validate.ts), [connection descriptors](../../src/domains/providers/types/connection-descriptor.ts), and the [runtime registry](../../src/domains/providers/runtimes/builtins.ts).

## Start here

| Task | Entry point |
| --- | --- |
| Connect a model | [First-run flow](#first-run-flow), or `pancode configure --quick` when you already know the endpoint |
| Use a model running on your own machine or a compute node | [Use a local model server](#use-a-local-model-server) |
| Understand how an existing home picks a chat route | [Chat route detection](#chat-route-detection) |
| Apply a lab or site setup file | [Setup files](#setup-files): `pancode configure --import <path-or-https-url>` |
| Inspect, assign, explain or plan model routes | [Routes](#routes): `pancode routes`, `pancode routes plan --apply`, or TUI `/routes` |
| Edit saved settings | `pancode configure --settings` or TUI `/settings`; TUI `/config` opens Models, where **Add a connection** or **Connect by URL** adds one |
| Inspect or probe connections | `pancode connections` |
| Check a model list | `pancode models --connection <id>` |
| Make a connection report cost | [Pricing and cost provenance](#pricing-and-cost-provenance) |
| Find exact keys, flags, and project file owners | [Configuration reference](configuration-reference.md) |
| Troubleshoot startup and provider errors | [Troubleshooting checklist](#troubleshooting-checklist) |

## Use a local model server

1. Start the server and load a model that can call tools: LM Studio, Ollama,
   llama.cpp, vLLM, SGLang or an OpenAI-compatible server. PanCode works only through tools,
   so a model without tool calling cannot read a file or run a command.
2. Run `pancode`. On a new home it looks for a server on its default port
   (LM Studio 1234, Ollama 11434, llama.cpp 8080, vLLM 8000, SGLang 30000)
   and offers it, for example `A model server at http://127.0.0.1:11434 (Ollama)`.
   Choose it. PanCode sends one short test request and saves when the model
   answers.
3. On another address or port, run `pancode configure`, choose
   **A model server or gateway** and give its address.
4. Run `pancode doctor`. Its `chat` row should end in `endpoint reachable`.
   `pancode connections --probe --tools --connection <id>` sends a test that shows
   whether the model really calls tools.

The context window comes from the server where it reports one; see
[Context-window provenance](#context-window-provenance).

## Directory locations

### Where does settings.yaml live?

User `settings.yaml` lives in the config directory; run `pancode paths --json` to find its location on this machine.

`pancode paths --json` prints the resolved config, data, state, and cache directories. `PANCODE_HOME` sets a shared root; `PANCODE_CONFIG_DIR`, `PANCODE_DATA_DIR`, `PANCODE_STATE_DIR`, and `PANCODE_CACHE_DIR` override individual roots. See the [environment reference](environment-variables.md) and [directory resolver](../../src/core/xdg.ts).

User settings are stored at `<configDir>/settings.yaml`. Project layers are `.pancode/settings.yaml` and `.pancode/settings.local.yaml`. Later layers win: built-in defaults, then the user file, then the project file, then the local file, then CLI flags. Inside a Git repository these files apply from any subdirectory: each project entry comes from the nearest `.pancode/` that has it, up to the repository root, and a new one is written at the root. Outside a repository they come from the nearest folder at or above the working directory that holds a `.pancode/` directory or a `PANCODE.md` file, so a session started in a subfolder of such a folder uses its configuration; that walk stops below the home directory and any filesystem root, stays inside the user profile on Windows, and on Linux and macOS passes over a marked folder another user owns or can write. With no marked folder only the working directory counts. `.pancode/verifiers.yaml` and generated files stay with the working directory.

## First-run flow

For terminal setup, run `pancode configure` or start `pancode` in a new home. An interactive start whose home has no chosen model runs setup before anything else, including the question about opening a home or system folder. Opening the PanCode window from your launcher boots straight into Panos at home with the PanCode window's native sidebar (no pre-boot Home menu or home-folder confirmation), where you can open or create projects in new tabs. In a plain terminal started in a home or system folder, after setup PanCode lets you pick a discovered project folder inside your home directory (scanned breadth-first for markers such as `.git` or project manifests), enter an existing project folder path, create a new project folder and open PanCode there, open the current folder anyway, or exit for now. On your first interactive TUI launch (never on `--resume` or `/restart`), PanCode also opens a once-only skippable four-step onboarding tour (or a one-line notice in screen-reader and ASCII mode) whose final step offers to send Panos `"Show me around PanCode"`; replay it any time with `/tour`. An existing home with no chat route first tries [chat route detection](#chat-route-detection) and starts configure only when nothing is detected. A saved chat route that cannot be used is kept, and startup says what to fix. For setup in the desktop app, run `pancode gui` and use **Guided setup** on the home page; a prior configure run is optional. Both presentations run the same connection wizard.

The first question is **What do you have?**: **An API key**, **A subscription** (ChatGPT Plus or Pro, Claude Pro or Max, GitHub Copilot), **A model server or gateway**, or **A setup file from my lab or team** (see [Setup files](#setup-files)). PanCode chooses a unique internal connection id and fills known local addresses. An installed coding agent can also be added as a worker-only connection when detected on screen one or when adding another connection with `configure`.

1. Provide what the row asks for. A pasted API key names its provider from the key's prefix (`sk-ant-` is Anthropic, for example) and PanCode asks which provider only when the prefix is shared or unknown. A subscription signs in: a browser opens on a desktop, and over SSH or without a display a link and a code are printed. For `copilot-sdk` or `claude-sdk`, when the separate SDK component is not yet installed, setup offers a single confirmation (**Install and connect** or **Not now**) before installing the component and connecting. In the desktop app's hosted wizard, GitHub Copilot sign-in prints the CLI login command (`copilot login` or `gh auth login`) and offers **Check again** without cancelling setup. A model server asks for its address.
2. For a model server or gateway, PanCode performs a passive reachability and model-list probe; this sends no generation request. A key or subscription provider gets no passive check.
3. PanCode picks the model: the provider's recommended model when its catalog lists one, otherwise the only model a server lists; when a server lists several and none is recommended, you pick from the list. If a discoverable endpoint returns no models, start the server or load a model and choose **Check again**. Typing an unverified wire id is an explicitly advanced fallback.
4. Test. For chat-eligible runtimes, PanCode sends the model one short test request and saves when it answers: `Testing <connection> / <model> ... answered in <t> s.`, then `Saved. Chat and workers use this model. Change it any time with /model or /config.` A failure shows the provider's message and one fix, with **Try again**, **Change the key or address**, **Save anyway** (saved as not checked) and **Connection and machine details**. That last row opens the review: reachable, live model discovery, catalog/cache fallback and facts not checked, **Choose a different model**, and usable CPUs, available memory and automatic local-worker sizing; its **Save connection** sends the test again. With `--no-verify`, or for a worker-only runtime such as `codex-cli` or `claude-code`, setup ends on that review instead.
5. The first chat-eligible connection becomes `routes.main`; shipped defaults and the [computed route plan](#default-route-plan) handle the remaining roles. Setup prints the computed route plan without writing those defaults (they stay computed unless you pin them with `/routes` or `pancode routes set`) and asks once per metered cross-provider suggestion before pinning it.
6. On a first run, if adoptable user-scope resources (skills, agents, prompts, instructions, MCP servers, hooks or plugins) exist in other coding agents' folders on disk, setup shows an interactive checklist to import selected items into PanCode user scope (adopted skills and agents stay text-only and source folders are never modified) or **Skip for now**.

When PanCode finds routes before asking (a provider key in the environment, a sign-in or key it stored, a saved connection, a model server on a default loopback port, or an installed vendor CLI with an existing login), the first screen is **PanCode found a way to reach a model:** with one row per route and **Set up something else**. Screen one passively detects installed `copilot`, `claude` and `codex` CLIs with existing logins (honoring `PANCODE_INTEROP_HOME` and never starting a login or OAuth flow). `copilot` and `claude` are offered even before their SDK components are installed and install their component on one confirmation, and `codex` configures a `codex-cli` worker connection. Antigravity (`agy acp`) cannot answer chat, so it is added from **Add a connection** once a chat route exists rather than on screen one. Choosing a chat route skips the provider, address and credential steps and goes to the component check (if needed) and test request, or to the model step when the detection carried no model. The detection rules are in [Chat route detection](#chat-route-detection).

When setup still needs something, PanCode says it the same way everywhere (startup, `doctor`, `run`, the footer and the desktop app): one sentence naming what is missing, followed by the command that fixes it, for example `openai has no key or sign-in stored. Run: pancode auth login openai`. In the terminal app the footer and a failed prompt add `(or press Enter on /config)` to a missing sign-in. A chat connection at an address a project's settings chose gets none of your keys, so its sentence says to define the connection in your user settings with its own key variable (`auth.apiKeyEnvVar`) instead of naming a login. It never suggests a well-known variable such as `OPENAI_API_KEY`, since the project picked the address.

`pancode configure --quick` retains the URL-first shortcut. It identifies compatible local runtimes where possible, requires live model discovery, and is intended for users who already know the endpoint.

For saved defaults use `pancode configure --settings`. Each area shows its complete setting catalog in one grouped menu; uncommon controls are not hidden behind a second page. To assign models to `main`, side roles (`memory`, `compaction`, `judge`, `triage`, `title`, `suggest`, `vision`, `decide`, `embed`, `comms`) or agents, use `/routes` or `pancode routes set` ([Routes](#routes)). Turn `context.memory.enabled` off to stop proactive memory's background model calls. Jump to an area with `pancode configure --section models|chat|workers|context|safety|workspace|advanced`; no other name opens one. Runtime IDs available in the installed build come from `pancode configure --list`.

## Setup files

A lab, site or team can publish one YAML file that connects PanCode to its models. `pancode configure --import <path-or-https-url>` reads it, prints where prompts will go, asks once, and saves it; first-run setup offers the same as **A setup file from my lab or team**.

```yaml
# lab-pancode.yaml
notes: "Lab gateway. Ask #research-computing for a key; export it as LAB_API_KEY."
connections:
  - id: lab
    runtime: openai-compat
    url: https://llm.lab.example.org/v1
    defaultModel: qwen3-coder-480b
    capabilities: { contextWindow: 131072 }
    auth: { apiKeyEnvVar: LAB_API_KEY }
chat: { connection: lab }
fleet: { connection: lab, model: qwen3-coder-480b }
```

- A file may hold only `connections`, `chat`, `fleet` and `notes`. Each connection may hold only `id`, `runtime`, `url`, `defaultModel`, `wireModels`, `capabilities`, `pricing` and `auth` with `apiKeyEnvVar` or `oauthProfile`; `chat` and `fleet` hold `connection` (a connection in the file) and an optional `model`. Any other key, such as a literal key (`auth.apiKey`), request `headers` or `safety` settings, refuses the whole file and names the key, so a setup file never carries a secret or changes what PanCode may do.
- The preview lists each connection's address, model and key source, and warns `warning: <id> uses plain http to a public address; prompts and keys cross the network unencrypted` for plain `http` to a host that is not loopback or a private IP address (a cluster hostname such as `gpu-node-07` gets the warning too).
- On a terminal it asks `Apply these changes? [y/N]`. `--yes` applies without asking, for scripts; without a terminal and without `--yes` it prints the import preview, then exits 2 without applying it.
- A connection with the same id and different settings is refused unless `--replace` is given. Importing a file that is already saved changes nothing and exits 0.
- Only the named connections and routes (`routes.main` from `chat` and `routes.agents` from `fleet`) change; other settings, project settings and stored credentials stay as they are. After saving, PanCode prints one line per connection saying whether it is ready or what is missing, such as a key variable not set in this shell.
- A URL must be `https` (a redirect to anything else is refused); the file may be at most 64 KiB, and the fetch uses the proxy the environment names.

## Chat route detection

A bare `pancode` start in an interactive terminal checks the saved chat route before the TUI boots. Headless `run`, ACP and non-TTY starts never detect or configure, unless `PANCODE_INTERACTIVE=1` forces interactive mode. The check is `classifyDefaultConnection` in [`src/cli/default-connection.ts`](../../src/cli/default-connection.ts), a credential-presence check that does no network work. Its verdict is `usable`, `no-connection`, `no-model`, `ineligible-runtime` (the connection's runtime is not an HTTP runtime), `missing-component` (the runtime needs a separately installed SDK component, such as `copilot-sdk`, that is not installed or whose install is broken) or `missing-credential`. A user whose route is `usable` pays nothing for what follows.

| Home state | Verdict | What the start does |
| --- | --- | --- |
| New: `settings.yaml` is missing or names no connection and no chat route (as the installer leaves it) | not usable | Skips detection and runs `pancode configure`, whose wizard lists detected routes first. |
| Existing | `usable` | Boots with the saved route. |
| Existing | `no-connection`: no chat route is saved, or the saved one names a connection that no longer exists | Runs detection. The first detected route that carries a model is used and the start continues without configure; a model server found on a loopback port is used only after a yes (on Linux the question names the listener's owner and defaults to no when another user owns it). With none, configure runs as for a new home. |
| Existing | `missing-credential` | Opens with the saved route and prints `Chat: <connection> / <model> is unavailable. <what is missing> Your saved chat route is kept.`, where the middle sentence names what is missing and the command that fixes it. No other connection is used. |
| Existing | `no-model` or `ineligible-runtime` | Prints what is wrong, then `` Your saved chat route is kept and no other connection is used. Run `pancode configure` to fix it. ``, and exits 2. |
| New or existing | `missing-component` | Prints `<connection> needs the <component> component, which is not installed. Run: pancode programs install <component>` (or names the broken install), then `` Your saved chat route is kept and no other connection is used. Or run `pancode configure` to choose another route. ``, and exits 2. The same check runs again when the project trust card has just trusted project settings. |

A non-TTY bare start does not stop on `missing-component`: it prints the first sentence on stderr and continues.

[`detectChatRoutes`](../../src/cli/detect-chat-routes.ts) considers only HTTP runtimes that offer chat and can drive the main agent. It collects routes in this order, and the startup path takes the first one that has a model:

1. Usable configured connections. A connection counts when its runtime is eligible and, if it needs a credential, one is present. Its model is its `defaultModel`, else the runtime's curated model.
2. Runtime-declared environment keys. A runtime with `credentialsEnvVar` (for example `OPENAI_API_KEY`) and a nonempty variable yields a route whose connection reads that variable with `auth.apiKeyEnvVar`, so no key is stored. Gateway runtimes that require an operator-supplied URL are skipped.
3. PanCode's own stored logins. A `credentials.yaml` entry for an eligible runtime counts when its type matches the runtime's auth: an OAuth login for an OAuth runtime, an API key for an API-key runtime. The connection references the stored credential with `auth.oauthProfile` or `auth.apiKeyRef`.
4. A GitHub Copilot login, when no `copilot-sdk` connection is configured. When the Copilot SDK component is already installed, PanCode asks the runtime for the account and its model list, allows 3 seconds for the answer, and takes `gpt-6-luna` when the account lists it, else the first listed model ([GitHub Copilot](#github-copilot)). When the component is not yet installed, interactive onboarding still detects an installed `copilot` CLI binary and local non-secret login signals passively without downloading the SDK or reading tokens; auto-adoption without onboarding skips routes whose component is not installed.
5. Local servers on the default loopback ports. PanCode asks `http://127.0.0.1:<port>/v1/models`, or `/api/tags` for Ollama, under one shared 400 ms deadline. It follows no redirects, sends no credentials, reads at most 1 MiB of an answer, and takes the first model the server lists whose id holds no control or format characters. The ports are `llamacpp` 8080, `lmstudio` 1234, `ollama` 11434, `vllm` 8000, `sglang` 30000, `litellm` 4000, and 8000 for `openai-compat` and `anthropic-compat`.

In an attended terminal without `--json`, `--offline`, or `--connection`, `pancode models` also runs a passive loopback-only scan under one shared 400 ms deadline and prints candidate IDs under **Detected, not configured**. Those rows are never saved, cached, or adopted, and `pancode models --json` stays configured-only.

The curated model of a route found through steps 1 to 3 is the runtime's `defaultModel`, which is `gpt-6-luna` for `openai` and `openai-codex` and `mercury-3` for `inception`; else a recommended model PanCode names for providers whose models come from the `pi-ai` catalog (`claude-sonnet-5-5` for `anthropic` and `anthropic-max`, `deepseek-v4-pro` for `deepseek`, `gemini-3.8-flash` for `google`, `openai/gpt-oss-120b` for `groq`, `devstral-latest` for `mistral`, `anthropic/claude-sonnet-5.5` for `openrouter`) when the catalog lists it; else the first id of a model list the runtime owns. A runtime with none of these has no curated model, because catalog order is alphabetical and recommends nothing. Its route is listed in the wizard with `choose a model next` and skipped by the startup pick.

[`useDetectedChatRoute`](../../src/cli/detect-chat-routes.ts) applies the pick and prints `Chat: <runtime> / <model> from <source>. Change it with /config.` It writes the connection, `routes.main` and the computed default routes from `planRoutes()` to the user `settings.yaml` only when no `routes.main` is saved. A saved `routes.main` is the user's choice even when it cannot be used now, so a missing credential, a missing model or a runtime that cannot drive the main agent never starts detection (see the table above). When `routes.main` already exists in the saved file, a detected fallback applies to this session alone, the saved value stays as written, and the notice adds `Session only; saved chat route unchanged.` A configured route is never overwritten. Detection skips the connection explicitly routed to `memory`, by id or by URL, because nobody chose it as a chat route.

## Advanced settings

Configure, desktop app Settings and TUI `/settings` share one set of areas; the TUI adds **Everyday settings** in front. The desktop app hides or identifies controls specific to terminal presentation. The areas are:

| Area | Owns |
| --- | --- |
| Models | Connections, routes, reasoning and length, speed, quick switching, model tiers, funding |
| Chat and display | Output detail, streaming, alerts, retries, transcript, keyboard, guidance, updates, graphical app |
| Workers | Automatic routing, hosts, limits and retries, run history, loops |
| Context and memory | Compaction, working-set eviction, memory, semantic search |
| Safety and limits | Autonomy, safety judge, worker approvals, sandbox, review, spending and tool limits |
| Workspace | New windows, Git, task copies, the store, the hub, external agents, plugins |
| Advanced | Maintenance (version, directories, Run doctor), timing and size limits, context tuning, experimental engines, telemetry, raw collections, and the validated full-file editor |

Settings YAML paths shown in the inventory below are canonical. Use [Configuration reference](configuration-reference.md) for the full settings-key/default map and the owning code for exact types.

## Strict validation and lifecycle repair

Settings use one strict version-2 schema. Unknown keys and invalid values stop startup with a path-specific diagnostic. Objects merge by key (except `routes`, which resolves narrowest scope first across separate per-scope layers); arrays and scalars replace the lower layer. Project layers are read only after the workspace's project settings are trusted; until then PanCode ignores them and prints a notice, and `pancode config trust settings` shows the captured files and how to approve exactly those bytes. Workspace trust gates five more parts of a project the same way (`safety`, `hooks`, `extensions`, `plugins` and `handbook`); project extensions and hub packs load only after `pancode config trust extensions` or `plugins` approves their install state, as described in [Commands and modes](commands-and-modes.md). Credential-bearing keys (`auth`, `apiKey`, `token`, `secret`, `password`) in project layers are dropped with a diagnostic, except a connection's `auth.apiKeyEnvVar`, which names a variable rather than holding a key: the trust card says the connection sends `$NAME` to its URL, and after trust that variable is the only credential sent there. A project `safety.autonomy` is kept only when it is no looser than the user's level, so it can tighten `yolo` to `default` and never the reverse; a looser value is dropped with a diagnostic. `safety.sandbox`, each mode under `safety.egress`, `safety.snapshots`, `fleet.permissions.mode` and every limit under `safety.limits` and `fleet.limits` follow the same rule, and `integrations.providerPackages` and `integrations.hub.trustProjectImports` are read from user settings only.

`pancode doctor --fix` repairs selected installation state. It also rewrites YAML 1.1 `on`/`off` booleans, preserving comments and formatting; plain `doctor` lists that repair without writing it. A key outside the current schema is reported as unknown. `doctor --fix` shows unknown keys and, after confirmation, removes them or renames a suggested typo. A key under `safety`, or one that belongs there, is only named: you repair it yourself. See [settings validation](../../src/core/config.ts).

## Live routing vs saved defaults

Every model call resolves its route through one layered route table (`routes` and `routeSets`), walked narrowest scope first: `call` (`--route`, `--routes`, `--model`, `--thinking`), `session` (`/model`, `/thinking`, `/routes use <set>`), `team` (the table a session sets for the sessions it started), `thread`, `project.local` (`.pancode/settings.local.yaml`), `project` (`.pancode/settings.yaml`), `user` (`settings.yaml`), and `default` (computed from the configured connections).

The active interactive session owns its current session-scope pins, and session pins end when their session closes. `/model`, `/thinking`, `/routes` and `/settings` can change a route for this session, or save to `project.local`, `project` or `user` scope where offered. Project saves to `.pancode/settings.local.yaml` require existing project settings to be trusted; PanCode approves the exact bytes it writes. A write from another process updates saved defaults but does not redirect a running session. PanCode saves a setting by editing the YAML document in place, so a save changes only the keys that changed. Comments, blank lines, quoting (a quoted `'on'` stays quoted), flow style and list indentation elsewhere in the file are kept.

Other settings apply at the boundary shown in the inventory, stated in [`src/core/settings-schema.ts`](../../src/core/settings-schema.ts). The routing classifier is in [`src/core/settings-layers.ts`](../../src/core/settings-layers.ts), [`src/core/route-layers.ts`](../../src/core/route-layers.ts) and [`src/core/settings-controls.ts`](../../src/core/settings-controls.ts).

## Routes

`routes` maps each role or role group to an ordered chain of targets, and `routeSets` defines named route tables you can switch between in one step ([`routes.ts`](../../src/core/routes.ts), [`route-layers.ts`](../../src/core/route-layers.ts)). The same table shape applies at every scope (`call`, `session`, `team`, `thread`, `project.local`, `project`, `user`, `default`), so one resolver (`resolveRoute`) answers every call and explains why that target was chosen.

```yaml
routes:
  use: copilot
  memory: local-qwen/qwen4-35b-a3b
  reviewer:
    to: [anthropic/claude-sonnet-5.5, openai/gpt-6-sol]
    order: measured
  coder:
    to: copilot/claude-sonnet-5.5
    host: [gpu-01, local]

routeSets:
  copilot:
    description: Use Copilot for coding and review, with a larger model for deep work.
    main: copilot/claude-opus-5.5:medium
    side: copilot/claude-haiku-5.5
    agents: copilot/claude-sonnet-5.5
    agents.deep: copilot/claude-opus-5.5
    vision: copilot/claude-sonnet-5.5
  local:
    main: litellm/gpu-01/qwen4-35b-a3b
    side: litellm/gpu-02/gemma-4-26b-a4b-it
    judge: litellm/gpu-02/qwen3.8-27b
    agents.fast: litellm/gpu-01/qwen4-35b-a3b
    agents.deep: litellm/gpu-02/qwen3.8-27b
```

### Roles, groups and lookup order

Every role belongs to one of three groups: `main`, `side` or `agents`.

| Key | Routes | Lookup keys (most specific first) |
| --- | --- | --- |
| `main` | Panos, the main session | `main` |
| `memory` | Background proactive memory calls | `memory`, `side` |
| `compaction` | Portable compaction summaries (waited on; implicit fallback to `main`) | `compaction`, `side` |
| `judge` | The safety judge (waited on; implicit fallback to `main`) | `judge`, `side` |
| `triage` | Steering triage (`decide` or `chat`) | `triage`, `side` |
| `title` | Automatic session naming | `title`, `side` |
| `suggest` | Next-prompt suggestions | `suggest`, `side` |
| `vision` | The `vision` sidecar tool for a text-only chat route (requires image input) | `vision`, `side` |
| `comms` | Interactive attach v2 `talk` / `steer` comms manager (tools enabled) | `comms`, `side` |
| `decide` | System One decisions (`decide` or `chat`); never inherits `side` | `decide` |
| `embed` | Semantic index embeddings (`embed`); never inherits `side` | `embed` |
| `<agentId>` | Any built-in, authored or external agent recipe (for example `coder`, `reviewer`, `scout`) | `<agentId>`, `agents.<latencyClass>`, `agents` |
| `agents.fast`, `agents.balanced`, `agents.deep` | Agents whose recipe declares that `latencyClass` | matched after `<agentId>`, before `agents` |
| `side` | Fallback group for side roles other than `decide` and `embed` | matched after the side role's own key |
| `agents` | Fallback group for all agent roles | matched after `<agentId>` and `agents.<latencyClass>` |
| `task.<job>` | Names the agent id a built-in job dispatches (for example `task.<job>: <agentId>`) | narrowest scope's `task.<job>` |

Inside each scope, a direct key in `routes` beats the same key in that scope's active `use` route set. Across scopes, the resolver checks `call`, `session`, `team`, `thread`, `project.local`, `project`, `user` and `default` in that order, checking the role's keys from most specific to least specific within each scope. `embed` and `decide` answer only to their own keys because `side` names a chat model, which cannot embed and would turn typed decision calls into chat completions.

### Route entry syntax, chains and fallbacks

Each route value is one of three forms:

- A single target string: `connection[/model][:thinking]`, `main`, or `off`. Omit `/model` to use the connection's `defaultModel`. Only recognized thinking levels (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`) parse as `:thinking`; other colons stay part of the model id (such as OpenRouter's `model:exacto`).
- A list of targets: `[primary, fallback1, ...]`, tried in order.
- A map with `to` (target string or list), `host` (fleet host id or list, preferred first), and `order` (`listed`, the default, or `measured`, valid on agent roles only). Unknown map keys are rejected.

Special rules:

- `off` stands alone (no other targets and no `host`) and disables calls for that role.
- `main` follows the resolved `main` target, keeping `main`'s thinking level when written explicitly.
- Placement (`host`) resolves independently from target selection: the first entry in scope/key order that names `host` sets placement even if a wider or narrower entry supplies `to`.
- `order: measured` lets run history reorder an agent role's target list; `pancode routes --why <role>` prints the per-target ordering reasons.
- **Smart worker routing:** For multi-target, unpinned worker route chains (with no extra setting), PanCode automatically evaluates live endpoint occupancy, subscription quota warning or denial state, and applicable call or remaining session cost ceilings on top of the listed or `measured` order (`src/domains/dispatch/route-smart-order.ts`, `src/domains/dispatch/route-order.ts`). When the first target hits a proven live constraint, PanCode stably promotes at most one eligible, unconstrained alternative from your chain without inventing unlisted targets or dropping any entry. Cross-process capacity leases and plan reservations are coordinated deterministically through `<stateDir>/dispatch-admission.json` (`src/domains/dispatch/capacity-lease.ts`), and runtime failover continues down the remaining chain if a selected target fails. For single-target unpinned chains, PanCode emits an advisory hint when the endpoint is full, single-slot, or near quota. Run `pancode routes --why <role>` to inspect live smart-routing reasons alongside measured history, winning scope, hosts, and fallbacks.
- Targets resolving to the same connection and model slot are deduplicated in the chain.
- Unusable targets (missing connection, unsupported verb, unavailable connection) are skipped with a recorded reason, and resolution continues to the next entry or wider scope so a shared project file can route on different machines.
- Only `judge` and `compaction` (the two side roles the main turn waits on) get an implicit fallback appended to `main` when `main` is usable and not already in the chain; that implicit fallback clears `main`'s thinking level so the side role keeps its own. Other side roles (`memory`, `triage`, `title`, `suggest`, `vision`, `comms`, `decide`, `embed`) walk their declared chain on classified route or cold-model failures and stop loudly when no target remains rather than silently taking `main`'s slot.
- To route an agent to a configured external ACP agent, target `acp:<peerId>` (or target an Antigravity connection id directly for workspace-edit and read-only recipes; see [Antigravity as a connection](interop.md#antigravity-as-a-connection)).

### Routes for a team

A session that started others, such as a lead with its lanes, can set one route table for all of them. Ask Panos to change a route with `configure_pancode` and `scope: "team"`; every change needs your approval card.

- In a session the lead started, the table moves every role, `main` included, at its next turn. A turn already running finishes on its old route.
- In the lead itself the table moves its own workers and side roles, never its `main`.
- A route you change inside one of those sessions wins over the table. One set by a launch flag does not.
- A session started later has the table from its first turn. Sessions that a lane starts itself do not get it.

`agents` with `action: "list"` shows how each session stands: pending, in flight, adopted, pinned or refused. For a session on a fleet host it says `sent, adoption unknown`.

### Named route sets (`routeSets`)

`routeSets.<name>` holds a route table with the same keys as `routes`, except that a set can include an optional `description` string and cannot contain `use`. The names `__proto__`, `constructor` and `prototype` are reserved.

`/routes` calls a route set a **Setup**. Press `u` there to see your Setups. The preview shows each one's `description` (or a summary PanCode writes when there is none), the models it gives to the main roles with inherited ones dimmed, the other keys it sets (`Also sets: ...`), and a line (`Your own pins stay for: <keys>`) when your own pins at that level win over it. Enter uses the Setup at the level marked in **Applies to**. When that level already has a Setup, **No Setup** at the top of the list drops it and keeps your own pins. `/routes use` completions show the same description and the Setup's main target.

Activate a set at any scope:

- In settings YAML: `routes: { use: <name> }`.
- From the CLI: `pancode routes use <set> [--scope user|project|local]`.
- For one launch or headless run: `pancode --routes <set>` or `pancode run --routes <set>`.
- For the running interactive session: `/routes use <set>`.

One-off overrides pass `--route <role=target>` (repeatable) on `pancode` or `pancode run`. Call-scope `--route` and `--routes` flags overlay saved settings without editing any file.

### Who does what (`/routes`)

`/routes` lists every job PanCode gives to a model, in plain names, with the model that does it now.

| Job | What it is for | Route key |
| --- | --- | --- |
| Main chat | Your conversation with Panos | `main` |
| Quick helpers | Agents for short work, such as `verifier` | `agents.fast` |
| Builders | Agents that write, test and review code, such as `coder` and `reviewer` | `agents.balanced` |
| Deep thinkers | Agents for hard questions, such as `architect` | `agents.deep` |
| Memory | Keeps what is worth remembering and brings it back | `memory` |
| Compaction | Shortens a long conversation so it fits the model | `compaction` |
| Safety judge | Checks a risky action before it runs | `judge` |
| Image reading | Describes images when the chat model cannot see them | `vision` |
| Search by meaning | Builds the index for semantic search | `embed` |
| Small jobs | Message triage, session titles, next-prompt ideas, quick decisions, voice and phone | `triage`, `title`, `suggest`, `decide`, `comms` |

No job is called guardian. The model that guards your safety is the Safety judge, and its route key is `judge`.

To give a model to one job or several:

1. Press Tab to choose where it applies: **This session**, **This folder** (`.pancode/settings.local.yaml`) or **Everywhere** (your user `settings.yaml`).
2. Select a job and press Enter. The model list puts the best fit for that job first and says why.
3. Choose a model. The next card shows every job. Tick the ones this model is for with Space, and press Enter to save them all in one write. A job the model cannot do says why and cannot be ticked.

In `/model`, `s` opens the same card with Main chat ticked.

- A save for this folder or everywhere also ends this session's own pins for those jobs, so the choice takes effect at once. The card says how many pins end.
- A model for a group replaces the pins its members have at that level. A member you turned off stays off unless the whole group is off, and hosts you chose for a job stay as they are. Space opens a group, so you can also change one member.
- When a narrower level still decides a job, the line under the list names the job and the model it stays on.
- `c` clears a job's pins at a level you pick. `w` says why a job runs where it does. `p` shows what PanCode would pick, and saves what you accept at the chosen level. A pick for a group leaves the jobs you named yourself alone.
- The top line names the [Setup](#named-route-sets-routesets) only when it decides at least one job. `careful, changed here` means something else decides some of the jobs. `custom` means a Setup is chosen but decides none.

The web app has the same list under **Settings → Models → Who does what**. That page belongs to no conversation, so it saves for **This folder** or **Everywhere**. As in the terminal, a save for this folder is refused while its project settings are not trusted. It is also refused in a web app that an agent started. To change the model of one conversation, use the model control beside Send.

### Route commands

| Command | Effect |
| --- | --- |
| `pancode routes [--json]` | Print the resolved route table across roles, groups and scopes. |
| `pancode routes --why <role> [--json]` | Explain how `<role>` resolved: winning scope and key, fallbacks, live smart-routing and measured-order reasons, hosts and skipped steps. |
| `pancode routes set <role> <target>... [--host <h>...] [--order listed\|measured] [--scope user\|project\|local] [--json]` | Write one role's route at the chosen scope (default `user`; `local` writes `.pancode/settings.local.yaml`, `project` writes `.pancode/settings.yaml`). Warns when a narrower scope shadows the write (`Overridden here by ...`). |
| `pancode routes clear <role> [--scope user\|project\|local] [--json]` | Clear `<role>` at that scope so wider scopes or computed defaults apply. |
| `pancode routes use <set> [--scope user\|project\|local] [--json]` | Set `routes.use` to a defined route set at that scope. |
| `pancode routes plan [--apply] [--scope user\|project\|local] [--json]` | Compute the default route table from configured connections, with reasons, metered proposals and unrouted roles. `--apply` writes `main` (only when `main` is unrouted) and the planned entries to the chosen scope. |
| `/routes` (TUI) | Open [Who does what](#who-does-what-routes): see and change the model of every job. On ACP, prints the route sets and resolved standard roles. |
| `/routes use <set>` (TUI and ACP) | Switch the active session to a defined route set without editing saved files. |

`pancode doctor` checks every resolved role as a `route <role>` row (with `explainRoute` details) and emits a `route swap` warning when active routes target two different models on the same single-model local server. Unrouted `decide`, `embed` and `vision` stay informational; other unrouted roles and skipped explicit targets warn.

### Project trust rule for `judge` and `side`

A trusted project's `routes` and expanded `routeSets` cannot turn off `judge` or route `judge` or `side` to a connection that your user settings do not declare (including routing via `main` when project `main` points at an undeclared connection). Because `side` routes `judge` when `judge` is unset, both keys obey the same rule: any disallowed project `judge` or `side` entry is ignored with a diagnostic, and `pancode routes set --scope project` or `--scope local` refuses to save one. The rest of `safety.judge` is read from user settings only.

## Settings Center

Open `/settings` in the TUI, `pancode configure --settings`, or Settings in the desktop app. The TUI command `/config` opens `/settings models` (see [commands and modes](commands-and-modes.md)). The TUI starts with **Everyday settings** (common settings, your pins and recent changes), then seven areas: **Models**, **Chat and display**, **Workers**, **Context and memory**, **Safety and limits**, **Workspace**, and **Advanced**. Configure and the desktop app list the same seven areas. A connection is the provider, app or server entry stored under `connections`; the CLI's `pancode connections` commands and the YAML keys use the same name.

Use **Models → Connections → Add a connection** to reopen Guided setup inside the TUI. It runs the same setup flow as configure, including model inventories, passive checks, and review before Save. **Models → Routes** opens the route controls (or use `/routes` directly to inspect, explain, plan and edit every role). **Safety and limits** opens with **Autonomy**, then **Safety judge**, worker approvals, **Sandbox**, review and spending/tool limits.

Each section keeps related controls together. Configure combines a route's connection and model into one guided action; the TUI offers separate connection and model pickers in the same group. Select **Use connection default** in a TUI or desktop app model picker to clear that route's model override. A blank override in the text fallback has the same meaning; a typed model id is unverified. Turn proactive memory off to disable it.

In the TUI, use arrows to move, Enter to open, and `/` to filter by name or canonical key. Enter or → opens a section's controls and ← or Backspace returns to the sections; Tab moves to the next section. Narrow terminals show one level at a time. Esc goes back. Previewing a value does not save it. Edits offer this session, this project, global, or cancel when the control supports that scope. A **this session** choice belongs to the conversation that was open when it was made, and it is not saved to any file. Switching conversations swaps in that conversation's own choices. A choice made before the first message goes to the conversation that message creates, and resuming an existing conversation drops it. A fork starts from a copy of its parent's choices, and a resumed conversation gets the ones it kept. A startup flag such as `--autonomy` applies to every conversation. Project saves require trusted project settings. Restart-required controls explain that timing before saving; connection and profile removal shows affected routes before confirmation.

Configure edits saved global defaults. It does not offer the TUI's session/project scope menu or redirect an already-running chat session. In **Advanced**, the TUI's **Check setup** row closes settings and runs `/doctor`, and **Edit settings file** opens your settings file or the project's in `$VISUAL` or `$EDITOR`, checks the draft when the editor exits, saves only a valid file and says which changes wait for a restart. Not every setting has a row in `/settings`: tuning constants, computed fingerprints, acceptance records, research telemetry flags and long lists live only in the file, where they keep working and still show in `pancode config inspect` and `pancode configure`.

In the desktop app, **Connections → Guided setup** runs the same connection wizard before or after opening a project, with the same labels for live, catalog and cached model evidence. Adding a connection, in the terminal `pancode configure` wizard, its settings menu, the terminal app's `/settings` and the desktop app, sends the model one short test request once the model is chosen and saves only after it answers; a failure shows the provider's message and one fix, with **Try again**, **Change the key or address**, **Save anyway** (saved as not checked) and **Connection and machine details** (the review, whose **Save connection** tests again). `--no-verify` skips the request, and editing a connection sends none. The desktop app's first run lists the routes PanCode found, as the terminal's does, and both end on the same test message. When a terminal setup picks a key from an environment variable and the desktop app is installed, the passed test asks once whether to store the key for the app too, because the app's background service cannot see your shell's environment; **Yes, store it** writes a copy to `credentials.yaml` (mode 0600, unencrypted) under the variable's own entry, `env:<VAR>`, and the connection still reads the variable first. Only a connection naming that variable reads the copy, and only while the variable is unset, so the runtime's key from `auth login` and other connections of the same runtime are untouched; `pancode auth logout <connection>` with the variable unset removes the copy. OAuth credentials are saved when sign-in succeeds, while connection settings wait for **Save connection**, and adding or editing a connection preserves explicit chat, fleet and memory routes. Launch, cancellation, credential storage and project override behavior are described in the [desktop app guide](gui.md).

## Settings inventory

This inventory lists compiled defaults and selected optional settings in the version-2 schema. Validation is strict, but additional optional fields exist; see [optional keys](configuration-reference.md#optional-keys-with-no-default) and `src/core/settings-validate.ts` for the accepted schema. Any other key is rejected as unknown.

"When it applies" follows [`settingsChangeKind`](../../src/core/settings-schema.ts), whose three buckets the [configuration reference](configuration-reference.md#effect-timing) names hot reload, next turn and restart required. **Immediately** is hot reload: a running process observes the value without rebuilding runtime state. **Next turn** and **next dispatch** are the next-turn bucket, and current work finishes on the old value. **Next session** marks routing defaults copied into session-owned state at launch, which a later save does not push into a running session. **Restart** means process setup must be rebuilt.

### Structural and connection catalog

| Key | Default | When it applies |
| --- | --- | --- |
| `version` | `2` | restart |
| `connections` | `[]` | next turn for the catalog; next session for saved routing defaults |
| `connections[].contextTier` | absent (`long_context` on `copilot-sdk`) | next turn |
| `connections[].data` | absent | next turn; where conversation bytes go (`yours`, `no-retention`, `hosted`, or a map of model id to one of those). |
| `connections[].funding` | absent | next turn; optional user-only pool binding. A changed or unverified login invalidates detected evidence; declared facts do not authorize spending. |
| `funding` | `{}` | next turn; user-only pool definitions for reporting. Pools may describe payer, native unit, fee with ISO currency and period, grant with expiry, and active/idle watts and electricity rate per kWh. |
| `store.backend` | `local` | restart; user layer only. `local` keeps the store in directories on this host (`store.roots`); `shared` keeps it in the folder several hosts mount that `store.shared` names, with leased locks ([Storing in a shared folder](panstore.md#storing-in-a-shared-folder)); `s3` keeps it in the S3-compatible bucket `store.s3` names ([Storing in an S3 bucket](panstore.md#storing-in-an-s3-bucket)). |
| `store.s3` | `null` | restart; user layer only; required when `store.backend` is `s3`. `endpoint` (`http(s)://host[:port]`), `region` (default `us-east-1`), `bucket`, `prefix` (default empty; otherwise relative, ending in `/`, without `.` or `..` segments), `accessKeyId` and `pathStyle` (default `false`; `true` addresses the bucket in the path, as MinIO and most self-hosted services need). The secret key is kept in the credential store by `pancode store login`. |
| `store.shared` | `null` | restart; user layer only; required when `store.backend` is `shared`. `root`, the shared folder's absolute path on this host. |
| `store.roots` | `[]` (one root under the data directory) | restart; user layer only. Each entry is `name`, an absolute `path`, `durable` (default `true`) and `purge` (free text or `null`); the first root holds records and locks and must be durable, and a root with `durable: false` takes only tags of class `cache`. |
| `store.placement.byTag` | `{}` | restart; user layer only. Tag name to root name for a tag not yet created; a tag never moves once created. |
| `store.placement.byClass` | `{}` | restart; user layer only. Tag class (`input`, `output`, `cache`, `archive`) to root name for a tag not yet created. |
| `store.projectId` | unset (the store is keyed by the main checkout's real path) | restart; the project's tracked `.pancode/settings.yaml` only, read while you trust the project's settings, and ignored with a settings issue elsewhere. 1 to 64 characters of `a-z`, `0-9`, `.`, `_` and `-`, starting with a letter or digit; the store is keyed by the id, so checkouts at different paths on different hosts reach one store ([Sharing a store across hosts](panstore.md#sharing-a-store-across-hosts)). |

### Chat

| Key | Default | When it applies |
| --- | --- | --- |
| `routes` | `{}` | next turn; per-scope route table mapping roles/groups (`main`, `side`, side roles, `agents`, `agents.fast|balanced|deep`, agent ids, `use`, `task.<job>`) to targets |
| `routeSets` | `{}` | next turn; named route tables with an optional `description` per set, activated via `routes.use`, `/routes use <set>`, or `--routes <set>` |
| `chat.modelPicker.cycleSet` | `[]` | immediately for this session; next session as the saved default |
| `chat.modelPicker.favorites` | `[]` | immediately |
| `chat.modelPicker.recentLimit` | `12` | immediately |
| `chat.maxOutputTokens` | `0` | next turn |
| `chat.prewarm` | `false` | next turn |
| `chat.cacheKeepalive` | `true` | immediately; see [prompt cache retention and keepalive](../architecture/model-catalog.md#prompt-cache-retention-and-keepalive) |
| `chat.loopsUntilStopped` | `false` | immediately; read when a loop or job is created |
| `chat.replyLanguage` | `null` | next turn; BCP 47 language tag for prose replies (`null` matches the user's language) |
| `chat.retry.enabled` | `true` | next turn |
| `chat.retry.maxRetries` | `3` | next turn |
| `chat.retry.baseDelayMs` | `2000` | next turn |
| `chat.retry.maxDelayMs` | `60000` | next turn |
| `chat.retry.streamStallMs` | `180000` | next turn |
| `chat.retry.firstTokenStallMs` | `600000` | next turn; local and self-hosted endpoints only, because a hosted (cloud or subscription) route aborts a call with no first token after `chat.retry.streamStallMs`, or sooner once it has shown 5 first tokens in the running process: max(30 s, 10 times their p95), never past `chat.retry.streamStallMs` |
| `chat.steering.triage.enabled` | `false` | next turn |
| `chat.steering.triage.minQueued` | `2` | next turn |
| `chat.steering.triage.timeoutMs` | `8000` | next turn |
| `chat.steering.triage.autoInterrupt` | `true` | next turn |

`chat.replyLanguage` sets the language of the main session's prose replies: a BCP 47 language tag such as `el`, `en` or `pt-BR`, which PanCode canonicalizes (`EL` saves as `el`). Validation refuses a language name such as `Greek`, a tag with an extension or a private-use part, `und`, `zxx`, `mul` and `mis`, and a tag with no English language name, each with the reason. While it is set, the attended and headless prompts tell the model to write prose, headings and explanations in that language, named like `Greek (el)`, even when you write in another, and to keep code, commands, file names, column names, identifiers and quoted program output as they are; the turn's reminder repeats the line, so a change in `/settings` applies from the next turn of the same session. `null`, the default, follows the language you write in. Workers are not told: the main session writes the reply. In `/settings` it is Reply language under Chat and display, group Replies, where a blank value clears it.

### Configure a different model for workers

To configure a different model for workers, use `/routes` in the TUI or `pancode routes set agents <connection/model>` (or set `routes.agents` in `settings.yaml`). To route by agent latency class or recipe, set `routes.agents.fast`, `routes.agents.balanced`, `routes.agents.deep`, or a specific agent id such as `routes.coder` ([Routes](#routes)). When an unpinned worker role lists multiple targets, smart worker routing automatically considers live endpoint load, quota status, and cost ceilings and coordinates cross-process reservations via `<stateDir>/dispatch-admission.json`; inspect the current ordering with `pancode routes --why <role>`. These values affect dispatch without changing `routes.main`. The [fleet dispatch guide](fleet-dispatch.md) explains worker route selection.

### Fleet

`fleet.rosters.<name>.members` contains two to five members. Each member has a unique `label`, a `route` (a target string `connection[/model][:thinking]`, `acp:<peerId>`, or a list of targets), and optional `color` and `agent` (the agent recipe the member runs as in a council; a council run refuses an id no installed agent has). Agent routes live in [Routes](#routes).

| Key | Default | When it applies |
| --- | --- | --- |
| `fleet.rosters` | `{}` | next dispatch |
| `fleet.hosts` | `[]` | next dispatch |
| `fleet.hosts[].allowUnsandboxed` | absent (`false`) | next dispatch; user settings only (ignored from project layers); admits native workers on a host whose recorded check found no OS sandbox, with their commands unsandboxed; ignored under `safety.sandbox: required` |
| `fleet.permissions.mode` | `judge` | next dispatch; `judge` hands a native local worker's ordinary ask to the main session's safety judge at autonomy `default` and runs as `deny` elsewhere; a project layer can only tighten it |
| `fleet.permissions.escalation.timeoutMs` | `120000` | next dispatch |
| `fleet.permissions.escalation.fallback` | `deny` | next dispatch |
| `fleet.concurrency` | `auto` | restart |
| `fleet.staggerSharedPrefix` | `true` | next dispatch; held workers start after the leader streams (at most 15 s); batch handles return at once; a held worker's run row records the dispatching session's pid until the worker gets its task, so another session's recovery does not settle it; it publishes `run.enqueued` at admission and `run.started` once its process is live, and joins its batch's agent board then; members of a batch with an agent board share a prefix, since the board rides after it |
| `fleet.keepPeerInstructionFiles` | `[]` | next dispatch; runtime ids of delegated harnesses that read their own instruction files beside the compiled rules |
| `fleet.retry.maxRetries` | `2` | next dispatch |
| `fleet.retry.routeCooldownMs` | `15000` | next dispatch |
| `fleet.retry.breakerThreshold` | `1` | next dispatch |
| `fleet.worktrees.root` | `disk` | next dispatch |
| `fleet.limits.toolCallsPerRun` | `300` | next dispatch; a project layer can only tighten it |
| `fleet.limits.runTimeoutMs` | `1800000` | next dispatch; a project layer can only tighten it |
| `fleet.limits.internalRunTimeoutMs` | `2700000` | next dispatch; a project layer can only tighten it |
| `fleet.history.maxRuns` | `1000` | next dispatch |
| `fleet.history.journal` | `true` | next dispatch |

### Context

| Key | Default | When it applies |
| --- | --- | --- |
| `context.toolResultMaxBytes` | `65536` | next turn; a live session change applies to the next tool result; bounds final model-visible bytes including headers, notices and framing through delivery (including single `gateway(op="call")` wrapping and background shell collection), while tighter per-tool, source, media or observation limits still apply |
| `context.workingSet.enabled` | `true` | next turn |
| `context.workingSet.policy` | `structural-v2` | next turn |
| `context.workingSet.profile` | `default` | next turn |
| `context.workingSet.target` | `0.6` | next turn |
| `context.workingSet.protectLastTurns` | `6` | next turn |
| `context.workingSet.protectLastSteps` | `8` | next turn |
| `context.workingSet.minEvictableTokens` | `200` | next turn |
| `context.workingSet.rearmFraction` | `0.1` | next turn |
| `context.compaction.auto` | `true` | next turn |
| `context.compaction.threshold` | `0.8` | next turn |
| `context.compaction.maxTokens` | `400000` | immediately |
| `context.compaction.provider` | `off` | immediately |
| `context.compaction.systemPrompt` | unset | next turn |
| `context.memory.enabled` | `true` | next turn |
| `context.memory.sideShare` | `0.15` | next turn; applies to pay-per-token (`metered`) routes only (not subscription-funded or local/free routes): after a session's first three automatic memory calls, a further one is skipped with `side_share` while settled memory output tokens, plus the output budget of each memory call in flight or settled without usage, exceed this share of settled main output tokens, and on a route that reports premium units also while memory premium units exceed this share of main ones; a zero main denominator admits only the three free calls. An operator-requested call (the classifier after a remember, `memory consolidate`) is never skipped. `0` turns the governor off. 0.15 is a design assumption, not a measured optimum, and the governor can refuse a call that would have helped |
| `context.memory.surfaces.correct` | `model` | next turn; `rules` keeps the repeated-failure annotation and turn-end reminder with no model call, `model` adds the memory model step on two consecutive tool errors or a loop-guard block. |
| `context.memory.surfaces.bank` | `model` | next turn; `rules` writes procedural entries from failures and knowledge from operator statements with no model call, `model` adds the memory model's bank maintenance every `context.memory.cadenceToolCalls` tools. |
| `context.memory.cadenceToolCalls` | `10` | next turn |
| `context.memory.trajectorySteps` | `8` | next turn |
| `context.memory.maxOutputTokens` | `2000` | next turn |
| `context.memory.timeoutMs` | `60000` | next turn |
| `context.memory.surfaces.observe` | `off` | next turn; `on` prepares observation notes for the next compaction. Preparation runs only when the next automatic fold would send history to a separate summary request, starts within 0.15 of the window below the compaction trigger, and stops for the session after two committed folds in a row decline its notes for no gain |
| `context.memory.surfaces.delivery` | `decision` | next turn for reminders; the `# Memory` section of a running session keeps what it was compiled with. `off` delivers nothing from the store (`memory_recall` still does), `section` only the `# Memory` section, `decision` the section plus reminders at decision points (a failed command, a verification gap, a touched file, the turn's task), `broadcast` those plus the first-change broadcast of every pending lesson. Every lesson is checked when it is loaded for delivery: one whose command no longer resolves or whose quoted span left its file is withheld, and demoted unless an operator approved it |
| `context.memory.surfaces.lessons` | `side` | next turn; `memory_note` is attached only to sessions that start under `agent` or `side`, so turning it on reaches the tool after a restart, and an attached tool refuses from the next turn once the value changes. `off` writes nothing. `rules` files a failed command and the next success of the same program and operands that added or removed only bare options, with no workspace change between, as an unverified fix note (a `--flag=value` word is part of what runs, reordered options are the same command, and a help, version or always-succeeding command never pairs); that capture runs under every value but `off`. `agent` adds `memory_note`, whose command must have succeeded in the session and whose path must have been read there (a note with neither is kept for `memory_recall` only and is never promoted without the operator). `side` keeps both and adds one idle lesson step per armed completed task between turns. |
| `context.memory.surfaces.history` | `off` | next turn; `on` turns on idle Look back to review earlier conversations in this repository and propose grounded lessons, charged under `memory.history`. Reads only future operator-started conversations opted in and confirmed at close, skipping older, restricted, headless, and agent-launched sessions. `pancode memory consolidate` is the separate, explicit, model-free pass. |
| `context.semantic.enabled` | `false` | next turn |
| `context.semantic.assetIdentity` | `null` | next turn or semantic CLI request; changing it selects a new index namespace |
| `context.semantic.projectorIdentity` | `null` | next turn or semantic CLI request; changing it selects a new index namespace |
| `context.semantic.canaryFingerprint` | `null` | next turn or semantic CLI request; set by qualification |
| `context.semantic.modalities` | `[text]` | next turn or semantic CLI request |
| `context.semantic.background` | `false` | next turn; the bounded refresh it schedules starts with a session, so a running session keeps its schedule |
| `context.semantic.inboxes` | `[]` | next turn or semantic CLI request; explicit registered roots only |
| `context.wiki.autoUpdate` | `false` | next turn; when `true`, refreshes out-of-date `.pancode/wiki` pages in bounded idle batches on `routes.side` and yields immediately when foreground work starts |
| `context.homeMap.enabled` | `false` | next turn; when `true`, builds a bounded per-machine map of folders under home and `context.homeMap.extraRoots` (`home-map.json` under the state root) for prompt orientation, start-screen suggestions, and `/cwd` completion |
| `context.homeMap.ignore` | `[]` | next turn; folder names or paths excluded from the home map scan, persisted map, and prompt |
| `context.homeMap.extraRoots` | `[]` | next turn; additional folders (such as a data disk or mount) scanned alongside home, each with its own entry budget and timeout |

`context.compaction.maxTokens` is the working budget: an input ceiling that caps compaction on every route, chat and dispatched workers alike, whatever the model's window is, and it stands in for the window while the serving window is unknown. A model whose catalog price steps up above a token count lowers the effective ceiling to just under that boundary. `context.compaction.provider: native` uses Codex's own checkpoints on the `openai-codex` runtime and stores each one as a private file under `<stateDir>/provider-checkpoints/`; `off` keeps portable PanCode summaries. See [Threshold and ceiling compaction](../architecture/context-engine.md#threshold-and-ceiling-compaction).

Working-set eviction is the only stage before a summary, and `context.workingSet.enabled: false` turns it off. On a known window under 52,428 tokens, automatic eviction acts at the automatic compaction trigger, before any paid summary, and aims at the same share of the history above the system prompt and tool schemas as `context.workingSet.target` is of `context.compaction.threshold` (75% at the defaults). On those windows a compaction summary asks for at most 8,192 visible output tokens, or `chat.maxOutputTokens` when that is larger ([`pressure.ts`](../../src/domains/context/fold/pressure.ts)).

Compaction summaries run on `routes.compaction` (or `routes.side`, with an implicit fallback to `routes.main` when the route fails or its model is not loaded). `context.compaction.systemPrompt` is a nonempty UTF-8 prompt file, at most 65,536 bytes, read at compaction time and resolved relative to the session workspace.

Set `routes.memory` (or `routes.side`) to give proactive memory a dedicated route, or set `routes.memory: off` or `context.memory.enabled: false` to stop background memory calls. Semantic embeddings resolve from `routes.embed` alone (never `routes.side`).

Idle Look back (`context.memory.surfaces.history`, default `off`, next turn) requires both `context.memory.enabled: true` and `context.memory.surfaces.history: on`. It inspects only `meta.json` first and reviews only future closed, operator-started conversations (`operator-tui` or `operator-acp`) that opted in and confirmed at close with no information-flow restriction, skipping older, restricted, headless, and agent-launched sessions with zero transcript reads. `pancode memory consolidate` tidies the store without a model call either way. See [Idle Look back](proactive-memory.md#idle-look-back).

The per-machine Home map (`context.homeMap.enabled`, default `false`, next turn) scans folders under your canonical home directory and any paths in `context.homeMap.extraRoots` (skipping built-in ignore names and entries in `context.homeMap.ignore`) into `<stateDir>/home-map.json` (schema version `1`, mode `0600`). It records bounded project markers, sanitized Git remote `owner/repo` slugs (never `file:` URLs or local paths), and first-line README titles, supplying a capped prompt orientation block, start-screen project suggestions, and `/cwd` completions only when enabled. See [Per-machine Home map](context-continuity.md#per-machine-home-map).

### System One

System One is experimental and off by default, and its keys may change between releases. Its route lives in `routes.decide`, which takes one target or an ordered list of targets (`connection[/model]`, `main`, or `off`); `pancode systemone use` writes `routes.decide`, and `pancode run --systemone` sets it at call scope. `routes.decide` never inherits `routes.side`. A connection whose runtime implements `decide` (`systemone`, or `inception` with `mercury-decide`) runs as `kind: systemone`, and any other chat connection runs as `kind: llm`. A named route answers the `consult` tool and the judge screen (so on a hosted route web and MCP result text leaves the machine at judge time); steering triage reads `routes.triage`. `systemOne.engines` maps a name you choose to `{ kind, connection, model?, profile? }`, where `kind` is `systemone` or `llm`, `connection` is a `connections[].id` and `profile` (the served model's capability profile, such as `jev` or `julia-1`) applies only to `systemone`, supplying the model and capability profile when `routes.decide` targets that connection. The [System One guide](system-one.md) explains each key.

| Key | Default | When it applies |
| --- | --- | --- |
| `systemOne.engines` | `{}` | next turn |

### Safety

The safety-limit leaves have no one-process `PANCODE_*` overrides. Resolution follows the normal settings stack, from session or project layers where supported through user `settings.yaml`, then the compiled default. `safety.autonomy` is an operator choice: the user layer and operator session controls set it, and a project layer can only tighten it.

| Key | Default | When it applies |
| --- | --- | --- |
| `safety.autonomy` | `default` | immediately; user layer or operator session control, and a project layer can only tighten it |
| `safety.meteredCalls` | `ask` | immediately; user layer only; controls calls to metered pay-per-token routes (`ask` prompts on foreground use in an attached session, where `Allow for this session` stores a session grant for that connection while `Allow once` releases one waiter so subsequent calls can prompt again; `allow` permits metered calls including unattended runs; `deny` refuses metered calls even after prior session approval); subscription seats, local-native runtimes without explicit positive connection pricing rates, declared free routes and protocol-only proxies without declared rates or provider cost reporting are not treated as metered (explicit positive connection pricing rates override locality before any local-native exemption; declare connection rates on proxies that front paid upstreams) |
| `safety.limits.sessionCostUsd` | `5` | immediately; per-session spend cap for pay-per-token routes only (subscription-funded and local/free routes carry no USD spend ceiling); a parked request re-reads it every 250 ms; a project layer can only tighten it |
| `safety.limits.chatToolCallsPerTurn` | `60` | next turn; a project layer can only tighten it |
| `safety.limits.readBytesPerCall` | `51200` | next turn; a project layer can only tighten it |
| `safety.limits.observationBytesPerTurn` | `196608` | next turn; a project layer can only tighten it; values below 1,024 still grant at least one 1,024-byte slice with a warning, and a dispatched worker's own run pool takes precedence first |
| `safety.limits.templateToolCallsPerTurnMax` | `null` | next turn; a project layer can only lower it below the user value |
| `safety.limits.templateObservationBytesPerTurnMax` | `null` | next turn; a project layer can only lower it below the user value; a template-derived pool is floored at 1,024 bytes and values below 1,024 emit a warning |
| `safety.limits.workerResponseTimeoutMs` | `600000` | next turn; a project layer can only tighten it |
| `safety.limits.autonomousToolCalls` | `600` | next turn; a project layer can only tighten it |
| `safety.limits.autonomousMinutes` | `120` | next turn; a project layer can only tighten it |
| `safety.limits.autonomousTokens` | `5000000` | next turn; a project layer can only tighten it |
| `safety.limits.bashIdleTimeoutMs` | `0` | immediately; the next main-session bash call (foreground or background) reads it; `0` is off; a project layer can only tighten it |
| `safety.review.enabled` | `false` | immediately; a project layer can only turn review on or lower the cadence |
| `safety.review.cadenceToolCalls` | unset | immediately; a project layer can only turn review on or lower the cadence |
| `safety.sandbox` | `auto` | next turn; `auto` runs native worker bash, run_script and verify, and the main session's bash, run_script and command-running verify checks at autonomy `default`, under bubblewrap on Linux when available, or under a `sandbox-exec` seatbelt profile on macOS, whose profile is unverified; `required` refuses worker commands without a sandbox; unconfined yolo never sandboxes; `off` never sandboxes; a project layer can only tighten it |
| `safety.egress.main.mode` | `proxied` | next turn; the main session reads it at each contained call, and a running command keeps what it launched with; `proxied` sends the main session's sandboxed commands through PanCode's egress proxy, which asks once per host and port outside the grants in an attended session and refuses it headless; `off` gives them no network; `open` leaves them on your network, unmonitored; macOS runs `open`; a project layer can only lower it |
| `safety.egress.main.allow` | `[]` | next turn, at the main session's next contained call; user layer only; exact `host:port` origins the main session's proxied commands reach without asking; no wildcards |
| `safety.egress.main.presets` | `[]` | next turn, at the main session's next contained call; user layer only; named host bundles reached without asking: `npm`, `pypi`, `github`, `crates`, `go` |
| `safety.egress.workers.mode` | `off` | next dispatch; network for sandboxed worker commands, whatever web tools the worker holds: `off`, `proxied` (only the hosts below, never asks) or `open`; a project layer can only lower it |
| `safety.egress.workers.allow` | `[]` | next dispatch; user layer only; exact `host:port` origins proxied worker commands may reach |
| `safety.egress.workers.presets` | `[]` | next dispatch; user layer only; named host bundles proxied worker commands may reach |
| `safety.egress.upstreamProxy` | `null` | next turn; user layer only; an `http://` or `https://` proxy the egress proxy sends allowed connections through, or `null` for none; never read from `HTTP_PROXY`; credentials are never shown |
| `safety.resources.main.memoryMiB` | `null` | immediately for the main session's next command; Linux only; memory ceiling in MiB, with swap off, for the main session's agent commands, each command in its own systemd user scope; a set ceiling this host cannot enforce refuses the command; `null` sets none; a project layer can only set or lower it |
| `safety.resources.main.tasks` | `null` | immediately for the main session's next command; Linux only; ceiling on processes and threads for the main session's agent commands, each command in its own systemd user scope; a set ceiling this host cannot enforce refuses the command; `null` sets none; a project layer can only set or lower it |
| `safety.resources.main.cpuPercent` | `null` | immediately for the main session's next command; Linux only; CPU ceiling in percent of one CPU (`200` is two CPUs) for the main session's agent commands, each command in its own systemd user scope; a set ceiling this host cannot enforce refuses the command; `null` sets none; a project layer can only set or lower it |
| `safety.resources.workers.memoryMiB` | `null` | immediately; dispatch reads it into each new worker, and a running worker keeps the ceiling it started with; Linux only; memory ceiling in MiB, with swap off, for a dispatched worker's commands, each command in its own systemd user scope; a set ceiling this host cannot enforce refuses the command; `null` sets none; a project layer can only set or lower it |
| `safety.resources.workers.tasks` | `null` | immediately; dispatch reads it into each new worker, and a running worker keeps the ceiling it started with; Linux only; ceiling on processes and threads for a dispatched worker's commands, each command in its own systemd user scope; a set ceiling this host cannot enforce refuses the command; `null` sets none; a project layer can only set or lower it |
| `safety.resources.workers.cpuPercent` | `null` | immediately; dispatch reads it into each new worker, and a running worker keeps the ceiling it started with; Linux only; CPU ceiling in percent of one CPU (`200` is two CPUs) for a dispatched worker's commands, each command in its own systemd user scope; a set ceiling this host cannot enforce refuses the command; `null` sets none; a project layer can only set or lower it |
| `safety.scratchRoots` | `[]` | immediately; user layer only; extra directories the main session's sandboxed commands and typed `write` and `edit` calls may write at autonomy `default` without asking, where its deletes run as they do in the workspace |
| `safety.sandboxPassEnv` | `[]` | immediately for the main session, next dispatch for workers; user layer only; environment variable names a sandboxed command keeps although they look like credentials, which the sandbox otherwise removes before the command starts |
| `safety.liveCheckConnections` | `[]` | immediately; user layer only; connection ids whose runtime's own login file the main session's sandboxed commands may read, read-only, so a live check of a candidate build can sign in; only `copilot-sdk` connections qualify, revealing `$COPILOT_HOME/config.json` (default `~/.copilot/config.json`); gh's token, the keychain and PanCode's credentials stay hidden, and dispatched workers and host verification keep every mask |
| `safety.sandboxUnixSockets` | `block` | immediately for the main session, next dispatch for workers; user layer only; `block` makes creating a Unix-domain socket fail inside the OS sandbox (a seccomp filter under bubblewrap, profile rules under the unverified seatbelt), because a socket a contained command reaches, such as tmux, an X11 display or a daemon's control socket, runs commands outside it; `owned` (bubblewrap only, Seatbelt blocks) hides only the sockets you own and leaves other users' reachable, such as the MUNGE, `sackd` and SSSD sockets cluster commands need, while abstract sockets and sockets created after the launch stay reachable too; `allow` leaves every socket reachable |
| `safety.sandboxUnconfinedLocalWorkers` | `false` | immediately; read at every dispatch admission, and a running worker keeps its spec; user layer only; when this host has no usable OS sandbox under `safety.sandbox: auto`, `true` lets dispatched workers here run their commands unconfined under your account, and `false` refuses such a worker at admission; `required` ignores it, and fleet hosts keep their own `allowUnsandboxed` |
| `safety.workerIsolation` | `children` | immediately; read at every dispatch admission, and a running worker keeps its route; user layer only; `children` sandboxes a native worker's commands and leaves the worker process on the host with its provider credential; `process` also sends the worker's model calls through a per-launch route on this host that holds the credential, so the worker holds none, and refuses SDK, CLI, ACP, SSH and other launches that cannot work that way |
| `safety.sandboxCacheMaxGiB` | `4` | immediately; user layer only; GiB the main-session sandbox's tool cache `<cache dir>/sandbox-cache` may hold; once a day at startup, and on `pancode doctor --fix`, its least recently used top-level tool directories are removed until it fits, never while a running process that ran a contained command holds its lease under `<cache dir>/sandbox-cache-leases/`, and nothing outside the directory; `doctor` warns when it is over; `0` is no cap |
| `safety.confine` | `[]` | immediately, at each host launch; an MCP server or extension already running keeps the confinement it started with; host-launched integrations that run in PanCode's OS sandbox: `hooks`, `git`, `jobs`, `mcp:<server id>` and `extension:<extension id>`; any other runs on the host as before, labelled unconfined; a project layer can only add entries |
| `safety.homeReads.main` | `open` | next turn; what the main session's sandboxed commands, host verification included, may read under your home: `open` reads the whole filesystem, `listed` hides the home and, on WSL2, the Windows drive mounts, and shows back only the roots the sandbox admits, PanCode's own paths and what `roots` and `toolchains` name; a project layer can only set `listed` |
| `safety.homeReads.workers` | `open` | next dispatch; the same choice for dispatched workers' sandboxed commands on whichever host they run; a running worker keeps what it started with; a project layer can only set `listed` |
| `safety.homeReads.roots` | `[]` | next turn for the main session, next dispatch for workers; user layer only; absolute paths, or `~/` paths in the running host's home, shown back read-only under `listed` |
| `safety.homeReads.toolchains` | `[]` | next turn for the main session, next dispatch for workers; user layer only; named toolchain installs under the home shown back read-only under `listed`: `nvm`, `pyenv`, `rustup`, `cargo`, `go`, `uv` |
| `safety.snapshots` | `auto` | immediately; `auto` snapshots a Git work tree before each turn's first mutating call and before every destructive call, `off` takes none; a project layer can only set `auto` |
| `safety.validationWrappers` | `[]` | immediately for the main session, next dispatch for workers; wrapper scripts that run a check with the words after them: an entry with a slash matches that script path, a bare name its basename, and a command that starts with one (its own leading options skipped) counts as the check behind it, so `scripts/test-slot.sh pnpm run test:file x` is validation evidence; the whole command's exit decides pass or fail, and the call still counts as a workspace change, since the wrapper may write; the word must resolve (by path from the working directory, or a bare name on `PATH`) to a file; an entry naming a file writer, a shell, an interpreter or a word that runs no check of its words (`echo`, `printf`, `true`, `xargs`, `command`, `cat`, `sed`) is refused with an issue, and a word resolving to one never matches |
| `safety.unattendedAfterMs` | `300000` | immediately; user layer only; milliseconds an attended permission card or ask_user round waits before PanCode denies the call or closes the questions with no option chosen (an outward step, or a recommended option that leaves the workspace, is answered not approved); `0` waits forever, except a yolo question, which waits 300 seconds; an `operator_only` question always waits for the operator |
| `safety.yoloAccepted` | `false` | immediately; user layer only; set by the one-time card that turns yolo on interactively, and `false` shows the card again |
| `safety.yoloConfinement` | `contained` | immediately; user layer only; `contained` keeps default's sandbox, snapshots and safety judge at yolo and refuses what would wait for you, `unconfined` is the skip-permissions yolo and takes effect only with `safety.yoloUnconfinedAccepted` |
| `safety.yoloUnconfinedAccepted` | `false` | immediately; user layer only; set by the separate card that turns unconfined yolo on, or by hand; `false` keeps yolo contained |
| `safety.judge.enabled` | `true` | immediately; user layer only; at autonomy `default` a model reviews each main-session call that would park for approval against the operator's own messages, then runs it or refuses it with a reason; it also answers worker asks under `fleet.permissions.mode: judge` |
| `safety.judge.environment` | `[]` | immediately; user layer only; facts about the operator's environment the judge reads |
| `safety.judge.allow` | `[]` | immediately; user layer only; allow rules appended to the judge's defaults |
| `safety.judge.deny` | `[]` | immediately; user layer only; block rules appended to the judge's defaults |

`safety.meteredCalls` (default `ask`, user settings only, applies immediately) guards calls to metered pay-per-token connections (`src/domains/scheduling/metered-approval.ts`, `src/domains/scheduling/budget.ts`). Under `ask`, a foreground call on a metered connection without a session grant in an attached session opens an approval prompt with **Allow once**, **Allow for this session**, and **Deny**, showing the caller, pricing summary, and session priced spend breakdown against `safety.limits.sessionCostUsd`. **Allow for this session** stores a session grant for that connection, while **Allow once** releases only that one waiter so other queued or subsequent calls on the same connection can prompt again. Explicit positive connection pricing rates override locality before any local-native exemption, so a local runtime with positive `connections[].pricing` rates still counts as metered. Session grants invalidate on session switch, park, or end, on a `safety.meteredCalls` change, or when the connection's runtime, endpoint, authentication, pricing, or funding binding changes. Unattended runs and background calls without an existing grant deny `ask` as `approval unavailable` unless `safety.meteredCalls: allow` is set in user settings. See [Metered API calls](sandbox-and-safety.md#metered-api-calls).

On macOS, `sandbox-exec` provides a seatbelt backend when its probe succeeds. The profile exists but remains unverified on macOS, as the availability check reports. `required` refuses worker commands if the backend is unavailable.

Inside a container, bubblewrap must be installed in the image, and the container runtime must allow unprivileged user namespaces and mounts. Default Docker and Podman seccomp and AppArmor profiles usually forbid them; the availability check then reports `bubblewrap cannot create a sandbox here` and names the kernel or enclosing container as the cause. Under `required` every worker command is then refused. Run the container with a profile that permits the namespaces, or use `auto` and accept that commands run unsandboxed there.

### Interface

| Key | Default | When it applies |
| --- | --- | --- |
| `interface.terminalProgress` | `false` | next turn |
| `interface.outputDetail` | `standard` | immediately; `compact` \| `standard` \| `detailed` |
| `interface.nextPromptSuggestions` | `true` | immediately; shows a dimmed follow-up prompt suggestion in the empty terminal composer after a completed turn when an eligible small model is routed (`Tab` accepts, `Alt+A` rotates) |
| `interface.mode` | `regular` | restart |
| `interface.frameRate` | `60` | immediately; integer 1 to 1000; set to your display's refresh rate |
| `interface.fullscreenScrollbar` | `auto` | restart |
| `interface.smoothStreaming` | `auto` | immediately |
| `interface.exitSummary` | `on` | immediately, at the next exit; `on` \| `off`, and `interface.outputDetail` sizes the summary |
| `interface.whatsNew` | `true` | restart (next start); opens the What's new page once on the first interactive start after an upgrade, while `/whatsnew` always opens it |
| `interface.desktopNotifications` | `false` | next turn |
| `interface.autoUpdate` | `true` | immediately; `false` asks instead of installing: the update notice offers `/upgrade`, which shows its plan and asks first, in place of the native background install and the after-quit npm, pnpm, Bun or Volta update |
| `interface.guiTurnCapacity` | `4` | next desktop app turn when changed in the app's settings; a change made elsewhere applies when the desktop app's server restarts. Range 1 to 16 |
| `interface.home` | `auto` | restart (next window); `auto` \| `off`; `auto` shows the pre-boot Home screen when starting in a plain terminal in a home or system folder (opening PanCode from its launcher into the PanCode window boots straight into Panos at home with the PanCode window's native sidebar); `off` skips the Home screen and keeps the startup folder prompt |
| `interface.keybindings` | `{}` | immediately |
| `interface.linkedFolders` | `[]` | immediately for launcher recent-folder lookups; the Windows Start-menu jump list offers them beside recent folders after its next launcher write (`gui background install`); absolute folder paths from user settings only |
| `interface.launchTarget` | `home` | restart (next window); `home` \| `last-project`; what the first tab of a newly opened PanCode window opens (Home when the last project folder is gone), user settings only |
| `interface.windowStartState` | `remembered` | restart (next window); `remembered` \| `maximized`; whether a newly opened PanCode window restores its saved size and position or opens maximized, user settings only |
| `interface.openAtLogin` | `false` | immediately; opens the PanCode window minimized when you sign in to the computer. PanCode adds and removes its own sign-in entry and leaves any other alone, user settings only |
| `interface.optionAsAlt` | `auto` | restart: the PanCode window applies it when its window config is next written (`gui background install`, a new window), the graphical app at its next settings read; `auto` \| `both` \| `left`; which macOS Option key runs shortcuts, user settings only |
| `interface.theme` | `auto` | immediately; `auto` \| `pancode-dark` \| `pancode-light` \| `pancode-dark-soft` \| `pancode-light-soft` \| `high-contrast-dark` \| `high-contrast-light`; color theme for the terminal interface and PanCode window, user settings only |
| `interface.contrast` | `normal` | immediately; `normal` \| `high`; minimum contrast target for text, accents and borders, user settings only |
| `interface.fontFamily` | `""` | restart (next window); font family name used by the PanCode window (empty uses the embedded JetBrainsMono Nerd Font Mono; up to 80 characters without quotes, backslashes or control characters), user settings only |
| `interface.fontSize` | `15` | restart (next window); integer 8 to 36 logical pixels; font size used by the PanCode window, user settings only |

### Integrations

| Key | Default | When it applies |
| --- | --- | --- |
| `integrations.hub.trustProjectImports` | `false` | next turn; user layer only; admits explicitly imported foreign skills and prompts at either scope, while loose compatibility roots stay inactive |
| `integrations.externalAgents.entries` | `[]` | next dispatch; route agents to an entry in `routes` with `acp:<id>` (or by connection id for Antigravity) |
| `integrations.externalAgents.defaults.connectTimeoutMs` | `30000` | next dispatch |
| `integrations.externalAgents.defaults.turnTimeoutMs` | `0` | next dispatch |
| `integrations.externalAgents.defaults.permissionTimeoutMs` | `120000` | next dispatch |
| `integrations.externalAgents.defaults.toolGovernance` | `pancode-policy` | next dispatch |
| `integrations.providerPackages` | `[]` | restart; user layer only; npm package names loaded at startup, each exporting a `pancodeRuntimes` array of runtime descriptors; `.js` runtime files in the config directory's `runtimes/` folder load without a setting |
| `integrations.hub.catalog` | `null` (the catalog in the config directory) | next turn. Absolute path of the private catalog `pancode hub` reads; installed packs land in the usual skill and resource roots either way. |
| `integrations.hub.remote` | `null` (the hub stays local) | next turn. Git URL of the remote named `hub` beside the user index that `hub sync` and `hub push` use; `pancode hub remote confirm <url>` records it when empty. |
| `integrations.hub.confirmedRemote` | `null` | next turn. The remote you approved with `pancode hub remote confirm <url>`; syncing is refused until it matches `integrations.hub.remote`. |
| `integrations.hub.sync` | `false` | next turn. When off, `hub sync` and `hub push` stop before contacting the remote. See [the hub guide](panhub.md). |
| `integrations.hub.index` | `https://pancode.dev/hub-index/` | next turn, at the next refresh; the base URL of the signed PanHub index (`https://`, `file://`, or `http://` on loopback only), or blank to turn the remote index off and keep the bundled index only |
| `integrations.git.commitAttribution` | `true` | immediately for subsequent commits |
| `integrations.git.commitAuthor` | `auto` | immediately for subsequent commits |

### Telemetry

`telemetry.mode` sets what each scope's telemetry journal admits. `standard`, the default, keeps accountability and operational records, all of them content-free or structural. `research` also admits the research-tier records that the `telemetry.research` flags turn on, and `content` additionally needs the operator's consent for the workspace. In this build `content` keeps the text of each distinct compiled system prompt, each main-loop and side call's provider request body (only its first 1 MiB when larger), and the prompts, replies and facts of background memory and compaction steps as `memory.traced` and `memory.observed` records, with the text in the session's telemetry `objects/` directory; `busTrace` journals a `bus.traced` record naming each live event the telemetry hub delivers; `deltas` keeps each provider call's streaming timing as one record: its delta count, a histogram of the gaps between deltas, the longest gap and the first-to-last span, with no streamed text; `providerHeaders` keeps a call's response status and its allow-listed rate-limit, quota, request-id and server-timing response headers, each value cut to 256 characters, and never cookies, auth echoes or any other header. Content capture runs only in a workspace the operator consented for with `pancode telemetry consent`, which records the consent in PanCode's state directory and never in the workspace; `--revoke` ends it from the session's next call. A session's research capture stops at 256 MiB, and a `journal.gap` record marks what was refused. Every journal segment header records the mode and the effective flags, and a change starts a new segment at the journal's next write. A project or local layer can lower capture but never raise it above user settings.

| Key | Default | When it applies |
| --- | --- | --- |
| `telemetry.mode` | `standard` | next turn; a running worker keeps its mode, and a project layer can only lower it |
| `telemetry.research.content` | `false` | next turn, in research mode with workspace consent |
| `telemetry.research.deltas` | `true` | next turn, in research mode |
| `telemetry.research.providerHeaders` | `true` | next turn, in research mode |
| `telemetry.research.busTrace` | `false` | next turn, in research mode |

### Reports

`report.offers` decides whether PanCode may suggest `/report` after one of its own failures, such as an internal error or a crash in an earlier session. `ask` allows at most one suggestion a session and one a week, and never again for a problem the operator declined; `off` never suggests. PanCode never sends a report on its own.

| Key | Default | When it applies |
| --- | --- | --- |
| `report.offers` | `ask` | immediately |

### Prompts

`prompts.profile` selects the main agent's system prompt text: `v1` is the current text, `v2` an experimental leaner text. Workers follow it for their operating contract.

| Key | Default | When it applies |
| --- | --- | --- |
| `prompts.profile` | `v1` | next turn |

### Model tiers

Each model gets a tier, `small`, `standard` or `frontier`, that says how much scaffolding a prompt should give it. Hooks read it as `model.tier` ([extension hooks](harness-extensions.md#runtime-api-2)) and prompt templates pick a body by it ([variants](extensions-and-sharing.md#variants-per-model-tier)). Nothing in the system prompt reads it, so a tier never changes a cached prefix.

Turn policy and context also consume the resolved tier without changing that
prefix. A template's `turnPolicy.when` admits the matching `small`, `standard`
or `frontier` token at the start of each turn
([turn-constraints.ts](../../src/core/turn-constraints.ts)); the superseded
stage runs on routes that do not cache prompts, whatever their tier
([superseded stage](../architecture/context-engine.md#superseded-stage-s0)).
The separate `uncached` token tests the route's `promptCaching: false` fact.
Consequently a model switch can activate step turns and the superseded stage on
the next turn while leaving the template bytes and system-prompt shape alone.

`models.<id>.tier` sets the tier for one model, keyed by the wire model id; `models` takes no other field. In `/settings` the map is under **Model tiers**.

```yaml
models:
  qwen3-32b:
    tier: small
```

An unlisted model gets its tier from the first of these rules that applies:

1. A known context window under 32,768 tokens is `small`.
2. A parameter count in the model id decides next: under 20B is `small`, 20B and up is `standard`. A size hint never makes a model `frontier`.
3. A cloud or subscription model in the model catalog with a window of at least 128,000 tokens is `frontier`, unless its id names a reduced variant (`mini`, `nano`, `haiku`, `lite`, `small`, `tiny`, `helium`), which stays `standard`.
4. Everything else is `standard`, including a local or protocol route with no size hint and a model whose window is unknown.

The tier settles once per model in a process, so it never changes under a running session, and a change to `models` applies after a restart. A model first resolved before its context window was known stays `standard` until then.

| Key | Default | When it applies |
| --- | --- | --- |
| `models` | `{}` | restart |

### Session

`session.attach` opens the owner-only local attach socket automatically when each interactive session starts (Unix only; headless `pancode run` and `pancode acp` are unchanged). Set it only in user settings; project layers are ignored. An explicit `--attach` flag wins, and `/attach off` closes it for that session.

| Key | Default | When it applies |
| --- | --- | --- |
| `session.attach` | `off` | next session; `off` \| `observe` \| `approve` \| `pair`; user layer only |

### Window

`window.restoreOnLaunch` controls whether a new PanCode window automatically reopens and resumes the previous window's saved tabs, sessions, and fleet host tabs when it launches (`src/core/window-settings.ts`, `src/lib/panterm/window-launch.ts`). When `false` (the default), saved tabs stay inactive until you choose to resume them. Set it only in user settings; project layers are ignored.

| Key | Default | When it applies |
| --- | --- | --- |
| `window.restoreOnLaunch` | `false` | restart (next window launch); user settings only |

---

## Configure connections

### What is a connection?

A connection is a named entry for one model provider or server. It combines a runtime, endpoint and authentication with model defaults; a model ID alone does not describe that connection.

In the TUI, open `/settings models`, choose **Add a connection**, or open a connection and choose **Edit URL, runtime and default model**. **Connect by URL** asks only for an endpoint URL, a key when the endpoint needs one, and a model from its live list; it saves the connection and makes that model the chat model. The configure wizard runs in the composer dock, with the same probing, model validation and review-before-save behavior. Enter advances, Esc goes back, and Ctrl+C cancels connection setup. **Save connection** writes global connection settings and keeps explicit chat, fleet and memory route defaults. Browser sign-in stores credentials immediately; other connection settings wait for Save.

Use guided `pancode configure` for source-led setup, `pancode configure --quick` for the URL-first shortcut, `pancode configure --section models` for the connection console. The non-interactive flags are documented by `pancode configure --help` and parsed in [`src/cli/configure-args.ts`](../../src/cli/configure-args.ts) and applied in [`src/cli/configure-connection-setup.ts`](../../src/cli/configure-connection-setup.ts).

A connection binds an id to a registered runtime, endpoint/auth, model defaults, and optional capability or runtime-specific settings. Example user settings:

    version: 2
    connections:
      - id: lab
        runtime: openai-compat
        url: https://api.example.test/v1
        defaultModel: model-id
        auth:
          apiKeyEnvVar: OPENAI_API_KEY
    routes:
      main: lab

Keep credentials in user settings or the credential store. Project settings deliberately discard credential-bearing keys. A connection that a project layer points at a URL is never sent your stored or environment keys, on turns, side calls, connection probes or System One engines; the run fails naming why, and only a `--api-key` override still applies to it. A connection naming `auth.apiKeyRef` reads from the environment only `auth.apiKeyEnvVar` or its runtime's own variable. A loopback URL is no exception when the connection's runtime needs a credential; only runtimes that need none, such as Ollama, may point at loopback from a project.

A project `connections:` list replaces the whole list in your user settings; it is not merged entry by entry. Startup prints a `[pancode:config]` notice naming the project file, and `pancode doctor` shows it as a `project connections` row. Startup prints it once, including on the launch where you first trust that file. When that list redeclares a connection your user settings give a credential (`auth.apiKeyRef`, `auth.oauthProfile` or `auth.apiKeyEnvVar`), the redeclared entry carries none of it. PanCode refuses the turn before any request and names the file. Remove `connections:` from that file, or give the connection `auth.apiKeyEnvVar` there. A sign-in runtime such as GitHub Copilot reads no key variable, so for a connection whose user entry names `auth.oauthProfile` or `auth.apiKeyRef` the only fix is removing `connections:` from that file. Only a runtime that does not require a credential sends PanCode's local placeholder key, and only for a connection that declares no credential. A runtime that requires one, such as a cloud provider, reports the missing credential instead. When an endpoint refuses the placeholder key, the error says the connection sends none. It points to `pancode configure --id <id>` for a connection in your user settings. For a connection a project file declares, it names `auth.apiKeyEnvVar` in that file, since `configure` edits only your user settings. A runtime that reads no key, such as native Ollama, gets neither fix. The error points to a route that sends a credential instead.

## Connection management

| Command | Use |
| --- | --- |
| `pancode connections [--json] [--connection <id>]` | List configured connections and status, or only one connection. When a stored OAuth credential has expired, the table shows `auth: expired`, `health: unknown` (instead of `healthy`), and a leading login note (`stored sign-in expired; operator sign-in required: run \`pancode auth login <id>\``), without refreshing or writing credentials; `--json` adds `authExpired: true` and `authDiagnostic`. |
| `pancode connections --probe` | Probe configured endpoints and refresh discovery. With `--connection <id>` it probes only that connection. |
| `pancode connections use <id> [--model <id>]` | With `--model`, set the connection's `defaultModel`; unlisted model ids are rejected only when the connection's inventory is confirmed (`inventory.confirmed === true` with a non-empty list), and otherwise warn on stderr and save the id as written. Prints the `pancode routes set` and `pancode routes plan --apply` commands to assign roles. See [command contracts](commands-and-modes.md#cli-commands). |
| `pancode connections remove <id>`, `rename <old> <new>`, `convert <id> --runtime <runtimeId>` | Maintain connection entries. `remove` also drops the key stored under the connection's own key reference (`connection:<id>`), because nothing can name that key once the connection is gone, and the desktop app's stored copy of the key variable it names (`env:<VAR>`) once no remaining connection names that variable. It keeps a runtime's own key and a key another connection still reads, and its output line says which key it removed or kept. The desktop app's Connections remove runs this command. Settings → Connections → Remove connection in the terminal app does the same when the removal is saved globally; a removal for this session or this project leaves the key. |

`connections --probe --reasoning` and `connections --probe --tools` (with optional `--tools-timeout <duration>`) opt into generating qualification probes; they may load a local model. Use them only when that qualification is intended. Exact accepted flags and restrictions are printed by `pancode connections --help`.

## Context-window provenance

PanCode keeps the window a route serves apart from the maximum a model declares. The serving window bounds a session. A profile's `claims.modelMaxContext` and a row in `pi-ai`'s model catalog are model maxima, and neither becomes an inference server's serving window. On an OpenAI-compatible listing (`openai-compat`, vLLM, SGLang and llama.cpp), PanCode reads the serving window from `context_window` (`contextWindow`), `n_ctx`, vLLM and SGLang's `max_model_len`, or a bare `context_length` (`contextLength`), and then llama.cpp's `meta.n_ctx` (`meta.contextWindow`); `max_context_length` (`maxContextLength`) and `max_context_window` remain the model maximum only. When a resident model's serving window differs from the connection's model maximum, `pancode connections` names both, as in `ctx <serving> (serving; model max <maximum>)`.

`connections --json` reports `contextWindowProvenance` for the window of the connection's default model, as defined in [`contract.ts`](../../src/domains/providers/contract.ts):

| Value | Meaning |
| --- | --- |
| `configured` | Set by `connections[].capabilities.contextWindow`. |
| `discovered` | Reported by the live endpoint for that exact model id. For `openai-codex` it is the window the Codex backend lists for the model. |
| `catalog` | Taken from `pi-ai`'s catalog row for the model. It is an estimate, not a server report. |
| `runtime-default` | Nothing answered, so the number is the runtime's placeholder. The text listing prints `ctx unknown` and what to do about it instead. `openai-codex` reports `0` instead until its backend answers. |

A session plans against the serving window resolved on each turn by [`runtime-resolution.ts`](../../src/domains/providers/runtime-resolution.ts). `/context` labels its source as follows ([`context-overlay.ts`](../../src/interactive/context-overlay.ts)), and the footer's context page prints the raw source value:

| `/context` label | Source | Meaning |
| --- | --- | --- |
| `loaded window` | `loaded` | The backend reports the model open at this window. |
| `probed window` | `probe` | The connection reported a route or model limit without resident instance state. A llama.cpp slot share shows as `<share> (<total> / <n> slots)`. |
| `configured window` | `connection-override` | `connections[].capabilities.contextWindow`, a window sent with every request such as `ollama.numCtx`, or `--max-context-tokens` on interactive `pancode` or `pancode run`. A setting can lower a live limit but never raise it. |
| `catalog estimate window` | `catalog` | A cloud route whose runtime has no window endpoint. The window is the model maximum from its profile or `pi-ai`'s catalog, labeled an estimate. |
| `context window unknown` | `unknown` | No live report or setting answered. |

Only a cloud route without a window endpoint plans a session against an estimate. Local servers, protocol endpoints such as `openai-compat` and `litellm`, and `openai-codex` before its backend answers have no fallback number. When no probe, loaded state or setting reports their window, it is unknown: `/context` shows `context window unknown` beside the estimated token count, the window-based compaction threshold has nothing to measure, and PanCode shows once per connection and model `This model's context window is unknown, so PanCode compacts at its token budget instead. pancode configure can set the window.` Automatic compaction still fires when the request reaches `context.compaction.maxTokens`. Run `pancode connections --probe`, load the model, or set `connections[].capabilities.contextWindow` to the deployment's limit.

The server stays the authority on its own limit. When it rejects a chat request for exceeding its context window, PanCode compacts once and retries the request, whether or not the window or output limit is known ([`turn-recovery.ts`](../../src/session-control/turn-recovery.ts)). A second overflow is reported instead of retried. A worker makes one recovery attempt after a server overflow: it evicts reversible observations from its projected request and retries once when that shrinks the request enough ([`pressure.ts`](../../src/domains/context/worker/pressure.ts)). The worker's initial fork is never trimmed, and the attempt needs `context.compaction.auto` and `context.workingSet.enabled`; otherwise the server's error ends the run.

## Model profiles

The package ships [`models/profiles.yaml`](../../models/profiles.yaml), which describes what each known model is: capability flags, a declared context and output maximum, its thinking mechanism, and a recommended output budget. A profile describes the model, not a deployment, so it cannot set `contextWindow`, `maxTokens`, `reasoningLevels`, `thinkingControlRuntime` or `parallelSlots`; only a live server report supplies those. Loading, matching and validation are in [`model-profiles.ts`](../../src/domains/providers/model-profiles.ts).

A profile's `match` block selects models by id, ignoring case:

- `exactIds` compares the full model id, including a route prefix such as `lab/`.
- `familyPrefixes` compares the model name after its last `/`. A prefix matches that name exactly or when followed by `-`, `_`, `.` or `@`. Prefixes are literal, so `/` and regular-expression characters are rejected.
- `runtimeIds` limits the profile to those runtime ids. A profile without it applies on every runtime.

An exact match beats a prefix match, a longer match beats a shorter one, and a runtime-qualified profile beats an unqualified one. Two profiles still tied after those rules are an error.

Profile claims merge under live reports and connection settings ([`capabilities.ts`](../../src/domains/providers/capabilities.ts)):

| Field | Precedence |
| --- | --- |
| `tools`, `vision`, `reasoning` | A live server report decides. A connection's `capabilities` value of `false` can lower a reported `true`, but `true` never raises a reported `false`, and PanCode notes that the report stands. The profile fills the flag only when the server and the connection are both silent. |
| Serving window and output cap | A live limit is the ceiling. `connections[].capabilities.contextWindow` and `maxTokens` can lower it, or stand alone when the server reports none. `claims.modelMaxContext` is never a serving window, and `claims.modelMaxOutput` ranks below server and connection limits. |
| Other flags, such as `toolCallFormat`, `thinkingFormat` and `structuredOutputs` | The profile outranks the server's flag list, and a connection's `capabilities` outranks the profile. A live report of no audio input still wins. |

When `chat.maxOutputTokens` is `0` and the request sets no limit, the profile's `recommendations.outputTokens` becomes the output budget, clamped to the model's output cap and the remaining window ([`output-budget.ts`](../../src/engine/apis/output-budget.ts)). Sampling presets come from the profile's `recommendations.sampling`; a profile without one takes the preset of the [`model-catalog.d` overlay](../architecture/model-catalog.md#local-catalog-overlays) entry whose `family` is the profile id.

Each request also holds back an output reserve from the window, and the automatic compaction trigger counts at least the reserve admission checks, so it fires before admission would refuse the next request. A configured `chat.maxOutputTokens` is reserved in full, up to the model's output cap; when the window cannot hold it, the refusal names `chat.maxOutputTokens` instead of shrinking it, and a refusal caused by a `--max-context-tokens` cap names that flag. Without one, the profile recommendation or the 32,768-token product default claims at most half the window, so a small `--max-context-tokens` cap still leaves room for input. On a window under 52,428 tokens with no `chat.maxOutputTokens`, the fit check and the worker guard reserve 8,192 output tokens instead of half the window. On a window of 52,428 tokens or more, transports that do not clamp output at the wire, such as Copilot, Anthropic and OpenAI Responses (every transport except OpenAI-compatible chat completions and native Ollama), reserve at most a quarter of the window and never under 16,384, so a 64K window triggers compaction at 49,152 tokens ([`output-budget.ts`](../../src/engine/apis/output-budget.ts), [`pressure.ts`](../../src/domains/context/fold/pressure.ts)).

`behavior.thinking` names the mechanism (`effort-levels`, `budget-tokens`, `on-off`, `always-on` or `none`) and, for `effort-levels`, the effort string each PanCode level sends in `effortByLevel`. Beyond `off`, the thinking picker offers only the mapped levels. The packaged Qwen3.8-27B (`qwen3.8-27b`) profile maps levels onto `low`, `medium` and `xhigh`, the only efforts its upstream chat template accepts. A requested `high` or `max` is sent as `xhigh`.

### User override file

`<configDir>/model-profiles.yaml` layers the operator's profiles over the packaged ones. It uses the packaged shape:

    version: 1
    models:
      - id: qwen3.8-27b
        claims:
          capabilities:
            vision: false
      - id: lab-coder
        match:
          familyPrefixes:
            - lab-coder
        claims:
          capabilities:
            tools: true
            toolCallFormat: openai

The first entry adjusts a packaged profile and the second adds one. An entry whose `id` names a packaged profile, ignoring case, merges onto it field by field: nested maps merge, while lists and scalar values replace the packaged value. An entry with a new `id` adds a profile and needs its own `match` with `exactIds` or `familyPrefixes`. An entry may set `id`, `match`, `claims` (`modelMaxContext`, `modelMaxOutput` and `capabilities`), `behavior`, `recommendations` and `provenance`. Capability fields are the booleans `chat`, `tools`, `reasoning`, `vision`, `audio`, `embeddings`, `rerank`, `fim` and `decisions`, and the enums `toolCallFormat`, `thinkingFormat` and `structuredOutputs`. Profile claims still rank below live reports as the table above describes.

A mistake in the override costs the smallest unit, and each is reported as a `[providers:profiles]` diagnostic naming the file and entry:

| Diagnostic | Effect |
| --- | --- |
| `<file> entry '<id>': <field> ignored, <problem>` | An unknown field, a live-only capability, or a wrong value type is dropped. The rest of the entry loads. |
| `<file> entry '<id>' skipped: <reason>` | The entry lacks a trimmed nonempty `id`, repeats an earlier override `id`, or fails validation after merging, for example a new profile without `match` or a prefix that is not literal. |
| `<file> ignored: <reason>` | The file does not parse, lacks `version: 1` and a `models` list, or has another top-level key. The packaged profiles still load. |
| `model profiles disabled: <reason>` | Two profiles claim the same exact id or prefix for the same runtime scope. Every profile is disabled, and PanCode runs as if no profile matched. |

PanCode reads both files at startup and rereads them whenever the `/model` overlay refreshes connections: when it opens, and on `r` or `R`.

## Connection fields

A `connections[]` entry accepts `id` and `runtime` (both required), `url`, `auth`, `defaultModel`, `wireModels`, `capabilities`, `lifecycle`, `modelRouter`, `pricing`, `data`, `funding`, `cache`, `lmstudio`, `litellm`, `ollama`, `maxConcurrentRequests`, `trustedUnmediated` and `contextTier`. Any other key is rejected. Connection ids are unique. When `defaultModel` is omitted, the first `wireModels` entry is used.

`auth` takes `apiKeyEnvVar` (environment variable read per request), `apiKeyRef`, `oauthProfile` and `headers`. `capabilities` takes the booleans `chat`, `tools`, `reasoning`, `vision`, `audio`, `embeddings`, `rerank` and `fim`, the enums `toolCallFormat`, `thinkingFormat` and `structuredOutputs`, and the integers `contextWindow` and `maxTokens`. `modelRouter: true` marks the endpoint as a model router, one URL with a backend per model (`pancode configure --model-router`). `data` declares the connection's data class: `yours`, `no-retention`, `hosted`, or a map of model id to one of those, typically behind a model router. Without a declaration, and for a model the map does not list, PanCode marks only a `local-native` runtime with no `url` or a loopback one as `yours`, except Ollama models whose names end in `-cloud` or `:cloud`, and everything else `hosted`; price never changes the class. `funding` names a pool from the top-level `funding` map; see [funding facts](#funding-facts). `pricing` is `free` or a rate map; see [pricing and cost provenance](#pricing-and-cost-provenance). `cache.retention` is `none`, `short` or `long`; `cache.deployment` binds the read-only control URL of a `llamacpp`, `vllm` or `lmstudio` deployment (`backend`, `controlUrl`, `model`, `build`, and an optional `routerDeploymentId`) so PanCode can observe its cache state; `cache.warm` bounds startup prewarm with `startup`, `maxInputTokens`, `maxDurationMs` and `cooldownMs`; an unset `maxInputTokens` allows 16,384 input tokens, or the model's context window when that is smaller, and 8,192 when the window is unknown. Startup prewarm does nothing while `cache.retention` is `none`. `maxConcurrentRequests` is an explicit request-slot limit for the endpoint and overrides live discovery. `lifecycle` is `user-managed` or `pancode-managed`; `user-managed` keeps PanCode from loading or unloading models on that server. `trustedUnmediated` controls write-capable dispatch on unmediated CLI runtimes (`claude-code`, `codex-cli`, `pi-cli`, `opencode-cli`) that run their own tool loop: `claude-code` and `codex-cli` connections declared in user settings trust write workers by default and accept `trustedUnmediated: false` to opt out, while other unmediated runtimes (`opencode-cli`, `pi-cli`) require explicit `trustedUnmediated: true`. Project-declared connections never grant unmediated write trust (even for `claude-code` or `codex-cli`), and a project layer's `trustedUnmediated` value is ignored; the effective trust is recorded in the worker permit the run's result carries. `contextTier` (`default` or `long_context`, `copilot-sdk` connections only) defaults to `long_context` when absent and accepts `default` to opt out to the standard tier; see [GitHub Copilot](#github-copilot).

## Pricing and cost provenance

Pricing is declared per connection in `connections[].pricing` ([`src/core/settings-validate-connection.ts`](../../src/core/settings-validate-connection.ts)). There is no per-model price setting: every model served through one connection shares that connection's declared rates. The value is the word `free` or a rate map in USD per million tokens:

    connections:
      - id: gateway
        runtime: litellm
        url: http://gateway.example:4000
        pricing:
          input: 3
          output: 15
          cacheRead: 0.3
          cacheWrite: 3.75
      - id: lab-gpu
        runtime: openai-compat
        url: http://lab.example:8000/v1
        pricing: free

`input` and `output` are required nonnegative numbers. `cacheRead` and `cacheWrite` are optional: an omitted `cacheRead` bills cache reads at the `input` price, and an omitted `cacheWrite` reads as 0. Any other key is rejected. `configure` has no pricing flag, so set it in `settings.yaml` directly or through `pancode configure --edit`.

[`resolveEffectivePricing`](../../src/domains/providers/catalog.ts) turns a connection, its runtime and the wire model id into rates. It takes the first rule that matches, and the rule decides the `pricing` each `call.settled` record carries: a `usd` fact, a `pricedBy` source and, for `free`, a `freeRule` naming the rule ([`call-facts.ts`](../../src/domains/telemetry/call-facts.ts)).

| Order | Rule | Rates | `pricedBy` and `usd` |
| --- | --- | --- | --- |
| 1 | The connection declares a rate map | The declared rates | `connection-rates`, measured; `free` with `freeRule: zero-rates`, measured 0, when every declared rate is 0 |
| 2 | The connection declares `pricing: free` | 0 | `free` with `freeRule: declared`, measured 0 |
| 3 | The runtime tier is `local-native` (`lmstudio`, `ollama`, `llamacpp` and its variants, `vllm`, `sglang`) | 0 | `free` with `freeRule: local-native`, measured 0 |
| 4 | The connection's own listing has a row for the wire model: for OpenRouter, the price `/models/user` reports for the connection's key | The listed rates | `catalog`, estimated with method `catalog` |
| 5 | PanCode's own catalog, or else the `pi-ai` catalog, has a row for the runtime and wire model | The catalog rates | `catalog`, estimated with method `catalog` |
| 6 | None of the above, including a row from rule 4 or 5 whose rates are all 0 and whose model id does not end in `:free` | None | `none`, unknown |

PanCode's own catalog has two rows, both on `inception`: `mercury-3` at Inception's list rates (the launch discount is ignored, so a cost cap never under-counts), and `mercury-decide` ([catalog.ts](../../src/domains/providers/catalog.ts)). Otherwise only runtimes that map to a `pi-ai` catalog provider can reach rule 5: `anthropic`, `anthropic-max`, `claude-code`, `claude-sdk`, `deepseek`, `google`, `groq`, `mistral`, `openai`, `openai-codex` and `openrouter`. Both catalogs are static data and not a live price feed; the OpenRouter listing of rule 4 is read when the connection's models are probed and kept with its model list until the next probe, and an edited connection stops using it at once. An all-zero catalog row, such as OpenRouter `auto`, is a missing price rather than a free one, so it stays unknown until its connection declares `pricing: free` or rates. An OpenRouter `:free` model is the exception: its zero is the published price, so it estimates as `catalog` at $0. Other models and runtimes outside rule 3, such as the other `inception` models, `copilot-sdk` and the subprocess delegation runtimes, stay unpriced until a connection prices them. Protocol-tier runtimes (`litellm`, `openai-compat`, `anthropic-compat`, `systemone`) are never assumed free, because a proxy can front a paid cloud model. A LiteLLM connection therefore reports an unknown cost until it declares `pricing`, even when the model behind it is local. Workers price from the same rates: a worker's spec carries the connection's listed row for its model, which is the only one the worker reads; a cost the provider call itself reports is kept as reported, as a measured `usd` with `pricedBy: provider`.

Cost appears in these places, and every one renders the journaled facts through one renderer ([`render.ts`](../../src/core/telemetry/render.ts)). How a value keeps its kind from journal to display is described in [honest values](../architecture/telemetry.md#honest-values).

- Each run's `run.settled` record carries its `usage` and `pricing` facts.
- The footer shows the session total, and the Details page (Alt+U) shows the session ceiling beside it as `ceiling`, which reads `none` when `safety.limits.sessionCostUsd` is `0`.
- `/usage` shows a `cost` row for the session and for each model.
- The dispatch board, `pancode fleet` output and the `monitor` tool show a cost per run.
- The exit summary prints a `Session cost` row, and under `report` a cost per model in its `Models` section, in the same wording as the table below.

| `usd` fact | What the footer, `/usage` and run tables show |
| --- | --- |
| measured | A dollar amount such as `$<amount>`. |
| measured 0 with `pricedBy: free` | When every priced call was free: `$0.00 free (local-native)` under `local-native`, `$0.00 free (declared)` under `declared` and `$0.00 free (zero-rates)` under `zero-rates`. Calls that name different rules read `$0.00 free (mixed)`, and a free amount with no recorded rule reads `$0.00 free`. |
| estimated | `~$<amount> est`. |
| unknown | Tokens are still counted, but the call adds nothing to the dollar total. A session with some priced calls shows `$<amount> +?`. A session with none shows no cost field in the footer and `/usage`, and `not measured` in the fixed-width tables. |

The pricing rule also decides what the cost ceiling sees. `safety.limits.sessionCostUsd` gates chat requests only on routes priced by connection rates or the catalog, and gates dispatched routes that have a nonzero rate. Free and unpriced routes are not counted, so work on an unpriced LiteLLM connection spends outside the ceiling until the connection declares `pricing`. Side calls (`/btw` side questions, `/handoff` rounds, compaction summaries, System One and the safety judge) are checked against the ceiling whatever their route's pricing: an unpriced side call adds nothing, but once the session's priced spend has reached the ceiling it is held or refused like a priced one. A pre-warm is gated like the turn it warms, so it is not held on an unpriced route. A dispatch routing intent that sets `maxCostUsd` prices a route with no rates at a fixed admission estimate of 1 USD. On a priced route whose server omits token usage, a call made while a session ceiling or `--max-cost-usd` cap is active is charged an estimate from its request size and streamed output at the route's rates, shown as `~$<amount> est`, and the session gets one notice that the route's spend is estimated. A provider error status is charged nothing.

`safety.limits.sessionCostUsd` accepts any finite number of at least 0, fractions included. `0` means no session ceiling. The session gate admits every paid request, and an interactive session never waits on a raise. A dispatch plan and a Scout continuation carry a ceiling of 0 that enforces nothing, and a fleet preview skips its remaining-budget check. A negative value fails settings validation with `safety.limits.sessionCostUsd: expected a number >= 0, got <value>`. `pancode configure` shows a ceiling of 0 as `none` and a positive one as `$<amount> USD` on its `Session cost limit` row, and its prompt accepts 0 to remove the ceiling. A positive ceiling still refuses a paid request once priced spend reaches it, and `pancode run` then exits 4 with `budget_ceiling` ([exit codes](exit-codes-and-output.md)). In every mode it also stops running workers at their next metered call once session spend reaches it. Before the first metered call on a pay-per-token connection, `safety.meteredCalls` also prompts once per connection per session (showing the session priced spend breakdown against this ceiling) unless set to `allow` or `deny`; see [Metered API calls](sandbox-and-safety.md#metered-api-calls).

### Funding facts

`funding` records who pays for a connection's usage. Reports use it for the marginal charge, the energy estimate and period fees; it prices nothing, authorizes nothing, feeds no cap and is never included in shared telemetry; route pricing stays `connections[].pricing` ([`src/core/funding-config.ts`](../../src/core/funding-config.ts)).

```yaml
funding:
  lab-grant:
    scheme: declared
    payer: sponsor
    nativeUnit: compute-hours
    grant: { amount: 5000, expiresAt: "2027-06-30T00:00:00Z" }
  workstation:
    scheme: declared
    payer: personal
    local:
      activeWatts: 320
      idleWatts: 45
      tariff: { ratePerKwh: 0.14, currency: USD }
connections:
  - id: campus
    # runtime, url and model as before
    funding: { pool: lab-grant }
```

| Pool key | Value |
| --- | --- |
| `scheme` | Required: `detected`, `declared` or `unknown`. |
| `payer` | `personal`, `sponsor`, `employer` or `none`. A `sponsor` or `employer` pool is a declared pool with a grant expiry. |
| `nativeUnit` | The unit the provider meters in, such as `tokens`, `requests`, `premium-requests`, `compute-hours` or `provider-credits`. |
| `fee` | `amount`, an ISO 4217 `currency` and a `period` of `day`, `week`, `month`, `year` or `one-time`. |
| `grant` | `expiresAt` as a UTC timestamp and an optional `amount`, which needs `nativeUnit`. |
| `local` | `activeWatts`, `idleWatts` (never above `activeWatts`) and `tariff` with `ratePerKwh` and `currency`. |

A pool id starts with a letter and has up to 48 letters, digits, `_` or `-`. A connection names its pool with `connections[].funding.pool`; naming an unknown pool is a validation error. `pancode configure` offers a **Funding for a connection** step, which records what it can observe (`detection`: a `local-native` runtime or a stored sign-in) without refreshing a login or calling a provider. A connection with no binding, an `unknown` scheme, or a detected sign-in that has since changed resolves to unknown funding.

Funding is set in user settings only. A project layer that sets `funding` or `connections[].funding` is ignored with the notice `funding is set only in user settings; project value ignored`.

## Local model settings

Connection-specific options are typed in [`connection-descriptor.ts`](../../src/domains/providers/types/connection-descriptor.ts). For example, `ollama.numCtx` is sent as the request context and is also the window PanCode plans against; changing it can reload a model on a shared Ollama server. Runtime probing and loaded-model state are implemented in [`src/domains/providers/runtimes/local-native/`](../../src/domains/providers/runtimes/local-native/ollama.ts).

### LM Studio load profile

`lmstudio.load` states how PanCode loads a model on an LM Studio server, so the server's GUI defaults stop deciding the context window, slot count or speculative draft. `lmstudio.models.<model id>.load` overrides fields for one model; the key is the model id selected on that connection. Every field maps to the key LM Studio's `POST /api/v1/models/load` takes: `contextLength`, `parallel`, `flashAttention`, `speculativeDraftMaxTokens`, `evalBatchSize`, `numExperts` and `offloadKvCacheToGpu`. The adapter sends these fields to the load API; configure them for the installed server and model.

    connections:
      - id: lab-gateway
        runtime: litellm
        url: http://gateway.example:4000
        lmstudio:
          load:
            contextLength: 131072
            parallel: 4
            flashAttention: true
            speculativeDraftMaxTokens: 2
          models:
            lab/qwen3.8-27b:
              load:
                contextLength: 65536

Before a request, PanCode loads the model with the profile when it is not resident. When it is resident with a different value for a field the profile sets, for example because another client's just-in-time load took the GUI defaults, PanCode unloads that instance and loads it again, then prints one `reloading '<model>' ... to match its load profile` line. A field the loaded instance does not report is never treated as drifted. The profile applies on the next turn after the setting changes.

While another model is resident on the same server, PanCode caps a context length it chose, including one inherited from the connection-level `lmstudio.load`, at the co-residency ceiling that `PANCODE_LMSTUDIO_CORESIDENT_CONTEXT` sets ([environment reference](environment-variables.md)), and prints `loading '<model>' alongside <models>: context clamped <requested> to <ceiling> tokens`. A `contextLength` set for that model under `lmstudio.models.<model id>.load` is never clamped; PanCode loads it and warns that it is above the ceiling. When a drift reload fails, PanCode restores the previous instance, plans against the window that instance serves, and does not retry the profile until the instance or the profile changes. If the restore also fails, the error names both failures and the model must be reloaded on the server ([`lmstudio.ts`](../../src/engine/apis/lmstudio.ts)).

It applies to a `lmstudio` connection and to a `litellm` connection. On a LiteLLM gateway, PanCode reads `/v1/model/info` and acts only on a route with exactly one deployment that declares `model_info.runtime: lm-studio`; it loads on that deployment's `api_base` under the upstream model key and still sends the request to the gateway alias. Routes on other runtimes, gateways that hide detail metadata from the key, and connections without a profile stay observe-only, and `lifecycle: user-managed` disables every load and unload. The gateway credential is never sent to the LM Studio server. Loads and reloads are serialized across the orchestrator and its workers by the residency lock.

PanCode remembers the LM Studio instances it loads in one state file per server (`lmstudio-ownership/` under the state directory), shared by the orchestrator, its workers and separate runs. Before loading a model under a profile, it unloads the instances any PanCode process loaded earlier on that server for other models, and prints one `unloading '<model>', which PanCode loaded earlier ...` line for each. LM Studio offloads an oversubscribed model to CPU instead of refusing it, so leaving two large models resident degrades both. A model another client loaded is never unloaded. While a PanCode process streams on a model it holds a lease on it, so neither another process's load nor a profile reload unloads it mid-request; a lease whose process has exited protects nothing. Back-to-back turns and runs on one model reuse the resident instance. PanCode does not unload anything when it exits.

### Per-request options for LM Studio and LiteLLM

`lmstudio.request` accepts `ttlSeconds`, `draftModel` and `reasoning` (`auto`, `off`, `on`, `low`, `medium` or `high`). `litellm.request` accepts `tags` (no commas; PanCode always adds `pancode`), `sendSessionId` (default true, sent as `x-litellm-session-id`), `timeoutSeconds` and `streamTimeoutSeconds` (0.001 to 86400), and `numRetries` (0 to 100, a router retry count and not a client SDK retry).

Sampling is per request and follows the model catalog; see [model-catalog.md](../architecture/model-catalog.md).

Model-family quirks belong to the model profiles, not the connection descriptor. See [`models/profiles.yaml`](../../models/profiles.yaml) for current entries.

## Model listing and refresh

To refresh the models for a subscription or provider, run `pancode models --connection <id>` without `--offline`. Live model discovery depends on the connection's runtime; a fallback list is labeled as cached or catalog data.

Use `pancode models [search] [--connection <id>] [--json] [--offline]` to inspect configured, discovered, and catalog models. The optional positional filters rows by a search term, `--json` is available for scripts, `--offline` skips live probing and uses cached, configured and catalog hints, and `--connection` limits the listing to one connection. Live probing is the default. A connection whose provider lists models live is asked; when it cannot be asked, the list is the cached list or the provider catalog with a note saying why. Only live probes (`probe`) and fresh cached listings (`cache`) count as confirmed model inventories, including an authoritative empty list (`[]`); configured models and catalog or subscription hints remain distinguishable fallbacks when no confirmed listing exists ([`model-discovery.ts`](../../src/domains/providers/model-discovery.ts)). In an attended TTY run without `--json`, `--offline`, or `--connection` (unless `PANCODE_INTERACTIVE=0` is set; see [Environment Variables](environment-variables.md#internal-plumbing)), `pancode models` also runs a passive loopback scan in parallel and prints candidate model ids from unconfigured local servers under `Detected, not configured`. The model-list command is implemented in [`src/cli/models.ts`](../../src/cli/models.ts), and the discovery contract is in the [model catalog](../architecture/model-catalog.md).

An `openrouter` connection with a key lists only the chat models that key may use, with the key's context and output limits and prices, read from OpenRouter's `/models/user`; those prices are rule 4 of [pricing](#pricing-and-cost-provenance). An endpoint without that listing, such as a proxy in front of OpenRouter, keeps the public list. Any other failure keeps the public list too, with one note: `OpenRouter did not list this key's models (<reason>); showing every public model at public prices.` ([`openrouter.ts`](../../src/domains/providers/runtimes/cloud/openrouter.ts)).

## gpt-oss tool turns and reasoning replay

For a route resolved to the Harmony response parser, including gpt-oss,
PanCode preserves reasoning on replayed tool turns. When an assistant turn has
reasoning, text and tool calls together, the outgoing request joins the text
into the reasoning field and sends a single analysis with the tool calls.
This avoids `Cannot pass both content and thinking in an assistant message with tool calls`
from the gpt-oss chat template. The conversion applies to the request;
the saved transcript keeps its original blocks. There is no operator setting
for it (`src/engine/apis/openai-completions.ts`).

## Thinking levels for out-of-turn model calls

PanCode supplies a thinking choice for model calls outside the main conversation instead of inferring one from whether the model supports reasoning. Memory retention, compaction, steering triage, session naming, comms and the safety judge request the `:thinking` suffix of their resolved route target (`routes.memory`, `routes.compaction`, `routes.triage`, `routes.title`, `routes.comms`, `routes.judge`, or `routes.side`). When a route target carries no `:thinking` suffix (including an implicit fallback to `main` for `compaction` or `judge`, which drops `main`'s thinking level), auxiliary roles request thinking off so they do not inherit `main`'s thinking budget. A model may still produce reasoning despite an off request; memory keeps text blocks from the response and accounts for reported usage. See [ai.ts](../../src/engine/ai.ts), the [memory caller](../../src/entry/orchestrator.ts) and [compaction](../../src/domains/memory/compaction/compact.ts).

## Built-in runtimes

`pancode configure --list` prints the user-facing runtime ids and `pancode configure --list --all` adds the hidden registrations. A runtime descriptor fixes its kind (`http`, `sdk`, `subprocess` or `acp`), tier, API family and auth method; the registry is [`builtins.ts`](../../src/domains/providers/runtimes/builtins.ts). Only `http` runtimes can drive the main agent, so `routes.main` must resolve to one. The `sdk`, `subprocess` and `acp` runtimes are worker-only and are selected through agent routes or `/run`. The tier also decides pricing, as [pricing and cost provenance](#pricing-and-cost-provenance) describes.

| Tier | Runtime ids | API family and auth |
| --- | --- | --- |
| `cloud` | `openai`, `openai-codex`, `anthropic`, `anthropic-max`, `google`, `mistral`, `groq`, `deepseek`, `openrouter`, `inception` | `openai` uses `openai-responses`, `openai-codex` uses `openai-codex-responses`, `anthropic` and `anthropic-max` use `anthropic-messages`, `google` uses `google-generative-ai`, `mistral` uses `mistral-conversations`, and `groq`, `deepseek`, `openrouter` and `inception` use `openai-completions`. Auth is an API key from the runtime's variable (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GOOGLE_API_KEY`, `MISTRAL_API_KEY`, `GROQ_API_KEY`, `DEEPSEEK_API_KEY`, `OPENROUTER_API_KEY`, `INCEPTION_API_KEY`), or OAuth for `openai-codex` and `anthropic-max`. |
| `local-native` | `lmstudio`, `ollama`, `llamacpp`, `vllm`, `sglang` | `ollama` speaks its native API and needs no key. The others use `openai-completions` with an optional key. They probe the server, report loaded models and serving windows, and price as free. |
| `protocol` | `openai-compat`, `anthropic-compat`, `litellm` | Generic endpoints that carry no local-server assumptions, over `openai-completions` or `anthropic-messages`. `litellm` is a gateway runtime with per-route capability discovery. They never price as free. |
| `subscription` | `claude-code`, `claude-sdk`, `codex-cli`, `opencode-cli`, `pi-cli`, `antigravity` | Worker-only. `claude-code` runs the installed `claude` CLI and `claude-sdk` the Claude Agent SDK, both on the CLI's own login. For this release the `claude-sdk` paths have been exercised only against a stand-in for the Claude Agent SDK, not against the real package and a live account. `codex-cli`, `opencode-cli` and `pi-cli` run the installed command headlessly under its own login. `claude-code`, `codex-cli`, `opencode-cli` and `pi-cli` run their own tool loop: user-declared `claude-code` and `codex-cli` connections trust write-capable workers by default (set `trustedUnmediated: false` to opt out), while `opencode-cli` and `pi-cli` require `trustedUnmediated: true`. Project-declared connections never inherit unmediated write trust. `antigravity` (`kind: acp`) runs `agy acp` under the user's own `agy` login for workspace-edit and PanCode-enforced read-only workers, including read-only shadow recipes ([Antigravity as a connection](interop.md#antigravity-as-a-connection)). |

`copilot-sdk` is the one `subscription` runtime that is not worker-only. It is an `http`-kind runtime with the `copilot-sdk` API family, so it serves chat, main and worker routes like any connection; [GitHub Copilot](#github-copilot) describes it.

Hidden registrations stay resolvable by id: `llamacpp-anthropic`, `llamacpp-completion`, `llamacpp-embed` and `llamacpp-rerank` are the other endpoints of one llama.cpp server, and `systemone` is the System One decision server (configured with `profile: jev` under `systemOne.engines` for the hosted Jev engine). A custom runtime joins the registry as the [provider adapter cookbook](../architecture/provider-adapter-cookbook.md) describes. The Claude Agent SDK is an optional dependency that the installer skips; see the [installation guide](installation-and-lifecycle.md) for how `claude-sdk` obtains it on first use.

`inception` declares no reasoning support, so `off` is the only thinking level. Every Mercury chat request carries `reasoning_effort: "instant"`, the minimum effort the API accepts. On the other Mercury models (`mercury-2.5`, `mercury-2`, `mercury-edit-2`) any higher effort returns an empty completion; on `mercury-3`, omitting the field makes the backend reason at its default, and that reasoning counts as output tokens but is stripped from the reply. Thinking controls supplied by callers are still removed.

## Auth

| Command | Effect |
| --- | --- |
| `pancode auth list` | List runtimes that PanCode can authenticate, and Copilot (`copilot-sdk`), whose own login `pancode auth login copilot-sdk` drives. |
| `pancode auth status [connection-or-runtime]` | Inspect credential availability and source. Copilot's row reads `SDK not installed`, `signed in as <user>`, `keychain only (<user>)`, `not signed in` or `unavailable`; it offers the keychain prompt only when a connection uses `copilot-sdk`. |
| `pancode auth login [connection-or-runtime]` | Sign in or store an API key. |
| `pancode auth logout [connection-or-runtime]` | Remove stored credentials. With no argument it lists each stored key once, under an id that removes exactly that key: a runtime's own credential under the runtime id, and a connection's key under the connection id. A bare id names the connection when a connection has that id, so a runtime that shares its id with a connection (the first connection `configure` creates for it does) is listed as `runtime:<id>`, and `pancode auth logout runtime:<id>` removes only the runtime's credential. A key several connections use is listed once with the other connections named, since removing it signs all of them out. |

`auth login` never echoes an API key: a terminal gets a masked field, and a key piped on stdin is read as its first line, so a script keeps the key out of argv (`printf %s "$KEY" | pancode auth login openai`). It also accepts `--api-key <value>`, which warns on a terminal that the value lands in shell history and the process list; with `TERM=dumb` the key is read with echo off, and a terminal that cannot hide typed input is refused with a hint to pipe the key (`pancode auth login <connection> < keyfile`). Prefer `pancode configure --api-key-env <VAR>` (the connection's `auth.apiKeyEnvVar`): PanCode reads the variable when making a request and stores no key. When the variable is unset in the shell that runs `configure`, the connection is still saved and a warning names the variable to export. Stored API keys and OAuth credentials live in `credentials.yaml` in the config directory with mode `0600`, but are plaintext and are not encrypted. The auth CLI and storage are in [`src/cli/auth.ts`](../../src/cli/auth.ts) and [`src/domains/providers/auth/`](../../src/domains/providers/auth/index.ts).

The global `pancode --api-key <key>` override also satisfies an OAuth
connection for that invocation. It is scoped to the active connection and does not
replace the saved login (`src/domains/providers/auth/storage.ts`).

For one request, PanCode resolves a credential in this order: the per-process API key override that `--api-key` installs for the active connection; the variable the connection names in `auth.apiKeyEnvVar`, when it is set, the connection has no `auth.apiKeyRef` and its runtime does not sign in with OAuth (an OAuth connection ignores the variable and keeps its login); while that variable is unset, a copy of it stored for the desktop app (`env:<VAR>`); a stored credential for the connection's provider id (an API key, or an OAuth login); then the environment, where the connection's `auth.apiKeyEnvVar` or else the runtime's own variable is read first and the provider's known variables follow. The provider id is the connection's `auth.oauthProfile` or `auth.apiKeyRef`, else the runtime's OAuth provider id, else the runtime id. A stored OAuth login is used as is while it is unexpired. Once its `expires` time passes, PanCode refreshes it under the credential file lock and writes the new tokens back before using them. A refresh that fails falls back to a re-read of the store and uses the stored token only if it is still valid. When the variable a connection names is unset, the stored key is used and `auth status` and `doctor` say so.

Login depends on the runtime's auth method. An `api-key` runtime prompts for the key, or takes `--api-key`, and stores it in `credentials.yaml` with a plaintext warning. An `oauth` runtime picks its sign-in method from where it runs: on a desktop it opens your browser and waits for the callback (the opener gets your display session and none of your keys), and over SSH, on Linux without a display, or in WSL without `wslview` it uses the device-code or copy-code flow. `auth login --method browser|device` overrides the choice. A loopback callback with no browser to open prints an `ssh -L` hint, and an unreachable sign-in service names the proxy in effect. If a browser callback has not arrived after 10 seconds, a prompt appears for the verification code or redirect URL. In the terminal app's sign-in dialog, Enter opens the browser or copies the device code, as the dialog's hint says, and Ctrl+X copies the sign-in URL. The `claude-cli` and `none` methods store no credential: `claude-code` and `claude-sdk` use the installed Claude CLI's login, `ollama` needs no credential, and the delegation CLIs keep their own login. `auth login` refuses them, except `pancode auth login copilot-sdk`, which runs the [GitHub Copilot](#github-copilot) component install and sign-in check. `auth status` reports each of them. For Copilot, `auth status copilot-sdk` (or a Copilot connection id) asks the runtime who it is signed in as and prints, for example, `signed in as octocat on github.com`, exiting 0; without a login it names `copilot login` and exits 1. Plain `auth status` adds the same Copilot row when a `copilot-sdk` connection is configured.

PanCode has no `github-copilot` login: `pancode auth login github-copilot` exits 2 with `unknown connection or runtime: github-copilot`. To use Copilot, run `copilot login` and configure a `copilot-sdk` connection.

PanCode [adapts the `pi-ai` login flows](../../src/engine/oauth.ts) for `anthropic` (Claude Pro/Max) and `openai-codex` (ChatGPT Plus/Pro). Its [credential store](../../src/domains/providers/auth/storage.ts) persists credentials and controls refresh under a file lock.

## Subscription-based Connections and Runtimes

OAuth providers, supported worker runtimes, and external-agent delegation have different runtime roles. `openai-codex` and `anthropic-max` are HTTP chat runtimes behind a subscription login. `claude-code`, `claude-sdk` and the `*-cli` runtimes are worker-only and use the installed tool's own login. `auth status` shows which credential source answers for each. Use [Interop](interop.md) for detected coding-agent peers. Runtime descriptors in [`src/domains/providers/runtimes/`](../../src/domains/providers/runtimes/builtins.ts) define their auth method and whether they serve chat or dispatch.

### Default route plan

Whenever you add a connection (local AI, API key or subscription), PanCode computes a default route table with [`planRoutes`](../../src/domains/providers/route-defaults.ts) ([`configure-onboarding-roles.ts`](../../src/cli/configure-onboarding-roles.ts)) using live model discovery first and the shipped vendor subscription tables ([`model-role-map.ts`](../../src/domains/providers/model-role-map.ts)) when no live list is cached yet.

- Each role's desired size (`fast` -> `small`, `balanced` -> `standard`, `deep` -> `frontier`) picks the best matching model from your flat-rate and local connections without swapping two models on a single-model local server.
- Onboarding writes only `routes.main`. Computed defaults remain computed at the `default` scope unless you pin them explicitly with `/routes`, `pancode routes set`, or `pancode routes plan --apply`.
- Metered cross-provider suggestions are never enabled automatically: PanCode asks once per `(role, target)` pair and records a `no` in the state directory so it does not ask again.
- An Antigravity (`antigravity`) connection runs `agy`'s own loop over ACP, so the default plan never assigns `main`, `side` or `agents` to it. Route eligible workspace-edit and read-only recipes to it explicitly in `routes` ([Antigravity as a connection](interop.md#antigravity-as-a-connection)).

## GitHub Copilot

A `copilot-sdk` connection sends model calls through the official GitHub Copilot SDK (`@microsoft/copilot-sdk`), as the GitHub account signed in with the official `copilot login`. It is an ordinary connection: `pancode configure` offers it, screen-one onboarding offers it whenever an installed `copilot` CLI has an existing login (installing the SDK component on one confirmation if needed) or the SDK component is already installed with a login, and it can be `routes.main` or any agent or side route, chosen with `/model`, `/routes`, dispatch `route` pins, `pancode --route`, or `pancode run --route` / `--model`. Its models are the ones the account's Copilot policy has enabled, listed by the SDK at runtime; a model the organization has not enabled is not listed, and PanCode never enables one. A probe that finds an empty list fails with `GitHub Copilot lists no enabled models for this account`. The runtime also serves some models its listing leaves out (Gemini 3.8 Flash on the 1.0.34 runtime). Name such a model on its connection, `pancode run --route main=copilot/gemini-3.8-flash` or `pancode run --model copilot/gemini-3.8-flash`, and PanCode sends the id as typed with a note that the connection does not list it; a bare unlisted id with other connections configured fails with a message showing that qualified form. The ACP model picker, and so the desktop app, offers only declared models; add the id to the connection's `wireModels` to offer it there too. Setup and onboarding pick `gpt-6-luna` when the account lists it, as `openai-codex` does, and otherwise the listing's first model; the listing usually starts with `auto`, which lets Copilot choose the model per request. A model the runtime does not serve fails with `Model "<id>" is not available.` followed by the models the account lists.

```yaml
connections:
  - id: copilot
    runtime: copilot-sdk
    defaultModel: <a model id from `pancode connections`>
```

- **Login.** PanCode has no Copilot sign-in and stores no Copilot token. Run `copilot login` (the official GitHub Copilot CLI) first; a missing login fails with a message naming it. In a terminal, `pancode auth login copilot-sdk`, interactive `pancode configure` and the non-detected onboarding path find no login and offer to run `copilot login` (or `gh auth login` when only the GitHub CLI is on PATH) for you, then confirm the account; the desktop app's hosted wizard names the command to run in a terminal and offers **Check again** without cancelling setup; that sign-in is GitHub's own. A login stored on disk under `COPILOT_HOME` works everywhere, and so does a GitHub CLI session (`gh auth login`), which the SDK also accepts as a signed-in user. Token variables (`COPILOT_GITHUB_TOKEN`, `GH_TOKEN`, `GITHUB_TOKEN`, `GH_ENTERPRISE_TOKEN`, `GITHUB_ENTERPRISE_TOKEN`) are deliberately removed from the runtime's environment, so a token never stands in for a signed-in user; headless use needs `copilot login` stored on disk or `gh auth login`. When both exist, the SDK decides which account is used. A `copilot login` kept in the system keychain works only where an operator can answer a keychain prompt: the interactive TUI, `pancode acp` and the desktop app, whose sessions run over ACP, and `configure`, onboarding or `auth login copilot-sdk` in a terminal. Headless `pancode run`, fleet workers and other processes without an operator start the runtime with the keychain closed (the SDK's isolated mode), so a prompt can never hang them, and there a keychain-only login fails with a message naming the fix: run `gh auth login`, or add `"storeTokenPlaintext": true` to `settings.json` in the Copilot home and run `copilot login` again. The `auth` column of `pancode connections` reads `copilot login` for a Copilot connection, and `auth status copilot-sdk` names the account. `pancode doctor` reports which login the runtime sees with the keychain closed and, run in a terminal, whether a login lives only in the keychain. PanCode never reads the keychain or a token itself; the Copilot runtime does. `COPILOT_HOME` is honored. PanCode no longer uses the `github-copilot` login from `pi-ai`, as [auth](#auth) describes.
- **Component.** The SDK (`@microsoft/copilot-sdk`, pinned at 2.0.8) and its platform runtime install once as a separate component, about 250 MB on Linux x64, under `<dataDir>/components/copilot-sdk/2.0.8`. Interactive `pancode configure`, screen-one onboarding and `pancode auth login copilot-sdk` offer a one-confirm install (**Install and connect** or **Not now**), and `pancode programs install copilot-sdk` runs it directly. Screen-one detection itself never downloads the SDK: it checks for the `copilot` CLI binary and non-secret login markers passively, and auto-adoption without onboarding skips Copilot until the component is installed. Once a `copilot-sdk` connection is configured, an install, `pancode upgrade` and `pancode upgrade --post-install` restore a missing or broken component, or warn with the command when the download fails ([Installation and lifecycle](installation-and-lifecycle.md#sdk-components-configured-connections-need)). A bare `pancode` whose chat route is a Copilot connection without the component exits 2 with that command ([Chat route detection](#chat-route-detection)), and `pancode doctor` and `pancode auth status` report a broken component with the reinstall command.
- **Authorization.** Signing in is the authorization, as with the ChatGPT (`openai-codex`) and Claude (`anthropic-max`) subscriptions: PanCode asks no separate question and keeps no consent record. Setup names the account it found, for example `Uses your GitHub Copilot subscription as octocat on github.com; your organization's Copilot policies apply.` Any Copilot plan works (Individual, Pro, Pro+, Business, Enterprise, or a GitHub Enterprise Server host); the plan and the organization's policy decide which models are listed and how requests are counted. Non-interactive `pancode configure` saves the connection and warns when the SDK component or the login is missing.
- **Tools and prompt.** PanCode's own agent loop runs every tool under its usual permission policy; Copilot's built-in tools are all disabled, and PanCode's compiled prompt replaces Copilot's default system prompt.
- **Session state and files.** The Copilot runtime keeps its session records under `<cacheDir>/copilot-sdk/sessions/<session id>/`, per OS user. A conversation left idle stays resumable: a later process that continues the same PanCode session (`run --resume`, `run --continue`, ACP session load, `/resume`) resumes that Copilot session and sends only the new turn, as long as the transcript still extends what it holds under the same system prompt and the same SDK component version; otherwise it starts a fresh one from the transcript. A conversation left by another SDK component version, including one from before an upgrade, always starts fresh. Moving between branches of the same session (`/tree`, or an ACP client switching branches) keeps an idle conversation open, so returning to a branch resumes it. A fork from the last turn of a parent whose Copilot conversation has settled starts the child from a copy of that conversation when PanCode can prove the child's transcript extends it exactly; any other fork starts a fresh Copilot session from the transcript. PanCode removes the directory when it closes a conversation that is not resumable, when its session is deleted, and in a sweep that keeps the newest 32 resumable conversations and none idle for over 7 days. Every other path reaches the runtime through the SDK's `sessionFs` at its real location and read-only: a write, mkdir, rename or rm outside the session directory is refused, because workspace changes go through PanCode's own tools ([session-fs.ts](../../src/engine/copilot/session-fs.ts)). The cache root and session directory are re-verified before every write and delete, but a window remains between that check and the call that follows, because Node has no descriptor-relative directory calls. Using it needs write access to your own cache directory and a race on each operation.
- **Context size.** A Copilot route sizes the context from the prompt budget Copilot enforces for its active tier (the long-context tier's budget when the listing publishes one unless `contextTier: default` opts out, otherwise the default tier's budget such as 200K tokens for Claude models), so compaction (including `/compact`) works against that budget. A Copilot prompt-budget or context-limit refusal counts as a context overflow, so the session compacts and retries instead of stopping.
- **Long-context tier.** A `copilot-sdk` connection defaults to `long_context` when `contextTier` is absent: for any model whose listing publishes a `long_context` tier, PanCode passes `long_context` when it creates the Copilot session and when it switches model, sizes the context from the listing's `billing.tokenPrices.longContext.maxPromptTokens`, and reads the long-context token prices (`longContext.inputPrice`, `outputPrice`, `cacheReadPrice`, `cacheWritePrice`) instead of the default ones. A model whose listing has no long-context tier keeps its default budget, default wire tier, and default prices, and shows no `long context` label. Set `contextTier: default` to opt out to the standard tier. The footer route, the `/model` confirmation and a `pancode doctor` info row show `long context` when the tier is on and the active model lists a `long_context` tier. The key is rejected on any other runtime. It applies from the next turn.

  ```yaml
  connections:
    - id: copilot
      runtime: copilot-sdk
      contextTier: default
  ```
- **Cost and limits.** A Copilot connection has no dollar price: with no `pricing` declared on the connection it settles as `pricedBy: none`. Token usage is recorded as the SDK reports it. Each model call also records premium requests, from the growth of the Copilot runtime's own session total, and AI credits, from the call's own reports or that total. Either can be recorded as unknown, never as zero, when the runtime gives no accounting answer, a call's usage never arrives, or a usage report cannot be tied to one call. PanCode sends some of its own calls as non-billable requests through the runtime: portable compaction summaries, the background memory observe, reflect and history calls, and the first request that resends a tool batch after a context fold. Where the runtime does not accept that form, those calls go as ordinary requests, except a compaction summary written inside the cached prefix, which PanCode never sends as an ordinary request. The [cache keepalive](configuration-reference.md) never refreshes a Copilot route. A connection admits sixteen requests at a time unless `maxConcurrentRequests` says otherwise, so dispatched workers can run beside the chat turn; when it is full, the refusal names the connection and `maxConcurrentRequests`. A refusal from Copilot (policy, quota, rate limit) is shown as is and is never retried on another account or moved to another connection.
- **Runtime exit.** When the Copilot runtime process exits in the middle of an answer, the call reads as a dropped connection, not a provider error: the session shows `The connection dropped before the reply finished.` (or `before a reply arrived.`) with the advice to press Up to recall the message and Enter to resend, or `/model` to switch route. The model does not see a partial reply.

## Troubleshooting checklist

If your provider gives a 401 authentication error, check the connection's credentials with `pancode auth status <connection-or-runtime>`. Use `pancode auth login <connection-or-runtime>` to sign in again, or correct the API-key environment variable named by the connection. Then check reachability and the model list:

    pancode doctor --json
    pancode connections --probe
    pancode models --connection <id>
    pancode auth status <connection-or-runtime>

For a report, include the PanCode and Node versions, connection id and runtime, model id, probe result, and a `pancode telemetry share` archive or a redacted transcript. Do not include API keys or credential files.

How a dispatched worker's provider error is classified, and whether it retries on another connection, is described in [worker dispatch mechanics](../architecture/worker-dispatch-mechanics.md).
