# Doctor

`pancode doctor` checks your PanCode install and the current workspace and prints one row per check, each marked `OK`, `INFO`, `WARN` or `!!`. Run it when something does not work, after an upgrade, or before you report a problem. The first row says whether chat can run and what to run when it cannot. `pancode doctor --fix` repairs what PanCode can repair by itself, and `/doctor` shows the same report inside a session. See [First problems](troubleshooting.md#first-problems) to interpret common errors.

Plain `doctor` is read-only and sends no model generation request (passive endpoint probes use a 2.5s budget per connection). The command lives in [doctor.ts](../../src/cli/doctor.ts), the core checks in [doctor.ts](../../src/domains/install/doctor.ts), and the domain sweeps in `src/domains/install/doctor/` (`stores.ts`, `system-one.ts`, `connections.ts`, `harness.ts`, `fleet.ts` and `interop.ts`).

## Invocations

| Invocation | Behavior |
| --- | --- |
| `pancode doctor` | Standard checks; text output prints `chat`, `PanCode version` and every `warn`/`error` row, then one count line (``N rows need attention, M checks passed, K notes; `pancode doctor --verbose` prints every row``). On an unconfigured home a line above it reads ``chat is not set up: run `pancode configure` ``. |
| `pancode doctor --verbose` | Every row in text output. |
| `pancode doctor --json` | Emits `{ ok, fix, deep, findings: [{ ok, name, level, detail, repaired? }] }` on stdout (every row; `repaired: true` marks rows `--fix` changed). |
| `pancode doctor --fix` | Repairs missing dirs, templates, `settings.yaml`/`credentials.yaml` mode (`0600` POSIX), state/data root mode (`0700` when ownership verifies), YAML 1.1 `on`/`off` booleans (preserving comments unless aliases/anchors prevent it), fleet preflight cache, stale task worktree claims, plugin and extension install records this build does not accept, GUI background service/launchers, and missing source checkout build outputs. Wrong model IDs change only after confirmation: a terminal asks, and `--fix --yes` (or `-y`) applies them without asking; without a terminal and without `--yes` they are reported and skipped. For unknown settings keys, `--fix` shows them and, after confirmation, removes them or renames a suggested typo. A key under `safety`, or one that belongs there, is only named: you repair it yourself. Default text output shows every repaired row (marked `FIX`) alongside attention rows, and prints an outcome line naming how many items were repaired (or that `--fix` made no changes and its local-state scope) and noting that remaining rows need the operator command named on each row. |
| `pancode doctor --deep [--tools-timeout <s>]` | Adds live streamed tool-call probes (`tools <connection>`, default `120`s timeout), paired `max_tokens: 1` reasoning-control probes (`reasoning <connection>` on OpenAI-compatible connections), and validation contract dry run (`validator <n>`). Composes with `--json` and `--fix`. |
| `/doctor [--deep]` | In-session summary notice (e.g. `doctor: 58 checks, 0 error(s), 3 warning(s)`) with worst-row level; read-only (never repairs). |

`--tools-timeout` without `--deep`, a non-positive `--tools-timeout`, `--yes` without `--fix`, or an unknown flag prints one error line and `see: pancode doctor --help` to stderr and exits `2` (with `--json`, a JSON failure document also goes to stdout). `--help` prints to stdout and exits `0`.

## Levels and exit codes

| `level` | Badge | Meaning | Exit code |
| --- | --- | --- | --- |
| `ok` | `OK` (`FIX` when repaired by `--fix`) | Healthy. | `0` |
| `info` | `INFO` | Informational (e.g., absent optional tool). | `0` |
| `warn` | `WARN` | Degraded or advisory; PanCode still runs. | `0` |
| `error` | `!!` | Broken requirement (`ok: false`). | `1` |

- `warn` and `error` findings that do not already contain a backticked `pancode`, `pnpm`, `chmod`, or `export NAME=` command get `` ; next: `<command>` `` appended automatically (`withDoctorCommand`), after the detail's closing period is dropped.

## First run: which rows to read first

1. **`chat`**: Leads the report; names the configured route and `endpoint reachable` or the missing piece with its recovery command. Fix `!!` rows first.
2. **`connection <id>`**: One per configured connection; reports credential availability, passive probe answer, and any failure detail.
3. **`shell sandbox`**: `OK` when contained in an OS sandbox; `WARN` when uncontained (more commands ask for approval).

## Connection and capacity rows

- **`chat`**: When no chat route is saved, `chat` names the one usable route `pancode run` takes and where it comes from, or is `WARN` with the reason `pancode run` stops, such as several usable routes. On an uninitialized or unconfigured home with no usable route, plain `doctor` warns on `chat` (and on `installation`, `not set up yet`, when uninitialized), writes nothing, and exits `0` (`--fix` creates directories without configuring a model). On a home that names a chat connection, `chat` is `!!` and doctor exits `1` when the route cannot run: an ineligible runtime, a runtime SDK component that is missing or broken, no model, a missing credential, an endpoint that did not answer, or a failed `connection`/`model` row for that connection ([doctor.ts](../../src/cli/doctor.ts)).
- **`connection <id>`**: Per-connection credential check and 2.5s passive probe (expired browser OAuth is reported without refreshing). Missing credentials/failed probe is `error` for connections used by active routes (`main`, `agents`, `memory`, etc.), else `warn`. A connection whose runtime needs a separate SDK component (`copilot-sdk`, `claude-sdk`) that is missing or broken is not probed: the row names the component and `pancode programs install <component>`, with the same `error`/`warn` split. For unmediated CLI runtimes (`claude-code`, `codex-cli`, `opencode-cli`, `pi-cli`), the row notes that PanCode does not gate the CLI's tool calls and states whether write workers are trusted by default (`claude-code`, `codex-cli`, unless `trustedUnmediated: false`) or require `trustedUnmediated: true`. For an Antigravity (`antigravity` / `agy acp`) connection, the check is passive (never launches `agy`): it verifies user ownership of the profile, reports whether a sign-in file is present in that profile (if absent, prints that profile's own `agy ... --login` command as informational guidance rather than failing), reports the cached model list, and fails if `routes.agents` defaults to it. Successful public metadata does not prove credentials are ready for inference.
- **`model <id>`**: Checks configured role models against live, cached, configured, or provider catalog lists, and reports resident instances where known. A catalog match is not live availability (and absence from a catalog/recorded list is `WARN`). Absence from a live list on an active route's connection is `error` (except `copilot-sdk`, which emits `INFO` and sends model ID as typed).
- **`route <role>` / `route swap`**: One row per resolved role (`main`, every side role `memory`, `compaction`, `judge`, `triage`, `title`, `suggest`, `vision`, `decide`, `embed`, `comms`, each agent latency class `agents.fast|balanced|deep`, and every explicitly routed agent), printing `explainRoute` details (winning scope, key/set, fallbacks, measured-order reasons, hosts and skipped steps). Unrouted `decide`, `embed` and `vision` stay `INFO`; other unrouted roles and skipped explicit targets emit `WARN`. `route swap` warns when active routes target two different models on the same single-model local server.
- **`copilot sign-in` / `copilot tier <id>`**: When a `copilot-sdk` connection and SDK component exist, probes Copilot login with system keychain closed (`run`/worker behavior); in a TTY, falls back to keychain open and emits `WARN` with headless fix instructions if login exists only there (`no terminal` notes keychain was skipped). Missing login is `error` if active in `main`/`memory`/`agents`, else `warn`. PanCode reads no token; only the runtime answers. A `copilot-sdk` connection on the long-context tier (the default unless `contextTier: default` opts out) emits an `INFO` `copilot tier <id>` row when its active or default model lists a `long_context` tier.
- **`local worker capacity`**: Reports usable CPUs, available memory, cgroup/process limit, and resolved `auto` worker count (explicitly notes GPU/VRAM fit is not inspected).

