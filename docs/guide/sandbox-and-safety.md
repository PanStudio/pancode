# Sandbox and Safety

This guide explains, in plain terms, what PanCode may do on your machine,
what it hides from the commands it runs, and when it stops to ask you. The
exact rules, with every reason code, are in the
[safety model](../architecture/safety-model.md).

## Quick start

1. Run `pancode doctor` and read the `shell sandbox` row. `OK` means shell
   commands run inside an OS sandbox on this host: bubblewrap on Linux, or
   `sandbox-exec` on macOS, whose profile has not yet been verified on a real
   macOS build. `WARN` means they run uncontained and more of them
   ask first. See [Shell sandbox rows](doctor.md#shell-sandbox-rows). The
   `OS sandbox` row adds whether the seccomp baseline loaded and what the main
   shell and a dispatched worker get; `pancode version --sandbox` prints the
   same facts as one JSON line.
2. Work at the `default` autonomy level. It needs no setup.
3. In your request, name any action that reaches beyond the project, such as
   "push the branch when the tests pass". The safety judge reads your words
   when it decides.
4. If a change goes wrong, `/rewind` restores the files from the snapshot taken
   before it.

## The two autonomy levels

| Level | Use it for | In short |
| --- | --- | --- |
| `default` | Everyday work, attended or not. | Edits and contained shell work run. Outward commands go to the safety judge, and you are asked only when the judge has no verdict or the choice is yours, such as rerunning a command outside the sandbox. |
| `yolo` | Long jobs you leave running. | Nothing waits for you. It is contained by default: the sandbox, snapshots and judge work as at `default`, and a call that would ask you is refused back to PanCode instead. |

Unconfined yolo is a separate choice for containers and other disposable
machines. Commands run unsandboxed, as you, with your credentials. It needs
`safety.yoloConfinement: unconfined` in your user settings and its own one-time
acceptance. A short floor still blocks wiping `/`, your home directory or a
system tree, formatting disks, fork bombs, and writes into PanCode's own
settings, user `mcp.yaml`, `hooks.yaml`, user `PANCODE.md` handbook, credentials
and workspace trust records, as well as shell calls that run mutating PanCode
CLI commands (such as `configure`, `config set|unset|trust|import`, `interop adopt -y`,
`fleet hosts`, `verifiers ... -y`, `doctor --fix`, `programs` and `upgrade`).
The floor also reads the shell scripts a command runs by path, through `exec`
or with `source`. It recognizes literal and brace-expanded spellings only. A
spelling assembled at run time, such as one built from a variable, piped into
a second shell, run through an interpreter, matched by an extglob pattern or
reached through a link the same command plants, is stopped only by the
sandbox, and unconfined yolo runs without one. Operator-only settings confirmations (`configure_pancode`,
project `.pancode/{settings*.yaml,mcp.yaml,hooks*.yaml}` edits, hub mutations
and MCP skill approvals) still ask you on an approval card at both `default`
and `yolo` (auto-denying if unanswered) and are denied for workers. A change
only you may make, such as project trust or PanCode's own settings, is refused
with a message that sends the agent to you.

Set the level in `/settings`, `pancode configure`, with `--autonomy`, or
with the leader key and `y`. The first switch to yolo shows a one-time
acceptance card, and yolo is refused as root outside a container. Only you
set the level: no tool, project file or model output can raise it. See
[Choosing an autonomy level](commands-and-modes.md#choosing-an-autonomy-level)
for the full comparison.

## What a contained command may do

At `default`, and at contained yolo, the main session's `bash`, `run_script`
and command-running `verify` calls run inside the sandbox. A contained command
can read the filesystem (`safety.homeReads`, below, can hide your home),
reach the network through PanCode's egress proxy (see
[Shell network](#shell-network)) and write only to:

- the workspace;
- the scratch roots: the temp directories (`$TMPDIR`, `/tmp`, `/var/tmp`, and
  `/var/folders` on macOS) and any directory listed in `safety.scratchRoots`;
- a private tool cache that `XDG_CACHE_HOME`, `COREPACK_HOME`,
  `npm_config_cache`, `BUN_INSTALL_CACHE_DIR`, `PIP_CACHE_DIR`,
  `UV_CACHE_DIR`, `PLAYWRIGHT_BROWSERS_PATH`, `JUPYTER_CONFIG_DIR`,
  `IPYTHONDIR` and `MPLCONFIGDIR` point at. `PNPM_HOME` and pnpm's store go
  there too, unless you set a store directory or your `PNPM_HOME` is already
  writable. With the session's egress `off`, `COREPACK_HOME` instead points at
  your existing Corepack cache, read-only, when that directory does not hold
  your home and does not overlap the workspace or another writable root.
  `safety.sandboxCacheMaxGiB` (default `4`, `0` for no
  cap) bounds the cache: once a day at startup and on `pancode doctor --fix`,
  its least recently used tool directories are removed until it fits;
- the repository's git directories, so `git commit`, `fetch` and `checkout`
  work.

Git hooks, git config files and `core.hooksPath` directories stay read-only,
because anything written there would later run outside the sandbox. So do the
project's `.pancode` folder, your own `~/.cache`, `~/.npm` and `~/.local`,
and PanCode's own config, data, state and cache directories. The command
runs in its own process namespace and cannot signal your other programs.

Startup files that an editor, an agent or git later runs outside the sandbox
never change from inside it, present or absent: `.vscode`, `.idea`,
`.cursor`, `.zed`, `.devcontainer`, `.husky`, `.claude`, `.codex`, `.gemini`,
`.envrc`, `.mcp.json`, `.gitmodules`, `.gitconfig` and `.ripgreprc`, and the
shell startup files such as `.bashrc` and `.profile` when your home directory
is a writable root. They are read-only, except that in `/tmp`, `/var/tmp` and
`TMPDIR` a name that does not exist yet is an empty private folder: what a
command writes inside it is thrown away. A temp folder that holds your home
directory, or shares a tree with the workspace or a goal's folder, gets no
exception. A shell command that edits one of these files needs
`unsandboxed: true`, `unsandboxed_reason` and your approval; a typed `write`,
`edit` or `artifact` call targeting the same paths goes straight to the
operator approval card (never silent, never the safety judge), and headless
runs and dispatched workers deny it. Because `~/.npmrc` is masked, npm and pnpm
get a stand-in user config through `NPM_CONFIG_USERCONFIG` unless you set
`npm_config_userconfig` yourself.

Under bubblewrap a seccomp baseline also refuses `ptrace`, reading or writing
another process's memory, `io_uring`, vsock sockets and new namespaces. Where
the baseline cannot load the sandbox is partial: `auto` runs commands in it and
says what is missing, and `required` treats it as no sandbox.

## What the sandbox hides

A contained command can read the rest of the filesystem, unless
`safety.homeReads` is `listed`, but the known
credential paths and value shapes are masked. Hidden are, among others:

- SSH and GPG keys, the SSH agent, and Kerberos ticket caches;
- cloud and cluster logins: `~/.aws`, `~/.azure`, `~/.config/gcloud`,
  `~/.kube`, Docker's `config.json`;
- code-host and registry tokens: `~/.config/gh`, `~/.git-credentials`,
  `~/.netrc`, `~/.npmrc`, `~/.pypirc`, Cargo credentials;
- password stores and keyrings, browser profiles, shell histories, and the
  logins of other coding agents;
- PanCode's own credential store;
- secret files in the workspace and scratch roots, such as `.env`, `*.key`,
  service-account JSON and Terraform state. Templates such as `.env.example`
  stay readable.

The command also starts with a scrubbed environment: a variable whose name
marks a credential (`TOKEN`, `SECRET`, `PASSWORD`, `API_KEY` and the like), or
whose value looks like one, is removed. List a variable a build must keep in
`safety.sandboxPassEnv` in your user settings.

Creating a local Unix socket is refused too, because a socket to a terminal
multiplexer, a display or a daemon can run commands outside the sandbox. Tools
that need one fail with `Operation not permitted`: Docker, local database
clients, X11 and D-Bus clients, the `tsx` CLI and Python's `forkserver`
start method. `safety.sandboxUnixSockets` (`owned` or `allow`) loosens this.

## When a command leaves the sandbox

Some commands cannot work without your credentials or reach beyond the
machine. At `default` PanCode runs them outside the sandbox, after the
safety judge has reviewed them:

- `git push` (other than `--dry-run`);
- code-host and cloud CLIs such as `gh`, `glab`, `aws`, `gcloud`, `az`,
  `kubectl`, `terraform` and `vercel`, and `ssh`, `scp` and `sftp`;
- batch scheduler clients: Slurm (`sbatch`, `srun`, `squeue`, `scancel` and
  the rest), PBS (`qsub`, `qstat`), LSF (`bsub`, `bjobs`) and Flux;
- publishing, such as `npm publish`, `cargo publish` or `docker push`;
- network writes, such as `curl` with a body or a method other than GET or
  HEAD.

A name that may point at something else is not read as that CLI, so the line
stays contained: a relative path such as `./sbatch`, a name the line defines
as an alias or function, or any name on a line that sets `PATH` or a
variable that makes a program load other code (`LD_PRELOAD`, `NODE_OPTIONS`,
`PYTHONPATH`, `GIT_SSH_COMMAND` and the like).

When a contained command fails because of the sandbox, PanCode can rerun it
with `unsandboxed: true` and an `unsandboxed_reason` saying what the sandbox
blocked; a rerun without the reason is refused. Only you approve the rerun, on
its approval card, which shows the reason as `agent says`. The safety judge
does not review it, and neither your messages nor an `ask_user` answer approve
it. Where no card can be shown, at contained `yolo` or unattended, the rerun is
refused and PanCode names it in its report as left for you, unless a session
scope below covers it.

An escape whose only reason to ask is leaving the sandbox can be approved for
the rest of the session with `Approve for this session: <scope>`: `Ctrl+G` then `p` on
the approval card, `allow-session-scope` over ACP, and at contained `yolo` the
option PanCode appends to an `ask_user` question that names leaving the
sandbox. The scope is exactly the script files the call runs (canonical path
and SHA-256 of their content), its working directory and its environment
assignments. A rerun of those unchanged files from that directory with that
environment runs without a card or the judge; an edited or other script,
another directory or other environment asks again. Only your own pick grants
a scope, never typed text, a steer or a default taken while you were away.
The grant is kept in the session, so a resumed session keeps it, with
environment values stored only as digests.

When the judge reviews a command that runs a script file inside the workspace
or the scratch roots, it reads the script's first 4 KiB, with secrets
redacted, as data, and it sees `$TMPDIR` and the scratch roots resolved beside
your messages. A message naming the script's directory, spelled out, as
`~/...` or as `$TMPDIR`, counts as naming that scope.

`safety.liveCheckConnections` (user settings only) names Copilot connections
whose runtime login file the main session's contained commands may read,
read-only, so a live check of such a connection runs inside the sandbox. Only
`copilot-sdk` connections qualify; dispatched workers and host verification
keep every mask.

Scheduler clients authenticate through a local daemon socket that the sandbox
refuses, so a script that calls `sbatch` itself fails inside the sandbox.
Submit from the command the agent runs rather than from a wrapper script. See
[Scheduler clients](hpc-clusters.md#scheduler-clients).

## How each level treats an escaping command

| Level | A push, publish, scheduler or cloud command, or `unsandboxed: true` |
| --- | --- |
| `default` | The judge runs it when your messages ask for it. Otherwise the judge refuses it, or you get an approval card when the judge has no verdict. |
| contained `yolo` | The judge runs an outward step only when your own message names it. Anything else is refused back to PanCode, which continues without it and says so in its final reply. |
| unconfined `yolo` | It runs, as you. |
| headless `pancode run` at `default` | The judge decides from your prompt. Anything it does not allow is denied, since nobody can answer a card. |

An approval card nobody answers within `safety.unattendedAfterMs` (300000
milliseconds, five minutes, by default) is denied, and the turn continues. An unanswered question
closes with no option chosen; an outward question, or one whose recommended
option leaves the workspace, is answered that the step is not approved. `0`
waits forever, except that a question at `yolo` waits 300 seconds at most.
Once a question lapses with no key pressed since, later questions wait at most
30 seconds. A question only you may answer never times out.

## Make the sandbox stricter or looser

`safety.sandbox` takes three values:

- `auto` (the default): use the sandbox when the host has one.
- `required`: workers' commands are refused on a host without a sandbox, and a
  partial sandbox counts as none. The main session at
  `default` still runs uncontained, with the approval rails, on a host without
  a sandbox. Contained yolo does what `default` does; unconfined yolo runs
  commands unsandboxed whatever `safety.sandbox` says.
- `off`: never sandbox. More commands then ask first.

Other user settings:

- `safety.scratchRoots`: absolute directories a contained command and the
  file tools may write without asking, such as `/scratch/$USER` on a cluster.
- `safety.sandboxPassEnv`: variable names to keep in the sandbox.
- `safety.homeReads.main` and `safety.homeReads.workers`: `open` (the default)
  lets sandboxed commands read your whole home; `listed` hides your home, and
  on WSL2 the Windows drives, and shows back read-only only the roots the
  sandbox already admits, PanCode's own files, the paths in
  `safety.homeReads.roots` and the installs named in
  `safety.homeReads.toolchains` (`nvm`, `pyenv`, `rustup`, `cargo`, `go`,
  `uv`). A command is not run when the workspace or a listed root contains
  your whole home, or when its working directory would be hidden. A project
  can only move a mode to `listed`.
- `safety.confine`: host-launched integrations to run in the sandbox. See
  [What the sandbox does not cover](#what-the-sandbox-does-not-cover).
- `safety.workerIsolation`: `children` (the default) sandboxes a native
  worker's commands. `process` also routes the worker's model calls through
  this host, so the worker holds no provider credential, and refuses SDK, CLI,
  ACP, SSH and other launches that cannot work that way.
- `safety.judge.environment`, `allow` and `deny`: facts and rules for the
  judge in your own words. See
  [Telling the safety judge about your environment](commands-and-modes.md#telling-the-safety-judge-about-your-environment).

All settings are listed in the
[configuration reference](configuration-reference.md).

## Project configuration and /trust

A repository can carry its own PanCode configuration in `.pancode/`:
safety rules, settings, hooks, extensions and hub packs. Each one is
ignored until you approve its exact contents for this workspace.

When you open a project with unapproved configuration, a card lists what it
would change. **Review** prints every file, **Trust all** approves them, and
**Open without it** starts the session with that configuration ignored. The
header then reads `Project configuration not active · /trust`, and `/trust`
opens the same card later. In a shell:

```bash
pancode config trust settings            # print the files and their digest
pancode config trust settings --hash <sha256>   # approve what you reviewed
pancode config trust settings --revoke   # withdraw the approval
```

An edit to an approved file reads `changed` and needs a new approval. The
agent can never approve a surface for you. See
[Project trust](commands-and-modes.md#project-trust).

## What a project can change

Even approved, a project settings file can only make PanCode more careful
than your user settings:

- It can lower `safety.autonomy` to `default`, never raise it to `yolo`.
- It can tighten `safety.sandbox` (`off`, then `auto`, then `required`), never
  loosen it.
- It can lower limits such as `safety.limits` and `fleet.limits`, never raise
  or switch them off. It can lower a prompt-template budget ceiling
  (`safety.limits.templateToolCallsPerTurnMax`,
  `templateObservationBytesPerTurnMax`) that your user settings set, but
  cannot set one you left unset.
- It can switch the review watchdog on or make it check more often, never
  switch it off or slow it. That includes `.pancode/settings.local.yaml`:
  setting `safety.review.enabled: false` in user settings is what stops the
  watchdog's verifier runs.
- It can lower telemetry capture, never raise it.
- It cannot carry credentials, add scratch roots, pass variables into the
  sandbox, open Unix sockets in it, change the unattended timeout, change
  `safety.meteredCalls`, change the judge's rules or switch it off, or set
  yolo's confinement or accept yolo for you.
  Its `routes` and `routeSets` may point `judge` or `side` only at connections
  your user settings declare (and cannot turn `judge` off).

An ignored key is reported as a settings issue. A project `safety.yaml` can
add its own rules: commands that run without asking, and paths that stay
hidden, read-only, unwritable or undeletable. Those path rules still hold at
unconfined yolo. See
[Project policy](../architecture/safety-model.md#project-policy).

## Metered API calls

`safety.meteredCalls` guards calls to metered pay-per-token connections before a request leaves the process or a worker spawns (`src/domains/scheduling/metered-approval.ts`, `src/domains/scheduling/budget.ts`). It is read from user settings only (project values are ignored) and takes effect immediately.

| Value | Meaning |
| --- | --- |
| `ask` (default) | Prompt on foreground calls to a metered connection in an attached session unless a session grant already exists (`Allow for this session` stores a session grant for that connection; `Allow once` releases one waiter so later calls can prompt again). |
| `allow` | Permit metered calls without prompting, including unattended and background runs. |
| `deny` | Refuse every metered call immediately, even after an earlier approval in the same session. |

A route counts as metered when its connection declares positive `connections[].pricing` rates, resolves to positive catalog prices, uses a runtime that reports per-call cost, or targets a non-seat `cloud` runtime. Explicit positive `connections[].pricing` rates override locality before any `local-native` exemption, so a local runtime with positive connection rates still counts as metered. Subscription seats (such as `copilot-sdk`, `anthropic-max`, `openai-codex`, `claude-code`, `claude-sdk`, `codex-cli`, or recurring-fee pools), `local-native` runtimes without explicit positive connection rates, `pricing: free` or all-zero declared rates, OpenRouter `:free` models without positive rates, and protocol proxies without declared rates or provider cost reporting are not treated as metered. Declare `connections[].pricing` on a proxy connection that fronts paid upstreams if you want the guard and session cost ceiling to cover it.

Under `ask`, a foreground call to a metered connection without an existing session grant opens an operator-only approval card with three fixed choices:

- **Allow once** releases only that one waiter for that single request (or one dispatched worker attempt, which may make several model calls) without storing a session grant, so other queued or later calls on the same connection can prompt again.
- **Allow for this session** stores a session grant for that connection for the rest of the session and releases all matching waiters queued on it.
- **Deny** (the default choice) refuses the waiting call cohort without permanently caching a denial for future explicit attempts.

The card names the connection, runtime, model, caller, and pricing source, and prints the session's current priced spend against `safety.limits.sessionCostUsd` (`Session priced spend: <spend> of <ceiling> (safety.limits.sessionCostUsd).`). When session priced spend is above zero, it also includes a bounded breakdown of prior priced spend so you can see what has already been billed before approving more calls. Concurrent calls waiting on the same connection share one card, and cards for different connections appear one at a time.

Session grants invalidate automatically whenever the session switches, parks, or ends, whenever `safety.meteredCalls` changes, or whenever the connection is removed or its runtime, endpoint, authentication, pricing, or funding binding changes. Grants are also re-verified after post-approval waits such as a cost-ceiling wait.

Unattended surfaces cannot display an approval card. Headless `pancode run`, background tasks (such as proactive memory or background compaction without an existing session grant), standalone CLI extension commands, ACP clients without operator interviews, and unattended `yolo` runs deny `ask` with `approval unavailable` unless `safety.meteredCalls: allow` is set in user settings.

## Undo with /rewind

In a Git work tree, PanCode writes a private snapshot of your files before
the first change of each turn and before every destructive step, at both
levels. `/rewind` lists the snapshots, previews what a restore would change,
and restores files only; it never moves your branches. A lone delete whose
every target lies inside a scratch root takes no snapshot: scratch contents
are disposable, so at `default` it runs without asking. See
[Undoing file changes with /rewind](commands-and-modes.md#undoing-file-changes-with-rewind).

## Shell network

On Linux a sandboxed command has no network interface of its own. It reaches
the network only through PanCode's egress proxy, which reads the host and
port of every connection: `HTTP_PROXY`, `HTTPS_PROXY` and `ALL_PROXY` point
at it, so curl, npm, pip, git over HTTPS and most language runtimes use it
without setup. The proxy resolves names itself and refuses a name that
resolves to a loopback, private, link-local or cloud-metadata address, even a
granted one; such an address is reachable only by granting the address
itself, such as `10.0.0.5:8080`.

`safety.egress.main.mode` sets the session's commands; `safety.egress.workers.mode`
sets dispatched workers' commands:

| Mode | What a sandboxed command reaches |
|---|---|
| `proxied` | Hosts in `allow` and `presets` without asking. In an attended session any other host and port asks you once, on a card naming it, and the answer holds for the session; a headless run, or an operator who is away, refuses it. Workers are never asked. Default for the session. |
| `off` | No network. Default for workers. |
| `open` | Your network, unmonitored. |

`allow` lists exact `host:port` origins (`registry.npmjs.org:443`, IPv6 in
brackets, no wildcards). `presets` names bundles of exact hosts: `npm`,
`pypi`, `github`, `crates` and `go`. A refused connection is named in the
command's result, which also lists any port the command was listening on. When
a refused or asked origin belongs to a built-in preset, the hint and approval
card name that preset (and any installed pack in the main session workspace
that declares it) along with where to grant it permanently (`Settings -> Safety
-> Sandbox`, `pancode configure --settings`, or user `settings.yaml`). Hub packs
may declare built-in presets in `extensions["dev.pancode"].egressPresets`; user
installs review and add them to `safety.egress.main.presets` only with attended
approval, never touching workers' egress and never from project scope
([Package egress presets](panhub.md#package-egress-presets)).

```yaml
safety:
  egress:
    main:
      mode: proxied
      presets: [npm, github]
      allow: ["docs.example.org:443"]
    workers:
      mode: proxied
      presets: [npm]
    upstreamProxy: http://user:secret@proxy.corp.example:3128
```

`upstreamProxy` is for a network that reaches the internet only through a
proxy of its own: PanCode's proxy sends allowed connections through it. It is
never read from `HTTP_PROXY` or a project, and its credentials are never
shown. A project layer may only lower a mode (`open`, then `proxied`, then
`off`); `allow`, `presets` and `upstreamProxy` are read only from user
settings.

A connection that does not honor the proxy variables, such as SSH or a raw
socket, fails. On Linux, a server a command starts listens inside the sandbox,
so another command in the same call can reach it on `localhost`, but your
browser cannot; start a dev server you want to open from your own shell, or
with `unsandboxed: true`. On macOS, `proxied` commands reach the network only
through PanCode's proxy on a per-launch loopback port with a per-launch
password that other users' programs do not have, and direct name lookups fail.
A Mac has one `localhost` for every program, so a command can call a test
server it started, and it can also call every other service on this Mac's
`localhost`, databases and Docker included, without asking. A server
that listens on every address also answers on this Mac's network address, so
bind a test server to `127.0.0.1`. `off` closes `localhost` too.

## Workers

Native workers you dispatch run their commands in their own sandbox when the
host they run on has a backend. Without one, admission refuses them, naming
the reason and the fix, unless you allowed that host in your user settings:
`safety.sandboxUnconfinedLocalWorkers: true` for this machine, or
`allowUnsandboxed: true` on a `fleet.hosts` entry. An allowed worker runs its
commands unconfined and says so: a `bash` result names the confinement its
command actually ran under (`sandboxed: <backend>`, `unconfined` or `host`).
`required` ignores both and also refuses a
partial sandbox. Subprocess and SDK runtimes are not sandboxed by PanCode. A
sandboxed worker's commands have no network unless `safety.egress.workers.mode`
says otherwise, whatever web tools the worker holds; an MCP server it starts
reaches the network only with its own grant
(`pancode mcp trust <id> --network`). Ordinary asks go to the same safety
judge by default, and a worker cannot raise its own level.

A read-only worker's `verify` of a declared project check runs inside its
read-only sandbox without asking, except for `build` checks and catalog
browser or reproduce checks. Its arguments may be plain paths or words, or a
single-token numeric option such as `--test-timeout=120000`; `--inspect*`,
`--debug*` and every other option shape still ask.
See [Workers at each level](../architecture/safety-model.md#workers-at-each-level).

## What the sandbox does not cover

The OS sandbox holds shell commands, the MCP servers a worker starts, and
api 2 extension runtimes. These are checked by the rules above but run with
your own operating-system permissions:

- typed tools such as `write`, `edit` and `artifact`, which run inside
  PanCode under their own path and admission rules;
- the MCP servers the main session starts, unless `safety.confine` names
  `mcp:<id>`. A server's `read` class is your classification, not proof of
  what the server does;
- the commands a project's `.pancode/hooks.yaml` and
  `.pancode/hooks.local.yaml` and extension hooks declare, unless
  `safety.confine` names `hooks`. Your own user `hooks.yaml` always runs on
  the host;
- git hooks run by the typed `git` tool, unless `safety.confine` names `git`,
  and git hooks run by a command outside the sandbox;
- scheduled job commands, unless `safety.confine` names `jobs`, and an
  extension's own programs, unless it names `extension:<id>`;
- external coding agents, which apply their own policy. For a read-only run
  PanCode admits only the runtimes it mediates or that confine themselves:
  `claude-sdk`, `codex-cli` (which starts with `--sandbox read-only`), and
  `agy acp` under `pancode-policy` or `deny-all` governance (where PanCode
  denies every write and command and stops the run if `agy` leaves default
  mode).

An integration that `safety.confine` names runs in the main-session sandbox
with network off (an MCP server keeps the network its trust grants, such as
`pancode mcp trust <id> --allow <host:port>`), and on a host with no sandbox
backend it does not start. Any other one runs on the host, labelled
`unconfined`. A project can only add entries.

An api 2 extension runs inside the sandbox when the host has a backend, and
under Node permission flags alone when it has none. Provider calls send only
the request PanCode builds; a provider gets no access to local files.
Windows has no sandbox backend. WSL2 uses the Linux one and also hides the
Windows interop socket and WSLg (`/run/WSL`, `/mnt/wslg`, `WSL_INTEROP`), so a
contained command cannot start Windows programs. WSL1 has no sandbox.

The masks match known names and value shapes, so a credential stored under an
unusual name stays readable. A contained command can still send what it can
read to a host you allowed or approved, and `open` mode does not watch it at
all. For full isolation, run PanCode inside a container
or a virtual machine. See
[Platform limits](../architecture/safety-model.md#platform-limits).
