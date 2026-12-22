# Commands and Modes

This guide is the reference for every way you drive PanCode: the `pancode` command and its subcommands, headless runs (`pancode run`) for scripts and CI, editors over ACP (`pancode acp`), and the slash commands, keys, autonomy levels and output styles of PanCode in the terminal. Use it to look up a command line, a flag, a slash command or a key, and what each one does.

The command registry and parser are authoritative: the [CLI command table](../../src/cli/index.ts), [startup flags](../../src/cli/argv.ts), [run arguments](../../src/cli/args.ts), the [slash-command registry](../../src/session-control/slash-commands.ts), and the [keybinding manager](../../src/interactive/keybinding-manager.ts). Exit codes and stdout guarantees are in [Exit codes and output](exit-codes-and-output.md). The TUI's layout, theme and rendering contracts are in [TUI design](../architecture/tui-design.md).

## Welcome and tips

Output detail sets how many fact rows the launchpad shows. Compact shows the brand and one header row, plus a `next` row only when something blocks the session. Standard adds the model, autonomy, project and next action. Detailed adds project awareness, the project rules PanCode preloads when there are any, the last session here and, when no rules row takes its place, the subscription `usage` row; from 160 columns it also shows a `start` column of commands and keys. A terminal under 20 rows shows the compact form at every tier, and the wordmark is chosen by first boot and fit, never by tier. The ASCII glyph set (`PANCODE_ASCII=1`, `TERM=dumb`, `TERM=unknown`, or a bare `C` or `POSIX` locale) and screen-reader mode (`PANCODE_SCREEN_READER=1`) use a one-row identity header instead and skip welcome-only reads. Stream pacing and motion preferences are independent.

After a turn, PanCode may show one fading footer line beginning `tip: ...` that fits what the turn did: a question about PanCode's own settings, a side question that `/btw` would keep out of the transcript, a correction that `/tree` could rewind, a long answer that another output detail would fold, a question about spend (`/usage`), a broken install or login (`/doctor`), installing a skill, agent or plugin (the hub key, or `/hub`), a turn where you approved two stops yourself (the autonomy key for contained or unconfined YOLO matching your `safety.yoloConfinement`), a long investigation that changed nothing (`/run coder --read-only`), or a long turn a worker could have carried (`/run coder`). PanCode picks the tip. The model never sees it, and no model call is made. A newcomer, who has seen fewer than six lessons, gets up to two tips a session; after that, one. A tip retires once you use its feature yourself or it has been shown twice. The first tip ever says that tips retire as you learn. In attended ACP and desktop app sessions, command tips still fire and cross the wire as `session_info_update` notices (TUI-only keybinding tips are skipped).