## Core install rows

| Row(s) | Checks and failure conditions |
| --- | --- |
| `repair` | `!!` (`--fix could not finish: <reason>`) if `--fix` threw while repairing directories. |
| `PanCode version`, `node version`, `platform`, `engine runtime` | CLI version, Node `>=24.7.0 <26 \|\| >=26.15.1` (excluding Node 26.0.0–26.15.0 for CVE-2026-143945), OS/arch, bundled/SDK runtime presence (`@earendil-works/pi-ai` and `@earendil-works/pi-tui` `1.11.0`). |
| `install method` | Kind (`installer`, `npm`, `pnpm`, `bun`, `homebrew`, `winget`, `source`, `local`, `unknown`), tracking/pin state (`follows <channel>; background updates on` or `off (<blocker>)` where blocker is `env`\|`setting`\|`installer`; `pinned to <version> since <date> (<origin>); release with pancode upgrade --channel <channel>`; npm/pnpm/bun `<kind> global; follows latest through <kind>; update after exit on\|off (<reason>)`), last background update / waiting `pid@host` holds. `WARN` on launcher/Node mismatch, failed/waiting update, or `unknown` layout. |
| `directory layout`, `config dir`, `data dir`, `state dir`, `cache dir` | Absolute, distinct, non-nesting paths (including symlinks). |
| `settings.yaml*` | `settings.yaml` (`OK` or `!!` invalid keys), `settings.yaml mode` (`WARN` > `0600` POSIX; `--fix` prints `tightened <old> -> 600`; skipped on Windows), `settings.yaml booleans` (`WARN` YAML 1.1 `on`/`off`), `settings.yaml repair` / `repair skipped` (`WARN` when aliases/anchors/tags block rewrite). |
| `project settings.yaml` | `WARN` for each setting of an approved project settings file that PanCode cannot use and ignores, and for a project settings file of another version. |
| `credentials` | `OK` `none saved; save a key with pancode auth login <connection>` when `credentials.yaml` does not exist (the first saved key creates it); `!!` if it is unreadable or mode != `0600` on POSIX; on Windows `WARN` names any ACL principal beyond the owner, SYSTEM and Administrators, and `--fix` makes the file owner-only. |
| `state metadata` | `!!` if `home.json` is missing, unreadable, or records a different version (`dev` build skips the stamp check). |
| `state dir mode`, `data dir mode` | `WARN` if group/other bits set on POSIX (`--fix` tightens when ownership verifies -> `tightened to 700`; otherwise `chmod 700` it yourself when not PanCode's alone). |
| `installation files`, `running <surface> <pid>` | Release builds/checkouts verify outputs (`!!` remedies: `pnpm --dir <checkout> run build` for source, which `--fix` runs, or `pancode upgrade` for packages); stale live processes emit `WARN`. |
| `GUI background`, `GUI running version`, `GUI orphan`, `Start Menu launcher` | `GUI background` and `GUI running version` appear when `state/gui/background` exists (`WARN` on broken/foreign service/launchers, repaired by `--fix`, or stale running GUI version). `GUI orphan` (`WARN`, checked across Linux, macOS and Windows without calling host service managers) flags orphaned systemd units or XDG `.desktop` files on Linux, orphaned LaunchAgent plists or `~/Applications/PanCode.app` bundles on macOS, and orphaned Start Menu `PanCode.lnk` shortcuts or `%LOCALAPPDATA%\pancode\gui` files on Windows that have no matching verified background setup. On Windows and WSL, `Start Menu launcher` names the shortcut's target, whether it opens a PanCode window, and its Jump List entries, warning if missing or changed (`--fix` repairs missing, incomplete or outdated entries without overwriting files you edited). |
| `session store` | Readable session ledger count; `!!` on unreadable ledgers/dirs. |
| `plugin install records (<scope>)`, `extension install records (<scope>)`, `<kind> install record <id> (<scope>)` | One row per scope (`user`, `project`) for `plugins/state.json` and `extensions/state.json`: `OK` counts the valid records, `!!` if the file cannot be read. Each record this build does not accept is a `WARN` row with the reason, and PanCode skips it with a single warning when it loads. `--fix` drops the record: package files that match its digest are removed, any other files are moved aside to a recovery copy, and a symlinked package is left in place. Reinstall with `pancode hub install <pack>`. |
| `telemetry`, `cache telemetry` | Effective capture mode, workspace consent count/grant (`WARN` on unreadable settings/consent), and latest session prompt-cache stats (`INFO` if no cached calls, `WARN` if journal unreadable; `pancode telemetry doctor` checks seals). |
| `state storage`, `home storage`, `install root` | Disk footprint of state (with top subdir), config/data/cache, and installer root (`WARN` when binary runs outside an existing installer root; remove with `pancode uninstall --inactive`). |
| `OS sandbox` | `safety.sandbox`, the backend and its binary (or why it is missing, or `lost` when the binary cannot build a sandbox here), the seccomp baseline (`partial` when it cannot load), network isolation, WSL, and what the main shell and a local native worker get: contained, the approval rails only, refused, or unconfined by `safety.sandboxUnconfinedLocalWorkers`. `OK` only when both are contained; `INFO` under `off`; else `WARN`. `pancode version --sandbox` prints the same status as JSON. |
| `sandbox cache` | Size of the main-session sandbox's tool cache against `safety.sandboxCacheMaxGiB`; `WARN` when over the cap. `--fix` removes the least recently used tool directories until it fits, and skips while a running process holds the cache. |
| `dispatch reservations`, `dispatch capacity leases`, `dispatch cache lanes` | Valid records in the dispatch admission store, with the live owners of prompt cache lanes. A live record no current reader accepts is `!!` and refuses dispatch until `--fix` drops it; a settled one is `WARN` and is dropped at the next start (a cache lane at the next store write) or by `--fix`. An unreadable store shows as `dispatch admission store`, which `--fix` resets. |
| `model catalog overlays`, `model catalog file` | Shown when an overlay directory exists: its entry count and model families. A file that fails to parse is a `WARN` `model catalog file` row naming it; the other overlay files still apply. |
| `connection <id>`, `cache <id>` | `WARN` if an OpenAI/Anthropic-compat connection behaves like native LM Studio/Ollama (suggests `pancode connections convert`) or has cache advisories; `!!` on unknown runtime. |
| `project root` | `INFO` `<root> (from <cwd>)`, shown only when the project root differs from the working directory: the repository root, or outside a repository the nearest marked folder above it (see [Where does settings.yaml live?](configuration-and-connections.md#where-does-settingsyaml-live)). The TUI's welcome and header show the name of this folder. |
| `proxy`, `scheduler commands` | `proxy` shown when `HTTP_PROXY`/`HTTPS_PROXY` set; `scheduler commands` shown when sandbox active and Slurm/PBS/LSF/Flux CLI found on `PATH`. |

Conditional rows:
- `validation contract`: valid (raises rigor default to `high`), absent, `WARN` Markdown-only, or `!!` invalid ([doctor-validation-contract.ts](../../src/cli/doctor-validation-contract.ts)).
- `interop <agent>`, `fleet host <id>` (SSH preflight cache), `harness` / `harness <file>` (`!!` per unresolved custom agent/skill/settings ref), `playbook <name>` (`WARN` on shadowed name), `reports` (`INFO` `<N> sent, <M> fixed`, listing fixed issues with release).
- `store root`: store dir + free space ([doctor-store.ts](../../src/cli/doctor-store.ts), [store.md](panstore.md)).
- `terminal`: `INFO`, shown in the PanCode window and always in `/doctor`. It names the effective `interface.mode` and `interface.frameRate`, each with where it came from (`terminal`, `settings` or `default`). In the PanCode window it leads with `embedded terminal` and the monitor's refresh rate, or `monitor refresh not reported`. In `/doctor` the frame rate is the one the running session renders at, followed by its peak rate and the number of frames dropped ([doctor.ts](../../src/cli/doctor.ts)).

## External tools and PDFs

Tool rows cover `external tool <id>` (`asciinema`), never `error` ([doctor-programs.ts](../../src/cli/doctor-programs.ts), [resolve.ts](../../src/lib/programs/resolve.ts)):
- `external tool <id>` prefers `PATH` when version `>= minimumVersion`, else vendored copy (`INFO` when missing):

| Detail | Meaning |
| --- | --- |
| `PATH <path> (<version>, pin <pin>)` | `PATH` binary met minimum floor and is used. |
| `vendored <path> (<pin>)` | Bundled/installed binary used (names any rejected `PATH` binary and floor). |
| ``vendored <versions> is superseded by the <pin> pin (update with `pancode programs install <id>`)`` | Only older vendored copies exist on disk; nothing resolves. |
| `PATH copy <path> is <version>, below the <floor> floor, and nothing is vendored (install with ...)` | `PATH` binary is too old and no vendored binary exists. |
| ``not found (install with `pancode programs install <id>`)`` | Neither `PATH` nor vendored copy resolves. |
| `not installed and no pinned asset for this platform (<platform>)` | No upstream pinned asset for host platform. |

- `pdf attachments`: checks `pdftotext` + `pdfinfo` on `PATH` (`OK` with version, else `INFO` with `brew install poppler` / `scoop install poppler` / `poppler-utils`; runs on uninitialized homes too).

## HPC toolchain rows

Probes `cc` (`gcc`), `c++` (`g++`), `clang`, `gfortran`, `mpicc`, `mpicxx`, `mpirun`, `nvcc`, `cmake`, `make`, `ninja`, `meson`, `python3`, `sbatch` concurrently (2s `--version` timeout from a scratch dir; [doctor-hpc.ts](../../src/cli/doctor-hpc.ts)). Absent = `INFO` (or `WARN` if referenced by validation contract or missing `sbatch` with `runtime.kind: slurm`); non-zero exit = `WARN`; Slurm timeout = `WARN` (other timeouts stay `OK` with timeout note).

## Task worktrees

In a Git repo ([doctor-task-worktrees.ts](../../src/cli/doctor-task-worktrees.ts)):
- `task worktree root`: resolved dir, filesystem type, free space (`WARN` if `tmpfs`/`ram`/`auto` fell back to disk).
- `task worktree <runId>` (or `task worktrees`: `none preserved`): prints `<branch> (<state>, <age>, <reason>): inspect with git log <base>..<branch>; drop with ...`. `INFO` for `settled`, `WARN` for `abandoned` or orphaned claims (`--fix` removes stale claims whose branch and worktree are both gone, never deletes surviving branches or worktrees).

## Shell sandbox rows

`shell sandbox` summarizes host containment ([main-session.ts](../../src/core/sandbox/main-session.ts)):
- Contained (`safety.sandbox` != `off` and backend available): `OK` (or `INFO` when secret discovery capped only inside a scratch root, or `WARN` if secret discovery hit its limit in the workspace or at 512 masks, sockets fell back to masks, or unconfined yolo refused): `default-autonomy shell commands run in the <backend> sandbox; writable roots: ...`, masked secret count (when the search stopped, the clause names each capped root, the limit of 2,000 directories or 100,000 names per root, and the fix: start PanCode in the project's own directory or move bulk data out of the workspace, or remove stale trees from the scratch root or keep secret files out of it; past 512 masks it says that is the most one launch masks), Unix socket enforcement (`seccomp`/`Seatbelt`/allow/masked), plus yolo line.
- Uncontained (`safety.sandbox: off` or no backend): `WARN`: `<reason>; <yoloState>; default-autonomy shell commands run uncontained and keep the approval rails`.
- Yolo state texts: `yolo runs contained in the same sandbox`, `contained yolo runs commands as default does and refuses what would ask`, `unconfined yolo runs unsandboxed; safety.sandbox applies only to default and contained yolo`.
- `safety.scratchRoots`: one `WARN` row per invalid/excluded configured scratch root.

See [Containment at default](../architecture/safety-model.md#containment-at-default).

## System One

- **System One** ([system-one.ts](../../src/domains/install/doctor/system-one.ts)): `INFO` `off` if `routes.decide` is unset or `off`, else `OK`/`WARN` per resolved `decide` target plus `system one (experimental) engine <name>` (profile, context window provenance, passive health; use `pancode systemone check <connection> --live` to test decisions).

## Deep checks

Enabled via `pancode doctor --deep` or `/doctor --deep` ([doctor-deep.ts](../../src/cli/doctor-deep.ts)):
- **`tools <connection>`**: Live streamed tool-call probe (`--tools-timeout`, default `120`s) per connection (`OK` valid call + latency; `WARN` failed health/credentials or malformed/missing call; `INFO` no model, non-streaming runtime, no live probe, or non-chat decision engine). Unloads only a cold local model loaded by the probe itself.
- **`reasoning <connection>`**: Paired `max_tokens: 1` probes on each OpenAI-compatible connection reporting whether thinking `off` is supported, unattainable or unknown, which request control turns it off, and which reasoning field the route returns. The result is cached for 24 hours and used by chat requests on that route.
- **`validator <n>`**: Resolves each contract validator executable (`PATH` or workspace-relative when containing `/`) and evaluates bash admission at configured `safety.autonomy` (or live session autonomy for `/doctor --deep`) without execution (`OK` if resolved + runs without ask, else `WARN`):

| Verdict | Meaning |
| --- | --- |
| `runs without approval at default` / `at yolo in the operator's session` | Admitted without approval prompt at evaluated level. |
| `asks for approval at default and runs at yolo in the operator's session` | Prompts (or judge-reviewed) at `default`; runs at `yolo`. If unrecognized, declare in `.pancode/safety.yaml` + `pancode config trust safety`. |
| `asks for confirmation at default and at yolo in the operator's session` | Explicit confirmation required even at `yolo` (with rule reason code). |
| `blocked by the safety policy (<reasonCode \| classification>)` | Blocked at the evaluated level. |