While the composer is idle, the footer teaches one key at a time, the first unlearned lesson that fits its width (such as `?` for the key card). The hint holds until you press its key, and then the next one takes its place. A slash command that has a key (such as `/model`) earns one tip naming that key (`Alt+M`) until you press it; see [Keybindings](#keybindings). On a first boot, the welcome dashboard opens with `Try: "Show me around PanCode"` (see [Show me around](show-me-around.md)); before the first prompt, a launchpad without its own hint column also rotates welcome tips. Each idle footer tip retires after three sessions. `/help` → Topics → learning pancode & tips summarizes all of this.

Guidance keeps a small profile in the state directory (`harness-profile.json`): the tips shown, the features and keys you used, and the topics you asked about. It stays on this machine and never enters a prompt.

Compact output detail (`interface.outputDetail: compact`) quiets tips: no post-turn tips and no footer hint row. Guidance adds hints only; it does not grant tool authority. Headless runs and workers do not receive it.

## CLI Commands

The table covers two groups of commands, which the registry in
[index.ts](../../src/cli/index.ts) also enforces:

| Group | Meaning |
| --- | --- |
| Public | Operator-facing commands named by normal `pancode --help`. PanCode keeps no alias spellings: `ext`, `export`, `import`, `connections workers` and `connections worker` are unknown commands. |
| Internal | `worker` is an internal stdin/NDJSON host used by placement, and `setup --next` is an installer handoff. They are intentionally absent from normal help and are not operator workflows. |

| Command | Purpose |
| --- | --- |
| `pancode` | Launch the interactive terminal UI. |
| `pancode run "<task>" [flags]`, `pancode run [flags] -` | Run one headless main-agent turn. `--output-format json` prints one result document and `--output-format stream-json` prints JSONL events that end with it. Everything after `--` is task text, even text that starts with `-`. Stdin is read only with `-`. See [Headless Run Flags](#headless-run-flags). |
| `pancode run "<task>" --agent <id> [flags]` | Dispatch one explicit fleet agent non-interactively. The finished run settles and seals in its telemetry run scope. |
| `pancode acp [--cwd PATH] [--attach observe\|approve\|pair] [--permission-timeout MS] [--autonomy LEVEL] [--allow-tools NAMES] [--deny-tools NAMES] [--delegate-tools NAMES] [--read-only] [--guardian --grant-file PATH]` | Serve PanCode as an ACP v1 agent over stdio for ACP frontends. `--guardian` serves a read-only observer instead: the states of the sessions and runs in the `--cwd` repository, linked worktrees included, with no task text or prompts. `--grant-file` names a JSON file only you can open, `{"repository": "<absolute path>"}`; deleting it ends that observer. `--attach` opens the owner-only local attach socket at launch with the stated maximum role (Unix only). `--permission-timeout` overrides `integrations.externalAgents.defaults.permissionTimeoutMs`, the server's default bound on a mediated permission request, and a client's negotiated `timeoutMs` never overrides it. `--autonomy default` caps every hosted session at `default`, so a client's choice of `yolo` is refused; the flag lowers the configured level and never raises it. `--read-only` applies the mediated ACP read-only ceiling; see [Read-only runs](../architecture/safety-model.md#read-only-runs) for the external-process boundary. |
| `pancode acp [--cwd PATH] auth login` | Open interactive Quick Connect when an ACP client offers terminal authentication. |
| `pancode --version` / `-v` | Print the installed version. Only before a subcommand and before `--`. After a subcommand the token belongs to that command, so `pancode paths -v` is refused as an unknown flag and `pancode run -- -v` treats it as prompt text. `pancode -- -v` starts an interactive session. `pancode version` is the subcommand form. A running PanCode names the same build in its process title, `pancode <version>@<commit>` (for example `pancode 0.9.0-dev@67b3247`, `-dirty` when built from a modified tree, no `@` part when the bundle records no commit), which `ps -o args=` and `/proc/<pid>/cmdline` show, so a session's build can be checked from outside it. The title cannot be longer than the command line the process started with, so a very short launch command shows it cut; the installed `pancode` command and an absolute `dist/cli/index.js` path leave room for it. Workers keep their own `pancode-worker` title. |
| `pancode --help [--all]` / `-h` | Print the grouped command page, which leaves out `pancode systemone`. `--all` appends every command path, that included. |
| `pancode help [<command> [<subcommand>...]]`, `pancode help --json [<command>...]`, `pancode help run --topics` | Print one command's help. `--json` prints the command manifest as one JSON document (`version: 1`): every command leaf with its flags, value choices, stdin use, effects and exit codes. `help run --topics` prints the long-form notes for `run`. |
| `pancode schema <name>` | Print the shipped JSON Schema (draft 2020-12) of one machine-readable document: `run-result`, `run-events`, `task`, `help` or `fleet-result`. An unknown name exits 1. |
| `pancode --api-key <key>` | Override the API key of the connection the invocation runs on, for that invocation. The key binds after the route is resolved, so it follows `--route` / `--model` and the route a resumed session restores instead of the saved main route. With no resolvable connection the invocation exits 2. |
| `pancode --no-context-files` / `pancode -nc` | Skip `PANCODE.md` project-context injection for one invocation. |
| `pancode --autonomy <level>` | Start this interactive session at `default` or `yolo` without modifying `settings.yaml`. A `yolo` start holds at `default` until the one-time acceptance card is accepted, and starts at `default` with a notice as root outside a container. Passing `--autonomy` before a subcommand is refused with exit 2 (`pancode run --autonomy` remains the headless form). |
| `pancode --allow-tools <names\|none>` / `--deny-tools <names>` / `--delegate-tools <names\|none>` | Limit the interactive session's own capabilities or its workers' capabilities with a comma-separated list of names or `*` globs (`mcp_radius__*`). `--deny-tools` removes the named tools whatever else admits them, including from an `--allow-tools` list. For `run` and `acp`, put these flags after the subcommand. The limits hold on every turn and propagate to workers. |
| `pancode --max-context-tokens <N>` | Cap this interactive session's context budget at a positive integer of tokens, as `pancode run --max-context-tokens` does for one run. The cap lowers the effective window when the route's window is unknown or larger, and never enlarges the server window. Passing it before a subcommand is refused with exit 2; for a headless run, put it after `run`. |
| `pancode --route <role=target>` | Repeatable call-scope route override for this interactive session (for example `--route main=litellm/model` or `--route coder=claude/sonnet`); `settings.yaml` keeps its saved routes. Unknown connections or placement before a subcommand exit 2. |
| `pancode --routes <set>` | Activate a named route set from `routeSets` at call scope for this interactive session ([Routes](configuration-and-connections.md#routes)); `settings.yaml` keeps its saved `routes.use`. An undefined set name or placement before a subcommand exits 2. |
| `pancode --model <ref>` / `--thinking <level>` | Override the main model (`<connection>/<model>` or `<model>`) or thinking level (`off\|minimal\|low\|medium\|high\|xhigh\|max`) for this interactive session; `settings.yaml` keeps its saved route. Passing either before a subcommand exits 2. |
| `pancode --session-file <path>` | Keep a live JSON record of the interactive session's lane at `<path>`, and replace it with an exit record when the session ends. The live record is rewritten at every turn boundary and on every move into or out of a wait: `version` (1), `sessionId`, `sessionName`, `state` (`working`, `idle`, `awaiting-approval` while a permission card is open, `awaiting-answer` while an `ask_user` question is open), `since` (ISO time of the last transition), `turns`, `lastTurn` (`endedAt`, `stopReason`, `toolCalls`, `failedToolCalls`, or null), `waitingOn` (awaiting states only: `tool` and `text`, the first 200 characters of the command or question with secrets redacted), `pendingInput` (`queued`, the messages the operator submitted that have not reached the model yet, and `queuedTurns`, the prompt templates among them waiting to start their own turn when the run ends; rewritten whenever the queue changes), `build` (`id` and `commit` of the running build, each null when unknown) and `cwd`. The exit record to `<path>` (resolved against the launch directory): `version` (1), `sessionId` and `sessionName` (null without a model turn), `outcome` (`quit`, `interrupted` for a double `Ctrl+C` or a terminating signal, `crashed` for any other exit), `exitCode`, `usage` (`tokens` and `cost`, each the read model's `display` and `fact`, or null), `model` (the last `{connection, model}` used, or null), `models`, `turns`, `cwd`, `endedAt` and `state` (`ended`). The exit record is written once. Every write goes to a temporary file in the same directory that is renamed into place, with mode 0600; missing parent directories are created. `/restart` leaves the record to the restarted session. Refused with exit 2 before a subcommand. |
| `pancode --no-skills` | Disable skill discovery for one invocation and automatic skill/marketplace prompt guidance while still honoring explicit `--skill` paths. |
| `pancode --no-mcp` | Start no MCP server and offer no MCP capability for one invocation; its workers get none either. |
| `pancode --skill <path>` | Make one explicit skill file or directory available for one invocation (repeatable). PanCode loads its instructions when the skill is activated through `context(scope="skills", name=...)`. |
| `pancode --resume [<id\|prefix>]`, `-r`, `--continue`, `-c` | Open the interactive session on an earlier session. `--resume <id\|prefix>` (or `--resume=<id>`) resolves like `/resume <id\|prefix>` and exits 2 before the TUI starts when nothing or several sessions match; a bare `--resume` opens the session picker; `--continue` opens the most recent session for this project that reached a model turn, or a fresh session with a notice when there is none. `--resume` with `--continue`, or either before a subcommand, is refused with exit 2. See [Resuming sessions](#resuming-sessions). |
| `pancode --persist` | Keep the full interactive terminal running after disconnect (Linux with `herdr`), then return with `pancode session reattach <id>`. Interactive only; refused with exit 2 before a subcommand or with `--api-key`. |
| `pancode --attach <observe\|approve\|pair>` | Open the session's local attach socket at launch, before the first turn, with the stated maximum role (the same admission as `/attach`; Unix only). Overrides `session.attach` (default `off`); `/attach off` closes the socket for that session. Refused with exit 2 before a subcommand; for headless or ACP runs, pass `--attach` after `run` or `acp`. |
| `pancode configure` | Run the configuration wizard. Ctrl+C reports `configuration cancelled` once, writes no connection, and exits 130 without an additional error line; when first-run onboarding is cancelled, startup stops instead of opening the TUI with no usable connection. |
| `pancode configure [--quick\|--settings\|--section <area>\|--json\|--edit]` | `--quick` connects an endpoint with recommended defaults, `--settings` opens the complete settings menu, `--section <area>` opens one of `models`, `chat`, `workers`, `context`, `safety`, `workspace` or `advanced` and refuses any other word (without a terminal it prints that area's values), `--json` prints your user settings document (`config inspect --json` is the effective view), and `--edit` edits user settings in `VISUAL`/`EDITOR` with validation and review before saving (it needs a terminal and exits 2 without one). |
| `pancode configure --id <connectionId> --runtime <runtimeId> [flags]` | Register a connection without prompts. Flags: `--url <host>`, `--model <wireModelId>`, `--api-key-env <VAR>`, `--api-key <literal>`, `--force`, `--model-router` (mark the connection as a model router: one URL, a backend per model), `--lifecycle <user-managed\|pancode-managed>`, `--context-window <N>`, `--max-tokens <N>`, `--reasoning <true\|false>`, `--context-tier <default\|long_context>` (copilot-sdk connections only, refused for any other runtime; `long_context` is the default and clears a `default` opt-out, while `default` opts out to the standard tier), `--verify` (send one short test request first and save only if the model answers). Guided `pancode configure` takes `--no-verify` to save without its test request. |
| `pancode configure --interop` | Review other coding agents detected on this machine and connect one as a delegation peer. Without a TTY it prints the proposals and writes nothing. |
| `pancode configure --list` | List user-facing runtime ids. |
| `pancode configure --list --all` | List every registered runtime, including aliases. |
| `pancode config [inspect] [--json]` | Print the effective customization graph across settings, context files, rules, skills, prompts, agents, extensions, safety, memory, hooks, and operator profile. |
| `pancode config get <path> [--scope effective\|user\|project] [--json]`, `pancode config set <path> <value> [--scope user\|project] [--json]`, `pancode config unset <path> [--scope user\|project] [--json]` | Read, save or remove one setting by its dotted path, such as `interface.exitSummary`. `get` prints the layered value and the layer it came from. `set` parses the value by the setting's type and writes user settings by default; `--scope project` writes `.pancode/settings.local.yaml` and needs trusted project settings. `connections` and `connections.*` are refused and point to `pancode configure`; `routes.*` validates like any other key (use `pancode routes` for scoped route editing). An unknown path or invalid value exits 2 and writes nothing; a path the named scope does not set exits 1. |
| `pancode config export [--name <name>] [--description <text>] [--out <file>] [--json]` | Export allowlisted portable user settings to YAML on stdout or `--out <file>` (never connections, credentials, paths, proxies, hosts, trust grants or acceptance records). |
| `pancode config import <file-or-preset> [--json]` | Validate a portable settings YAML file or a bundled template (`minimal`, `everyday`, `fleet`), print a unified diff against current user settings, and write user `settings.yaml` only after attended operator approval. Never silent (no `--yes` flag); auto-denies without an attended terminal in both `default` and `yolo`. |
| `pancode config trust safety\|hooks\|settings\|extensions\|plugins\|handbook [--json\|--hash <sha256>\|--revoke]` | Review, approve, or revoke one privilege-bearing project surface for this workspace. See [Project trust](#project-trust). |
| `pancode connections [--json] [--probe [--reasoning] [--tools [--tools-timeout <duration>]]] [--connection <id>]` | List connections and metadata; `--reasoning` and `--tools` explicitly generate qualification requests, and `--tools-timeout` bounds each tool probe. |
| `pancode connections use <id> [--model <id>]` | With `--model`, verify `<id>` against the connection's inventory and update its `defaultModel`; prints the `pancode routes set` and `pancode routes plan --apply` commands to assign roles. |
| `pancode connections convert <id> --runtime <runtimeId>` | Convert older local connection definitions to a runtime-specific connection. |
| `pancode connections remove <id>` | Remove a connection, with the key only it used. |
| `pancode connections rename <old> <new>` | Rename a connection id. |
| `pancode routes [--why <role>] [--json]`, `pancode routes set\|clear\|use\|plan ...` | Inspect, explain, edit and plan model-role routes across `user` (default), `local` (`.pancode/settings.local.yaml`) and `project` (`.pancode/settings.yaml`) scopes. `set <role> <target>... [--host <h>...] [--order listed\|measured] [--scope ...]` sets targets, hosts or measured ordering (agent roles only) and warns when a narrower scope shadows the write; `clear <role>` clears a key at that scope; `use <set>` activates a named set from `routeSets`; `plan [--apply]` prints or writes the computed default route table for configured connections. See [Routes](configuration-and-connections.md#routes). |
| `pancode models [search] [--connection <id>] [--json] [--offline]` | List models, with the thinking levels each route offers in a `thinking` column (`thinkingLevels` under `--json`). Live probing is the default; `--offline` skips it. In an attended TTY run without `--json`, `--offline`, or `--connection` (unless `PANCODE_INTERACTIVE=0`), also runs a passive loopback scan and lists candidate ids from unconfigured local servers under `Detected, not configured`. |
| `pancode paths [--json]` | Print the resolved config, data, state and cache roots, the installer root and whether this binary runs from it, the launcher, and where a new project `.pancode/` entry goes from this directory. |
| `pancode auth list` | Show known auth entries, including Copilot's own login (`copilot-sdk`). |
| `pancode auth status [connection-or-runtime]` | Inspect auth state. |
| `pancode auth login [connection-or-runtime] [--api-key <value>]` | Add credentials through the supported flow. |
| `pancode auth logout [connection-or-runtime]` | Remove stored credentials. |
| `pancode doctor [--fix [--yes]] [--json] [--verbose] [--deep [--tools-timeout <duration>]]` | Diagnose state. Plain `doctor` changes no file outside PanCode's home and creates nothing on a home that was never set up; like any run it may refresh PanCode's own caches. With `--fix`, create missing structure and templates, repair credential permissions, refresh install metadata, rewrite YAML 1.1 booleans in settings, and record fleet preflight results. Settings remain strict: for unknown settings keys, `--fix` shows them and, after confirmation, removes them or renames a suggested typo. `--deep` adds a live tool-call probe and reasoning probe per connection and a dry run of the validation contract. See [Doctor](doctor.md). |
| `pancode mcp list\|add\|remove\|login\|logout\|test\|trust\|untrust` | List configured servers with `list [--refresh] [--json]`; declare one with `add <id> [--scope user\|project] -- <command> [args...]` or `add <id> --url <url> [--header <Name>=<key>]...` and drop it with `remove <id>`; store or remove a remote server's header values with `login <id>` and `logout <id>`; test one with `test <id> [--call <tool> [--args <json>]]... [--json]`; approve a project or plugin server with `trust <id> [--action-class read\|execute\|destructive\|unknown] [--network] [--allow <host:port>]... [--json]`, then approve the tool surface it serves with `trust <id> --surface [--hash <sha256>]` (calls are refused until the surface is approved, and again whenever a tool's schema or annotations change); approve or revoke one skill a server serves with `trust <id> --skill <name> [--hash <manifest digest>]` and `untrust <id> --skill <name>`; or revoke a server with `untrust <id> [--json]`, which also drops that server's skill approvals. Exit 0 on success, 1 on operational failure, 2 on invalid usage. `list` exits 1 for config or trust diagnostics other than warnings. See [MCP configuration and trust](configuration-reference.md#mcp-configuration-and-trust). |
| `pancode programs list [--json]` | List the pinned external tool registry (`asciinema`) and whether each program resolves from `PATH`, PanCode's vendored data directory, or nowhere. After a pin moves, an older vendored copy reads ``vendored <versions> is superseded by the <pin> pin (update with `pancode programs install <id>`)`` instead of `not found`. A second table lists the components `programs install` provisions (`claude-sdk`, `copilot-sdk`, `browser`) with each pinned package version and the path it resolves to, or `not installed` with the install command. |
| `pancode programs status <id> [--json]` | Inspect one registered tool or component; its `resolves to` line uses the same wording as `programs list`. |
| `pancode programs install <id> [--force] [--json]` | Download the platform asset, verify every declared checksum, and atomically vendor it. The `ok:` result line also names the versions it pruned, followed by one `license` line per upstream license file; `--json` lists the pruned versions in `pruned`. |
| `pancode programs install claude-sdk [--json]` | Provision the separate pinned Claude Agent SDK component under PanCode's data root. This special component install accepts no `--force` or extra arguments. See [SDK installation](installation-and-lifecycle.md#lean-install-the-claude-agent-sdk). |
| `pancode programs install browser [--json]` | Provision the browser tool's pinned playwright-core and Chromium headless shell in one versioned directory under PanCode's data root, never in your Playwright cache. On Windows the installed Edge is used and no shell is downloaded. The `browser` tool offers the same install, with one confirmation, on first use. It accepts no `--force` or extra arguments. |
| `pancode programs remove <id>\|--all [--json]` | Remove PanCode-vendored copies without touching a program found on `PATH`. |
| `pancode systemone status\|use <route>[,<route>...]\|off\|check <connection> --live` | Show whether System One is on and why not, write `routes.decide` at user or project scope (`--scope user\|project`), turn it off, or verify which build answers. A routed `routes.decide` answers the `consult` tool and the judge screen, so on a hosted route web and MCP result text leaves the machine at judge time; steering triage reads `routes.triage`. Experimental. See [System One](system-one.md). |
| `pancode tasks [list\|add\|edit\|reorder\|hand\|block\|unblock\|done\|remove]` | Manage project operator tasks. `list` hides done and dropped tasks unless `--all` is given. `add` takes `--note <text>`, `--expect <path>` and `--verify <checkId>[:<duration>]`. `edit <uN>` changes only what it names: new title text or `--title`, `--note` or `--clear-note`, and `--expect` and `--verify`, which replace the whole acceptance, or `--clear-acceptance`; only open, handed, picked or blocked tasks can be edited. `reorder <uN>` takes one of `--before <uM>`, `--after <uM>`, `--top` or `--bottom`. `hand <uN> [--session <id>]` hands a task to a session, `block <uN> <reason>` marks it blocked and `unblock <uN>` clears that. Each prints one line per task by default and JSON with `--json`. |
| `pancode verifiers discover\|inspect\|author\|validate\|add\|edit\|rename\|remove\|baseline\|dry-run` | Discover, inspect, author, validate, add, edit, rename, remove, baseline, or dry-run project checks. `add` and `edit` take `--kind command` (default), `numeric-compare`, `perf-budget`, `reproduce` or `browser`. A `browser` check starts `--command` as a dev server in a hermetic browser session, loads `--url` once `--ready` (default the URL) answers, runs an optional `--steps` module, and fails on what `--assert` lists (`console`, `exceptions` and `requests` by default, and `axe`, which needs `@axe-core/playwright`). A missing browser component or axe package reads as unavailable, not failed. |
| `pancode reset --state\|--data\|--cache\|--auth\|--settings\|--all [--dry-run] [--yes] [--json]` | Reset the named PanCode state; with no level it exits 2. `--yes` (`-y`) skips the confirmation and is required without a terminal. Under `--state` or `--all`, an owned background app is stopped first and reported as `Removed Background service`. |
| `pancode uninstall [--dry-run] [--keep-binary] [--keep-package] [--keep-config] [--keep-data] [--inactive] [--yes] [--json]` | Remove PanCode state and close with what was removed and what was kept. The exact `PATH` block `install.sh --modify-path` added is removed with the launcher, and kept while other programs share its directory; other shell startup lines that mention PanCode, including in `$ZDOTDIR/.zshrc` and fish `config.fish`, are reported and never edited. An npm global package is removed unless `--keep-package` or `--keep-binary` is given. `--inactive` removes only installer roots this binary no longer runs from, and refuses while a process or a graphical service file still starts from one. |
| `pancode upgrade [--dry-run] [--channel=latest] [--post-install] [--rollback] [--restart] [--json]` | Update an identified npm global installation in its original prefix and run the post-install checks with that installation's new binary. An `install.sh` installation gets the new version's bundle, with the Node.js it runs on, in a new directory beside the old one and its launcher is switched. On a user-writable npm prefix, `upgrade` refuses to replace the package while other sessions or an update lease hold the install, lists them as `pid@host` and exits 75. Other managers and source checkouts receive update instructions. `--channel` also accepts a separate value (`--channel latest`). `--post-install` runs the local checks and initializes missing home structure, moves a background app another installation owns to this one, and names an installer root a move to another method left behind. A pinned installer install prints `Pinned version: <X>` and the installer command that follows the channel again, and is not upgraded. `--rollback` restores the previous working version of a native installation, disables background updates and moves a version pin to the restored version; with no previous version it fails up front, and `--dry-run` names both versions. An npm, pnpm or Bun install gets its manager's command for the version it ran before. It cannot combine with `--post-install` or `--restart`. `--restart` relaunches the installed PanCode in the project after success, where `/resume` picks up the last session; it requires a terminal and cannot combine with `--json` or `--post-install`. |
| `pancode analytics status\|preview\|on\|off` | Inspect your product analytics choice, preview the three receipts locally, opt in or clear the data and save an opt-out. Product analytics is off by default. PanCode has no collector and sends nothing. This choice does not affect local agent journals or `/report`. |
| `pancode agents [list] [--json] [--all]` | List discovered agent specs. |
| `pancode agents validate [--json]` | Check this repository's agent setup: project and user agent recipes, project and user skills, and the fleet bindings in `.pancode/settings.local.yaml`. Prints every problem as one `file: field: message` line and exits 1 when there is any. |
| `pancode fleet run\|status\|list\|view\|verify\|wait\|cancel\|admission\|hosts` | The fleet is the coordinator and its workers. `run <playbook> [task]` runs a playbook, with the optional quoted task filling its `{{task}}`, and takes `[--var k=v ...]`, `[--resume <runId>]`, `[--output-format text\|json\|stream-json]`, `[--cwd <dir>]`, `[--timeout <duration>]` (exit 124), `[--max-cost-usd <usd>]` (exit 4) and `[--detach]`. `--output-format json` prints one `fleet_end` result document, and `stream-json` prints `fleet_started`, `step_dispatched`, `step_settled` and `fleet_end` lines. `--detach` returns once the fleet root is recorded and prints one `fleet_accepted` line under `json`. `status` takes `[--json] [--all]` and defaults to this project; `list [--all-projects] [--limit N] [--json]` lists this project's fleet roots, newest first, with each one's state (`sealed`, `seal-failed`, `ended`, `running`, `orphaned`) and sealed outcome; `view <runId\|fleetRootId>` reads one run or lists a fleet run's steps; `verify <runId\|fleetRootId>` re-verifies a run's sealed scope or a fleet root's seal; `wait <fleetRootId> [--timeout <duration>] [--json]` waits for a fleet root to seal, prints its result and exits with the root's exit code, 1 when its owner died unsealed, or 75 when `--timeout` expires; `admission [status\|drain\|open] [--json]` shows the dispatch admission gate, denies new execution starts for up to one hour while preserving running work (`drain`), or reopens it (`open`); `hosts` manages SSH worker hosts. |
| `pancode playbook list\|new\|validate\|graph\|commands init` | List the builtin, plugin, user and project playbooks the fleet runs, copy a built-in one with `new <name> --from <build-review\|build-test\|sdlc\|seat-stretch>`, validate or graph one without side effects (`validate <name> [--json]`, `graph <name> [--json]`), or draft a command registry from the project's declared entries with `commands init [--json]`. A playbook is a Markdown file in a `playbooks/` directory. See [Fleet dispatch](fleet-dispatch.md#playbook-authoring). |
| `pancode fleet events <fleetRootId> [--follow] [--json] [--all]` | Print a fleet root's hash-chained event journal (`fleet_started`, `step_dispatched`, `step_settled`, `fleet_sealed`). `--follow` reads until the seal, `--json` writes the stored lines verbatim, `--all` reads another project's root, and the root id may be a unique prefix. Exit 0 for a sealed intact journal, 1 for an integrity break or read error, 2 for usage, 3 for an intact journal that is not sealed yet, and 4 when a followed fleet can no longer seal its journal. |
| `pancode fleet verify <runId> [--json] [--exit-code]` | Re-verify one run's sealed telemetry scope now, instead of reading the trust status a snapshot captured earlier, and print its trust state as a text verdict or, with `--json`, as the snapshot. The snapshot's `reason` names what failed (`manifest-mismatch`, `segment-mismatch`, `object-mismatch`, `chain-mismatch`, `seal-mismatch`, `unsealed` or `run-unreadable`). `--exit-code` exits 0 verified, 1 failed or unavailable, and 75 pending. Given a fleet root id it checks the root instead: its event journal's chain, that the root record on disk is the one `fleet_sealed` names, the root's telemetry seal and each agent step run, and prints the root's outcome and one line per step (`kind: "fleet-root"` with `steps` under `--json`). An unknown run id exits 1. |
| `pancode fleet cancel <runId\|fleetRootId> [--json] [--reason <text>]` | Ask the process that owns the run to abort it and wait up to 15 seconds for the run to seal `canceled`; exit 75 while the request is still pending. When the owning process is gone, terminate the orphaned worker's process group and settle the ledger row directly. Given a fleet root, no further step starts and its running steps are canceled; a root that already sealed exits 0 with its recorded outcome. |
| `pancode fleet land [<run>] [--squash] [--message <text>] [--keep] [--discard] [--yes] [--plan <id>] [--json]` | List task branches finished runs kept, preview landing one (commits, changes, destination, conflicts), and with `--yes` land it on the branch it was dispatched from through a fast-forward that never overwrites a local change, then remove its branch, worktree and claim unless `--keep`. `--discard` previews dropping the run unlanded and `--discard --yes` deletes its branch, worktree and claim. See [Fleet dispatch](fleet-dispatch.md#landing-a-kept-branch-later). |
| `pancode fleet transfer <from> <to> [--json]` | Copy a file or directory between this machine and a fleet host, or directly from one host to another, with `rsync` over SSH. Each side is `<host>:<path>`; a bare path is this machine. Host to host, `rsync` runs on the source host, and the copy is refused when that host cannot reach the destination over SSH. Exits 1 when refused or failed. See [Fleet dispatch](fleet-dispatch.md#copy-files-between-hosts). |
| `pancode fleet hosts setup\|add\|discover\|install\|list\|remove\|test\|programs install` | Manage SSH worker hosts. `setup <id> [--host <host> and add flags] [--yes]` or `setup --all [--yes]` adds the host when `--host` is given, installs this exact build when the host lacks it (preview without `--yes`) and records the preflight; `add <id> --host <SSH alias or address> [--user <name>] [--port <number>] [--identity-file <path>] [--entry <worker command>] [--version-command <command>] [--labels <a,b>] [--max-workers <number>] [--test] [--record]`; `discover [--json]` lists your own Tailscale computers and SSH config aliases and marks registered ones; `install <id> [--yes]` previews a user-level install of this exact client and `--yes` executes it; `list [--json]` shows recorded readiness; `remove <id>` removes a host without deleting remote files; `test <id> [--record] [--json]` probes without remote writes and `--record` updates local eligibility; `programs install <id> <program> [--yes]` previews a user-level install of `asciinema`, `copilot-sdk` or `claude-sdk` pinned by the host's PanCode, and `--yes` executes it. A host needs a passing recorded check before dispatch. See [Fleet dispatch](fleet-dispatch.md). |
| `pancode fleet capacity [--workers <n>] [--disk <size>] [--memory <size>] [--cpus <n>] [--gpus <n>] [--vram <size>] [--path <dir>] [--host <id>] [--route <connection/model>] [--json]` | Say whether a workload would fit, from what PanCode already recorded. Each requirement answers `fits`, `blocked` or `unknown` with a reason; missing or old data is `unknown`. It starts nothing and writes nothing: no SSH, quota poll or model call. Dispatch decides again when work starts. |
| `pancode fleet decisions --json [--all]` | Read bounded gate decision summaries for this project. `--all` reads machine-wide state. |
| `pancode fleet view <runId\|fleetRootId> [--follow] [--json] [--all]` | Read one run's ledger entry, display feed and sealed run record. A fleet root prints its durable step index. IDs from other projects require `--all`. Without `--follow`, the width-bounded snapshot is plain text with no ANSI control bytes. Once the run's seal verifies, the snapshot adds the requested model next to the provider-reported model per call (`not observed` when uncaptured), the cost with its pricing provenance, and the label the route settled with. An unsealed run says its settled facts are not yet vouched for. `--json` prints the snapshot with the sealed run record and takes a run id only. `--follow` tails only on an interactive terminal and for one run id; otherwise it prints the snapshot (a fleet root prints its index) and says so on stderr. Exit 2 for an unknown or ambiguous id and for invalid flags. A code step id (`code-...`) that a fleet root lists shows the step's settled record and its captured command output. `<ledgerId> --collective [<collectiveId>] [--follow \| --json]` reads an agent ledger (a session id or fleet root id) from disk and shows its collectives: task graph, seats, attempts, board, verdicts, directives and grants. `--config-dir`, `--data-dir`, `--state-dir` and `--cache-dir <path>` pin PanCode's directories for this process, as `PANCODE_CONFIG_DIR`, `PANCODE_DATA_DIR`, `PANCODE_STATE_DIR` and `PANCODE_CACHE_DIR` do, so a pane PanCode opens reads the same home as the session that opened it. `fleet view --help` prints this subcommand's own usage. See [Fleet dispatch](fleet-dispatch.md). |
| `pancode evidence inspect <runId> [--json] [--exit-code]\|list` | List the run scopes on this host with their assessment state, or inspect one run's assessment, trust status, findings and gate verdicts by run id. `inspect` exits 1 when the seal was checked and rejected or the run has not settled; under `--json` it exits 0 for both unless `--exit-code` is given. Every run is assessed when it settles, so there is nothing to build; `evidence build` is refused as an unknown evidence command. A run's sealed scope directory is its evidence. A fleet root is a playbook run, not one run: `list` counts roots apart with their sealed outcome and seal state, and `inspect <fleetRootId>` prints the root's seal, outcome and step runs (exit 1 until it seals and verifies; `fleetRoot` under `--json`). See [Evidence](../architecture/telemetry.md#evidence). |
| `pancode memory list\|propose\|promote\|approve\|reject\|forget\|undo\|log\|consolidate\|scratchpad list\|export\|clear` | Manage scoped, evidence-linked memory records and scratchpad entries. `propose --from-evidence <evidenceId>`, `propose --from-claim <claim-id-prefix>` (an unapproved `repo` record resting on one claim), `promote --from-handoff <path> --scope <scope>` (with `--entry <id>` to pick entries), `approve <memoryId>`, `reject <memoryId>`, `forget <id...> [--purge] [--after <duration>] [--into "<text>"] [--reason <text>]` (drop, schedule expiry, or distill; ordinary drops are undoable for 30 days while `--purge` is immediate and irreversible), `undo <decisionId>`, `log [--json]`, `consolidate [--distill] [--json]`, which tidies this checkout's records by rule with no model call and never changes an operator decision, and `scratchpad list [--json]`, `scratchpad export`, and `scratchpad clear [--id <id> \| --key <key> \| --yes] [--json]`. `list --json` prints `{ records }` with each record's review fields, for the GUI's review list, and `list --approved-by operator\|guardian` keeps the approved records one approver let into the prompt. Scopes are `repo` (`--repository <canonical-absolute-path>`), `global` (`--acknowledge-global`), `runtime` (`--runtime <source-runtime-id>`) and `agent` (`--agent <source-agent-id>`). Promotion always needs an explicit scope and creates unapproved records for review. |
| `pancode claims [list] [--check <id>] [--json]`, `pancode claims show <id-prefix> [--json]`, `pancode claims export [--check <id>] [--out <file>]`, `pancode claims import <file> [--json]`, `pancode claims compact [--prune-superseded-before <iso-date>] [--dry-run] [--json]` | List the project's claims, oldest first, with its disputes and imported claims in their own sections, or show one claim or hypothesis with its full conditions. `--check` takes a check id or one `<id>/<run>` of a sweep. Each judged `reproduce` or `numeric-compare` check, from a main-thread `verify` call or a worker run's host verification, appends one claim: whether the judged results agreed within the declared tolerance, with the commit, command, inputs, seed, platform and per-metric verdicts it ran under. A check that was refused or could not run records nothing. Only the main session writes claims: a dispatched worker's own `verify` call records none, and a worker run's checks reach the log only through host verification, which runs when the run declares a gate. `pancode run --agent` declares none, so it records no claim. A checkout whose `.git` pointer names a worktree its repository does not record records nothing. A claim never states that a result is scientifically right. The log is append-only, lives in the state directory and is keyed by the repository root, the same key memory uses; a linked worktree shares its main checkout's log. Each new claim is compared with earlier claims of the same check by recorded conditions only. The opposite verdict with the same pinned conditions (commit, command, reference digest, inputs and tolerance, plus seed, environment and platform for `reproduce`) adds a `contradicts` edge to the latest earlier claim there. When a failure overturns a pass, every earlier pass under those conditions reads `retired` and the failure reads `contested`; any other contradiction leaves both `contested`. A claim whose pinned conditions changed, such as a new commit or new input digests, adds `supersedes` edges to earlier claims from the same worktree, and those read `superseded`. A claim recorded at a commit other than HEAD is listed as stale. A `numeric-compare` check's working tree is not pinned, so an agreement on a clean tree that turns into disagreement with uncommitted changes at the same commit is a contradiction; each edge and regression names what matched and how the working trees differed. A claim with no recorded commit is never contradicted. When a disagreement overturns an agreement, each memory record citing that agreeing claim gets a regression and leaves the prompt until approved again, and the claim lists the records changed or says none were. An agent-ledger review that did not pass is kept as a dispute: both sides as written, inferred, with no merged verdict. `export` prints, or writes mode 0600 with `--out`, a bundle of this project's unflagged claims; `import` adds another project's claims as `inferred`, labelled with their origin, and they never contradict, supersede or ground a claim here or back a memory record. `compact` rewrites the log without spent check-starts and repeated lines, quarantines damaged lines, and with `--prune-superseded-before` drops old superseded claims nothing cites; `--dry-run` only counts. A main session whose task names a check with an open contradiction or superseded claims, or whose `verify`, `read`, `edit` or `write` call touches it, gets those claims once as a reminder in the message tail, and a dispute whose path it touches the same way; see `observer.claims-delivery` in [Middleware and components](../architecture/middleware-and-components.md) and [Claims ledger](../architecture/evidence-and-memory.md#claims-ledger). |
| `pancode arena run\|show\|vote\|list\|standings ...` | Run one prompt on 2 to 4 contenders side by side and vote on the result blind. It comes from the bundled `extension:arena` pack (`pancode hub install extension:arena`); `pancode arena --help` lists every flag and the [arena pack](../../hub/packs/extensions/arena/README.md) is its guide. Without the pack, `pancode arena` names the install command and exits 2. |
| `pancode campaign run --fixture <dir> --roster <roster.yaml> --answers <answers.yaml> --prompt <text> --out <dir> ...` | Run one seeded project across a roster of models, one headless run per entry, and report per entry how the run ended, the extension gates it reached, refusals, loop-guard blocks, tokens and wall time. It comes from the bundled `extension:campaign` pack (`pancode hub install extension:campaign`); `pancode campaign --help` lists every flag and the [campaign pack](../../hub/packs/extensions/campaign/README.md) is its guide. Without the pack, `pancode campaign` names the install command and exits 2. |
| `pancode research start --check <id> --metric <key> --direction min\|max --max-iterations <N> [--min-improvement <frac>] [--trials <N>] [--scope <glob>]... [--gate <id>]... [--goal <text>] [--max-wall-minutes <M>] [--max-cost-usd <X>] [--allow-unpriced] [--allow-noisy] [--connection <id>] [--model <id>] [--autonomy default\|yolo] [--keep] [--json]` | Hill climb one numeric key of a verifier check's JSON payload within a budget. An A/A check first measures the base against itself and refuses a noisy campaign unless `--allow-noisy`. Each iteration runs `pancode run` at `--autonomy` (`default`, or contained `yolo`, whose refused calls the journal keeps as open decisions; unconfined yolo is refused) with dispatch off in a fresh worktree at the current best commit, then archives a no-op, a repeated tree, a change to a protected path (the verifier catalog, every file the checks name, the executable included, every symlink resolving a named path passes through, chained links included, and the targets those links reach; a deletion, rename or replacement of a protected path or of a directory or link on the way to it, or a changed symlink that reaches one, also counts) or a change outside `--scope` (its globs match dot segments such as `.github/`) without measuring. Otherwise it measures interleaved base and candidate pairs and keeps the change only when the median moves by at least `--min-improvement` (default 0.05), a seeded 2,000-resample bootstrap 95% interval excludes zero, and every `--gate` check passes (`--check` and `--gate` take `<sweep>/<run>` for one run of a sweep check, and a bare sweep `--gate` gates on every run, each of which must be committed); a judged objective (`numeric-compare`) is also a gate, so its reference comparison must pass. `--max-wall-minutes` is one campaign-wide deadline: it cuts off the agent run, the measurements and the gates in flight, and nothing graded after it is ratcheted. A kept change moves the branch `pancode/research/<id>` by compare-and-swap; the checked-out branch is never touched. Spend is summed from each run's cost and never counts an unknown cost as zero: with `--max-cost-usd` and without `--allow-unpriced`, an unpriced run stops the campaign as `budget-unenforceable`. Ctrl-C, SIGTERM and SIGHUP stop cleanly (exit 130, 143, 129). Judged gates record claims and each measured iteration records its hypothesis, see `pancode claims`; the ledger marks every research hypothesis, from any campaign, tested (other project hypotheses bound to a gate keep the gate's claim as evidence), and the journal records whether the grade supported it (improved), refuted it (regressed) or left it inconclusive. |
| `pancode research resume <id> [--json]` | Continue a stopped campaign, or one whose process died, from its journal with the same spec and budget: the iterations, spend and wall time already used carry over, the A/A check is not repeated, and an unfinished iteration is archived as `interrupted`. Refused (exit 1) while another process runs the campaign, after a noisy A/A check, when the budget is spent, or when something else moved `pancode/research/<id>`. Exit codes as `research start`. See [Research and Arena](research-and-arena.md#resume-a-stopped-campaign). |
| `pancode research status [<id>] [--json]`, `pancode research report <id> [--json]`, `pancode research list [--json]` | Read campaigns under `.pancode/data/research/`. `status` prints the objective, the branch and best commit, the budget and spend, the A/A grade and one line per iteration (the latest campaign when no id is named). `report` also regrades the A/A check and every measured iteration from the raw samples with the recorded seeds and exits 1 when any grade disagrees with the journal. See [Research and Arena](research-and-arena.md#research-a-verified-hill-climb). The GUI's [Research page](gui.md#research-page) runs these and `research start`. |
| `pancode interop inspect [--json]` | Show the host inventory of detected coding agents and how far each one is wired. Changes no host or project files and starts no agent session. |
| `pancode interop adopt <host> [--kind skill\|agent\|prompt\|plugin\|mcp\|hook\|instructions] [--project\|--user] [--yes] [--dry-run]` | Review and adopt safe resources from a detected host. Wiring a host as a delegation peer is `pancode configure --interop`. |
| `pancode fleet code-steps <rootId> [--json]` | List the deterministic code steps one fleet root ran (step, command, exit code, duration, start time, output digest), read from the `code_step.settled` records in the root's run journal. `--json` lists every command each step executed with its argv, cwd, exit code and duration; the argv comes from the step's `<stepId>.commands.json` beside its log, since the journal stays content-free. |
| `pancode telemetry inspect\|calls\|cost\|cache\|timeline\|why-stopped\|explain` | Read the telemetry read model. `inspect <session>` or `inspect --run <run-id>`; `calls <session>` filters by `--run`, `--role`, `--disposition`, `--turn`, `--from`, `--to` and `--limit`; `cost <session>` or `cost --run <run-id>` groups `--by role\|model\|turn`, and `cost [--repo <path>] --days <n>` folds the window `usage report` reads; each cost report ends with its economy (extra user cost, API equivalent, seat credits, energy and period cash, in total and per funding pool, with the reference price rows used), and a window report (`--days`) also lists each declared fee once per period, which one session, one run or an `--imported` scope never carries; `cache`, `timeline [--from <iso> --to <iso>]` and `why-stopped` take a session; `explain <ref>` explains one value. `<session>` is a session id or directory, given as an argument or as `--session <session>` (the form `telemetry tokens` takes); passing both is a usage error (exit 2), and `explain` does not take `--session`. `inspect` prints the scope's seal verdict on its `seal` line (`verified`, `unsealed` or `failed` with the first mismatch). Given a fleet root (`--run fleet-<hex>`), `cost` rolls up the root's scope and every step run it settled, and `inspect` adds a `fleet` line with that roll-up (`fleetRoot` in `--json`). Each takes `--json` for the read-model DTO the TUI, ACP and GUI serve, and `--imported <install-id>` to read scopes `telemetry import` placed instead of your own. See [Read model](../architecture/telemetry.md#read-model). |
| `pancode telemetry quota [--provider <id>] [--json]`, `pancode telemetry health [--json]`, `pancode telemetry runs <session> [--json]` | Print the telemetry snapshots ACP's telemetry methods return, read from the state directory. `quota` reads only the readings this host journaled and polls no provider, `health` reports this process's read model, and `runs` lists the worker runs a session referenced. |
| `pancode telemetry surfaces [--session <id>] [--json]` | List every side surface (memory, compaction, the safety judge, triage, prewarm and the rest) with its calls by disposition, output tokens and service time, then every middleware rule and host surface that fired with how its firings settled. A surface whose calls never reached a model prints `unexercised`. With `--session` it folds that session's journals; without, every session and run journal in the state directory. It reads structure only, never content. |
| `pancode telemetry tokens --session <id> [--by-source] [--json]` | List each turn of a session with its input tokens, cached and fresh, and its output tokens, read from the session ledger and journal; the id may also be the first positional argument. `--by-source` splits each turn's input, and the session's, across system prompt, skills, tool schemas, template body, extension effects (reminders and tool-result annotations), tool results per tool, and history. Providers report one input total per call, so totals are measured while the split is estimated: each call's total is apportioned over its request's segments by estimated size, and its cache read is assigned to the leading segments in request order. The header says so. Calls a side agent made (compaction, memory and the like) are charged to the turn they ran in and sit inside its totals; `--by-source` gives each role one unsplit row. The calls count is every invoked call and names the unmeasured ones, whose tokens no sum includes, and the side-agent calls by role; a turn with no measured call prints its tokens as unknown. A measured call that sent no cache-read count has no cached/fresh split: its tokens count in the input total only, and the calls count names it as without split. Fresh is uncached input plus cache write; on copilot-sdk calls fresh is cache write, and the output says so. Each `--by-source` turn heading also names its cold-cache reasons. `--json` prints the report verbatim. Exits 1 when the session is unknown, 2 on a usage error. |
| `pancode telemetry consent [--project <dir>] [--revoke\|--list]` | Record, revoke or list research content consent for a project (default: the current directory). Capture also needs `telemetry.mode: research` and `telemetry.research.content: true`. Consent lives in the state directory, never in the project. |
| `pancode telemetry prune [--apply] [--days N] [--max-gib N] [--research-days N] [--research-max-gib N]` | List, oldest first, the telemetry retention would remove: journals and objects past 90 days or over 1 GiB, and research content past 30 days or over 4 GiB. Live or locked scopes and anything a kept scope references stay. Nothing is deleted without `--apply`, which prints every file it removed. See [Retention](../architecture/telemetry.md#retention). |
| `pancode telemetry verify <session\|scope-dir\|archive> [--imported <install-id>] [--json]`, `pancode telemetry verify --run <run-id> [--imported <install-id>] [--json]` | Verify a sealed session, run or process scope with nothing but its own files: segment and object sizes and sha256, the journal hash chain, and the seal record. Prints `verified`, `unsealed` or `failed` with the first mismatch. Given a share archive, verifies its manifest and every bundle in it. Exit 0 verified, 1 failed, unsealed, or a missing or unreadable scope, 2 on a usage error. See [Verify](../architecture/telemetry.md#verify). |
| `pancode telemetry doctor [--json]` | Show the effective capture mode for the current directory against what settings request, the consent that covers it, the newest session journal's health (records, skipped and damaged lines, gaps, duplicates), and the seal state of every scope. Exit 1 when a seal fails, the consent store is unreadable or the newest journal has damaged lines; 2 on a usage error. |
| `pancode telemetry insights [--project [<dir>]] [--json]` | Classify each recorded session into a research task category or non-research software work, give it an autonomy level from 1 to 5, and print per project the category mix, the autonomy distribution and the share of sessions with a verified outcome. A heuristic over content-free telemetry; it reads no message content and nothing leaves the machine. `--project` limits it to the current directory's project, or `<dir>`. See [Research insights](#research-insights). |
| `pancode telemetry share [--session <id>]... [--run <id>]... [--process <id>]... [--repo <path>] [--since <iso>] [--until <iso>] [--live] [--profile content-free\|report\|structural\|research] [--out <file>] [--dry-run]` | Pack sealed scopes into one tar.gz for the maintainer; nothing is uploaded. Report sharing is turned off in this build, so `--send` prints `Report sharing is turned off in this build.` and exits 2 ([Share with the maintainers](troubleshooting.md#share-with-the-maintainers)). A session brings the runs it references and a fleet root (`--run fleet-<hex>`) the step runs it settled; a live scope or one that fails verification is skipped and named, unless `--live` shares a named live scope as a snapshot of what is on disk without sealing it. `--process` reaches a process scope (quota readings, health, host state, exit). The `report` profile is `structural` with connection ids anonymized too, for an archive linked from a public issue. Every profile redacts secrets again, each scope is resealed with `share.sealed`, and the manifest names the profile, this installation's random install id and the PanCode version. The default profile is `content-free`. It previews counts before writing; `--dry-run` stops there. `--out` defaults to a timestamped file in the current directory and is never overwritten. In a terminal with no scope flags it asks; outside one it needs a scope flag. Exit 0 written or previewed, 1 nothing to share or a failure, 2 on usage. See [Share and import](../architecture/telemetry.md#share-and-import). |
| `pancode telemetry import <archive>` | Verify every bundle in a share archive as `telemetry verify` does, then place its scopes under `telemetry/imported/<install-id>/` in the state directory, keeping any scope already there. Imported scopes never enter your own totals. Exit 0 placed or already present, 1 on a failed verify or a differing scope, 2 on usage. |
| `pancode extensions init\|discover\|validate\|test\|run\|services` | Author, check, and operate extensions (`init <id> [--template status\|hook\|panel\|tool\|workspace]`, `discover <path> [--json]`, `validate <path> [--json]`, `test <path>`, `run <id> <command> -- [arguments]`). A model shell call that runs `extensions test` or `extensions validate` hits `hub-confirm` (operator-only in `default` and both `yolo` confinements), because both run package code. `services <id> [--model <connection>/<model> [--session-tokens <n>] \| --clear] [--user\|--project] [--json]` shows or sets the model an extension's completions go to; a call made after that connection's endpoint changes is refused until the model is assigned again, and `--session-tokens` lowers the extension's declared per-session budget. Manage installed extensions through `pancode hub`. See [Extensions](harness-extensions.md) and [Extension API (unstable)](sdk.md). |
| `pancode hub search\|list\|inspect\|components\|inventory\|install\|update\|enable\|disable\|remove\|validate\|package\|register\|import\|drift\|refresh\|status\|remote confirm\|sync\|push` | Browse and manage hub packages of kind `skill`, `plugin` or `extension` at user/project scope (`--user`, `--project`; `install` and `register` default to user scope). `search [query]` browses the catalog (`--kind skill\|plugin\|extension`, `--domain <domain>`, `--lineage <lineage>`, `--provides skill\|agent\|prompt\|playbook\|mcp`, `--user\|--project`, `--from <index.yaml>`); scoped and `--from` searches skip auto-refresh. `list` lists installed copies across all three kinds (`--kind`, `--user\|--project`, `--all`, `--from <index.yaml>`), including copies whose catalog row disappeared. `inspect` shows one ref or path with its contents, partner and review facts (`--user\|--project`, `--from <index.yaml>`). `components [query]` takes `--kind skill\|agent\|prompt\|playbook`, `--source core\|package\|user\|project\|compat` and `--all`. `inventory [--all] [--json]` lists runtime skills (`--json` emits the bounded, body-free contract). `install`, `import`, `update`, `enable`, `disable`, `remove` and `package` accept `--dry-run` to print the plan without installing or changing a package; `install` takes `--force`; `update` takes `--force` and `--all`. `install` first installs missing manifest requirements in the same scope, and prints the capability envelope before writing an extension. `import <path\|github-tree-url>` takes `--format claude\|codex` and `--yes`. `package <skill-dir>` writes a `plugin.json` beside a bare skill. `drift` checks expected and observed digests and sources and fails on local edits. A committed install, update, enable, disable or remove ends with `A running session picks this up after /reload hub.` (or `/reload.` for extensions). `sync`, `push` and `remote confirm <url> [--json]` manage a Git remote for a private catalog when `integrations.hub.sync` is on. `refresh` verifies and caches the signed index named by `integrations.hub.index` and `status` shows the kept index, sequences, expiry and revocations. Project copies load only after `pancode config trust plugins` or `extensions` approves the project's state; an operator project `install` into new or already trusted state can approve the identities it writes, and `import` never does. Run by the model through a shell, `install`, `import`, `update`, `remove`, `enable`, `disable`, `register`, `package`, `sync`, `push` and `remote` hit operator-only `hub-confirm` in `default` and both `yolo` confinements, and `--dry-run` never asks. See [The hub](panhub.md). |
| `pancode gui [--path </app/path>] [--open\|--no-open] [--foreground\|--reuse-background] [--port <0-65535>] [--listen <ip>] [--tailnet]` | Start PanCode on the desktop, an opt-in alpha served from your machine and opened in your browser; PanCode in the terminal stays the primary interface and nothing starts the desktop app unless you run it. Also `gui background install [--handover] [--open] [--port <1-65535>] [--listen <ip>] [--tailnet]`, `gui background status\|start\|open\|restart [--if-idle]\|stop\|uninstall` and `gui launcher install\|status\|uninstall`. See [Desktop app](#desktop-app) and the [GUI guide](gui.md). |
| `pancode session list [--json] [--stale]` | List the open sessions that keep a heartbeat under the state directory, on this host or any host that shares it: id, host, pid, surface, start time, heartbeat age, state (`live`, `stale <age>`, `terminating`), `attachAvailable` (whether `live/<id>.attach.sock` exists) and working directory. `--stale` shows only sessions whose heartbeat is older than 3 minutes; `--json` adds `ageMs`, `skewMs` and the clock offset against the state directory. |
| `pancode session history\|show\|export\|prompts\|artifacts\|rename\|fork\|remove\|compact` | Manage persisted sessions from the shell. `<session>` is an id, a unique id prefix or a session name in this directory, and `--all-projects` widens the read verbs only. `history [--all-projects] [--limit N] [--json]` lists them; `show <session> [--transcript] [--json]` prints one (with `--transcript` rendering structured diffs for recorded file mutations); `export <session> [--format md\|html\|jsonl] [--out <path>]` writes a transcript (rendering structured diffs in Markdown and HTML exports); `prompts [<session>] [--out <path>] [--all-projects]` writes only your prompts as Markdown, every session of this directory oldest first when no session is named, numbered P1, P2 and on across sessions, each with its local time, the model that answered and the files that turn changed; `artifacts <session> [read <id>]` lists or reads its artifacts; `rename <session> <name>` names it; `fork <session> [--at <turnId>] [--name <name>]` branches a new session; `remove <session> [--yes]` asks first and never removes a session open elsewhere or one with forks; `compact <session> [--instructions <text>] [--json]` summarizes older history and refuses a session open elsewhere with `session_live`. Each verb takes `--json`. |
| `pancode session attach <id> [--role observer\|approver\|pair] [--label <name>] [--json]` | Attach this terminal to a session running in an interactive terminal on this host, after its operator ran `/attach`; from another machine run it through `ssh <host>`. You hold the lower of `--role` (default `observer`) and what the host admits. Terminal mode speaks attach protocol v2: `:brief` reads a model-free status brief (all roles); approvers and pairs can `:approve [id]`, `:deny [id]`, `:reply [id] <answer>` (for forwarded `ask_user` rounds), `:ask <question>`, and receive `page` notices (`page_operator`); pairs also send plain text messages or `:interrupt`. `:quit` leaves. `--json` speaks attach protocol v2 as NDJSON, including `brief`, `question.open`/`question.closed`/`reply`, `page`/`page.ack`, and `talk`/`talk.cancel`/`talk.delta`/`talk.done` (routed to the `routes.comms` manager beside the main loop, with barge-in and pair `steer` handover). |
| `pancode session reattach <id>` | Return to the full persistent terminal started with `pancode --persist` (Linux with `herdr`). |
| `pancode session terminate <id> [--force] [--reason <text>] [--json]` | Ask an open session to end. Without `--force` the request is a file the owner reads on its next beat (every 15 seconds), and a same-host owner also gets SIGTERM; no signal crosses hosts. `--force` releases a session whose owner cannot answer: a pid provably gone on this host, or a foreign heartbeat stale for over 3 minutes with trustworthy clocks. It frees that owner's capacity, state, fleet and checkout leases, fences the old owner so a woken process writes nothing, and names `pancode run --resume <id>` to resume it. A live same-host pid refuses `--force` with exit 2. |
| `pancode report [bug\|feature\|question] [--title <t>] [--body-file <f> \| -] [--session <id> \| --last] [--bundle none\|mechanics --consent debug\|dataset ...] [--dry-run] [--yes] [--json] [--on-duplicate comment\|new\|stop] [--reply-check]`, `pancode report status\|show\|send\|forget\|sweep\|selftest\|security` | Preview, then send a bug report, feature request or question to PanCode's maintainers on GitHub. Nothing is sent before you choose send in a terminal or pass `--yes`. When the search finds an open report of the same problem, or a fixed one this would regress, a terminal asks; with `--yes`, `--on-duplicate` decides and defaults to `stop`. `--yes` never sends a draft the review would refuse or an agent's draft, and a diagnostic bundle stays on this machine: report sharing is turned off in this build, so `--share` prints `Report sharing is turned off in this build.` and exits 2. `report status` and `report show` read local state; `report status --refresh` asks GitHub where each open report stands, and `report sweep [--json]` deletes every expired bundle. See [Report a problem to the maintainers](troubleshooting.md#report-a-problem-to-the-maintainers). |
| `pancode usage [report] [--repo <path>] [--days <n>] [--json]` | Bare `pancode usage` prints the same report as `usage report`. Read-only report over the window from the telemetry read model: tool decisions, approvals, settled runs, tokens and spend with its economy (extra user cost beside the API equivalent, seat credits, energy and each declared fee once per period), for one repository or all of them. A repository's report counts the sessions and runs of its task worktrees under `.pancode/worktrees/` (fleet and arena), so per-repository totals add up to the all-repository one. The window defaults to 30 days; `--json` emits the read model's report DTO. |
| `pancode archive export --out <path> [--project\|--user\|--both] [--context] [--prompts] [--skills] [--agents] [--playbooks] [--settings] [--extensions] [--all] [--dry-run] [--json]` | Export project context, prompts, skills, agents, playbooks, settings fragments, and extension packages. `--dry-run` lists what the archive would hold and writes nothing. |
| `pancode archive import <path> [--dry-run] [--force] [--project\|--user] [--json]` | Import an archive with conflict reporting. |
| `pancode archive inspect <path> [--json]` | Inspect an archive without importing it. Each archive command refuses, with exit 2, a flag it does not use. |
| `pancode context` | Show project context status, preload class, codemap freshness, the codemap digest when present, and handbook freshness: `never verified`, or the commit `context init --verify` last checked, how many commits HEAD has moved since, and how many rules it flagged stale or contradicted. It reads that record from the repository root, whatever directory it runs in. |
| `pancode context init [--preview] [--heuristic] [--json] [--adopt] [--global\|--include-global] [--propose\|--apply\|--rewrite] [--depth quick\|standard\|deep] [--connection <id> [--model <id>] [--thinking <level>]]` | Explore the repo and bootstrap or update project context: `PANCODE.md`, `.pancode/codemap.json`, and `.pancode/state.json`. `--depth` bounds the model's exploration: `quick` allows 8 tool calls and 2 minutes, `standard` (the default) 16 and 4, `deep` 32 and 8. The time limit doubles at `medium` and `high` thinking and triples at `xhigh` and `max`, and its last quarter is reserved for the model to submit its draft. Any other value exits 2. When sibling handbooks were read, the summary counts their rules by verdict, lists each dropped, contradicted or merged rule with its source file, line and reason (20 lines, then how many more the ledger holds), and names the handbooks it read, which PanCode never modifies; `--json` and a proposal's sidecar carry the same report as `absorb`. A proposal's summary names the command that writes it. |
| `pancode context init --verify [--apply] [--json]` | Re-check every rule of the effective handbook against the current tree without a model call, from the repository root whatever directory it runs in. Citations must resolve in the tree itself (a codemap entry for a deleted file does not count, a codemap symbol counts only while its file still names it, and no instruction file such as `AGENTS.md` or `CLAUDE.md` is evidence); a citation that a negated add, create, install, import or similar verb takes as its object, as in "Never add `lodash`", is not checked, but one after without, before, from or when is ("Never import from `legacy-utils`"), and a rule whose only citations are forbidden ones is unverifiable; tree-fact claims must match the tree, and checker ids must exist. Each rule is listed as verified, stale, contradicted or unverifiable with its file and line; a rule over 600 characters, or an introduction with no list under it, is unverifiable. The verdicts and commit are recorded in `.pancode/state/handbook-ledger.json`, and a later `context init` keeps that record, except that writing the handbook drops the verdicts for that file, as `--accept` does. Exits 1 when any rule is stale or contradicted. `--apply` writes a proposal for each handbook file without the flagged rules (an introduction goes with its list, and a removal never reaches into a fence or table), rewrites a rule whose only fault is a renumbered checker id, prints the diff and the `--accept` command; the handbook itself is not changed. |
| `pancode context init --accept [<proposal path or id>] [--json]` | Write a reviewed `.pancode/proposals/` draft (the newest when no path or id is given) byte for byte to the handbook it was drafted for: `PANCODE.md` for a `context init` draft, the verified file for a `--verify --apply` draft. Refuses, exit 1, when that handbook changed since the draft was written (its hash no longer equals the sidecar's `sourceHash`) or the draft was edited, or when the handbook cannot be read; draft it again then. The hash covers the file's bytes. Accepting a `context init` draft records its generation as the handbook's last bootstrap, and accepting any draft drops the last `--verify` verdicts for the file it replaced until `--verify` runs again. |
| `pancode context refresh [--wiki]` | Rebuild the codemap and state without touching `PANCODE.md`; with `--wiki`, update an existing Markdown wiki. |
| `pancode context wiki [--preview] [--update\|--retry-pending] [--replan] [--status] [--side] [--depth auto\|simple\|medium\|detailed] [--pages <path,path>] [--max-pages <N>] [--connection <id>] [--model <id>] [--thinking off\|low\|medium\|high]` | Generate, update, preview, or inspect the agent-authored Markdown wiki under `.pancode/wiki/`. |
| `pancode context reset [--all] [--yes]` | Clear accumulated project context artifacts; `--all` also removes `PANCODE.md`. `--yes` (or `-y`) answers every confirmation and is required when stdin is not a terminal. |
| `pancode context index [--json]` | Build the structural codemap index without model calls; writes `.pancode/codemap.json` and `.pancode/state.json` and prints coverage plus a structural hash. |
| `pancode context map [--out <path>] [--json]` | Create a native interactive HTML codebase map without model calls. |
| `pancode context working-set --session <id\|path>` | Inspect one session's durable working-set fold and path-index summary without modifying the ledger. |
| `pancode context working-set --verify <id\|path>` | Render the session at each dispatched attempt's cursor and compare it with the receipt journaled at send. Each attempt reports verified, not-verifiable with a reason, external, or mismatch, and fold decisions are reconciled with the ledger's fold records. Exits 1 on any mismatch. |
| `pancode store tags\|list\|stat\|history\|verify\|put\|get\|remove\|remove-tag\|adopt\|where\|usage\|locks\|reclaim\|login\|logout ...` | Read and manage the store, the project store visible from the current directory: this project's tags and blobs, shared by the main checkout and its task worktrees. `put --link` reflinks where the file system can, `verify --record-unrecorded` records blobs stored without a record, `usage` counts bytes per tag and root, `locks` lists store locks and `pancode store locks break <id> --yes` removes one that is not live, `reclaim [--yes]` removes unreferenced pages and blob bytes on shared or s3 stores, `login` and `logout` manage an s3 store's secret key, and `where` prints the project id and each root's id. Records name the actor `standalone`. See [PanStore](panstore.md). |
| `pancode semantic configure\|inbox add\|inbox list\|inbox preview\|inbox remove\|refresh\|reembed\|search\|status\|qualify` | Opt-in semantic indexing (beta). `inbox add <root> --id <id> [--scope project\|user]`, `inbox list`, `inbox preview <root>` and `inbox remove <id>` manage the registered sources. No command enables scans on startup; `refresh` indexes registered sources only when you run it. See [Semantic context beta](semantic-context.md). |
| `pancode worker` | Internal. The native worker stream server: a WorkerSpec on stdin, NDJSON on stdout. SSH placement launches it on a remote installation. It is not an operator command. |

An unknown subcommand prints `error: unknown subcommand: <name>` and one line pointing at `pancode --help` to stderr and exits 2. `pancode -p`, `--print`, `--prompt` and bare task text are refused with a pointer to `pancode run "<task>"`. The context commands are spelled with a space (`context init`, `context index`, `context reset`). A fleet's state is read with `fleet status --json [--all]` or `telemetry inspect --run <runId> --json`, and a run's evidence with `evidence inspect <runId>`.

Without `--cwd`, ACP binds the first session's absolute workspace path before it loads project settings or tools. `--cwd PATH` binds the workspace when PanCode starts.

ACP frontends can list, load, resume, and delete sessions through the stable session methods. PanCode offers `default` and `yolo` as ACP modes. A frontend can change autonomy with `session/set_mode` or the `autonomy` configuration option (category `mode`). The `model` and `thinkingLevel` options (category `thought_level`) change only the hosted session; saved defaults stay as they were. Mode and option changes are refused with `prompt_active` while a prompt is running. Choosing `yolo` counts as the operator's yolo acceptance and runs contained unless the operator's own settings chose and accepted unconfined yolo; it is refused with `yolo_refused` when PanCode runs as root outside a container.

Across `run`, the lifecycle commands and most other commands, a usage error prints one `pancode <command>: ...` line with a help pointer, and one failure document under `--json`.

The startup flags `--api-key`, `--no-context-files` (`-nc`), `--no-skills`, `--no-mcp` and `--skill` apply to the interactive session, `pancode run` and `pancode acp`. A startup flag given before any other subcommand is refused with exit 2 and a message naming the flag and the subcommand, because that command would ignore it.

### Launch

Bare `pancode` in an interactive terminal boots straight into that terminal.
When the PanCode window is available, opening PanCode from your app launcher
opens it straight into a Panos session in your home folder by default (or your
most recent project folder when `interface.launchTarget` is `last-project`,
falling back to home if that folder is gone), with no pre-boot menu or
confirmation, fullscreen beside the window's native left sidebar (`Ctrl+Shift+B`)
and agent tabs and panes; otherwise the launcher opens PanCode in an ordinary
terminal. Outside the PanCode window on an interactive TTY, the `terminal` tool
automatically binds to an outer `herdr`, `tmux`, or `zellij` multiplexer lead
through `TerminalBinding` (inside the PanCode window, native window control is
always preferred; see
[Multiplexer leads (herdr, tmux, and Zellij)](panes-and-files.md#multiplexer-leads-herdr-tmux-and-zellij)).
Several sessions are separate terminal windows or tabs,
and a second terminal can inspect the same durable run ledger, journals and
display feeds directly (`pancode fleet view`) or join a running session with
`pancode session attach`. See
[The terminal PanCode runs in](panes-and-files.md#the-terminal-pancode-runs-in).

### Desktop app

`pancode gui` opens PanCode on the desktop (alpha): the desktop app, served from your machine and opened in your browser. It reuses this installation's own background app when one is installed and otherwise starts a private foreground server that stops with Ctrl+C. A browser or app window opens by itself only from a local interactive terminal on a desktop; `--open` opens one on a local desktop and `--no-open` never does. Over SSH PanCode never opens a browser, even with `--open`, and prints the URL instead. On native Windows PowerShell and local WSL2, `gui` opens the installed PanCode desktop app (the PWA, or a standalone Chrome or Edge app window when it is not installed), and on macOS a Chrome, Edge or Chromium app window (`--app=<url>`), rather than a browser tab; with none of those browsers installed it opens the default browser. `--foreground` selects a private server explicitly, as do `--port`, `--listen <ip>`, `--tailnet`, `--idle-exit <duration>`, `--token-stdin` and `--log-file`. `--path </app/path>` opens a particular page; under WSL, when `gui` reuses the background app and its window is already open, `gui` brings that window to the front and `--path` shows the page in it, while a bare `gui` leaves the window on the page it shows. `--reuse-background` fails instead of starting a private server when the background app cannot be used.

| Subcommand | Effect |
| --- | --- |
| `pancode gui background install [--handover] [--open] [--port <1-65535>] [--listen <ip>] [--tailnet]` | Install the optional login service and platform launcher: a systemd user unit and `.desktop` entry on Linux, a launchd agent and `~/Applications/PanCode.app` on macOS, a Task Scheduler logon task and Start Menu `PanCode.lnk` on Windows. `--handover` takes over a verified idle service that another installation owns and keeps its address and credentials. `--listen <ip>` also listens on one non-loopback IP over HTTP, and `--tailnet` publishes the loopback app over Tailscale HTTPS so phones can install the app and stay signed in across restarts. The stable address is `127.0.0.1:4343`, or `127.0.0.1:7373` while another program holds it; `--port` replaces 4343 as the first choice. |
| `pancode gui background status\|start\|open\|stop\|uninstall` | Inspect, start, open or stop the service, or remove it together with its login, desktop, macOS `.app` and Windows entries. |
| `pancode gui background restart [--if-idle]` | Load a newly installed version; `--if-idle` leaves the service alone while work or a conversation is open. |
| `pancode gui launcher install\|status\|uninstall` | Manage a standalone desktop launcher (`.desktop` entry on Linux, `~/Applications/PanCode.app` on macOS). |

Background install uses a systemd user unit on Linux, a launchd agent on macOS and a logon task on native Windows. The desktop app needs a build that includes it: without `dist/gui/server.js` the command exits 2. The desktop app's pages, guided setup, settings and attended-session behavior are in the [GUI guide](gui.md).

### Project trust

Five project surfaces carry operator authority. PanCode ignores an unapproved
surface in a workspace. Settings, safety and hooks require approval of their
exact bytes; extensions and plugins use package identities as described below.
A sixth, `handbook`, pins a repository's handbook bytes for work that reaches
it from a session started in another repository; until it is approved there,
that work carries only the rules the repository's tree verifies. Run
`pancode config trust handbook` in that repository. The startup card does
not list it.

When the terminal app opens a workspace whose surfaces are untrusted or have
changed since approval, one card lists them before the session starts:
settings by top-level area and each connection's address, safety by rule
counts, hooks by event and command, and extensions and plugins by name. A
surface that changed is marked `changed since you trusted it`. **Review** (the
default) prints each file in full, and for hooks the repository scripts the
hooks file names, whose bytes the approval pins, then returns to the card; **Trust all** records
the same approvals the `--hash` form below records and applies them to this
launch; **Open without it** (also Esc) starts without them, and the header
reads `Project configuration not active · /trust` instead of a notice per file.
`q` or Ctrl+C quits without opening a session and exits 1. In the session,
`/trust` opens the same card: Enter on a surface shows its summary and files in
full, **Trust all and restart** records the approvals and restarts into the
session as `/restart` does (when the restart is refused, the header reads
`Project configuration trusted · restart PanCode to apply it`), and **Not now** or
Esc trusts nothing. `/reload` raises the card by itself only when a surface is
new or has changed since the session started or since the card was last closed
without trusting. After **Trust all**, and whenever a session starts with the
project's configuration trusted (as after `/trust`'s restart), PanCode names what
each project connection still needs from you: a missing key or sign-in with its
command, or, for a connection at an address the project chose, that it receives
none of your keys until you define it in your user settings. Headless runs,
ACP and the GUI keep the per-file notices.

| Surface | Files |
| --- | --- |
| `safety` | The nearest `.pancode/safety.yaml`, searching up from the workspace root. |
| `hooks` | `.pancode/hooks.yaml` and `.pancode/hooks.local.yaml`. |
| `settings` | `.pancode/settings.yaml` and `.pancode/settings.local.yaml`. |
| `extensions` | `.pancode/extensions/state.json`, the install state of the project's extensions. |
| `plugins` | `.pancode/plugins/state.json`, the install state of the project's hub packs. |

A surface that was never approved, or whose files changed after approval, is
ignored, and PanCode reports it with the command that reviews it.
`pancode config inspect` lists an ignored project settings layer beside the
settings it failed to change. Each settings row names a dotted path. A map key that is not plain letters, digits, underscores and hyphens, such as a connection id containing a dot, appears in JSON brackets (`connections["gpu.lab"]`), so a dotted key is never read as nested keys.

| Command | Effect |
| --- | --- |
| `pancode config trust <surface>` | For settings, safety and hooks, print the captured snapshot as JSON (`workspaceRoot`, `surface`, `files` with `path`, `text` and `hash`, `contentHash`, `verdict`). When files are readable, `Review the captured files above. Approve exactly these bytes with:` and the approval command follow. For extensions and plugins, list each installed package's enabled state, source, origin, trust, content digest and envelope digest; plugins also show kind. Disabled packages are included in the review. Read-only. |
| `pancode config trust <surface> --json` | Print the snapshot with no approval line. Extension and plugin snapshots also include `packages`. Read-only. |
| `pancode config trust <surface> --hash <sha256>` | Approve exactly the reviewed bytes and print `Project <surface> approved for <workspace> at <digest>.` with a reload hint. It exits 1 with `project <surface> changed since review; inspect it again before approving` when the bytes differ from the digest, and with `no readable project <surface> files to approve` when none of the files is readable. |
| `pancode config trust <surface> --revoke` | Remove the approval for this workspace and print `Project <surface> trust revoked.` with a reload hint. It exits 0 when no approval existed. |

Approval is per surface and per canonical workspace. Trusting one surface never
trusts another, and trusting a parent directory never trusts a child workspace.
Settings and safety take effect at the next restart. A revoked hook stops
before its next execution, and a newly approved hook registers when extensions
reload. Approved `extensions` apply on `/reload extensions` and approved
`plugins` on `/reload hub`. A missing or unknown surface name prints
`pancode config trust: expects one surface: safety|hooks|settings|extensions|plugins|handbook`,
a `--hash` value that is not 64 lowercase hexadecimal characters prints
`pancode config trust: --hash expects the full reviewed SHA-256 digest`, and
more than one of `--json`, `--revoke` and `--hash` prints
`pancode config trust: --json, --revoke and --hash are exclusive`. Each is
followed by a `see: pancode config trust --help` line and exits 2.

The `extensions` and `plugins` surfaces approve package identities, including
content, origin, trust flag, capability envelope and plugin kind. Reinstalling
identical content, disabling or removing a package preserves that consent.
Enabling a previously unapproved identity or changing an identity needs approval.
Until a surface is approved, its project packages do not load and a user-scope
package with the same ID keeps loading. An operator install into a workspace
with no install state, or with trusted state, can approve the records it wrote
while they still carry the installed content digest. A record another writer
replaced stays unapproved. A task worktree that PanCode created inherits its origin's
approval when its enabled package identities are covered, or its state file is
byte-identical to the approved origin. Archive imports, `hub import` and
`interop adopt` never approve. The details are in the [safety model](../architecture/safety-model.md),
[extensions](harness-extensions.md) and [the hub](panhub.md).

Approval records live under the PanCode config directory, in
`workspace-trust/`, and are written only by this command, by PanCode's own
project settings saves and by the operator-install approval above.

### Research insights

`pancode telemetry insights` gives each session one category: data analysis, writing and communication, data gathering, reading and knowledge acquisition, theoretical analysis, design and development, ideation and hypothesis generation, other, or non-research software work. The rules live in `src/domains/telemetry/insights.ts` and are deterministic, so the same journals always give the same output. They read only content-free records: which tools ran (a gateway call counts the capabilities it invoked), the kind of file each write or edit touched by its extension, the declared kind of each verify check, the skills loaded, worker runs and their agents, approvals, operator message counts and the autonomy mode. The verified-outcome share uses the same count as the `Session verified` row of the exit summary, read through a projection of the session ledger that keeps check verdicts, payload digests, run ids and task statuses and copies no text.

A session counts as research when it used `data`, `run_script` or a science MCP server (data, literature, catalog or HPC servers, recognized by server name), ran a passing `reproduce` or `numeric-compare` check, wrote prose (`.md`, `.tex`, `.bib`, `.rst`), a notebook or a data file, read the web, loaded a research skill, or delegated to a research worker. Among research sessions each category scores its own signals and the highest wins. A session with tool calls and none of those signals is non-research software work, and one with no tool call is `other`.

Autonomy is 1 for a session with no tool call. Otherwise fewer than 3 tool calls per operator message gives 2, fewer than 10 gives 3, and more gives 4. Delegating to a worker or running at autonomy `yolo` adds 1. When more than a tenth of the tool calls waited on an operator's own approval, it drops by 1, never below 2.

Known confusions, as found on recorded sessions:

- HPC work driven through `bash` with no science tool, skill or data file reads as non-research software work.
- Headless runs carry one operator message each, so their autonomy follows the tool count alone. A headless approval is denied by policy, not decided by the operator, so it never lowers the level, and a denied call is not a tool call.
- `pancode run --agent` dispatches a standalone run with no session, so it does not appear.
- No recorded session reached theoretical analysis or ideation and hypothesis generation. The first is assigned only through a skill whose name names proofs, derivations or theory; the second through `decide` or `consult` calls or an ideation skill.

## Headless Run Flags

`pancode run --help` prints this contract, and `pancode help run --topics` prints its long-form notes. `run` takes no `--json` flag; machine-readable output is `--output-format json` or `--output-format stream-json`.

| Flag | Meaning |
| --- | --- |
| `-` | Read stdin. `run -` takes the task from stdin, and `run "<task>" -` appends stdin after the task as a `<stdin>` block. A pipe without `-` is ignored. See [Headless Prompt Assembly](#headless-prompt-assembly). |
| `--task-file <path\|->` / `--trust-task-file` | Read the run from a version 1 JSON task envelope (`schemaVersion: 1`), from a file or from stdin with `-`. Its keys mirror the run flags: `task`, `attachments`, `verify`, `route`, `session`, `permissions`, `limits`, `output`, `cwd`, `mode`, `agent` and the rest that `pancode schema task` lists. A key set both in the file and on the command line exits 2 naming the key. An envelope that carries `verify`, `permissions.autonomy: "yolo"` or `cwd` widens what the host does and exits 2 (`task_authority`) unless `--trust-task-file` is passed. |
| `--cwd <dir>` | Enter `<dir>` before the run resolves anything against the working directory, the way `acp --cwd` does. Applies to the main agent and to `--agent`. See [Headless Working Directory](#headless-working-directory). |
| `--route <role=target>` | Repeatable one-run call-scope route override, for example `--route main=litellm/model` or `--route coder=claude/sonnet`. |
| `--routes <set>` | Activate a named route set from `routeSets` at call scope for this run ([Routes](configuration-and-connections.md#routes)). An undefined set name exits 2 with the defined names. |
| `--model <wireId>` | One-run main model override. |
| `--thinking <level>` | One-run thinking level: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`. |
| `--autonomy <level>` | Main-agent one-run autonomy override: `default` or `yolo`. It does not change saved settings. A headless run takes `yolo` only from this flag: a `settings.yaml` that sets `yolo` runs at `default` and says so on stderr. `--autonomy yolo` as root outside a container exits 2. Combining it with `--agent` is a usage error; use `--read-only` to restrict a dispatch. |
| `--attach <observe\|approve\|pair>` | Open the session's owner-only local attach socket at launch with the stated maximum role (Unix only; main agent only, refused with `--agent`). `--attach pair` conflicts with `--steer-channel`. |
| `--systemone <target\|off>` | Set `routes.decide` at call scope for this main-agent run: a connection (`connection[/model]`), comma-separated failover list, `main`, or `off`. See [System One](system-one.md). |
| `--read-only` | Apply PanCode's mediated read-only ceiling. The main agent's writes, edits and asks are refused, its shell commands run only in the read-only sandbox, its delegations run read-only on runtimes that can enforce it, and only MCP tools the operator classes as read are admitted. A third-party read-class server or other external process is still trusted for its classification; see the explicit boundary in [Read-only runs](../architecture/safety-model.md#read-only-runs). A refused call returns to the model and does not itself fail the run. With `--agent`, restrict the dispatch to read-only tools. `--record`, `--worktree`, `--runtime`, `--tool-profile`, `--review` and `--require` need `--agent`; the refusal names the flags given (`--review is a fleet dispatch flag and requires --agent <recipe-id>`). |
| `--temperature <n>` / `--top-p <n>` / `--top-k <n>` / `--min-p <n>` | One-run sampler overrides when the selected runtime supports them. `--temperature` takes a number of 0 or more, `--top-p` and `--min-p` take 0 to 1, and `--top-k` takes a number of 0 or more, rounded down. They reach the main agent and an `--agent` worker alike. |
| `--presence-penalty <n>` / `--frequency-penalty <n>` / `--repeat-penalty <n>` | One-run penalty overrides when the selected runtime supports them. They reach the main agent and an `--agent` worker alike. |
| `--max-context-tokens <n>` | Cap this run's context budget at a positive integer of tokens without enlarging the server window. The cap lowers the effective window when the route's window is unknown or larger. |
| `--output-format text\|json\|stream-json` | Select the output. `text` (the default) prints the answer on stdout and ends with one stderr line, `pancode run: session <id> · <outcome> · <N> requests · <in>/<out> tokens · <cost or unpriced>`. `json` writes one `run_end` result envelope (`schemaVersion: 3`) with `exitCode`, `outcome` and `causes[]`. `stream-json` writes a `session` frame, the event frames, then that envelope (with `--agent`, the run's `RunResult` is in `dispatch.runs`). See [The `run_end` frame](exit-codes-and-output.md#the-runend-frame). |
| `--output <path>` | Repeatable. Name a file the run must write; the prompt gets an `output: <path>` line. While the file is absent the first `finish(done)` is refused, a later `finish` is sealed `partly_done` with `missing output: <path>` unverified, and the run exits 1 with cause `missing_output`. An `output: <path>` line in any operator prompt, in the terminal, ACP or the desktop app, holds the session to the same file. Refused with `--agent`. |
| `--full-usage` | With `--output-format json\|stream-json`, write each `usage` scope as the read model folded it (call ids, sums, `economics`) instead of the compact facts and economy displays. Without a JSON output format it exits 2. |
| `-o <path>` / `--output-last-message <path>` | Write the final answer to `<path>` when the run exits 0. With `--output-schema` the file holds the validated JSON. A path that cannot be written exits 2 before boot. |
| `--output-schema <file.json>` | Require the final answer to be one JSON object valid against this schema, which the host validates. The main agent gets one repair turn with no tools. With `--agent` the recipe's result contract wins: a `text-report` or external-delegation recipe has its answer checked once, a `mutation-report` recipe such as `coder` has its report's `summary` checked, and any other recipe exits 2 with cause `schema_unsupported` before any model request. A mismatch exits 1 with cause `schema_mismatch`. The schema needs root type `object`, `$ref` only to `#/$defs/`, and at most 64 KiB; any other schema exits 2 with cause `schema_unsupported` before any model request. The envelope carries the object as `result.structured` beside `result.enforcedBy`. |
| `--resume <id\|prefix\|name>` / `-r` | Append this turn to an existing session, named by id, unique id prefix or session name. A session another process holds open exits 2 with cause `session_live`. |
| `--continue` | Append this turn to the most recent session for the current working directory. After a yolo run stopped at its autonomous cap (exit 4) or by a judge streak (exit 3), it resumes with a fresh window. With `--agent`, `--continue <runId>` continues that earlier ACP delegation in its peer's own session (`session/resume` when the peer offers it, else `session/load`). |
| `--fork` | With `--resume` or `--continue`, branch a new session from that session's last committed turn and run there. The parent is read, never written, and may be open elsewhere. The `run_end` envelope names it as `parentSessionId`. |
| `--name <text>` | Name this run's session: the new, resumed or forked one. |
| `--exit-code` | Exit 1 with cause `incomplete` when the main-agent run ends 0 but its sealed completion state is `partly_done` or `not_done`. A `done` claim the host lowered to `partly_done` counts; `done` and an undeclared run keep 0. Main agent only; with `--agent` it is a usage error. See [Completion and `--exit-code`](exit-codes-and-output.md#completion-and---exit-code). |
| `--fail-on-noop` | Exit 1 when the main-agent run was a no-op, and seal its run record as `failed` with `outcomeDetail: "noop"`. Main agent only; with `--agent` it is a usage error. See [Headless No-op Runs](#headless-no-op-runs). |
| `--timeout <duration>` | Wall-clock limit for the whole run, counted from process start, boot included. The value is a duration: `90`, `90s`, `15m`, `2h` or `500ms`, and a bare number is seconds. On expiry the run starts the coordinated shutdown a SIGTERM starts, seals its run record with outcome `timed_out`, and exits 124. A `--verify` check still running at the deadline is stopped and reads skipped. The limit may be no longer than 2,147,483 seconds (the timer ceiling in `src/core/timers.ts`); anything else is a usage error. With `--agent`, expiry aborts the worker and waits for it to settle, so the run is recorded as canceled before exit 124. |
| `--verify "<cmd>"` / `--verify-timeout <duration>` | Declare a shell command as this run's acceptance check, named `run-acceptance` (repeat the flag for `run-acceptance-2` and on). Nothing is written to `.pancode/verifiers.yaml`. The finish gate treats it like a declared verifier: when the agent changes files and then runs the command through bash, whole, after its last edit, that counts as a check, read like any other check: behind `timeout`, `time` or `nice`, piped to `tail`, or logged with `tee` or a redirect. Once the turn settles, the run itself runs each check with bash in the run's cwd, up to `--verify-timeout` each (default 300s, a duration as `--timeout`), and reports `{id, command, exitCode, passed, durationMs, timedOut, ranAfterLastEdit}` in a `{"type":"verify","checks":[...]}` frame under `--output-format stream-json` (the `run_end` envelope's `verify.checks` gives each check a `status`), and as one stderr line per check in text mode. `ranAfterLastEdit` is true when the agent itself ran the check after its last edit. The run's receipt seals the results as its host verification, which outranks the agent's own checks in `verification` and `evidence inspect`. A failed check does not change the exit code unless `--fail-on-verify` is passed; an interrupted run skips the checks. The results also settle the run's completion: every check passing clears `unvalidated_mutation`, and any check that did not pass sets `failed_check` (see [Completion and `--exit-code`](exit-codes-and-output.md#completion-and---exit-code)). Main agent only; with `--agent` it is a usage error, and `--verify-timeout` without `--verify` is one too. |
| `--fail-on-verify` | Exit 1 with cause `verify_failed` when a `--verify` check failed or timed out. A failure the run's starting commit fails the same way counts too: it still reads `not_implicated` with `base.status: failed`, and stderr says it was already failing at the run's start. A check that a cancellation or the deadline skipped never counts. Main agent only. |
| `--on-permission deny\|fail` | `deny` (the default) refuses an ask a headless run cannot approve and lets the turn go on. `fail` ends the run at the first such ask with exit 3 and cause `permission_required`. An ask the safety judge allowed or blocked is settled and reaches neither. Main agent only. |
| `--dry-run` | Print what the run would do (route, the builtin tools a headless host registers and the task scope admits, most of them reached through the gateway rather than attached to every request, the tools a dispatched worker may hold, autonomy, sandbox mode, limits and `--verify` checks) and exit 0. No session is created, no model is called and no check runs. Under `--output-format json` it is the `run_end` envelope with outcome `previewed` and a `plan`. Main agent only. |
| `--sandbox required` | Pin `safety.sandbox: required` for this run and its workers. It only tightens the setting. A host without an OS sandbox exits 2 before boot. |
| `--require-priced` | Refuse any unpriced route this run can reach, with exit 2 naming them: chat and compaction with `--no-delegate`, the fleet routes too otherwise, and the previewed route with `--agent`. Each dispatch is also refused at admission when its resolved route is unpriced. |
| `--max-requests <n>` | Cap the provider requests the main agent loop may send in this run, counted once per attempt. Retries, compaction, side calls and workers do not count. Reaching it exits 4 with cause `max_requests`. Refused with `--agent`. |
| `--max-tool-calls <n>` | Cap the tool calls the main agent may make in this run, refused ones and each call of a parallel batch included. A batch that would pass the cap does not run. Reaching it exits 4 with cause `max_tool_calls`. `safety.limits.chatToolCallsPerTurn` still applies per turn. Refused with `--agent`. |
| `--max-cost-usd <n>` | Positive finite USD cap on the priced spend this run adds. Reaching it stops the run with exit 4 and cause `max_cost_usd`. PanCode warns about unpriced routes the cap cannot bound. With `--agent`, the worker's route is admitted only when its conservative cost estimate is under the cap. |
| `--answers <file.yaml>` | Answer the questions only the author may answer (extension interviews and `operator_only` `ask_user` questions) from this file. An author question the file does not script ends the run with exit 5. Main agent only. See [Script the author with --answers](#script-the-author-with---answers). |
| `--idempotency-key <key>` | Start this request at most once. The key is claimed before any model call, and repeating the same request returns the first run's handle and its `run_end` line, or its status while it has none (exit 75). A different request under the key exits 2 with cause `idempotency_conflict`. Needs `--output-format json` and takes no `--output-last-message`. Main agent only. |
| `--idempotency-ttl <duration>` | How long a keyed run is kept after it ends, 24 hours by default. After that its key starts a new run, and the next keyed start deletes its files. |
| `--status key:<key>\|handle:<handle>` | Print a keyed run's status and start nothing. Exits 1 when no such run is kept. |
| `--result handle:<handle>` | Print a keyed run's `run_end` line and exit with its code, or exit 75 while it has no result. The key alone does not read the result. |
| `--agent <recipe-id>` | Dispatch a user-facing fleet agent instead of the main agent. Unknown ids and shadow agents (`oracle`, `provenance`, `researcher`, `scout`, `world-knowledge`) fail fast; for their read-only work use `--agent coder --read-only`. |
| `--skill <path>` | Make one explicit skill file or skill directory available for this run. Repeatable; the model loads its instructions with `context(scope="skills", name=...)`. |
| `--no-skills` | Disable skill discovery for this run and automatic skill/marketplace prompt guidance while still honoring explicit `--skill` paths. |
| `--turn-mode <mode>` | Main-agent workflow guidance (`answer`, `proposal`, `change`). Guides prompt and turn continuation (`answer` and `proposal` disable autonomous continuation turns; `proposal` renders `tasks` `plan`/`add` as blocked proposals). Not an authorization grant: mutating tools (`write`, `edit`) are not denied by `mode` alone; use `--allow-tools` to restrict execution. `answer` and `proposal` also exempt the run from the no-op verdict; see [Headless No-op Runs](#headless-no-op-runs). See [Turn Constraints](#turn-constraints). |
| `--no-delegate` | Forbid worker delegation (`dispatch`) for this run; the agent must work directly. |
| `--delegate-tools <names\|none>` | Comma-separated capability names the workers this run dispatches may hold, independent of `--allow-tools`; `none` gives them no tools. Main agent only; with `--agent` it is a usage error. |
| `--allow-tools <names\|none>` | Comma-separated allowlist of capability names permitted for this turn, or `none` to disable all tools. Enforces mechanical restriction at admission and runtime. Main agent only; with `--agent` it is a usage error. |
| `--deny-tools <names>` | Comma-separated capability names removed from the main agent's tools whatever else admits them, including from an `--allow-tools` list. Without `--delegate-tools`, workers lose them too: a worker recipe that lists a denied tool runs without it, shown as a `withheld` entry with reason `denied`, and only a recipe that declares the tool as required is refused. A recipe tool beyond the `--allow-tools` or `--delegate-tools` ceiling still makes dispatch refuse the request rather than withhold the tool, also when `gateway` is denied. Denying every allowed tool exits 2 (`flag_conflict`). Main agent only; with `--agent` it is a usage error. |
| `--record` | Save a bounded, redacted display asciicast of an `--agent` dispatch. |
| `--runtime <id>` | Require a configured connection using this runtime for the `--agent` dispatch. |
| `--tool-profile <name>` | Restrict dispatched-agent tools: `minimal-local`, `science-local`, or `full-agent`. |
| `--require <capability>` | Require a capability the dispatch connection must advertise. Repeatable. |
| `--worktree` | Run the `--agent` worker in a task worktree PanCode creates, kept on its branch for review. |
| `--review <run>` | Review a fleet run's kept task branch (run id or `pancode/task/<run id>`): the `--agent` worker runs read-only in that branch's worktree, with branch, base, destination and commits prepended to the task; a branch with no kept worktree or a running run exits 2. |
| `--steer-channel <path>` | Read live steering lines from a FIFO or an appended regular file to steer the active run. Under `--output-format stream-json`, each line is acknowledged with a `steer` frame: `queued`, then `accepted`, or `refused` with a reason. A `/reload [class]` line runs that reload instead of steering, and its report goes to stderr. |

### Limit cost for one headless run

Use `pancode run --max-cost-usd 1.50 "<task>"` to cap additional priced spend for a main-agent run. The value must be positive and finite; omitting it adds no run cap. The configured session ceiling (`safety.limits.sessionCostUsd`, default 5 USD) still applies, including earlier spend when continuing a session. The run cap counts only spend added by this invocation.

The main agent, compaction and dispatched workers are admitted while below the cap; reaching it stops the run with exit `4` and cause `max_cost_usd` and stops running workers. Calls already in flight can take spend past the cap, including one per running worker and the main agent's call. Unpriced routes cannot be bounded. Stderr names configured unpriced routes, but the preflight warning cannot cover a model the main agent later names for one dispatch. With `--agent`, the worker's route is admitted only when its conservative cost estimate is under the cap. `--require-priced` refuses unpriced routes up front. See [budget.ts](../../src/domains/scheduling/budget.ts) and [run.ts](../../src/cli/run.ts).

### Script the author with --answers

A headless run has no operator, so permission asks are denied and `ask_user` is not registered. `pancode run --answers <file.yaml>` scripts the author instead. It answers only the questions the author alone may answer: an extension's interview steps (its gate questions) and the `ask_user` questions the model marks `operator_only`. With it, `ask_user` is registered and extension interviews are asked, and each author question is answered from the file.

```yaml
answers:
  - id: plan-introduction          # an extension question's checkpoint id
    choice: Approve this plan as shown
  - header: Research question      # the question's header, exactly
    note: Does tiered caching cut tail latency?
  - match: "^Accept the"           # a regular expression over the question text
    choice: Keep it pending
```

The file is a mapping with one key, `answers`, a list. An empty list (`answers: []`) scripts nothing, so every author question goes unscripted; a campaign over a fixture that asks none can use it. Each entry names exactly one rule:

- `id` matches an extension question's `checkpoint` ([checkpoints](harness-extensions.md#checkpoints-and-scripted-answers)).
- `header` matches the question's header exactly. An extension question's header is its label.
- `match` is a regular expression over the question text.

Each entry gives a `choice`, a `note`, or both. `choice` is an option label, or a list of labels for a multi-select question. `note` is typed text: beside the choice, or the whole answer to a question without options. The first entry in file order whose rule matches answers the author question as the operator, and the answer is recorded as scripted, naming the file and the entry (`answers[0] id "plan-introduction"`), on the decision ledger and on an extension's `InterviewAnswer.scripted`. A scripted answer to an `operator_only` question keeps its `operator_choice` mark beside `scripted`.

An author question no entry matches, or whose matching entry chooses an option the question does not offer or several options for a single-choice question, is never answered for you. Its round is cancelled as `unscripted`, the turn stops at the next tool boundary, and the run exits 5 with outcome `failed` and `outcomeDetail: "unscripted"`, naming the question by its header and checkpoint id, or by its first line when it has neither, so the file can be extended. Other calls already in that tool batch still run. Permission asks stay denied. A file that cannot be read or fails validation exits 2 before boot, naming the file and the offending entry.

Rules match author questions only. `id` is bound to an extension's gate, and `header` and `match` reach extension questions and `operator_only` questions alike. Passing `--answers` never makes a headless run interactive: `configure_pancode` stays preview-only, `restart_session` is not registered, and permission asks stay denied per request. The model's ordinary `ask_user` call, one with no `operator_only` question, is never answered from the file, whatever its header or text: the call is refused with a tool error saying the run has no operator, no round is recorded, and the model goes on from the task prompt and its stated defaults, as in a run without the file. Whether a scripted answer counts as the author's is the extension's decision.

### Headless Prompt Assembly

The task is every non-flag argument joined with spaces. An argument that starts with `@` and has a path after it is a file reference, read relative to the working directory: text files follow the task and image files travel as images. The assembled prompt is the task, then the referenced file text, then stdin, joined by blank lines. Stdin is read only when `-` is passed: `run -` takes the task from stdin, and `run "<task>" -` appends stdin to the task as a `<stdin>` block. A pipe without `-` is ignored. An empty assembled task exits 2 with `pancode run: empty task; give it as text (run "<task>") or pass - to read it from stdin`. A missing `@file` path, a directory or an unreadable file exits 2 before any model call.

### File References

The same expansion serves `@path` mentions in the interactive composer and in `pancode run`. A quoted mention (`@"my file.txt"`) may contain spaces, and trailing punctuation after a plain mention is not part of the path. Each expansion becomes a `<file name="<absolute path>">` block:

- **Text files** up to 256 KiB are inlined whole. A larger text file is named with a note to read it in windows with `read` and `offset`/`limit`, and a warning, not an error.
- **Binary files** (a NUL byte in the file) are named with a pointer to `run_script` and a library for the format, plus the warning `a binary file, not text (<size>)`.
- **PDFs**, recognised by extension or the `%PDF-` signature, render through the same extractor as `read` and are cut at 32 KiB. The marker `[PDF attachment truncated at 32 KiB; included pages 1-<n>, final page may be partial; use read with pages to inspect more.]` names the pages kept.
- **Archives** (zip, tar, gzip) become the listing `read` would show first, bounded at 32 KiB with the `read` call that continues it. A damaged archive is named with the reason.
- **Empty files** expand to nothing, and a missing path in the composer stays as typed.

`@<id>:<uri>` reads a resource from trusted MCP server `<id>` instead of a file; see [MCP resources and prompts](tool-usage.md#mcp-resources-and-prompts).

PDF extraction can be slow, so it can be cancelled. In the composer the status line reads `reading <file> · Esc cancels and keeps your message`, and Esc, Ctrl+C or shutdown aborts it. In `pancode run`, Ctrl+C prints `pancode run: interrupted while reading file attachments; nothing was sent` and exits 130.

A task that begins with `/` is checked before boot. A name that is neither a skill invocation nor a prompt template is refused with exit 2: interactive slash commands are `interactive commands are not supported by pancode run; use interactive chat or the corresponding CLI command`, and an unknown name is `/<name> is not a command. Type /help for the list.` A `/<id>:<prompt>` that a trusted MCP server's recorded catalog lists is passed to the server; a prompt it refuses prints the reason and exits 1 without calling a model. A display-only prompt template and an enabled extension's command (`/ext:<id>:<name>`, or `/<plugin>:<name>` for a `replaces: prompt` command) are answered without calling a model: text mode prints the answer on stdout, and `--output-format json` or `stream-json` carries it as `result.text` in the `run_end` envelope. `\/text` sends text that begins with a slash.

### Headless Working Directory

`pancode run --cwd <dir> "<task>"` behaves the same as `cd <dir> && pancode run "<task>"`. The process enters `<dir>` before it reads layered project settings, context files, skills, `@file` references, or the session ledger, and every tool path resolves against it. Relative paths in other arguments, such as `--skill`, `--steer-channel`, and `@file`, resolve against `<dir>` as well. The path is canonicalized first, so the run ledger records the physical directory as the run's `cwd`.

Image `@file` references in a headless prompt or stdin require the routed model's image-input capability. PanCode refuses the turn before sending the image when the route is text-only. The run exits nonzero and prints `IMAGE_INPUT_UNSUPPORTED` with the connection and model. A turn refused before admission has no run record. When `routes.vision` (or `routes.side`) resolves to an image-capable model, that sidecar describes the image and the turn proceeds on the text route.

Inline image references accept PNG, JPEG, GIF, or WebP bytes detected by file signature. PanCode attempts to resize them to at most 2,000 by 2,000 pixels and below 4.5 MiB of base64 before submission; an image that cannot fit is omitted with a note. There is currently no settings key to disable images or change this inline cap.

- A missing path, a file, or a directory the process cannot enter fails with exit code 2 and a message naming the resolved path. No model is called.
- `--cwd` with no value is a usage error with exit code 2.
- An orchestrator that runs PanCode inside a git worktree can pass the worktree path here instead of changing its own working directory before the spawn.
- `PANCODE_HOME`, `PANCODE_CONFIG_DIR`, `PANCODE_DATA_DIR`, `PANCODE_STATE_DIR`, and `PANCODE_CACHE_DIR` are read as given and are not resolved before the process enters `<dir>`. A relative value therefore points under `<dir>`, not under the directory the driver spawned from. A driver that sets any of them together with `--cwd` must pass absolute paths.

### Headless No-op Runs

Every headless main-agent run record carries a `safety` summary and a `noop` flag, whatever the flags. `safety.decisions` counts how admission decided each call (`allowed`, `blocked` for a safety refusal, `guardBlocked` for a call a tool guard held back, `permissionRequested`) and `safety.blockedAttempts` lists every call whose outcome was blocked, with its tool, action class, rule, and reason, except a call a tool guard held back: `safety.guardBlockedAttempts` lists those in the same shape and is absent when no guard blocked a call. These are the names and shapes a dispatched worker's run record already uses. A call that parked for approval and was denied, because a headless run has no operator to approve it or because the run was aborted first, counts under `permissionRequested` every time, including a repeat whose reason the loop guard replaced with its own guidance, and `safety.permissionRequestedAttempts` lists it in the same shape instead of `blockedAttempts`; the field is absent when no ask was denied. An ask the [safety judge](../architecture/safety-model.md#the-safety-judge) settled never reaches `--on-permission`: one it allowed ran without anyone answering it, counts under `allowed`, and is listed in `safety.judgeAllowedAttempts` in the same shape, its `reasonCode` `safety-judge:allow:<rule>` naming the judge's rule (`operator-named` for a call the task named, even a write outside the workspace); the field is absent when the judge allowed none.

`safety.blockedAttempts` keeps the first 50 blocked calls, and clips each reason to 500 characters. When more calls than that were blocked, `safety.blockedAttemptsTruncated` counts the ones left out; the field is absent otherwise. `safety.guardBlockedAttempts`, `safety.permissionRequestedAttempts` and `safety.judgeAllowedAttempts` keep their first 50 the same way, and `safety.decisions.guardBlocked` and `safety.decisions.permissionRequested` stay their exact counts. The per-tool `blocked` counts in `toolStats` stay exact either way.

`noop` is true when any of these conditions holds:

- at least one block remains unresolved and no mutating call succeeded,
- a dispatch call failed before any worker started (an unknown `host`, for example), no later dispatch started one, no other substantive call succeeded after it, and no mutating call succeeded, or
- the run called tools and none of them succeeded.

A refusal from the operator's `--read-only` ceiling stays in
`safety.blockedAttempts` but does not add an unresolved block. A redundant repeat
of a successful read withheld by the loop guard also adds no unresolved block.
The separate rule for a run with no successful tools still applies.

A run started with `--turn-mode answer` or `--turn-mode proposal` asked for no
change, so `noop` is always false for it and neither rule fails it, even under
`--fail-on-noop` when every call failed. A blocked
call along the way stays in `safety.blockedAttempts` (a denied ask in
`safety.permissionRequestedAttempts`), and when the run exits 0
stderr names those calls in one line, for example
`pancode run: answered with 1 blocked call: bash (write-root)`.
Without `--turn-mode`, or with `change`, the rules above apply.

A mutating call is a successful call that wrote a path its own arguments name, the run receipt's record of written paths: `write`, `edit`, or a `bash` command whose redirect, `tee`, copy, move, delete, `git mv`, or `git rm` names its target. A `bash` call that names no target does not count, because it says only that a command ran; neither does a `web_fetch`, which writes no workspace path. A terminating result or an `artifact` write does not count. The `artifact` tool's plan, review, or report is a document written about the turn rather than a workspace change, so a run whose every edit was blocked and that then wrote a report about it is still a no-op. A run that called no tool and answered in prose is not a no-op. The `observed` line's write count is the number of distinct paths so written, not the number of calls.

A later successful substantive read or command can recover a block of the same
action class. Bookkeeping, discovery, and artifact reports do not count as that
recovery. A successful dispatch counts as a write only when its task worktree
was merged into this workspace; other dispatch work does not, so inspect worker
run records when assessing delegated changes.

An unresolved block, or a delegated task that never started, with no successful
write exits 1 and seals `failed` with `outcomeDetail: "noop"`, even without
`--fail-on-noop`; stderr reads `pancode run: no-op: the delegated task never
started (<reason>) and no write succeeded` for the second. A successful `limitation`
call likewise records failure with detail `limitation`, unless its reason is
`no-runner`: a limitation that says only that no runner exists or no project check
applies to the change fails nothing. The flag additionally
fails runs whose attempted tools all failed without a block. Existing errors,
interruptions, and timeouts retain their outcomes. The model's final prose is
still available; a normal provider stop alone does not prove task completion.

### Headless Session Continuity

A headless turn (`pancode run`) starts a fresh session unless `--resume <id|prefix|name>` or `--continue` specifies a session to append to.
- `--resume <id|prefix|name>` (or `-r`) appends the turn to the session with that id, unique id prefix or session name. An ambiguous prefix fails the run with the matching ids before any model call.
- `--fork` with `--resume` or `--continue` branches a new session from the named session's last committed turn and runs there. The parent is never written and may be open in another process. `--fork` alone is a usage error.
- `--name <text>` names the session the run writes: the new, resumed or forked one.
- Resuming a session another process holds open exits 2 with cause `session_live` before any model call.
- `--continue` appends the turn to the most recent session recorded for the current working directory.
- A resumed session continues on the connection, model, and thinking level it last recorded, not on the default another session saved to `settings.yaml`. `--route`, `--routes`, `--model`, and `--thinking` override it, and the session records the override. Resuming never writes `settings.yaml`; a recorded connection that is no longer configured keeps the current route and prints a notice.
- `--resume` and `--continue` are mutually exclusive. Specifying both causes the invocation to fail with exit code 2 before execution.
- Session continuity options apply strictly to main-agent execution. They are non-applicable to `--agent` fleet dispatches because dispatched agents execute in isolated worker processes with independent transcripts; specifying session flags alongside `--agent` exits with code 2 (except `--continue <runId>`, which continues an ACP delegation in its peer's session).
- A named session that cannot be resumed (such as an unknown session ID or unreadable history) fails the run with exit code 2 before any model call is initiated.
- Under `--read-only`, `--resume` and `--continue` save the new turn like any run. Read-only limits what the agent changes outside PanCode's home, not the session record.
- An explicit `--route main=<connection>[/<model>]` resolves connections from layered project settings (`.pancode/settings.yaml`, `.pancode/settings.local.yaml`) as well as user settings before applying connection validation.
- With no saved main route, a run uses the one usable route for that run only and names it on stderr (a `notice` frame under `--output-format stream-json`): a saved connection that holds its key, a stored login, or an API key in the environment. When several are usable it exits 2, names each, and asks for one with `--route main=<id>`; a route whose runtime has no default model needs `--model <id>` or `--route main=<id>/<model>`, and without it the run exits 2. Copilot sign-in, loopback servers and connections defined in project settings are never used this way, and when a project's settings define `connections`, your own saved connections are not borrowed either.
- A text-mode run prints the `No PANCODE.md detected` bootstrap hint and the imported-context refresh hint to stderr only when stderr is a terminal. A `--output-format json|stream-json` run or a piped one prints neither, and neither prints the interactive project-instructions line.
- The session ID is discoverable via the `session` event under `--output-format stream-json` (and `sessionId` on the `run_end` envelope) and on stderr via the `pancode run: session <id>` line in text mode. Standard output remains reserved for the assistant answer alone.

### JSON Event Streaming and Wire Projection Promise

When `--output-format stream-json` is passed, `pancode run` streams structured JSONL events: a `session` frame (`schemaVersion: 3`), the event frames, and one closing `run_end` envelope. `pancode schema run-events` and `pancode schema run-result` print their JSON Schemas.
- **Wire Projection Promise:** Content streams as increments without repeated growing snapshots; the final answer is also included on `turn_end` for scripts.
- Intermediate `message_update` events are dropped to prevent quadratic snapshot duplication over stdout.
- `text_delta` and `thinking_delta` events stream incremental text deltas rather than accumulating message snapshots.
- A `dispatch_scope_notice` event, `{type, code, level, message}`, reports a dispatch scope entry that did something its request did not say, such as a write root of `.` that sets no boundary, or narrow write roots that cost the worker its `bash` and `verify` because no OS sandbox enforces them, or a peer CLI that read its instruction files as they are while they hold rules the repository no longer supports (code `peer_instructions_stale`, which also carries `files` and `stale`). The same event, with code `worker_merged` and level `info`, reports a worker whose task worktree merged a commit onto the checkout (`<agent> <run id> merged <sha> onto <branch>`); scope notices have level `warning`. Text mode writes the same message to stderr. It is absent from `--output-format json`, which writes only the `run_end` envelope.
- `agent_end` events carry segment summary metrics (`messageCount` and a `usage` object whose `input`, `output`, `cacheRead`, `cacheWrite`, `reasoning` and `totalTokens` are fact sums, whose `cost` is `{usd, free}` with `usd` a fact sum, and whose `apiCalls` counts the calls that reached a provider) instead of duplicating the full message transcript.
- `turn_end.message.content` preserves the final assistant text blocks, with `streamed: true` and `textLength`; thinking remains length-only. It drops `toolResults` array objects, each of which already crossed the wire in a preceding `tool_execution_end` event.
- Every frame field that names a tool call carries PanCode's own id, `tc_<turn>_<n>`, as `toolCallId`, with the provider's id beside it as `providerToolCallId`.
- `tool_execution_start`, `tool_execution_update` and `tool_execution_end` name the capability that ran. A `gateway` op=call carries the capability as `toolName`, the capability's own arguments as `args`, and `via: "gateway"`, so a consumer of direct calls reads it unchanged. A `gateway` chain keeps its own frames, and its `tool_execution_end` is followed by a `tool_execution_start` and `tool_execution_end` pair per settled step, each with `toolCallId` `<parent's id>:<step id>`, `parentToolCallId`, the step's capability, arguments, result and `isError`, and `via: "gateway"`. A step whose `$from` binding failed never ran: its start frame carries the step's requested arguments with references unresolved, and its end frame adds `bindingError`. A call in a reply the output limit cut off never ran either: its end frame carries the engine's error result and `notRun: "output_limit"`, and run receipts, the arena pack's facts and the interactive footer count it as no call and no tool error. Assistant `toolCall` blocks and `toolResult` messages keep the wire name `gateway`.

Example:

```bash
pancode run \
  "Find the test command and summarize the project structure." \
  --route main=local-lmstudio/qwen3.8-27b
```

### Turn Constraints

#### Run without changing files with --read-only

To run with the mediated no-source-write policy, use `pancode run --read-only
"<task>"`. Native user files and Git metadata are covered by PanCode's
admission and OS confinement; this is not a universal guarantee about a
trusted external server's implementation. PanCode itself keeps working, so
the run records its session, run records and telemetry, refreshes its caches
and may write the project's `.pancode/` state; a run resumed with
`--resume` or `--continue` saves the new turn. The main agent may read inside
the workspace. Its writes, edits and artifacts are refused, and its shell
commands run only in the [read-only
sandbox](../architecture/safety-model.md#the-read-only-sandbox), which
bubblewrap provides: they may write only a scratch directory under PanCode's
state directory and a private `/tmp`. With no bubblewrap, on macOS,
or with `safety.sandbox: off`, shell commands are refused. Delegation runs
read-only on runtimes that PanCode mediates per call or that confine their
own tools in an OS-level read-only sandbox: native workers, `claude-sdk`, `codex-cli`, and `agy acp` under `pancode-policy` or `deny-all` governance (where `agy` stays in default mode, PanCode denies every write and command, and the run stops at once if `agy` leaves default mode). The Claude Code, Pi and OpenCode subprocess runtimes, plugin runtimes that do not declare `readOnlySandbox: "os"`, and every other ACP peer are refused. A read-only dispatch cannot
create a task worktree or run host verification, and the sandboxed shell takes
no workspace snapshot. With `--agent`, the dispatched worker runs under the
same restriction. An extension runtime may write its own store but no
workspace directory. See [Read-only runs](../architecture/safety-model.md#read-only-runs)
for the enforced and tested boundaries, including MCP admission.

#### Other turn constraints

Headless runs can explicitly constrain one submitted turn and its continuations using host-enforced bounds ([turn-constraints.ts](../../src/core/turn-constraints.ts)). Turn constraints are never guessed from natural language or derived from model-generated arguments; they can only narrow existing safety, skill, and recipe policies.

- **Workflow mode (`--turn-mode <mode>`):** Selects workflow guidance (`answer` | `proposal` | `change`). Mode guides system prompt rendering and turn continuation discipline (`turnAllowsContinuation` disables autonomous continuation turns for both `answer` and `proposal`). Under `proposal`, tasks board `plan` and `add` actions automatically record `initialStatus: "blocked"` with a note awaiting operator authorization. **Important:** `mode` is prompt and workflow guidance, not an authorization boundary. `turnAllowsTool` ignores mode entirely; mutating tools such as `write` or `edit` are *not* denied by `--turn-mode proposal` alone. To mechanically restrict execution, pass an explicit capability allowlist (`--allow-tools read,grep,find,ls`).
- **Worker delegation (`--no-delegate`):** Sets `delegation: "forbidden"`. `turnAllowsTool` mechanically denies the `dispatch` tool, and prompt compilation instructs the model to work directly without spawning workers.
- **Capability allowlist (`--allow-tools <names|none>`):** Restricts executable tools to an explicit comma-separated list of capability names, or disables all tools when passed `none`. Mechanically enforced by `turnAllowsTool` and tool execution admission. Naming a secondary capability (such as `data` or `pancode_docs`) automatically admits its gateway transport wrapper, while naming `gateway` alone never admits every capability behind it.
- **Skill discovery suppression (`--no-skills`):** Suppresses automatic skill discovery from catalog roots and marketplace guidance while still honoring explicitly specified skill paths (such as `--skill <path>`). Programmatic turn constraints can also set `skills: "disabled"`, which mechanically rejects `context(scope="skills")` calls at the tool boundary.

Turn constraints render as a `# Current task scope` block through `turnScopeGuidance` ([turn-constraints.ts](../../src/core/turn-constraints.ts)). The block rides in the `<system-reminder>` of the turn's user message, is repeated on continuations, and never enters the compiled system prompt, so adjusting constraints between turns leaves the prompt and its cache prefix untouched. Admission still enforces the constraints whether or not the model reads the block.

When the scope admits extension or MCP capabilities, the reminder also lists one compact argument signature per admitted registered capability within a 1600-byte budget and names the rest for `gateway(op="describe")`; built-in capabilities keep their shapes in the compiled capability map. When the scope keeps `bash` beside `read` or `grep`, one line says that `bash` is for the commands the task runs, that `read` and `grep` are for files, and that `find` and `ls` listings go through the gateway.

### Operator tool allowlists in interactive sessions

Start `pancode --allow-tools read,grep,find,ls --delegate-tools read,grep,find,ls` to restrict the main agent and its workers separately. Both flags take comma-separated capability names or `none`, and `--deny-tools` takes the same names. An entry in any of the three may be a glob whose `*` stands for any run of characters, such as `mcp_radius__*`; a glob is matched each time a tool is checked, so it also covers an MCP tool that registers after the session starts. A template's `allowed-tools` and `delegated-tools` accept the same entries. Without `--allow-tools`, the operator adds no main-agent allowlist. Without `--delegate-tools`, workers inherit the main-agent allowlist. These are operator ceilings: a prompt, skill or worker recipe can narrow them but cannot widen them. `gateway` is a transport wrapper; allowing it alone does not allow the capabilities behind it. See [turn-constraints.ts](../../src/core/turn-constraints.ts).

### ACP session and prompt capability ceilings

An ACP client can send `_meta["pancode/ceiling"]` on `session/new`, `session/load`, `session/resume` or `session/prompt`. Its fields are `allowedTools` and `delegatedTools` (arrays of capability names), `delegation` (`allowed` or `forbidden`) and `readOnly` (`true`). An omitted field adds no client restriction; without `delegatedTools`, workers inherit `allowedTools`. An empty tool array permits no capabilities. A read-only ceiling applies the [mediated read-only restriction](../architecture/safety-model.md#read-only-runs), with the external-runtime and MCP boundaries stated there. Client ceilings intersect the operator's limits; they never grant authority.

`pancode acp --read-only` sets the operator's limit for the whole server: every session it creates, loads or forks carries `readOnly`, and no client ceiling can lift it. Sessions, run records and telemetry are saved as usual, so a loaded session's new turns are kept.

A session ceiling applies to its turns. A prompt ceiling narrows that prompt and its continuations, then the session ceiling applies again. Fork and handoff commit inherit the source session ceiling and may narrow it further. Load and resume apply the ceiling supplied with that request, alongside operator limits. Responses echo the applied ceiling; `{}` means none applies. Tool calls, their worker dispatches and slash commands are screened. Malformed ceilings return JSON-RPC `-32602` with code `invalid_ceiling`; a host unable to enforce them returns `ceiling_unsupported`. See [ACP types](../../src/acp/types.ts) and [server-prompt-input.ts](../../src/acp/server-prompt-input.ts).

### Which model answered an earlier turn?

The transcript's assistant model label comes from each recorded assistant message's provider and model, rather than the current route. PanCode keeps that attribution when a session changes models or is resumed. `/export` includes the recorded model labels and `Model changed` notes in Markdown and HTML exports. A message without a recorded model has no inferred model label. See [assistant-model.ts](../../src/core/assistant-model.ts) and [transcript-export.ts](../../src/domains/session/transcript-export.ts).

## Interactive Slash Commands

Slash commands are available inside the TUI. Type `/` at the start of the prompt to open the grouped command palette autocomplete.

The registry table below lists every interactive slash command. A bare `/` opens one ranked list: everyday commands first (`/help`, `/model`, `/new`, `/resume` and the rest), led by your five most-used commands once PanCode has counted them, then regular and rare ones. Typing narrows the list, best match first, by exact name, name prefix, alias, verb, letters in order and a word of the description; each row ends with its group, named for what the command is about (`Session`, `Model and context`, `Work`, `PanCode`). The popup shows at most eight rows over a two-line detail panel. Each operation has one canonical spelling; autocomplete, help, and parsing all read the same registry. The "Usage" column details expected arguments, with brackets `[]` indicating optional arguments and angle brackets `<>` indicating required arguments. Every command follows `/noun [verb] [arguments] [--flags]`. A line that does not parse gets one answer, an error naming the reason followed by the usage line, and a command typed bare that needs an argument prints its usage as information; either way the line stays in the composer to correct.

Enter on a highlighted command that runs without arguments completes and runs it in one key when you typed its name or the start of it; a command that needs arguments completes and waits. After a bare `/`, or on a row matched by letters in order or by purpose, Enter completes the row like Tab and waits, so a stray Enter never runs a command you did not name. An alias or prompt template name typed in full submits the line as typed, so `/review` with a `review` template runs that template instead of a palette row. Tab only completes. An argument list that opens by itself and holds only optional rows opens with nothing selected, so Enter submits the line as typed and Down or Tab moves into the list. A complete built-in name closes the command list, so `/skill` runs `/skill`.

Aliases resolve to their command: `/clear` is `/new`, `/exit` is `/quit`, `/cost` and `/status` are `/usage`, `/init` is `/context init`, `/login` and `/config` are `/settings models`, `/undo` is `/rewind`, and `/compact` is `/context compact`. A command-shaped token that the registry does not claim (one word of letters, digits, hyphens or colons) is refused instead of reaching the model, and the notice names the closest command. `/eggs` and `/archive` work but are hidden from `/` and `/help`.

| Command | Usage | Purpose |
| --- | --- | --- |
| `/quit` | `/quit` | Exit PanCode. Alias: `/exit`. |
| `/reload` | `/reload [settings\|hub\|extensions\|prompts\|mcp\|all]` | Re-read resources and report what applied and what needs a restart. Defaults to `all`. The same report answers over ACP and in a `pancode run --steer-channel` line. `mcp` re-reads the MCP declarations and swaps the changed ones while no turn or MCP call runs, else after it settles; a server whose declaration still needs trust stays refused. `extensions` asked for during a turn waits for it to settle on every surface. A step that waited reports as a session notice. `prompts` re-reads prompt fragments, agent recipes, the project handbook and project rules and names the fragments that changed, and drops the cached `pancode_docs` index; the safety rule pack still needs a restart. `hub` reports what it reloaded. |
| `/restart` | `/restart [text]` | Save and restart into this session and workspace. It first checks that the build on disk can start and refuses, keeping the session, when it cannot. Text after the command becomes the restarted session's first turn. In PanCode's own source tree, running from that tree's build, the model can ask for the same restart with `restart_session`: at `default` autonomy an approval card shows the text it would continue with, and the restart runs after the turn settles; at `yolo` or without a terminal the request is refused, and three model-requested restarts in a row without an operator `/restart` are refused. |
| `/cwd` | `/cwd [folder]` | Show this conversation's folder when run bare. With a folder (absolute, relative to the conversation's folder, or `~`), fork the conversation into that folder and restart PanCode there so rules, settings, trust, the sandbox, the footer and `/resume` belong to the new folder. Tab completion combines persisted Home map entries when `context.homeMap.enabled` is `true` (respecting `context.homeMap.ignore` and `context.homeMap.extraRoots` without scanning home on keystrokes), recent projects, and bounded filesystem directories ([home-map.ts](../../src/domains/context/home-map.ts)). Untrusted project configuration in the target opens the trust card before the move, and declining cancels it. Refused for a missing folder, a file, the home folder or a system folder, and while a turn, a dispatch or a job runs. The old session stays resumable in the old folder. |
| `/trust` | `/trust` | Open the project trust card for this repository's untrusted or changed configuration: review each surface, or trust all of it and restart into the session to apply it. Says so when nothing is waiting. |
| `/help` | `/help [query]` | Open the interactive help center showing commands and keys. Loaded prompts are listed under Prompts; `/help <plugin>` lists that plugin's prompts, each with Usage, Does and From |
| `/tour` | `/tour` | Replay the interactive step-by-step onboarding tour (four anchored steps, or a numbered text overview in screen-reader/ASCII mode; final step offers to send Panos `"Show me around PanCode"`). Available only in an interactive terminal, not over ACP ([onboarding-tour.ts](../../src/interactive/onboarding-tour.ts), [harness.ts](../../src/session-control/slash-handlers/harness.ts)). |
| `/whatsnew` | `/whatsnew` | Open the scrollable What's new page for the current release (or a text notice in screen-reader/ASCII mode; says so with a link to the full changelog when the release has no `### What's new` block). Available only in an interactive terminal, not over ACP ([whats-new-overlay.ts](../../src/interactive/whats-new-overlay.ts), [harness.ts](../../src/session-control/slash-handlers/harness.ts)). |
| `/skill` | `/skill <name> [task]` or `/skill off` | Invoke a skill or clear its active tool surface; bare `/skill` opens the hub on Installed skills. |
| `/loop` | `/loop <every> <task> [flags]`, `/loop`, or `/loop status\|pause\|resume\|cancel [id]` with `cancel [id] --now` | Create or control a bounded recurring job. Bare `/loop` lists this session's jobs; `cancel` lets the current run finish and `cancel --now` aborts it. Without an id, `cancel` acts on the one active loop; with several active it asks for the id, and with none it says so. `pause` and `resume` always take an id. Use [job tool usage](tool-usage.md#bounded-main-runner-jobs) for the runner and limits. |
| `/hub` | `/hub [skills\|plugins\|extensions\|agents\|prompts\|playbooks] \| /hub interop \| /hub inspect\|install\|update\|enable\|disable\|remove <ref> [--user \| --project] \| /hub import <path-or-url> [--user \| --project]` | Open the full-screen hub browser with Browse (grouped by primary work domain) and Installed tabs; `/hub skills\|plugins\|extensions` open Browse filtered to that installable kind, while `/hub agents\|prompts\|playbooks` open Installed filtered to that component kind. A named reference opens the browser on that row; `install`, `update`, `enable`, `disable`, `remove` and `import` show a reviewed plan first and write nothing until it is accepted. An accepted project-scope `install` into new or already trusted state can approve the package identities it writes; `import` never does. `interop` inspects local coding agents, their ACP, headless and pane modes, and supported resource adoption (see [Interop](interop.md)). `/reload hub` refreshes installed components. Alt+L opens the same browser. |
| `/mcp` | `/mcp \| /mcp login <id> \| /mcp logout <id> \| /mcp trust <id> [class] \| /mcp untrust <id> \| /mcp trust <id> --skill <name> \| /mcp untrust <id> --skill <name>` | List MCP servers (bare, or `list`) with their resource and prompt counts and each server this session reached marked `connected`, `failed` or `needs-auth`, sign in to a remote server with OAuth in the browser with `login` (the same command again cancels a waiting sign-in), remove a remote server's stored credentials or sign-in with `logout`, manage explicit trust for project MCP servers with optional action class, or approve and revoke one skill a server serves ([OAuth sign-in](configuration-reference.md#sign-in-to-a-remote-mcp-server-with-oauth)) |
| `/<id>:<prompt>` | `/<id>:<prompt> [name=value ...]` | Run a trusted MCP server's prompt as your next turn. Tab completes argument names and, when the server offers completions, values. See [MCP resources and prompts](tool-usage.md#mcp-resources-and-prompts) |
| `/extensions` | `/extensions [dev\|mute\|unmute [target] \| leave \| card [n]]` | Inspect extensions, manage development and muted runtimes for this session, leave the active extension workspace with `leave`, or open a transcript card its row cap cut whole with `card` (card `n`, or the latest cut one). `/reload extensions` reloads them. See [Extensions](harness-extensions.md#running-and-managing-runtimes). |
| `/run` | `/run [--route <target>...] [--host <id>...] [--runtime <runtimeId>] [--tool-profile <minimal-local\|science-local\|full-agent>] [--require <cap>] [--worktree] [--read-only] [--share] <agent> <task>` | Run a worker or configured headless peer; `--worktree` preserves an isolated task branch and `--read-only` runs the worker [read-only](../architecture/safety-model.md#read-only-runs), on runtimes that can enforce it. |
| `/btw` | `/btw <question>` | Ask a side question that never enters the session transcript |
| `/draft` | `/draft [--count <2|3|4>] <request>` | Draft several answers in parallel (default 3). `Enter` on a finished draft puts it in the composer, unsent |
| `/preview` | `/preview [text]` | Open a read-only Markdown preview of the current composer draft or literal text, with a heading outline and `n`/`p` heading jumps |
| `/template` | `/template [preset]` | Open an optional section-by-section prompt template (`task`, `bug`, or `review`) that appends formatted Markdown to the composer unsent |
| `/oracle` | `/oracle <question>` | Ask a read-only advisor to challenge a question against this session's settled decisions |
| `/council` | `/council [--roster <name>] [--rounds <n>] [--synthesis <judge\|vote\|none>] [--agent <id>] [--deadline <N\|Ns\|Nm>] <task>` | Ask a roster of read-only members the same task, with an optional vote or judge synthesis; `--rounds` takes an integer from 1 to 3, `--agent` seats that agent for every member (default `scout`), and `--deadline` stops a member that runs past it and returns the others as a partial council |
| `/poll` | `/poll [--options <a\|b\|c>] [--models <connection[/model]>,...] [--rationale] [--deadline <N\|Ns\|Nm>] <n> <question>` | Ask n participants (2 to 5) the same question independently, as a one-round vote council, and show the vote distribution. Members cycle over `--models`, else all run on the chat connection and model; `--options` constrains the verdict to one choice (a ballot naming anything else gets a repair round; a choice may not hold `, ` or run past 64 bytes) and `--rationale` asks each for a short reason |
| `/usage` | `/usage [activity\|accounts\|session\|models\|workers\|health]` | Show workspace activity, subscription quota, credits, session token and cost totals, workers, and health, opening on the named tab. The Health tab shows telemetry journal losses, event-loop lag, transport, quota, route and System One breakers. Aliases: `/cost`, `/status`. |
| `/doctor` | `/doctor [--deep]` | Show a diagnostic report with errors and warnings first and full wrapped check details. At compact and standard output, passed and informational checks fold into one `N routine checks folded` line, and standard also names the passed checks on one `OK` row; detailed output lists every finding. `--deep` adds live tool probes on the session's connections and a validation-contract dry run at the session's autonomy. See [Doctor](doctor.md). |
| `/upgrade` | `/upgrade` | Recheck the release, review an eligible npm-global or installer replacement, and ask before changing the package. An installer install follows the channel it recorded, and a pinned install is left alone with the command that unpins it. User data is preserved; after success PanCode asks you to exit and restart. A source checkout is told to update through git; other installation kinds receive manager-specific instructions. |
| `/context` | `/context [board \| compact [instructions] \| recall <ref> \| recover <handoffId> <reduce\|deliver> \| init [--preview] [--heuristic] [--adopt] [--global\|--include-global] [--propose\|--apply\|--rewrite] [--depth quick\|standard\|deep] \| init --accept [<proposal id>] \| refresh \| reset [--yes] [--all] \| wiki [<query> \| --changed \| generate [--depth simple\|medium\|detailed] [--pages <N>] [--confirm] \| update [--pages <N>] [--confirm] \| continue [--pages <N>] [--confirm] \| stop]]` | Context hub: bare `/context` opens the context window overlay; `board` toggles the context board beside the fullscreen transcript (`Alt+K`); other subcommands compact (refused while a turn is active), recall, recover a paused handoff, init, refresh, reset, and manage the project wiki (`wiki` queries by token or `--changed`, or runs `generate`, `update`, `continue`, or `stop`, with `--confirm`, `--depth` on `generate`, and `--pages <N>`). `init --accept` writes a reviewed proposal as `pancode context init --accept` does. `reset` asks in a chooser; `--yes` and `--all` give the confirmation as flags for hosts without one. Alias: `/init` runs `/context init` |
| `/compact` | `/compact [instructions]` | Alias for `/context compact [instructions]`. Instructions bind the summarizer and are kept verbatim as an operator note; refused while a turn is active, see [Context continuity](context-continuity.md) |
| `/fleet` | `/fleet [collectives \| run [--var <key=value>] [--resume <runId>] <playbook> [task] \| share [runId]]` | Open the in-process Agents hub (workers, collectives, and coding peers grouped by Needs input, Running, and Completed), open `collectives` beside Fleet Runs, run a playbook with an approval preview, or share a worker result with the main agent. `--resume` validates the prior root against the plan and shows replayed steps in the preview. Bare `share` picks the newest finished run you started. Configure fleets with `/settings workers`. |
| `/decisions` | `/decisions` | Show settled interview decisions and operator revisions |
| `/research` | `/research [<id>] \| /research new\|list\|start\|status\|show\|report\|resume ...` | Open this project's research campaigns; Enter opens one campaign's timeline, the same lines `pancode research status` prints. `new` opens a composer, `start` takes the flags of `pancode research start` and runs the hill-climb live, `report` runs the bootstrap regrade audit and `resume` continues a stopped campaign |
| `/arena` | `/arena new\|list\|standings\|show <match-id>\|vote <match-id> <A\|B\|C\|D\|tie\|both-bad>\|run [--contender <connection/model>]... <prompt>` | Run one prompt on 2 to 4 models side by side, vote blind, then see who was who and the standings. `run` takes the flags of `pancode arena run`. Interactive terminal only |
| `/campaign` | `/campaign [<dir>] \| /campaign new [<prompt>]\|list\|show <dir>\|run [--routes <set>] ... <prompt>` | Open a roster campaign's matrix and compare its entries side by side; `run` takes the flags of `pancode campaign run` (including `--routes <set>`) and runs it live. Interactive terminal only |
| `/tasks` | `/tasks add [--note <text>] [--expect <path>] [--verify <checkId>[:<duration>]] <text> \| /tasks edit <id> ... \| /tasks reorder <id> --before\|--after <id> \| --top\|--bottom \| /tasks hand <id> [--session <id>] \| /tasks block <id> <reason> \| /tasks unblock <id> \| /tasks done <id> \| /tasks remove <id>` | Show the session board or manage project operator tasks; the verbs take the flags of `pancode tasks` |
| `/memory` | `/memory [seed]` | Inspect, promote, or seed task memory |
| `/remember` | `/remember [--for <duration>] <text> \| /remember scope session\|project\|global [capture-id] \| /remember undo [capture-id]` | Remember a fact, preference, rule or command for this session, this project or all projects (optionally expiring after `--for <duration>`), or move or undo the latest capture. Never starts a model turn. Typed `remember that ...` and `# ...` do the same; see [Tell PanCode what to remember](proactive-memory.md#tell-pancode-what-to-remember) |
| `/forget` | `/forget [--purge] <target> \| /forget undo [decisionId]` | Forget a remembered fact, note, lesson, or task-bank entry (`--purge` deletes immediately instead of keeping a 30-day undo window), or undo a recent forget. Never starts a model turn. |
| `/views` | `/views [filter] \| /views verify <runId>` | Browse session artifacts (transcript, accountability, evidence, finished runs by their sealed run record, dispatch runs, task ledger, workspace, tool output, protected artifacts, compactions, prompt manifests, the safety decisions in this session's telemetry journals, screenshots: one row per screenshot file a tool call named that is still on disk, drawn above its path where the terminal draws images, and `board`: every board view, previewed with the board's layout) and re-verify a run's seal. `o` on an artifact with a file shows its path, or in a VS Code family terminal opens it in the editor window (`[o] open in VS Code`). The providers live in `src/session-control/view-artifacts.ts` and `src/session-control/view-artifacts/`; ACP clients read the same artifacts, see [ACP](../architecture/acp.md) |
| `/board` | `/board [<view> \| hide \| close]` | Toggle the in-process Board panel directly inside PanCode in any terminal; `<view>` opens that view by id (`data`, `chart`, `experiment`) or title in any case, and `hide` or `close` closes the panel back to Chat. `/views board` lists the same views in `/views`. See [The Board panel](panes-and-files.md#the-board-panel). |
| `/web` | `/web` | Open this session in the local web view, reusing a running web service or starting a private one that ends with this PanCode; where no browser can open, print the plain address and `pancode gui --no-open --path /sessions/<id>` for a fresh signed-in link. Interactive terminal only, not over ACP ([slash-commands.ts](../../src/session-control/slash-commands.ts), [web-open.ts](../../src/interactive/web-open.ts), [PanCode on the desktop](gui.md#start-the-gui)). |
| `/thinking` | `/thinking [level]` | Set the chat thinking level; bare `/thinking` opens a "Thinking level" list of the levels this model takes, with the current one marked |
| `/model` | `/model [pattern]` | Open the model picker, or set a model by name. Enter in the picker and `/model <pattern>` apply the model to this session; `s` on a picker row saves it to `routes.main` for the project or globally |
| `/routes` | `/routes \| /routes use <set>` | Open the interactive routes overlay (`Enter` edit, `c` clear at scope, `w` why, `u` open the route set picker, `p` inspect and apply computed plan to user settings), or switch this session to a named set from `routeSets` without saving ([Routes](configuration-and-connections.md#routes)). Pressing `u` previews each preset's explicit or auto-summarized description and resolved role models (`main`, `coder`, `reviewer`, `scout`, plus optional `side` and `architect`, dimmed when inherited from wider layers), lists extra keys, warns when session overrides shadow keys in that set, and offers `Clear session route set` to drop the session set without removing individual session overrides ([routes.ts](../../src/interactive/overlays/routes.ts), [route-set-preview.ts](../../src/core/views/route-set-preview.ts)); `/routes use <Tab>` shows each set's summarized description and main-model hint. Over ACP, bare `/routes` prints the route sets and resolved standard roles, and `/routes use <set>` switches the session. |
| `/settings` | `/settings [area]` | Open the settings center, optionally at an area: `models`, `chat`, `workers`, `context`, `safety`, `workspace`, `advanced` (or `recent`); no other word opens one. In the settings center typing always filters, `*` pins the selected row and the arrows move. A second word after the area, and an unknown area, is a usage error. The `advanced` area ends with two rows that run on Enter: **Check setup** closes settings and runs the doctor, and **Edit settings file** opens your settings file or this project's in `$EDITOR`, including settings with no row, and checks the draft before saving. It creates the project settings file when the project has none, and carries project trust forward only when the saved file is exactly what you wrote. Aliases: `/login` and `/config` open `/settings models` |
| `/resume` | `/resume [id\|prefix\|name]` | Resume a past session on the route it last ran on. Exact ids take precedence, then id prefixes, then exact names. A unique match resumes directly; duplicate names or ambiguous prefixes open the picker with the text as its filter. Saved names lead picker rows and are searchable. The picker hides sessions with no model turn and shows status, age, turn count, folder and route; replay restores recorded turn durations. See [Resuming sessions](#resuming-sessions) |
| `/rename` | `/rename [name]` | Save a name for the current session without changing its id, conversation or route. Bare `/rename` proposes a short name locally from the conversation and saves only after confirmation, with no model call. Empty or whitespace-only names are refused. The name appears in the footer, session picker and exit summary. |
| `/new` | `/new` | Start a fresh session. While a run is active it cancels the run first and returns queued follow-ups to the editor. Alias: `/clear` |
| `/report` | `/report [bug\|feature\|question] [summary] \| /report status \| /report send [--all \| <draft>...] [--comment <n>\|--new] \| /report forget <id> \| /report security` | Preview, then send a bug report, feature request, or question to PanCode's maintainers; only `s` on the send step sends. `status` lists your reports and saved drafts, `forget <id>` deletes a saved draft, and `security` opens (when a browser is available) or prints the private security advisory URL rather than submitting a report directly. `send` reviews and sends one saved draft by id, or opens multi-ticket batch review when given multiple draft ids, `--all`, `all`, or no arguments (`--all` and `all` cannot combine with draft ids). On text surfaces (ACP and the desktop app), `/report send <draft>` also accepts `--comment <n>` to add to a matching open issue or `--new` to file a new report (mutually exclusive and valid only for a single draft id); in the terminal the review asks about matching issues directly and ignores those flags. See [Report a problem to the maintainers](troubleshooting.md#report-a-problem-to-the-maintainers). |
| `/handoff` | `/handoff <goal>` | Hand this session's working state to a fresh session for a stated goal |
| `/tree` | `/tree` | Open session tree navigator. Press `p` to filter by current cwd, `o` to cycle tree order or most recent first, `e` to label the selected entry, and `Shift+T` to toggle timestamps. |
| `/rewind` | `/rewind` | Restore workspace files from a snapshot PanCode took before its changes; `/tree` rewinds the conversation. See [Undoing file changes with /rewind](#undoing-file-changes-with-rewind). Alias: `/undo`. |
| `/fork` | `/fork [name]` | Pick an assistant turn to fork into a separate session, optionally naming it. Workspace files stay unchanged. |
| `/export` | `/export [--prompts] [path]` | Export a self-contained HTML transcript by default, to `.pancode/exports/<session-id>-<local date>.html` when no path is given; a `.md` path writes Markdown. An `exporting session <id>…` notice shows at once, before the file is written, so rendering a long session may hold input briefly; it ends with `wrote N lines to <path>`. `/export --prompts [path]` writes only your prompts in this session as Markdown, the same list `pancode session prompts` writes, to `.pancode/exports/<session-id>-<local date>-prompts.md` when no path is given. |
| `/attach` | `/attach [observe\|approve\|pair\|off\|handover <link-id>\|reclaim]` | Let another terminal on this host, or one reaching it over ssh, join this session through `pancode session attach <id>`. Works before the first turn as well, and `pancode --attach <observe\|approve\|pair>` opens attach at launch (also available over ACP, where bare `/attach` reads status and subcommands are session-only). Setting `session.attach` in user settings (default `off`) opens it automatically for every interactive session; an explicit `--attach` flag wins, and `/attach off` closes it for that session. Bare `/attach` reports status. The word is the most a client may hold: `observe` watches and can request a model-free `brief`, `approve` also answers approval cards and forwarded `ask_user` rounds, receives `page_operator` pages (`page`/`page.ack`), and sends `talk` check-ins through the `routes.comms` manager, and `pair` also steers the run or starts turns with plain text or comms `steer` (with single-flight talks and barge-in cancellation). `handover <link-id>` hands input control from the current holder to one live eligible link, and `reclaim` reclaims input control for the owner after confirmed holder loss. Every connect, answer and message shows here naming the client, and a card or question a client answered names it on the transcript. `off`, a session change or exit closes the socket (`live/<id>.attach.sock`, mode `0600`) and sends `bye` with the reason; there is no TCP listener and nothing is saved. |
| `/voice` | `/voice [status\|start\|stop\|cancel\|models\|words\|phone\|settings]` | Open the voice menu, check readiness, or control local dictation into the composer. Interactive terminal only, not over ACP ([slash-commands.ts](../../src/session-control/slash-commands.ts)). See [Local dictation and voice](#local-dictation-and-voice). |

The `/model` selector marks image-capable rows with `V` and spells out `image input yes` or `image input no` in the selected row's details. A completed `/model <pattern>` switch includes the same image-input state in its notice. The expanded dashboard's session capabilities always say `images yes` or `images no` for the active route. These states use the resolved deployment capability.

When a session with earlier images moves to a text-only model, the next turn shows a warning. PanCode replaces each historical image block with an explicit omission note in that model's request. The saved session keeps the original blocks, so switching back to a vision-capable model can use them again.

### Local dictation and voice

`/voice` is available in interactive terminal sessions (not over ACP). Bare `/voice` opens the voice menu, and `/voice status` shows the current state, trigger keybinding, recorder, engine, model, and platform requirements.

- **Dictation:** `/voice start` starts local dictation into the composer, `/voice stop` finishes listening and transcribes into the composer, and `/voice cancel` aborts without inserting text. `/voice settings` opens Keyboard settings to change the voice trigger key.
- **Model picker:** `/voice models` selects the pinned Moonshine model or a local streaming GGUF verified by SHA-256.
- **Saved words:** `/voice words` inspects, adds, edits, or removes saved dictation words and phrase expansions.
- **Phone line:** `/voice phone` inspects PanVoice phone status and redacted logs, runs opt-in setup or restart, or opens a read-only line.

### Subscription quota and session usage

`/usage` shows this session's token and cost accounting beside what the
connected subscription accounts report. `/cost` and `/status` open it too. It is a
live view of this session and of your accounts right now; `pancode usage
report` is the separate command for folding token and cost facts across past
sessions.

| View | What it shows |
| --- | --- |
| Activity | This workspace's recent session activity (a 26-week sparkline at standard output; at detailed output the full heatmap on a terminal of 30 rows or more, else the sparkline; nothing at compact), git changes, session cost and tokens with elapsed time (fresh and cached apart when every call measured both), a `Receipt` row, and a `Plan` row for the subscription window that binds first (the fullest reported window, then the earlier reset) |
| Accounts | Subscription and credit meters, every reported model group, reset countdowns and local reset times with an explicit time zone, stale or expired readings, and the funding pools this session's calls drew on with each pool's extra cost and API equivalent |
| Session | Recorded token and cost totals, the economics receipt and its evidence, verified outcomes with tokens and cost per outcome (see [Exit summary](#exit-summary)), cache traffic, reasoning, and the background-call categories (side questions, handoffs, pre-warms, memory steps) |
| Models | Each model's share of recorded processed tokens, including cache traffic, plus its detailed token and cost breakdown |
| Workers | Active and recent runs, recorded tokens and cost, context usage, and the shared account limit when the local credential owner is known |
| Health | Telemetry journal losses, event-loop lag, transport, quota, route and System One breakers, with System One's status lines when it runs. Compact output shows only the rows that are not healthy, so a healthy session reads as its summary sentence alone; detailed output adds the sections with nothing to report and notes on what PanCode records |

Press 1–6, Tab/Shift+Tab, or ←/→ to change views; ↑/↓ or PgUp/PgDn to scroll;
Home/End or Ctrl+Home/Ctrl+End to jump to either end; and Esc to close. Each
view keeps its own scroll position while the overlay stays open.

#### The receipt

The Session and Activity views, the Details page's session row and the
exit summary's `cost` row carry one receipt line folded from the
session's [economics facts](../architecture/telemetry.md#economics-facts): the
extra cost to you, seat credits when a seat was debited, and the API
equivalent. A part no call measured or estimated is left out, and a partial
amount names the calls it covers (`API equiv ~$<amount> for <n> of <total> calls`). An
amount under a cent keeps its digits and never reads as free. On
the Session view and the Details page, a session on a subscription route opens the
receipt with the quota window that binds first among the accounts its calls
draw on. Activity names that window on its `Plan` row. A part that carries an
unknown, such as a window whose percentage or reset the provider did not
report, is drawn in a neutral tone and is not an error.

Press `e` on the Session view to show or hide the receipt's evidence. Detailed
output opens with it shown. The evidence lists the extra cost, the provider
charge, seat credits with whether the provider reported them or PanCode
estimated them, the API equivalent and the reference price rows it was priced
from, electricity, and the number of calls and runs behind the figures. A
declared pool fee belongs to its period, so it is never on a session's receipt.
`pancode usage report` lists each fee once per pool and period.

#### Used, and what a percentage describes

One direction in every view. A filled meter cell always means consumed
capacity, and every percentage counts what is used: Accounts labels its meters
`used`, and a footer or worker badge reads `weekly 9% used`.

Subscription percentages describe an account-wide provider window shared across
your sessions and devices. Session tokens and costs describe only what this
process recorded, and the two cannot be converted into each other. Context
occupancy is a third quantity again: it measures one request against a model's
window, not an account against its plan.

#### Where quota appears outside the overlay

The welcome header, the compact footer, the Details page, worker cards,
and fleet islands read the same cached readings the overlay does.

- The **detailed launchpad** carries a `usage` row, a meter beside the connected subscription summary cut to fit, or `no subscription window reported`, when its fact rows leave room for it. The compact and standard launchpads read no quota.
- The **compact footer** has two lines. Line 1 carries the working directory, the Git branch with a dirty marker, the context counter and tokens per second. Edits inside a submodule's checkout do not set the dirty marker; a submodule whose checked-out commit moved does. Line 2 carries one notice, tip, hint or urgent prompt on the left and, on the right, the active worker count, active skills and the selected model's weekly headroom. The weekly figure appears only when the account and model group are identifiable, and the footer never promotes an unrelated account's busier window in place of the selected model's.
- The Details page (`Alt+U`, cued `Alt+U details` on the footer) is one glance page: what PanCode is doing now, one
  context line, one spend line with the session ceiling, the workers with shared account
  usage under each live one, and live notices. Its heading names the running build
  (`0.9.0-dev@67b3247`, as the process title does) when the row has room for it beside the model. It is at most eight rows, a third of the
  terminal when shorter, and `Alt+PgUp`/`Alt+PgDn` scroll a longer workers list. Its last
  line names `/context`, `/usage` and `/fleet` for detail. The local machine block (CPU,
  memory, GPU, network and disk) is on the Health view of `/usage`, sampled only while
  that view is shown.

#### What PanCode does not claim

Worker badges are shared account headroom, not a measured per-worker share.
PanCode does not infer a worker's subscription consumption from its token counts or
from account deltas, and a badge appears only for a supported local credential
owner and the matching model group. Antigravity's Gemini group stays distinct
from its Claude and GPT group. Remote workers and generic transports stay
unlinked rather than being attributed to an account that may not be theirs.
PanCode's own `openai-codex` sign-in is separate storage from the Codex CLI's
`auth.json`, so a Codex CLI reading is never attributed to an `openai-codex`
worker.

Local inference is listed at `$0.00` with no subscription window consumed. No
saved-quota figure is claimed, because PanCode does not attribute tokens per
connection.

#### Reads, caching, and failures

Quota reads are read-only. They read stored credentials and never refresh a
token, write a credential, or start a sign-in. An expired credential is reported
as expired with the provider's own sign-in guidance rather than repaired.

A reading is cached for about five minutes and refreshed lazily when a view
that shows it is rendered, never on a background timer. A failed refresh keeps
the last good reading and marks it `STALE` rather than blanking the account. A
provider that reports no window for a period reports nothing for it: Codex sends
a weekly window and no 5h window, and the rows a provider actually
sent are printed instead of a fixed shape. Where a provider sends its own severity word,
that word wins over PanCode's thresholds.

Two credentials on one Anthropic subscription (an `anthropic-max` sign-in and a
Claude Code sign-in) report identical windows, so they are folded into one
account and the apparent budget is not doubled. Accounts that merely happen to
show equal percentages are never merged.

### Notes on individual commands

| Workflow | Behavior |
| --- | --- |
| `/model` and `/thinking` | Choose a model for this session (Enter), or press `s` on a picker row to save it for the project or globally. Cancel leaves the active route unchanged. See [routing defaults](configuration-and-connections.md). |
| `/btw` and `/draft` | Run side questions or candidate answers without tools or transcript changes. Calls still count in `/usage`. Candidates differ by sampling temperature, or by prompt angle for models that refuse a sampler, with one retry without `temperature` on an `Unsupported parameter: temperature` rejection. In `/draft`, `Enter` on a finished draft closes the overlay and appends its text to the composer below anything already typed, never sending it, and `Esc` closes without taking anything. |
| `/council` | Runs a roster declared under `fleet.rosters` of two to five read-only members: the roster named `default`, or the one `--roster` names. With no `--roster` and no `default` roster, the notice points at `fleet.rosters` in `settings.yaml`. A council is a plan-scale dispatch, typed or asked for by the model alike, so at `default` autonomy it shows the plan approval card before any member starts; at `yolo`, contained or unconfined, it runs without that stop. Its card's council row shows the vote tally and the synthesis run id; bare `/fleet share` shares that synthesis, and `/fleet share <runId>` shares it or an individual member explicitly. |
| `/run` | Start a worker or ACP peer as a managed run with a sealed run record. Its answer is separate from main-agent context until shared with `--share` or `/fleet share`. |
| `/handoff <goal>` | Review a bounded handoff document, then accept it to create a fresh session. The goal must describe a concrete continuation. |
| `/context` | Bare command opens the context ledger. Subcommands compact or recall session content and manage project context; see [Project context](#project-context). |
| `/tasks` | Inspect session tasks and the durable project task inbox. Live work leads each section: started, waiting on its dispatched runs, blocked, then pending, and each row keeps one line of its latest note. Open operator tasks come first, and the done and dropped ones fold into one row that `Enter` opens and closes. ↑/↓ select a row, Tab and Shift+Tab jump between sections, and a board taller than the dock scrolls to keep the selection in view, pages with PgUp/PgDn, and shows its position. Mouse wheel scrolls a windowed board, and clicking a row selects it (clicking an already-selected settled or artifact row toggles or opens it). `a` adds an operator task; `h`, `d` and `x` hand, finish or drop the selected one. Acceptance checks travel with handed tasks; receipts show whether they passed. |
| Unknown slash command | Rejected before model submission; nothing runs and the draft stays in the composer to correct. A near miss names the closest command, by the palette's own matching or within two typed letters of a name or alias: `/stauts is not a command. Closest: /status (runs /usage). /help lists them all.` Use `\/text` to send text that begins with a slash. The command list is [above](#interactive-slash-commands). |

The command spellings and arguments are the [slash-command registry](../../src/session-control/slash-commands.ts); this table calls out only session workflows that need explanation.

### Keys in list overlays

List overlays share one key model ([confirm-once.ts](../../src/interactive/overlays/confirm-once.ts)):

- **Move and page.** ↑/↓ (and `j`/`k` in Tree, Tasks, Decisions and Research) move the selection. PgUp, PgDn, Home and End move through Tree, Decisions, Research and the steering queue. PgUp, PgDn and Home page Fleet approval, Handoff and Drafts, where End jumps to the bottom only in Handoff, and PgUp and PgDn page an open run detail in Fleet runs.
- **Detail.** Tab opens the selected row's detail in Decisions, and opens a review path in the hub; Enter or `→` opens a fleet run's detail.
- **Action letters.** `x` is the destructive letter, and in Tasks (drop), the steering queue (remove), Memory (reject), Fleet runs (cancel), Decisions (supersede) and Interop (decline a proposal) it asks once: the rail shows `x again` to confirm, and any other key keeps the row. `x` also removes in the hub. Other letters: `o` orders the Tree, `m` steers a fleet run, `r` refreshes the hub, `R` restarts extensions in Extensions after asking once, and `s` sets scope in Interop.
- **Filters.** In Help, typing goes to the filter, even after an arrow key. A filter given with `/views <text>` clears on the first Esc, and the next Esc closes the viewer. In Interop, Esc first leaves a pending plan, then closes.

### Change the model with /model

To change the model, open `/model` and press Enter on a row to use that model for this session. Press `s` on a row instead to open the card that saves it for the project or globally. Cancel leaves the active route unchanged. `/thinking` changes the thinking level.

The picker (`/model` or `Alt+M`) opens on rows that are already built, and nothing loads, moves or redraws them until it closes. It first shows a short list in one fixed order: the active model, your favourites in settings order, recent models newest first, then each connection's default model. `Tab` shows every model, grouped by connection with the active connection first and the rest by id, and keeps your filter and the selected row. Typing filters the list shown: every word must appear in the model id, its display name, the connection or the runtime, and prefix matches come first. Each row shows the context window, the price per million input and output tokens (or `subscription`, `no charge`, `?` when unpriced), the capabilities `T` tools, `V` images and `R` reasoning, the data class, the connection and the runtime; narrow terminals drop runtime, then connection, then class, then price. `Left` and `Right` step the selected row's thinking level, and `Enter` applies the model with that level. `r` refreshes the selected connection and `R` all connections; the selected row stays selected. Otherwise model lists refresh in the background once after start and when the picker closes.

A pick made during a turn applies from the next turn, with one exception. When the request is still waiting on its first output, or sits in a retry countdown, and the new route fits it, PanCode moves that request to the new route instead of cancelling it, and a request in a retry countdown goes out at once. The move records no cancelled receipt, and the journal records `route_moved`. When the new route's context window is too small, it cannot read the turn's images, output has started or a tool is running, the pick applies from the next turn and the dialog says why ([overlay-model-selectors.ts](../../src/interactive/overlay-model-selectors.ts)). A session with history also hears that the new model starts with a cold prompt cache.

#### Use a bare model ID without a connection

You can type just a model ID with `/model <model-id>` instead of opening the picker. PanCode resolves the model against configured connections, trying an exact match before a substring match. Use `/model <connection>/<model-id>` to name the connection explicitly. If several models match, the resolver warns and selects the first match. The [model resolver](../../src/domains/providers/resolver.ts) defines the matching order.

### Ask a side question with /btw

Ask a side question with `/btw <question>`. The answer uses no tools, stays out of the session transcript, and still counts in `/usage`.

### Get candidate answers with /draft

Use `/draft <prompt>` to get a few candidate answers without tools or transcript changes. Press Enter on a finished draft to append it to the composer for editing; it is not sent automatically. Esc closes without taking a candidate. The calls still count in `/usage`.

### Run a worker and share the answer

Use `/run <agent> <task>` to start a worker as a managed run with a sealed run record. Its answer stays separate from the main conversation until you share it with `/fleet share <runId>` or start the run with `--share`. The same `/run` starts a configured ACP peer: a fleet agent wins a name both use, `acp:<id>` forces the peer (as does `pancode run --agent acp:<id>`), and flags a peer cannot honour (`--route`, `--host`, `--runtime`, `--tool-profile`, `--require`, `--worktree`) are refused rather than dropped.

### Resuming sessions

To resume yesterday's session, start PanCode with `pancode --resume` or enter `/resume` inside it to open the session picker. `/resume <id|prefix>` skips it: an exact session id wins, and otherwise a prefix that names exactly one session resumes that session directly. When the text matches no session, or several, PanCode warns (`no session matches <text>` or `<text> matches <n> sessions`) and opens the picker with the text as its filter. The command runs only while no overlay is open.

The direct path and the picker share one switch. Any in-flight chat settles first, the transcript is replayed along the session's active branch (a `/tree` pin wins over the newest turn), the footer and `/usage` totals are rebuilt from that branch, and the session continues on the route it last recorded. When the recorded working directory is missing or unusable, a working-directory fallback dialog offers **Continue here** (resume in the terminal's directory for this process so the footer, workspace probe, `/tree` snapshots, history and forks follow it, while leaving the recorded directory unchanged on disk so the next resume asks again), **Fork here** (copy into a new session in the terminal's directory and leave the original unchanged; offered when the session has a committed turn to fork from) or **Cancel**, which restores the previous session (or reopens the picker when there was none). When that reopened picker is dismissed with Esc after a boot resume, the session stays open as **Continue here** leaves it: it runs in the terminal's directory and asks again next time. A boot resume with `pancode --resume` offers the same dialog.

From the command line, `pancode --resume <id|prefix>` (also `--resume=<id>` and `-r <id>`) opens the interactive session on that session, resolved exactly as `/resume <id|prefix>` resolves it. When the text matches no session, or several, PanCode exits 2 before the TUI starts with `no session matches <text>` or `<text> matches <n> sessions`. A bare `pancode --resume` (no value, or the next token is another flag) opens the interactive session with the `/resume` picker open. `pancode --continue` (or `-c`) opens the most recent session for the working directory that reached a model turn, the session `pancode run --continue` picks; when there is none, a fresh session starts with one notice saying nothing was resumed. `--resume` together with `--continue`, and either flag before a subcommand, is refused with exit 2. `pancode --fork` with `--resume <id>` or `--continue` branches a new session from that one and never writes the parent. A headless turn appends to an earlier session with `pancode run --resume <id|prefix|name>` or `pancode run --continue` (see [Headless Session Continuity](#headless-session-continuity)). `pancode upgrade --restart` relaunches PanCode as a fresh session; `pancode --continue` picks up the last one. A clean exit prints the exact `pancode --resume <id>` line (see [Exit summary](#exit-summary)).

### Running setup with /config

`/config` opens `/settings models`: the settings overlay on Models, with the connections table first and the chat connection selected. It works during a turn and never leaves the TUI. **Add a connection** and a connection's edit action run the configure connection wizard in a TUI overlay, and **Connect by URL** runs Quick Connect there: an endpoint URL, a key only when the endpoint needs one, and a model from its live list, which chat then uses. The full-screen flow is `pancode configure` in a terminal.


## Keybindings

Three rules cover every key:

1. **Ctrl edits text and talks to the terminal.** Editing uses the `pi-tui` readline-style defaults with a few portable overrides (table below).
2. **Alt+letter runs a PanCode action.** `Alt+M` model, `Alt+L` the hub, and so on.
3. **`Ctrl+G` then the same letter runs the same action anywhere**, including terminals that never deliver Alt (stock macOS Terminal.app, some SSH and multiplexer setups). Actions too rare for a direct key live only in this menu, under their own letter.

`Shift+Tab` (thinking effort) is the one direct action key without `Alt`; its menu letter is `t`. `Alt+1` through `Alt+5` switch directly between the Chat, Agents, Tasks, Board, and Views panels (also `Ctrl+G` then `1`–`5`), and the `?` card shows them as one row. On an empty composer `?` shows a card of these keys, and `/help` lists every effective binding with its scope, source and conflicts. `/help` marks a key that does not arrive in this terminal.

`Ctrl+G` opens a visible action menu with no timeout: press a letter or digit, or use Up/Down and Enter. The menu lists only the actions that work in the current layout, so its seven viewport actions appear only in the fullscreen layout. It grows with the dock to show every entry and pages with PgUp, PgDn, Home and End. Unknown letters leave the menu open and keep the draft; `Ctrl+G`, `Esc` or `Ctrl+C` closes it without cancelling the turn, and a menu key switches panels or closes the open panel or queue navigator. Hints across PanCode spell each action one way: its direct key, or `Ctrl+G` and the letter when it has none. In a terminal that composes Option-letter as text, hints spell the `Ctrl+G` route instead while the action menu stays bound, so a hint names a key that can arrive. With `pancode.leader` disabled there is no menu route, and hints fall back to the Alt key.

<!-- keyboard-model:start -->
| Alt key | Menu letter | Action | Command |
| --- | --- | --- | --- |
| `Alt+M` | `m` | Model picker | `/model` |
| `Shift+Tab` | `t` | Cycle supported thinking effort for this session | `/thinking` |
| `Alt+O` | `o` | Cycle output detail: compact, standard, detailed | |
| `Alt+L` | `l` | Toggle the top-level hub | `/hub` |
| `Alt+I` | `i` | Manage tabs and panes in the PanCode window | |
| `Alt+K` | `k` | Show or hide the context board beside the fullscreen transcript | `/context board` |
| — | `e` | Focus the thread header: `←`/`→` move between the state, goal, config chip, `Open on the web` (shown only where a browser can open; opens this session in the local web view), folder chips, `+ attach` and sessions, `Enter` does what a click does, `Esc` returns to the composer | |
| `Alt+U` | `u` | Open the Details page (route, work, context and earlier alerts); press again to fold it | |
| `Alt+1` | `1` | Switch to the Chat panel | |
| `Alt+2 / Alt+W` | `2 / w` | Switch to the Workers panel: `2` is its strip position, `W` names it | `/fleet` |
| `Alt+3` | `3` | Switch to the Tasks panel | `/tasks` |
| `Alt+4` | `4` | Switch to the Board panel | `/board` |
| `Alt+5` | `5` | Switch to the Views panel | `/views` |
| `Alt+S` | `s` | Send now: interrupt the run with the draft, or flush the queue when the draft is empty; ordinary send while idle | |
| `Alt+Q` | `q` | Open the queue navigator over the queued messages | |
| `Alt+G` | `g` | Edit the expanded draft in `$VISUAL`/`$EDITOR` | |
| `Alt+C` | `c` | Copy the proposed approval command to the system clipboard | |
| `Alt+A` | `a` | Rotate through inline next-prompt suggestions on an empty composer | |
| `Alt+B` | `b` | Send the innermost running command or dispatch to the background | |
| — | `x` | Dismiss one notification | |
| — | `y` | Toggle default and yolo autonomy for this session. Lowering is immediate. Raising opens a review that starts on keeping the current level and changes it only on **Raise to YOLO for this session**; the first switch to yolo shows its acceptance card instead | |
<!-- keyboard-model:end -->

The panel keys work in any terminal, and the open panel's own key returns to Chat: `Alt+2` opens the Agents panel and a second `Alt+2` closes it.

`Alt+K` only shows and hides the context board; the draft keeps the keyboard. In the PanCode window, the native left sidebar (`Ctrl+Shift+B`) owns workspaces, projects, islands, and live tabs outside the TUI so PanCode's transcript and overlays keep the full terminal width. To drive the context board from the keyboard, choose **Focus context board** in the `Ctrl+G` menu (unlettered row, listed only while the board can show). A focused context board answers `↑`/`↓`, `j`/`k`, `Enter` and `Esc`, and the footer names it with what those keys do. One click in the chat or composer gives the keyboard back from the context board or the thread header. On the context board, `Enter` on **Inspect context** opens the read-only `/context` view and runs nothing. `Esc` returns to the composer with the board still shown; `Ctrl+C` does the same. Hiding a focused board, or a resize that leaves no room for it, returns the keyboard to the composer. When the composer holds a draft, `Ctrl+G` also lists an unlettered **Preview draft as Markdown** row (same view as `/preview`, without touching the draft).

The menu also carries the transcript entries: `z` undoes the focused editable field, `r` toggles transcript search, `p`/`n` page the transcript up and down, and Home/End jump to its bounds; previous/next prompt are reachable with arrows and Enter. The menu names its seven viewport actions in PanCode's own words: Search transcript, Page up, Page down, Top, Bottom, Previous prompt and Next prompt. Letters `d` and `j` are reserved for an active extension workspace.

On an empty composer: `?` key card, `/` commands, `!` shell command, `@` file mention, Down arrow the Agents panel (in the PanCode window, `p` on the Agents panel or the task board pops it out into a floating pane beside the chat, and a popped-out board comes back on resume), Right arrow the task board; the footer shows `↓ workers  → tasks` for the ones available. `Esc` stops a run; `Ctrl+C` twice or `Ctrl+D` on an empty idle composer exits; `Ctrl+Z` suspends (run `fg` to resume; unavailable on Windows, and it also works from an open overlay and from transcript search). `/tasks`, `/decisions` and `/tree` keep their boards behind slash commands; scoped model cycling keeps configurable action IDs and has no default key.

| Editor key or mouse action | Behavior |
| --- | --- |
| `Enter` | Accept completion first, otherwise send idle input or queue at the next steering slot |
| `Ctrl+J`, `Shift+Enter`, `Alt+Enter` | Insert a newline without sending |
| `Tab` | Accept inline next-prompt suggestion on an empty composer, or open/confirm completion |
| `Backspace`, `Delete` / `Ctrl+D` | Delete one character backward / forward (or delete the active selection); `Ctrl+D` exits only when the composer is empty and idle |
| `Ctrl+W`, `Alt+Backspace`, `Ctrl+Backspace` | Delete the previous word (Linux, macOS Option+Backspace, Windows Ctrl+Backspace) |
| `Alt+D`, `Alt+Delete`, `Ctrl+Delete` | Delete the next word (Linux, macOS Option+Delete, Windows Ctrl+Delete) |
| `Ctrl+U`, `Cmd+Backspace` | Delete to the start of the line (`Cmd+Backspace` under Kitty/CSI-u terminals; legacy macOS terminals send `Ctrl+U`) |
| `Ctrl+K`, `Cmd+Delete` | Delete to the end of the line (`Cmd+Delete` under Kitty/CSI-u terminals) |
| `Ctrl+X` | Clear the whole draft without stopping a running agent; `Ctrl+_` restores it |
| `Ctrl+_` (or `Ctrl+G z`) | Undo the last edit, paste, or cleared draft |
| `Ctrl+Y`, `Alt+Y` | Yank last killed text / cycle kill ring |
| `←`/`→`/`↑`/`↓`, `Ctrl+B`/`Ctrl+F` | Move by character or line |
| `Alt+←`/`→`, `Ctrl+←`/`→`, `Alt+F` | Move by word |
| `Home`/`End`, `Ctrl+Home`/`Ctrl+End`, `Ctrl+A`/`Ctrl+E`, `Cmd+←`/`→` | Move to line start / end |
| `Ctrl+]` / `Ctrl+Alt+]` | Jump forward / backward to a typed character |
| `Shift+Arrows`, `Shift+Ctrl/Alt+←`/`→`, `Shift+Home`/`End` | Extend keyboard selection (typing, paste, Backspace, or Delete replaces it; `Esc` clears it) |
| `Ctrl+P`/`Ctrl+N` | Prompt history, restoring the unfinished draft on return |
| `Ctrl+R`, `PageUp`/`PageDown`, `Ctrl+↑`/`↓` | Fullscreen transcript search (Enter/Up next/prev match, Esc/Ctrl+C/Ctrl+R closes), paging, and previous/next prompt |
| `Esc` | Close completion, glance, dictation, steer target, or next-prompt suggestion first; then stop an active `!` command or running turn (keeps draft); otherwise clear active editor selection |
| `Ctrl+C` | Close open menu/search/context board/overlay or stop `!` command; otherwise clear a non-empty draft (keeps any running turn, undoable with `Ctrl+_`); on an empty composer, stop a running turn or press twice while idle to quit |
| `Mouse wheel` | Scroll an overflowing draft (same acceleration and 5× `Alt+wheel` as the transcript); a short draft passes the wheel to the transcript |
| `Left click / drag / double / triple-click` | Move cursor; drag selects characters (auto-scrolling at edges); double-click selects a word (same joiners `/-+\~_.:` as the transcript); triple-click selects the logical line; releasing a selection auto-copies expanded text and flashes confirmation |
| `Ctrl+left click` | In fullscreen chat (without `Alt`/`Shift` and without dragging), open an OSC 8 hyperlink or plain wrapped `http(s)://` URL through `BROWSER` or the local platform opener; blocks unsafe schemes, refuses over SSH or headless Linux without a display server (except WSL with `wslview`), and flashes a status notice ([Opening links with Ctrl+click](keyboard-and-terminals.md#opening-links-with-ctrlclick)) |
| `Right-click` | Paste from the system clipboard into the draft (replacing any active selection, skipped in terminals that paste natively on right-click) |
| `Click empty composer suggestion` | Rotate inline next-prompt suggestions |

Reviews, model-scope choices, permissions and interviews own their input. They
expose no global send, navigation, background or quit actions. The top-level hub,
model, tree and Workers scopes can expose their owner toggle; editable fields
expose semantic undo. Nested hub reviews must finish or cancel before the
browser toggle becomes available. Permission deletion never resolves a user
submit binding. Enter allows only when its defined empty-draft condition holds,
and not in the first 400 ms after a permission card opens, so an Enter typed for
the prompt cannot allow a card unread; the `[Enter] allow` row is dimmed until
then, in the same words. Legacy LF/Ctrl+J is indistinguishable from Enter in
these single-line scopes.

**Mouse wheel.** In fullscreen the wheel scrolls the transcript and follows its speed: one row for a single notch, up to six on a fast spin, and five times that with Alt held. An overflowing composer draft scrolls with the same acceleration and 5× `Alt+wheel` multiplier, while a short draft passes the wheel to the transcript. While any overlay is open the wheel still scrolls the transcript and never moves a list choice; choices move on keys only (`src/engine/application-input-tui.ts`). Pointer movement and window focus never count as keys, so a nudge of the mouse between two `Ctrl+C` presses does not cancel the exit, and the key card, the action menu and overlays do not react to it. Inside tmux, zellij and screen, PanCode tracks the mouse only while a button is held. An interview (an `ask_user` round) also turns off mouse tracking and alternate-scroll mode 1007 while it is visible, so the terminal selects and copies text natively and does not turn the wheel into arrow keys that would move the interview's choice. Mode 1007 and mouse tracking return when the interview closes or is hidden (`src/engine/instrumented-tui.ts`).

**Selecting and copying in fullscreen.** A mouse selection in the transcript copies what was written, not the screen. A wrapped paragraph, list item or prompt line comes out as one line and a wrapped code line as its source line, and the turn glyph, the gutter, the prompt bar, the code indent and the `↪` wrap mark stay out. Tables copy as drawn, and a tab copies as three spaces. Wrapped Chinese, Japanese and Korean text copies with no space added at the wrap and with the spaces between Korean words kept; Korean wrapped within a few characters of bold or code markup can still gain a space inside a word. The composer follows the same word-selection joiners (`/-+\~_.:`), auto-copy on release with flash confirmation, and right-click clipboard paste (replacing any active selection, skipped in terminals that paste natively on right-click). You can select and copy while transcript search is focused or an overlay is open, and click the search box's buttons. A selection in the transcript beside an overlay copies as written too, and a drag over the overlay's own cells copies its screen rows without moving or confirming a choice. A selection is dropped when the terminal's width changes, because the text re-wraps, and when the transcript scrolls under an overlay. A resize keeps a scrolled-up view near its place in the transcript. While the transcript is scrolled up, click `↓ latest` at the right end of the composer rail to return to live output. With a menu or decision open, the marker appears when there is room beside its controls. Search matches use the theme's colors. Regular mode leaves selection and copying to the terminal.

Bracketed paste is literal and never submits, executes a slash or shell command,
or confirms a modal. Submission needs a later deliberate key. External editing
receives expanded paste text and preserves the draft on failure; returned text
and recovered queues retain literal bang provenance. Input arriving during an
asynchronous send expansion remains in the composer. Explicit release events
are ignored before application or viewport actions. Repeats may edit, navigate
or scroll; they cannot repeat send, toggle, cycle, confirmation, cancel or exit.
Legacy streams cannot distinguish every held-key repeat.

**Overrides.** Keep overrides in `interface.keybindings`. An explicit `[]` disables both direct access
and the action's menu letter. Rebinding a direct key never moves its menu letter, and
`leader: []` disables the menu. Unknown action IDs and effective conflicts produce
a diagnostic; shipped fullscreen viewport keys that intentionally shadow unchanged
editor defaults carry no conflict tag, while user rebindings can still conflict.
Edits reload routing, components and hints together and cancel a pending menu, and
no preferences are rewritten. Inside the queue navigator `a` restores every queued
message to the composer; `pancode.message.dequeue` has no default and can be bound
to do that from the composer.

**Terminal delivery.** On stock macOS Terminal.app, Option may compose text;
`Ctrl+G` and the same letter work without changing that setting, and PanCode's hints spell that route there unless the action menu is disabled. A temporary profile with
Use Option as Meta enabled permits direct Alt keys. Under Kitty and CSI-u terminals on macOS, `Cmd+Backspace`, `Cmd+Delete`, and `Cmd+←`/`→` (`super+*` bindings) work alongside `Ctrl+U`, `Ctrl+K`, `Ctrl+A`, and `Ctrl+E`; legacy macOS terminals send `Ctrl+U` for `Cmd+Backspace`. Windows Terminal/WSL2 can
retain native Alt+Enter, Alt+arrow, clipboard, Find and zoom controls. Ctrl+J
is the portable newline. Node raw mode normally disables flow control and
signal generation; an SSH/mux or terminal UI can still intercept keys, so
`Ctrl+G s` is available if Alt+S does not arrive. In the fullscreen interface, copying a selection tries the platform's clipboard tools in order (the native clipboard on macOS and Windows, then `wl-copy`, `xclip` or `xsel` on Linux, `clip.exe` or `powershell.exe` on Windows and WSL, `pbcopy` on macOS) and flashes a confirmation only when one of them reports success. When none does, it still sends OSC 52 and the flash reads `Copy unconfirmed: <reasons>; OSC 52 sent`, because no terminal acknowledges OSC 52. Over SSH the local tools are skipped, because they would write the remote machine's clipboard, unless X11 is forwarded, which allows `xclip` and `xsel`; without forwarded X11, OSC 52 is the only path and the flash reads `Sent to terminal clipboard (OSC 52)`. A remote multiplexer or IDE daemon can drop the SSH markers PanCode looks for; set `PANCODE_CLIPBOARD_OSC52=1` to send OSC 52 even after a local clipboard tool reports success. Copies in quick succession renew one flash instead of stacking several. Native terminal window
controls remain upstream. PanCode does not own keys while an external editor or
the host mux holds focus. Physical Windows/macOS acceptance is separate from
Linux PTY and protocol tests; no terminal profile is installed automatically.

### What Ctrl+C does

`Ctrl+C` is not a single action. It resolves against the current input boundary,
first match wins (`resolveApplicationCtrlCAction`, [application-controller.ts](../../src/interactive/application-controller.ts)):

| State | What Ctrl+C does |
| --- | --- |
| An overlay owns input (transcript search, the hub, Settings, model picker) | Closes that overlay. It does not cancel a running turn and does not exit. Any armed shutdown is disarmed. |
| A permission card | Backs out one layer, as `Esc` does: it first closes open details, then open terms, and only then denies the parked call. It does not cancel the running turn and does not exit. |
| A `!` shell command running from the composer | Cancels that command. It does not arm shutdown. |
| Composer holds a non-empty draft | Clears the whole draft without stopping a running turn or arming quit. Undo (`Ctrl+_`) brings the draft back. |
| Streaming or running a tool | Cancels the in-flight run. The turn seals its partial output in ledger order and the session stays open. The press does not arm shutdown. |
| Idle with messages queued | Protects the queue and says how to recover it: the queue key (`Alt+Q`), then `a`. |
| Idle, empty composer, nothing queued | Arms shutdown on an empty composer. The footer counts down `Ctrl+C again to quit`. A second `Ctrl+C` within 3,000 ms (`APPLICATION_DOUBLE_TAP_MS`) exits. |

In a permission card, `Esc` first closes open details and then open terms, and from the card itself denies the one parked call. `Alt+X` stops the turn, because denying one call does not stop the model from asking again. A card whose answer outlasts the call (shell egress for an origin, session code consent, an MCP skill version, a browser grant) opens a review of that consequence on `Enter`; only `y` there allows, and `Esc` returns to the card. On a card for a sandbox escape (`unsandboxed: true`) whose only reason is leaving the sandbox, the action menu's `p` row approves it for this session over the exact scope the card names: the script files it runs (path and content hash), its working directory and its environment assignments, so a rerun of those unchanged files from that directory with that environment no longer asks, and an edited or other script still does. The action menu offers the same local actions: `Ctrl+G x` stops the turn, `Ctrl+G p` approves such an escape for the session, `Ctrl+G v` inspects available mutation details, and `Ctrl+G t` toggles terms while details are closed. These routes follow any rebinding of the menu key; unrelated global actions stay unavailable. Unprefixed letters typed while a card is open go to the composer, never to the card. Denying a permission card is a decision, not a dismissal:
the parked call is cancelled with `User denied this call at the permission
prompt. It will not run; no approval is pending.` (`User stopped the turn at
this call's approval card. It did not run, and the turn is over.` after
`Alt+X`), and a parked *worker*
permission resolves as `deny`. The session itself keeps running.

### Typing before PanCode has finished starting

Interactive startup mounts the editor before it loads its services, so the
composer accepts input from the first frame. Type and press Enter during
startup and the submission is held in a visible pending list, in order. When
hydration completes it adopts that same editor rather than rebuilding it, and
the held submissions drain once, in the order you sent them, through the
ordinary slash/bash/chat pipeline. A draft you have not submitted stays in the
composer with its cursor.

Before hydration, `Ctrl+C` also keeps the draft and uses the same three-second
double-tap window; another key disarms shutdown. Captured skill invocations wait
for any installation confirmation and reload before later submissions drain.
If a captured attachment read or installation is cancelled, its submission
remains available for recovery on exit rather than being acknowledged as sent.

If startup fails or you interrupt it before hydration finishes, the terminal is
restored and any pending submissions and draft text are printed to stderr rather
than discarded. `PANCODE_INSTANT_SHELL=0` opts out and waits for a fully
hydrated first frame. The seam is [terminal-lease.ts](../../src/interactive/terminal-lease.ts).

## Exit summary

A clean interactive exit prints a session summary on stdout after the TUI has stopped and the terminal is restored. In regular mode the input box, its rails and the footer are cleared first, so the summary follows the transcript. `interface.exitSummary` is `on` (the default) or `off`, and `interface.outputDetail` sizes the summary. A settings file that holds `auto`, `brief`, `standard`, `report` or `full` is refused. Change it under Settings → Chat and display → Transcript → Session summary on exit or with `pancode configure --section chat`. The setting reloads hot, so the next exit uses the saved value.

**When it prints.** The summary runs on the application's own shutdown path: `/quit`, `Ctrl+D` on an empty idle composer, and the idle double `Ctrl+C`. It is skipped in these cases:

- A teardown step failed. The failure is reported and no summary follows.
- A signal such as SIGTERM ended the process. Signals go straight to the termination coordinator.
- The run was headless (`pancode run`) or an ACP session. Only the interactive session keeps the snapshot.

A visit with no conversation (no assistant message finished, no tool call started, no worker was dispatched, and the session did not already hold a model turn) has no session to resume. With `on` it prints one row, `PanCode · no conversation this visit, so there is nothing to resume.`; with `off` it prints nothing.

**What "this visit" means.** The collector in `src/interactive/exit-summary-collector.ts` folds events as they arrive, so exit makes no provider calls. Its only reads at exit are the session ledger's in-memory index and the sealed records of the session's worker runs, which the `verified` row counts from. It starts when the interactive session starts and keeps counting across `/resume`, `/fork`, `/tree` and `/new`: turns, files and workers cover every session of the visit, and when the visit spanned several the turns name the current session's own share (`5 turns (1 in this session)`), while `tools` lists the current session's calls, its workers' included, and counts the other sessions' as `N calls in other sessions this visit`. Tokens, cost and model time come from the telemetry read model's live view of the session and cover every branch the session paid for; the model calls on the `work` row count this visit's own calls. A fork's `tokens` row counts only the calls the fork sent, but each of them resends the conversation it copied, so their input or cache read includes the parent's history up to the fork point. Wall time is measured from the start of the visit. When the read model has no view, those rows read `not available`.

**What it contains.** `src/interactive/exit-summary.ts` formats the snapshot and is pure. With `off` it is two lines, `To resume:` and then `pancode --resume <session id>` on a line of its own. With `on`, a terminal shows a titled rule, `◥▼◤ PanCode · session <name> · <id>`, whose right end reads `this visit` at standard and detailed and the wall time at compact. Rows follow in a label column, and the summary always ends with a `resume` label row followed by a standalone `pancode --resume <id>` line, with no label in front of it, so a triple-click copies a runnable command.

The output detail sets the most physical rows the summary takes, the title included: 5 at compact, 12 at standard, and at detailed the terminal height less two, at most 24. Rows claim that room in order: the title, the resume command, the disclosures, then the routine rows in the order of the table. At standard and detailed a section that does not fit shortens to its first rows and says how much it left out (`… 3 more kinds`, `… 5 more events · resume to inspect`), and a section with no room left is dropped. At compact each section keeps to one row and drops whole facts without a count.

| Row | compact | standard | detailed |
| --- | --- | --- | --- |
| `autonomy` | A yolo window: how long it ran, the calls it ran unasked, whether the safety judge or the read-streak gate ended it or a cap paused it, and the count of open decisions. Questions PanCode auto-resolved and permission asks that timed out and were denied while you were away ([Running long jobs unattended](#running-long-jobs-unattended)). | Adds the confinement (`contained yolo` or `unconfined yolo`) and the cap tokens. | Adds the last four open decisions. |
| `checks` | Workers that failed validation or whose record was compromised, failed `verify` checks, then unverified records of workers that changed files or whose writes no record settled; a read-only council member that changed nothing is not counted. | Same | Same |
| `hooks`, `git` | None | A git hook file or executable git config value that changed during the visit (`changed .git/hooks/pre-commit · added core.fsmonitor in .git/config`), and PanCode's own git that met that drift (`git worktree add without hooks (added .git/hooks/post-checkout)`, see [PanCode's own git](../architecture/safety-model.md#pancodes-own-git)). | Same |
| Totals, unlabelled | Session tokens (fresh and cached apart, `12.4k fresh + 180k cached tokens`, when every call measured both), cost, the last route, and the verified outcome count or `no judged outcome`. | None; the rows below carry these facts. | None |
| `work` | None | Turns, model calls, workers, files changed (each file once, a task worktree's file under the repository path it lands at, naming a worker whose writes no record observed), sessions when the visit spanned several, and compactions when there were any. | Same |
| `time` | None | Wall time and time in model calls. | Same |
| `tokens` | None | Input, output, cached, cache write and reasoning figures. | Adds the notes on what no call reported. |
| `cost` | None | The route-priced cost and the measured parts of the receipt: extra cost, seat credits, API equivalent. | Adds the parts no call measured. |
| `verified` | None | Outcomes, tokens and cost per outcome, or `no judged outcome · command checks are not counted`. | The full words when nothing was judged. |
| `cache` | None | None | The cached share of the session's prompt tokens and of its last turn, the figures `pancode telemetry cache` reports, and where a resumed transcript differed from the one sent before. Absent when no call reported its cache read. |
| `model` or `models` | None | Up to three routes and `+N more`. | One row per route with its call count; a model no call record names reads `no call record names it`. |
| `calls` | None | None | Calls per agent role. |
| `tools` | None | Tool kinds with their counts, most used first. | Adds the count of failed calls. |
| `workers` | None | The count per outcome, and refused calls when any. | One entry per worker: state glyph, agent, run id, and the outcome or record word it rests on. |
| `timeline` | None | None | Events with their `M:SS` offset into the visit. |
| `resume` | Always | Always | Always |

A worker that failed over counts once, by its last attempt, and a council's sealed report is not a worker, since it runs no model. Changed files are the paths that successful mutating tool calls and worker receipts reported, relative to the working directory when inside it. A command's side effects that no receipt names are not counted.

Under 72 columns the resume command wraps to the width rather than being cut, and under 44 columns each label stacks above its value. Without a TTY the rows are plain and unwrapped, and the title is one line, `PanCode · <session> · <meta>`, with no rule.

`Session verified` counts the session's verified outcomes across every branch, a fork only those recorded after it was forked and none it copied from its parent, and divides the session's processed tokens and cost by them, such as `2 outcomes · 2 reproduce or numeric-compare passes · 4,115 session tokens per outcome · cost not measured`. An outcome is a `verify` result whose `reproduce` or `numeric-compare` judgement passed, a worker run whose sealed record says PanCode's host verification passed, or a board task done with every required check observed passing. One verification is one outcome: the same check passing again on the same judged output is the same outcome, a worker run whose every host check judged output already counted as a pass adds nothing, and a done task counts only for a passing check that no other outcome already counts. A `command` or `perf-budget` pass is not counted. Processed tokens are input, output, cache read and cache write, the figure `/usage` shows as `processed`; reasoning is part of output and is not added again. Each share keeps its total's marks, so an unpriced route reads `cost not measured` and an estimate reads `~<amount> est per outcome`. With no verified outcome the row reads `no judged outcome this session; command checks such as unit tests are not counted`. The same figures are on the `/usage` Session view.

Cost reads `$0.00 free (local-native)` when every call was priced free on a local-native runtime, `$0.00 free (declared)` or `$0.00 free (zero-rates)` when every call was free by that connection's pricing rule, `$0.00 free (mixed)` when free calls named different rules, `$0.00 free` when no rule was recorded, a plain `<amount>` when every call had a price, and `~<amount> est` when it includes estimates. When some calls had no price it reads `<amount> +?` (`~<amount> +?` with estimates in it), and when no call had a price it reads `not measured`. A partial token or time sum reads `≥` with the number of calls whose value is unknown. These renderings come from `src/core/telemetry/render.ts`.

## Live Steering

While a run is active, a message you submit appears immediately below the active
transcript marked `sending` while staging and `queued` once held in PanCode's
steering queue ([queue-tail.ts](../../src/interactive/chat-panel/queue-tail.ts)).
Up to three queued preview blocks render below the transcript in canonical order
(with a `+N earlier` indicator when more wait ahead of them), backed by the same
steering queue that the Steering Queue panel and queue navigator (`Alt+Q`) edit,
relabel, reorder, or remove. Every queued message bound for a slot is handed
over together, in delivery order; contiguous operator entries land before one
model call as one framed user message, while a peer entry stays separate. There
are three modes, chosen per message; the default is next slot.

| Mode | Key | Delivery |
| --- | --- | --- |
| Next slot | `Enter` | Between tool batches, mid-run. The agent keeps going and reads every queued message before its next model call. While a pure wait (`monitor` wait/collect or a detachable attached `dispatch`) is running, a pending next-slot message wakes it cleanly without cancelling background workers. A message typed during the run's final model call is handed over at the end of that call, so the run carries on with it instead of ending. |
| End of turn | `t` on the entry in the queue navigator, or ACP mode `end-of-turn` | When the whole run settles and PanCode would hand control back. A turn is the whole run, not one model round. |
| Send now | `Alt+S` or `Ctrl+G` `s` | Cancels the in-flight work the way `Esc` does (generation aborts; a running bash child gets SIGTERM, then SIGKILL), waits for the cancelled run to seal its tool results in ledger order, then submits the draft as a fresh prompt. Anything already queued stays queued and lands at the new run's first slot. With an empty draft, Alt+S flushes the queue, running or held: the leading contiguous operator entries go out together as one framed prompt (a peer or constrained template entry stays separate). While a tool call is running, Alt+S asks whether to stop it or to send after it finishes; waiting queues the message ahead of everything else. |

A prompt template that sets `allowed-tools`, typed with `Enter` while a run is active, is never handed into the running turn, because its tool limits would not apply there. It is queued as a follow-up that keeps its typed line and its limits, and when the run settles it starts as its own turn, ahead of any yolo continuation. Clearing it, or moving it back to the editor, returns the typed line. ACP and headless runs still refuse such a template while a turn runs. Send now refuses a `/name` that expands to no template, as `Enter` does, instead of sending the literal line to the model.

### Queued messages after a stop

An operator stop (`Esc` or `Ctrl+C` on a running turn, or `Alt+X`) ends the run and sends nothing.
At a permission card, `Esc` denies only the one parked call, so the run and its queue go on. A loop-guard stop and a cancelled job keep their own settlement.
After an operator stop, queued messages stay in the panel as separate entries, in order, and a notice
says how many wait and which keys act on them. `Alt+S` with an empty composer
sends the leading contiguous operator entries in delivery order as one framed
user message (a constrained template stays separate as its own turn). A new
prompt takes them at its first slot. `Alt+Q` then `a` restores them to the composer. A peer's or other
machine-origin entry is dropped with a notice instead of being held.

A message you submit after the stop, while a slow tool is still dying, is the
prompt it would have been had the tool died sooner: it is sent when the run
settles, and the held entries take its first slot. Pressing `Esc` again holds
it with the rest.

A loop-guard or tool-budget stop was not your choice, so your queued messages
are delivered as a fresh prompt when the run settles. If a prompt never starts,
for instance because its connection is gone, the entry it carried returns to the
head of the queue and the notice repeats. A local shell line or `/tree` move
keeps the queue. Changing session returns it to the composer with a notice.

### The queue navigator

`Alt+Q` opens the queued messages as a list. `Up`/`Down` select, `Shift+Up`/
`Shift+Down` move an entry, `e` takes it back to the editor, `x` removes it,
`t` flips it between the next slot and the end of the turn, `Enter` sends the
selected entry now and keeps the rest queued, and `a` puts everything back
in the editor. The panel shows each entry's slot word,
how long it has waited, and advisory marks: `!` when a reading found it urgent,
`·t` when steering triage relabeled it. Steering triage is experimental and
off by default (`chat.steering.triage`): when on, a bound System One route or
else a side model reads the queue once it has settled, moves an unrelated task to the end of the turn unless you
set its slot yourself, and may interrupt the run on a confident stop. A label route never interrupts.

### The same three modes against a background worker

The table above describes the main agent. Against a dispatched worker the three
modes are not symmetric:

- **Steer** reaches a worker. `@<agent> <text>` sends the message across the
  worker channel; the worker acknowledges it and keeps running.
- **End of turn** does not. A worker has no follow-up queue, so a new goal for
  it is a new dispatch.
- **Send now** is refused while an attached dispatch is running, for the reason
  given below. Cancel the worker itself with `Esc`, which stops the run and
  still leaves a sealed run record.

Send now is refused in two states and the message is queued at the head of the
queue for the next slot instead, with a notice saying why: while an attached
dispatch is running (the abort would kill the worker's run with no run record;
steer it with `@<agent>` or cancel it with `Esc`) and while a permission ask is
parked (it is already waiting on you). A message that arrives only after the
run's final turn has settled is resubmitted as a fresh prompt, each queued
entry as its own message. Headless `--steer-channel` lines are always next-slot
steers.

Explicitly addressed worker steering stays addressed to that worker. A stale,
completed, ambiguous or unavailable target produces a notice and preserves the
draft; it does not become a new main-agent prompt. The late-steer resubmission
above applies to an unaddressed steer for the main agent.

For running dispatches, the editor also accepts:

```text
@<agentId-or-runId-prefix> <steering text>
```

PanCode resolves the token to an exact agent id first, then to a run-id prefix,
and forwards the text to an HTTP or SDK worker's steering channel. File-looking
tokens such as `@package.json` are rejected so ordinary repository references
do not accidentally become steering requests.

The Agents panel (`/fleet`, `↓` on an empty composer, or `Alt+2`) makes this control path discoverable: use
Up/Down or `j`/`k` to select a run, `m` to close the panel and prefill its
exact `@<runId> ` steering prefix, and `x`, pressed twice, to cancel a live worker or queued
retry. `Enter` or `Right` goes one layer in, to the selected run's detail and then its live `feed.jsonl` stream full-panel (with automatic retry and fleet-step follow), `Left` or `Backspace` one layer out, `r` marks every failure the panel lists read, so the Fleet band stops counting them, `p` (in the PanCode window, once the session has started) pops the Agents board out into a floating pane beside the chat that restores on resume, and `Esc` leaves the stream or folds an open detail before closing the panel. Mouse wheel moves the selection (or scrolls an open detail pane or live stream under the pointer), and clicking a run or hidden tab selects it (clicking the selected run toggles its detail). At narrow widths, the footer prioritizes available steer/cancel actions over navigation and detail hints; Enter still expands the selected card. Completed runs offer no steer/cancel actions. A steer first reports `queued`; only the worker's
`pancode_steer_received` acknowledgement reports `received`. Single-shot
subprocess runtimes and ACP delegation do not expose a live steering channel
and are labeled accordingly.

## Operating Posture and Autonomy

PanCode has two autonomy levels. **default** contains shell work in an OS sandbox, snapshots before destructive steps, and has a safety judge review what escapes containment before anyone is asked. **yolo** is for work you leave running: ordinary tool calls do not wait for you. It is contained by default, so the sandbox, snapshots and safety judge stay on and a call `default` would ask you about is refused back to PanCode. Unconfined yolo (`safety.yoloConfinement: unconfined` in user settings, with its own acceptance) is the skip-permissions mode: ordinary calls do not ask, while the floor of catastrophic actions, rules in an approved `.pancode/safety.yaml`, the run's ceilings, and operator-only settings confirmations still hold. Set the level in `/settings`, `pancode configure`, with `--autonomy`, the leader-key `y` toggle, or an ACP client's mode. `--turn-mode proposal` is workflow guidance, not a read-only permission boundary; use `--allow-tools` when execution must be restricted. An attended interactive session can preview and apply a PanCode settings change or rollback with `configure_pancode` at both `default` and `yolo` autonomy; applying or rolling back always shows you an operator approval card that auto-denies if unanswered (bounded even when `safety.unattendedAfterMs` is `0`), and workers are denied every settings confirmation. See the [settings reference](configuration-reference.md), [safety model](../architecture/safety-model.md), [Bash policy](tool-usage.md), and [information flow](information-flow.md) for source labels and approved destinations.

### Choosing an autonomy level

| Level | Choose it for | What happens |
| --- | --- | --- |
| `default` | Everyday work, attended or left running. | Workspace edits, and file edits inside the scratch roots, run. With a sandbox backend, `bash` and `run_script` run inside the main-session sandbox without asking: the workspace, the scratch roots and a private sandbox cache are writable while your own `~/.cache` and `~/.npm` stay read-only, credentials, credential variables, secret files such as `.env` and the SSH agent are hidden, new local Unix sockets are refused, and the network goes through PanCode's egress proxy, which asks once about a host you have not allowed. In a Git work tree, destructive workspace operations such as `git reset --hard` or `rm -rf build` run after a workspace snapshot. A call that leaves the sandbox, publishes, writes a git hook or config file, or trips a damage-control rule goes to the safety judge, which runs it or refuses it against your own messages. You are asked only when the judge has no verdict, after it has blocked repeatedly, or for decisions only you make: project settings, fleet routing, hub installs, plan-scale dispatch and `ask_user` questions. |
| `yolo` | Long jobs that should not stop for approvals, interviews included. | No approval card waits for you, but PanCode still asks you questions: an interview a skill runs (such as `plan-interview`), the close of a plan you asked for, and choices only you can make reach you as at `default`. A question nobody answers within `safety.unattendedAfterMs` closes with no option chosen (an outward one, or one whose recommended option leaves the workspace, is answered that the step is not approved, and an `operator_only` one has no window and waits for you). At yolo that window is never unbounded: `0` reads as 300 seconds. Once a window lapses with no key pressed since, later questions wait at most 30 seconds until you type again. Your own answer counts as your words for the safety judge, so a push you approve on a question can run. Yolo is contained by default: the sandbox, snapshots and safety judge work as at `default`, dispatch plans and pipelines run without the plan approval, and any other call `default` would ask you about is refused back to PanCode instead, so the job keeps going without it. An outward step (a push, a publish, a request that sends data) runs only when your own message or your answer to a question names it. Unconfined yolo (`safety.yoloConfinement: unconfined`, which has its own one-time card recorded as `safety.yoloUnconfinedAccepted`) is the skip-permissions mode for a container or another disposable environment: nothing asks and commands run unsandboxed as you, with your credentials, whatever `safety.sandbox` says. The footer shows `YOLO · contained` or `YOLO · UNCONFINED`. The floor still blocks deleting or overwriting `/`, your home directory or a system tree, `mkfs`, `wipefs`, writes to a block device, fork bombs, writes into PanCode's own config, state and trust records, and reads of its credential store. The first interactive switch shows a one-time acceptance card, recorded as `safety.yoloAccepted`, and yolo is refused as root outside a container. |

The launchpad names the level and what it does here: `Default · auto in workspace`; `Default · auto edits · no OS sandbox` when no OS sandbox backend is available, where edits run without asking and shell commands keep their approval path; `Default · auto edits` before the sandbox probe has answered; `YOLO · contained · never waits`; or `YOLO · UNCONFINED · never asks`. At `yolo` the footer reads `YOLO · contained`, `YOLO · contained (no OS sandbox)` (`YOLO · no sandbox` when narrow) or `YOLO · UNCONFINED`.

Workers you dispatch inherit the level inside their own sandbox. At `default` the ordinary asks of native local workers go to the same safety judge (`fleet.permissions.mode: judge`); at contained `yolo` workers are dispatched as at `default` and their operator-only asks are denied; at unconfined `yolo` workers run the yolo way inside their dispatch scope. The exact rules are in the [safety model](../architecture/safety-model.md#what-runs-what-is-judged-what-blocks).

When a command fails because of the sandbox, for example because it needs a credential or writes outside the writable roots, PanCode can rerun it with `unsandboxed: true` and `unsandboxed_reason`, and only you approve that rerun on its approval card (or via an operator-granted session scope); the safety judge never approves a sandbox escape. A directory your scripts and file edits should always be able to write belongs in `safety.scratchRoots` in your user settings. `pancode doctor` shows whether this host contains shell commands and where they may write.

### Metered API call guard

`safety.meteredCalls` (user settings only, hot-reloaded; default `ask`, choices `ask`, `allow`, `deny`) gates pay-per-token model calls before model inference or worker spawn ([metered-approval.ts](../../src/domains/scheduling/metered-approval.ts)). Under `ask`, before a session sends its first metered call on a connection, PanCode shows an operator-only **Metered connection** card naming the connection, runtime, model, caller origin, pricing basis (connection rates, catalog estimate, provider-reported, or unknown), and current session priced spend against `safety.limits.sessionCostUsd` with a spend breakdown when session spend is above zero.

The card offers **Allow once** (covering one request, or one worker attempt), **Allow for this session** (covering that connection for the rest of the session while its runtime, endpoint, and billing identity stay unchanged), and **Deny**. Unattended and headless runs cannot answer interactive approval cards, so `ask` refuses metered calls there unless `safety.meteredCalls: allow` is set in user settings. Setting `safety.meteredCalls: deny` refuses metered calls even if a connection was approved earlier in the session.

### Undoing file changes with /rewind

In a Git work tree with `safety.snapshots: auto` (the default), PanCode writes a private snapshot of the work tree before the first change of each turn and before every destructive command, branch delete or `git reset` to another commit. Each snapshot also pins HEAD and your stash entries, and a branch delete pins the branch it removes, so `git gc` keeps those commits. Snapshots and pins live under `refs/pancode/snapshots/<session>/` and never touch your index, HEAD or branches. Ignored files, untracked files over 16 MiB and nested repositories are not captured.

`/rewind` lists this session's snapshots, newest first, with how many files each differs from the workspace by. `Enter` previews what a restore would change. Confirming takes one more snapshot first, so the rewind itself can be rewound, then restores modified and deleted files and removes files the snapshot did not have. Ignored files are left alone. A rewind never moves refs: the details list a snapshot's pinned refs, and the preview marks each one still in place, moved since or gone, with the command that brings it back, such as `git branch <name> <sha>` or `git stash store -m <message> <sha>`, for you to run. Wait for a running turn to finish, or stop it, before rewinding. `/rewind` restores files; `/tree` moves the conversation.

### Telling the safety judge about your environment

The judge reads your messages in this session and the proposed call, never the agent's reasoning or tool output. It blocks destroying data outside the workspace and scratch roots, publishing, rewriting shared history, sending secrets to unrelated hosts, changing shared or system configuration, weakening PanCode's safety, killing processes the session did not start, mass cloud deletes and running code fetched from the network, unless one of your messages names that action. Facts it cannot infer go in your user `settings.yaml`:

```yaml
safety:
  judge:
    environment:
      - "Shared HPC cluster; /scratch/$USER is mine to create and delete in."
      - "The staging database on db-staging.internal is disposable."
    allow:
      - "restarting the dev containers this project's compose file defines"
    deny:
      - "anything that writes under /projects/shared"
```

`environment` lines describe your machine in your own words. `allow` and `deny` lines add rules to the judge's defaults. `routes.judge` (or `routes.side`, with an implicit fallback to `routes.main`) picks the judge's route. `enabled: false` turns the judge off, so every such call asks you instead. These keys are honored only in user settings and apply at the next review.

### Running long jobs unattended

- **Attended, then walk away.** `safety.unattendedAfterMs` (default `300000`, 5 minutes) bounds how long an approval card or `ask_user` question waits in the TUI, at either mode; a GUI or ACP client's question waits the shorter of it and the client's request timeout. An unanswered card is denied and the turn continues on another route; an unanswered question closes with no option chosen, and an outward one, or one whose recommended option leaves the workspace, is answered that the step is not approved. An `operator_only` question, a choice only you can make, shows no recommended pick and no countdown in the TUI: PanCode can never answer it, so it waits for you. Settings-change approval cards and any permission card at `yolo` never wait forever: `0` reads as the 300-second default floor so an absent operator is auto-denied. Once a card lapses unanswered, an away latch caps later cards at 30 seconds until you press a key or answer a card. Pressing any key while the countdown runs stops it. When you come back, `/decisions` shows what PanCode denied or declined while you were away, and the exit summary's `Unattended` line counts it. `0` waits forever for ordinary cards at `default`.
- **Headless `pancode run` at `default`.** Containment, snapshots and the judge apply, and every ask the judge does not allow is denied at once. The judge reads only your prompt, so name the actions the job needs, such as "push the branch when tests pass".
- **Plan for what the sandbox refuses.** A contained command starts without credential variables and cannot open secret files or create local Unix sockets, so tools such as a local database client, Docker, the `tsx` CLI, X11 or D-Bus clients, and Python multiprocessing with the `forkserver` start method (the Linux default from Python 3.14) fail with `Operation not permitted`. PanCode reruns such a command with `unsandboxed: true`, which the safety judge reviews, so name the tools the job needs in your request. A variable the job must keep inside the sandbox, such as a registry token a build reads, goes in `safety.sandboxPassEnv` in your user settings; `safety.sandboxUnixSockets: allow` turns the socket refusal off. A git command that would run a hook changed during the session always asks you; a headless run, or an unanswered card after the timeout, denies it.
- **`pancode run --autonomy yolo`.** Nothing stops the run for approval. Contained (the default), a call the safety judge does not allow is refused back to the run, as at headless `default`. Unconfined, these still stop it or its calls: the yolo floor, your `safety.yaml` rules, the session cost ceiling and `--max-cost-usd`, `--timeout`, the loop guard, and the per-turn tool budget (`safety.limits.chatToolCallsPerTurn`, 60 by default), which blocks further calls and ends the turn 15 calls past that. At yolo a turn that reached the budget then continues with a fresh one, and this repeats until the cost ceiling or the loop guard ends it. A turn stopped by a loop guard lock, the hard tool-call ceiling, an identical-call loop stop, exhausted retries or a failed compaction gets up to 3 continuations per operator prompt, and the last two causes wait 1, 5, then 15 minutes first, or the provider's Retry-After if that is longer. Run it where an unattended command cannot damage the host. As root outside a detected container it exits 2; set `PANCODE_SANDBOXED=1` when the process already runs in a sandbox the detection does not recognize.
- **How an unattended reply reads.** In a headless run, and in any session at `yolo`, the final reply opens with its standing against the request: done, partly done or not done, naming any unmet part, and it says "Done" only when every part is met. Short Situation (what the request left unsaid), Actions (paths changed, commands run) and Results (expected against observed, then what is unverified) parts may follow when there is something to say.

### When a model stalls, loops or answers with nothing

- **A stream that repeats itself.** Once a streamed thinking or text block passes 4,000 characters, PanCode checks its trailing 12,000 characters every 1,024. A sentence or line of 30 characters or more repeated five or more times, with units seen three times covering 60% of that window, aborts the call. The first such loop in an operator turn is dropped from context and the model gets one nudge to act or answer, with a notice saying so; a second loop ends the turn and says why on the message.
- **A reply with a call written out, or with nothing in it.** A reply that writes a tool call into its text or reasoning instead of making one, or that ends with no answer and no call, is re-prompted with a reminder. The two share a budget of three re-prompts in a row: a real call resets the count, so a long turn that keeps recovering is re-prompted each time, while a fourth such reply back to back with no real call between them ends the turn. A turn that ends on a dismissed interview is not re-prompted.
- **A repeated failing call.** When the loop guard blocks or locks a repeat of a call that failed, the refusal restates that call's earlier error: its first paragraph, on up to two lines, without the echoed arguments. At yolo the continuation after a loop lock or stop quotes the same error and asks for changed arguments before any retry.
- **The per-turn tool budget.** The refusal at `safety.limits.chatToolCallsPerTurn` lists the turn's calls by tool, most used first, counting a gateway call as its capability, so a summary can say which step spent the budget.

## Dispatch and Built-In Agents

Use `pancode agents` to inspect the installed agent catalog and `pancode run --agent <id> "<task>"` for a non-interactive dispatch. In the TUI, `/run` starts a fleet worker, a configured headless coding peer or a configured ACP peer. `routes` and `routeSets` determine connection, model and host placement, while `fleet.*` governs limits and retries; worker execution and run records are covered by [Fleet dispatch](fleet-dispatch.md). Agent ids and recipe contracts are maintained in [Built-in agents](built-in-agents.md). See [Coding Agent Interoperability](interop.md) for peer setup and workspace choices.

## Environment Variables

PanCode-specific and ambient variables are listed in the [environment variable reference](environment-variables.md).

## Project Context

`PANCODE.md` is the project guidance file. Context operations are exposed through `pancode context` and `/context`; the maintained architecture and lifecycle details live in [Context continuity](context-continuity.md) and the [context engine](../architecture/context-engine.md).

### Codemap index

`pancode context index` builds the structural codemap and bounded orientation without model calls. `context map` derives an architecture map from that index. Pinned source citations require a clean repository and matching indexed bytes; dirty or unknown source state falls back to uncited seeds. `pancode context working-set --session <id|path>` inspects eviction, recall, and path observations for one session without modifying the ledger; see [working-set design](../architecture/context-working-set.md).

### Markdown wiki commands

`pancode context wiki` creates the optional model-authored wiki through the wiki-writer agent. `--status` is read-only; `--update` refreshes stale pages; `--retry-pending` retries pending pages. `pancode context refresh` rebuilds only the structural index; `context refresh --wiki` also updates an existing wiki and does not create the first one.

### code_nav modes

The read-only `code_nav` tool queries the local index. Its modes and argument schema are in [Tool usage](tool-usage.md).


## Output styles

`interface.outputDetail` selects how much evidence every terminal view shows inline. **Compact** shows outcomes: one row per event, the state, the result, the blocker and the next action, and nothing that only explains how the result came about. **Standard** adds the bounded evidence a reader needs to trust an outcome without opening anything: the facts beside each state and short previews of what changed. **Detailed** adds provenance and telemetry: routes, ids, token and cache accounting, trust records and longer previews. Detailed is still bounded; unbounded content lives in `/views`. The tier never changes what is true, what is blocked, what you may do, which keys work, where focus starts or where a widget sits: failures, warnings, waits on you and every choice of a decision card show at every tier.

**Alt+O** cycles **compact → standard → detailed → compact** and acknowledges the change in the footer (`Output detail: detailed`). Standard is the startup tier, so the first press reveals detailed. Cycling applies immediately to the current session, including startup chrome, streaming output, history and open background panels such as the Agents panel and `/usage` (see [TUI design](../architecture/tui-design.md#output-styles)). Save a preferred startup tier through **/settings chat → Output detail**, where the values read Compact, Standard and Detailed, or `pancode configure --section chat`.

| Content | compact | standard | detailed |
| --- | --- | --- | --- |
| Answers and user messages | Complete | Complete | Complete |
| Supplied reasoning | Marker | 3 rows, 1 before an action | 12 rows |
| Tool rows | Settled clean calls fold by family into one row: reads and searches (`explored`), knowledge lookups (`consulted`) and changes (`edited`). Commands, fetches, delegations, questions, failures, skill loads, auto-approved calls and cut or offloaded results keep their own rows. No durations. | One row per call; durations of 1 s and longer | One row per call; every duration; a row for the arguments the header does not show |
| Read and search results | None | None | 8 result rows |
| Live output of a running call | None | 6 rows | 16 rows |
| File changes | None | 8 structured diff rows | 20 structured diff rows |
| Agent shell output | None | 3 output rows | 12 output rows |
| Your `!` / `!!` shell output | 3 output rows | 6 output rows | 12 output rows |
| Workers | Outcome rows (see [Fleet dispatch](fleet-dispatch.md)) | Facts row and 3 answer rows | Telemetry, tool trail and 8 answer rows |
| Failures and refusals | Reason, up to 4 rows | Reason, up to 4 rows | Up to 12 rows |
| Reports (multiline notices, command output, extension results) | Title and counters on one row | Up to 8 rows | Every row and detail |
| Transcript notices | Warnings and errors; info is left out | One row each | One row each, with its source tag (`[model]`, `[context engine]`) |
| Turn receipt | The outcome, duration and local end time (`✓ Done · <duration> · <hh:mm>`) | Adds the call count when above one, the tokens and the cached share | One fact each: calls, `in`, `out`, `cached`, `cache write`, `reasoning`, cost |

`/doctor` keeps every error and warning at every tier and folds routine checks below detailed; see [/doctor](#interactive-slash-commands).

A receipt's end time is the local wall clock to the minute; a turn that ended on another day adds the date (`Sep 17 18:42`), and another year adds the year. A replayed or resumed session shows each turn's recorded end time, and a turn with no recorded end time shows none.

Preview budgets count terminal rows **after wrapping**, including the `/views` overflow hint, and shrink on short terminals. Reasoning previews retain the newest text when streaming stops. Detailed remains bounded: a successful `cat` or file read cannot fill the transcript with the entire file.

Use **/views transcript** to select full available reasoning, tool arguments/results, local shell output, or worker details. Search the list, press Enter to inspect, and Escape to return. Offloaded tool and dispatch output remains available in the other `/views` categories; missing or truncated captured content is identified. Inspection applies secret redaction, and `!!` output remains excluded from model context.

Output detail changes presentation only. **Shift+Tab** changes the model's thinking effort and does not reveal unavailable reasoning; PanCode shows only reasoning supplied by the provider. There are no separate reasoning-expand or tool-expand shortcuts, and `/output` is not a command: it answers like any unknown command. `/help` names the output-detail shortcut, `/settings chat` saves a default and `/views` shows full details. A saved `minimal`, `default` or `verbose` value is refused. How each segment of the reply renders is in [TUI design](../architecture/tui-design.md).

The footer owns live activity. Transcript actions have static running or outcome markers and update in place. Background workers add a count without replacing the main agent's current phase; a completed worker cannot clear a sibling's active state. Approval and user-input waits do not spin. Failed and cancelled turns retain their actual outcome, and an elapsed wait is described as silence rather than proof that a process is stuck. A worker's successful execution remains separate from its validation result.

### See full tool output with /views

To see the full available tool output, open `/views transcript`, search the list and press Enter to inspect a tool result. Escape returns to the list. Other `/views` categories hold offloaded tool and dispatch output; the viewer identifies missing or truncated captured content and applies secret redaction.

## Troubleshooting

| Problem | Try this |
| --- | --- |
| `pancode: command not found` | Run `pnpm run install:local`, then `hash -r`; confirm `${PANCODE_BIN_DIR:-$HOME/.local/bin}` is on `PATH`. |
| No model connection is available | Run `pancode configure`, then `pancode connections --probe`. |
| Local model does not respond | Confirm the runtime is running and the connection URL is correct. |
| Cloud model auth fails | Check `pancode auth status <connection>` and verify the relevant API key or login flow. |
| Source changes do not appear | Re-run `pnpm run build`; the linked `pancode` command runs from `dist/`. |
| Session replay looks incomplete | Confirm durable session entries exist for the relevant tool, bash, or display activity. |
| Doctor reports stale state metadata | Run `pancode doctor --fix`; upgrades also refresh install metadata after reinstalling. |
| You need a clean start | Use `pancode reset --state`, `--data`, `--cache`, `--auth`, `--settings`, or `--all`. |

For issue reports, include `pancode --version`, `node --version`, `pancode doctor`,
`pancode connections`, the command you ran, the connection/model, expected behavior, and
actual behavior. Redact secrets and private repository content.

> [!NOTE]
> `pancode --help` stays the set of commands a person needs to read; `pancode --help --all`
> adds every command path. Across all subcommands (`connections use/remove/rename/convert`,
> `context refresh`, `fleet run/status/admission`, `playbook list`, `auth login`), passing
> `--help` prints usage instructions and exits with code 0.

## Operator-task handoff and continuation

`pancode tasks hand <uN>` prints the inbox record on stdout (as JSON with `--json`) and an actionable pickup prompt on stderr. Submit that prompt to the intended session. Before task work, the model must pick the intended `uN`, confirm its durable session and board linkage, and use the returned `tN`. Handing a task does not itself pick it. Completion should be checked against the linked board and inbox with the actual IDs; completing it by hand with `pancode tasks` is an operator action, not evidence of model completion.

Acceptance rows labeled Required declare expected checks and timeout limits; they are not pending executions or passing results. Inspect verification receipts for outcomes. Under high rigor, the finish gate requires the applicable passing checks or explicit limitations.

Task-board guidance and ordinary continuation preserve proposal-only scope. Deferred implementation should be blocked or dropped while awaiting an explicit operator go-ahead. A skill-install decision is separate from implementation authorization, and yolo authority does not expand the task. Task guidance is included in the model prompt; tool admission independently applies the configured policy.

## Hub packs

Use `/hub` and `/hub skills|plugins|extensions` to browse packages. `/skill <name>` activates a loaded skill; `/hub interop` reviews external coding-agent peers; `/extensions` manages extensions. See [The hub](panhub.md), [Interop](interop.md), and [Extensions and sharing](extensions-and-sharing.md).

With an empty composer, press `?` for the docked key card, `↓` for Agents, or `→` for Tasks. Only the first press of a held arrow counts. The next key closes the key card without taking another action. With a draft, `?` inserts text and the arrows move the cursor.

`/usage` opens the docked Activity tab with workspace session history and current consumption. Its six tabs are Activity (`1`), Accounts (`2`), Session (`3`), Models (`4`), Workers (`5`) and Health (`6`); `/usage <tab>` opens on one. Use Tab to switch tabs and PgUp/PgDn, Home or End to read a long tab.

Live Fleet runs reserve a section just above the composer. This summary never covers transcript text and disappears when no run is live. Open the in-process Agents hub with `/fleet`, `Alt+2`, or `↓` on an empty composer in any terminal.

Open `/settings models` (or `/config`, or `/login`) to add or edit connections inside the TUI. Choose **Add a connection**, or select a connection and choose **Edit URL, runtime and default model**. The shared configure connection wizard runs in a TUI overlay. Use arrows to select, type to edit or filter a model list, Enter to continue, Esc to go back, and Ctrl+C to cancel setup. Connection settings remain a draft until **Save connection**, which writes global settings; credentials are stored when browser sign-in succeeds. Editing a connection preserves explicit chat, fleet and memory model defaults.

At the default PanCode directories, authenticated sibling CLIs remain connected accounts even without a PanCode connection. When any resolved PanCode directory differs from its platform/XDG default, sibling quota adapters are excluded unless their own home is explicitly set: `CODEX_HOME` for Codex CLI (which holds `auth.json`), `CLAUDE_CONFIG_DIR` for Claude Code (which holds `.credentials.json`), `COPILOT_HOME` for GitHub Copilot (whose quota is read through the signed-in Copilot runtime rather than a credential file), or `ANTIGRAVITY_HOME` for Antigravity (whose quota is read via `agy usage --json`, supported by `agy` 1.5.22+, when the login lives in `<home>/.gemini/antigravity-cli`). Excluded adapters read no credentials, make no requests, and display no cached account rows. PanCode-owned Anthropic Max and OpenAI Codex credentials remain available in relocated homes.

The Local AI `$0.00` quota row is shown only when settings contain a connection whose registered runtime tier is `local-native`. A cloud-only configuration has no local-cost row.
