# Panes

The [TUI design contract](../architecture/tui-design.md) explains the layout and rendering rules behind these controls.

This page is the operator's path from a clean machine to working panes
beside a PanCode session: what to install, how a session joins its pane
host, the commands and keys, the settings that govern them, what `doctor`
says at each stage, and how to resolve a missing dependency or unavailable pane host.

The installer sets up panes; after an npm, pnpm or Bun install, run
`pancode panes install` once. Bare `pancode` in an interactive terminal then opens
its own private pane host, on that pinned herdr, with no setup question. When the host cannot start, PanCode prints
one line and runs in the plain terminal, as it does for headless, non-terminal
and `TERM=dumb` runs and inside herdr, tmux, Zellij or screen. Only the interactive
session activates panes. `pancode run`, `pancode acp` and dispatched
workers never load the pane layer.

## What you get

Inside its pane host, PanCode can open panes beside the session pane. On
`/quit`, it closes every pane and stops the host:

- **The logs pane.** `/panes open logs` follows the display feed
  (`<stateDir>/runs/<runId>/feed.jsonl`) of the dispatched run whose feed was
  written most recently, with `tail -n 200 -F`.
- **The shell pane.** `/panes open shell` opens a login `bash` in the
  workspace.
- **Coding peer handoff.** `/panes peer [--cwd <workspace>] <peer> [brief]` opens
  a second PanCode, Claude Code, Codex, OpenCode, Antigravity CLI, or Pi in a PanCode-owned pane.
  The brief is limited to 8,192 UTF-8 bytes and `--cwd` must name an existing directory.
  A second PanCode takes no brief on its command line; open it without one and give it its task afterwards.
  It runs against this session's PanCode directories and saved credentials, not the pane host's environment.
  This is an interactive handoff; PanCode can close the owned pane but does not
  capture a managed run or run record from its contents. See [Coding Agent
  Interoperability](interop.md).
- **The Agents hub and Board panel.** `Alt+W` (`Alt+2`, `/fleet`) toggles the in-process Agents hub (workers, collectives, and live coding-peer panes grouped by Needs input, Running, and Completed), and `Alt+K` (`Alt+4`, `/board`) toggles the in-process Board panel (Data, Chart, and Experiment views). Both run directly inside PanCode in any terminal, with or without panes. See [The Board panel](#the-board-panel).
- **Extension panes.** An installed extension can run its own program in a pane in the `extension` dock slot below the session. The [music pack](../../hub/packs/extensions/music/README.md) uses it for focus radio.
- **Status.** PanCode reports session state on its pane as agent `pancode`: `working`, `blocked` while a tool call waits on an approval, and `idle`. A failed dispatch leaves a transcript notice.

PanCode acts only on panes it created, which carry a `pancode_owner` metadata token. A pane you opened yourself in herdr is never closed, zoomed, or retargeted. The hosting pane is the one exception: PanCode reports status on it, returns keyboard focus to it, and leaves zoom on its tab.

The logs and shell panes need a live pane host and say so. A plain session that started without the
pane layer (see [Turn panes on](#turn-panes-on)) loads no pane code; `/panes` reports why panes are
inactive.

## Install, from a clean machine

PanCode does not bundle the pane host in the npm package. The binary comes from a registry that
pins each release's URL and sha256 per platform. Both installers (`install.sh`
and `install.ps1`) run `pancode panes install` on install and upgrade to
provision the pinned pane host, and `pancode upgrade` refreshes it after
an npm, pnpm, or Bun upgrade when panes were already installed. Bare launch
updates an already-installed pane host when its pin moved. For other programs, a copy already on
`PATH` wins over a vendored one when it clears the registry's minimum version.

| Component | Role | Pinned | Minimum on `PATH` |
| --- | --- | --- | --- |
| Panes | Pane host. PanCode hosts itself only on its own pinned copy; a copy on `PATH` is never used for hosting. | 0.9.5 | not used for hosting |

The registry is `src/lib/programs/registry.ts`. The pane host has pinned assets for Linux and macOS on x64 and arm64 and for Windows on x64. The Windows asset is a zip holding `herdr.exe` and the ConPTY runtime it loads from `conpty/`. On Windows the pane client talks to herdr over its named pipe, and PanCode's private host runs as a herdr `--session` named `pancode-<12 hex>`, so its socket and logs live under herdr's own config directory (`%APPDATA%\herdr\sessions\`, or `$XDG_CONFIG_HOME\herdr\sessions\` when that is set) while its managed config stays in the state directory. PanCode opened from PowerShell or Windows Terminal gets the same host, docks and keys as on Linux and macOS. New panes start herdr's PowerShell, and a shell or logs pane receives its command through the `PANCODE_PANE_RUN` variable, so the line PowerShell records in its history is the same inert runner each time. Windows on ARM has no herdr asset, so PanCode runs in the plain terminal there.

A pane command such as `/panes` reports a missing pane host and names its
install command (`pancode panes install`), and `doctor` reports the same
gap. After an npm, pnpm, or Bun install, or when an installer run was
offline, run `pancode panes install` to provision the pane host:

```bash
npm install -g @panstudio/pancode
pancode configure
pancode panes install              # the installers do this for you
```

Install verifies the registry's checksum before publishing the executable.
`pancode programs list` shows the selected binary and version. For programs
that accept a `PATH` copy, if a `PATH` copy is below the registry's minimum
version, the listing explains why PanCode selects the vendored copy or requests
installation.

The vendored programs live under the data root (`pancode paths`), so
`pancode reset --data` removes them and `programs install` brings them back.

## Turn panes on

Panes are always on. Bare `pancode` in an interactive terminal opens PanCode's
own private pane host: it starts its pinned herdr, runs the session in
one of its panes and hands the terminal back when you quit. Each project gets
its own host. There is no question to answer and no setting to change. A
missing herdr is not downloaded at launch in a home that never had panes: the
session runs in the plain terminal without a launch notice, a pane command such
as `/panes` answers ``terminal panes are not installed. Run
`pancode panes install`, then restart `pancode` ``, and `pancode doctor`
warns; `pancode panes install` adds them. A home that already
has panes updates them when the pinned version moves: the launch prints
`PanCode: setting up terminal panes (one time)...` and downloads the new pin,
waiting at most 30 seconds. If that fails, it prints ``PanCode: terminal
panes unavailable (<reason>). Continuing in this terminal; run `pancode
panes install` to retry.`` and the session runs in the plain terminal. Later
launches skip that update for a day, or until the pinned version changes, and
stay quiet. On a platform with no pinned herdr
build the session simply runs in the plain terminal. The installers
(`install.sh`, `install.ps1`) provision the same copy, and `pancode panes
install` installs it ahead of time; both always retry.

The host is private. Its server, socket, config and state live under PanCode's
own directories (see [Artifact placement](../architecture/artifact-placement.md)),
so your own `herdr`, its sessions, its `~/.config/herdr` and its socket never
see it, and quitting removes it. Shells opened in its panes get your own
`XDG_CONFIG_HOME` and `XDG_STATE_HOME` back and keep your `XDG_RUNTIME_DIR`.
PanCode writes the host's herdr
config on every launch: its prefix is `ctrl+b`, herdr's own help, settings,
workspace, picker and reload screens are unbound, sounds and update checks are
off, and the pane chrome follows `interface.outputDetail`: compact drops pane
gaps, labels and scrollbars, and detailed draws outer borders. Changing the output detail in
the session redraws the host's chrome live.

Started from a pane of your own herdr (`HERDR_ENV=1` with a socket that is not
PanCode's), bare `pancode` runs in that pane's plain terminal, as it does
inside tmux, and never starts a pane host of its own there. It reports itself
to your herdr as an agent: its state (`working`, `blocked` while a permission
ask or question waits on you, `idle`) and its session, with
`pancode --resume <session id>` as the command that resumes it, for herdr to
show and reopen. A clean quit releases the pane.

A launch stays in the plain terminal for `run`, `acp`, a non-terminal stdin or
stdout, `TERM=dumb`, a session already inside herdr, tmux, zellij or screen, an
editor's integrated terminal (VS Code family via `TERM_PROGRAM=vscode`,
including Cursor, Windsurf, VSCodium, Remote-SSH and WSL terminals; JetBrains
via `TERMINAL_EMULATOR=JetBrains-JediTerm`; and Zed via `ZED_TERM`), and a
launch from a pane of PanCode's own host. A plain session loads no pane code.
In an editor terminal, board content stays reachable through `/view`, dock
toggles and pane commands explain why panes are off and point to `/view`, and
`interface.panes.inEditorTerminal: true` (restart) forces PanCode's private pane
host on. Its command palette lists `/panes` dimmed with `needs a pane host;
this session has none` (or `off in <editor> terminal; use /view` inside an
editor terminal).

Inside PanCode's private host, the pane layer activates when `HERDR_ENV=1` is set
and `HERDR_SOCKET_PATH` points at PanCode's own host socket, which connects and
answers a ping inside one second.

### A second terminal in the same folder gets its own panes

Opening PanCode in a folder whose pane host another open terminal still shows does not join that terminal's session. The second launch prints `PanCode: this folder already has a PanCode in another terminal; this one has its own panes.` and starts its own private host with its own session and full panes. A folder has up to four hosts. A launch takes them in slot order and rejoins the first one whose session no open terminal shows, which is a host you detached from. When all four are shown in other terminals, the launch prints ``PanCode: terminal panes unavailable (this folder's pane host is in use by another terminal, pid N, so this terminal starts its own session). Continuing in this terminal.`` and runs without panes, with its own session, until one of the four exits (#420). A pane host per launch is verified on Linux only.

Over SSH (`SSH_CONNECTION`, `SSH_CLIENT` or `SSH_TTY` set), a launch that finds its folder's session still held by another launcher detaches that launcher and rejoins the session, so a dropped connection does not strand it and a session started at the machine continues from another one. An earlier SSH launcher gets SIGHUP; a local terminal's launcher gets SIGUSR2, detaches its client as a dropped link does, and prints `PanCode: an SSH terminal took over this session, which keeps running there. This terminal is detached.` A launch from a local terminal never takes a session from anyone. If the holder does not detach, the launch is refused with a message naming its pid and `kill -HUP <pid>` (SSH) or `kill -USR2 <pid>` (local). Windows has neither signal, so this rejoin is POSIX only.

The host key includes the canonical project and state directories: symlink aliases reuse the host, while separate PanCode roots and separate git worktrees get separate hosts, including on Windows. Non-terminal stdin or `TERM=dumb` skips hosting. This is implemented in [workspace launch](../../src/domains/panes/workspace/launch.ts).

When the creator launcher receives SIGTERM, or SIGHUP because its local terminal closed, it verifies the workspace identity and publishes the exit marker before detaching. If that is the host's last workspace, the launcher stops the host directly rather than closing the workspace under possibly delayed attached clients; otherwise it closes only the verified workspace. Terminating a reattached launcher leaves the original workspace running. The launcher then exits 129 after SIGHUP and 143 after SIGTERM. A closed local terminal therefore ends that terminal's session and leaves no host behind, as it would in a plain terminal; leave PanCode running by detaching from herdr instead with Ctrl+B then q (Ctrl+B d types a `d` into PanCode). Over SSH, SIGHUP (a dropped link) only detaches the client: the launcher exits 129, and the session and its host keep running for the next SSH launch to rejoin.

When PanCode inside the pane crashes or ends on a signal, it still records its exit status. The launcher disposes of the workspace, prints `PanCode workspace ended with exit code N` on stderr (followed by the pane's last error lines when it captured any), and exits with that status (for example 1 or 143), so the outer terminal and any script around it see the failure ([workspace-launch.ts](../../src/cli/workspace-launch.ts)).

## What doctor says

`pancode doctor` never fails an install for missing panes; the rows are
warnings that name the next step. The tool rows come first, then the pane
rows. For example, run from a plain terminal, the diagnostics include:

```text
OK   terminal panes         pane host 0.9.5 (PanCode's pinned copy) at /home/you/.local/share/pancode/tools/herdr/0.9.5/herdr
OK   panes mode             PanCode's private pane host opens with bare `pancode`; this command is not running inside one
```

A missing pinned herdr is a WARN that names `pancode panes install`; a bare launch installs it only in a home that already had panes, when the pinned version moved;
on a platform with no pinned herdr the row is INFO. A missing asciinema is always INFO. Outside a pane host,
doctor prints only `panes mode` and does not probe a socket. Run inside PanCode's own pane host, it adds
`panes socket`, `panes binary`, and `panes journal dir`. `panes binary` names the pinned herdr the private host runs, as the `terminal panes` row does; a herdr on PATH is never that binary.
The `panes mode` row reports what a bare `pancode` would do from where doctor runs, by the same rule the launcher uses.
From a pane of your own herdr it reads ``plain; bare `pancode` stays in this terminal (already inside a terminal multiplexer)``.
Inside PanCode's own host, or under tmux, zellij, screen, `TERM=dumb`, or an
editor's integrated terminal (VS Code, JetBrains, Zed), it says the launch stays
in the terminal and why; in an editor terminal it also names `/view` and the
`interface.panes.inEditorTerminal` override.
The `panes journal dir` row reads `has no run journal yet` when `<state>/telemetry/runs` does not exist and warns when it is not writable, because `fleet view` then has no transcript to follow.

## Commands and keys

| Surface | What it does |
| --- | --- |
| `/panes` | Shows whether panes are available, each running dock's visibility and target share, open panes by name, and the commands to open a preset. When panes are available it also shows whether the journal is on. |
| `/panes open logs\|shell` | Open a preset pane; a second open focuses the pane that is already there instead of splitting again. |
| `/panes open <command…>` | Open an arbitrary command in a pane labelled with its first word. The model's `panes` tool cannot pass an argv; it opens a command pane through `command` instead, under bash's policy and the sandbox. |
| `/panes zoom [target]` | Toggle zoom on a PanCode-owned pane (default: the hosting pane). |
| `/panes close [target\|all]` | Close an owned pane or tab by its exact name (case-insensitive). With no target, close all PanCode-owned panes. Closing a tab leaves any panes PanCode does not own in place. |
| `/panes peer [--cwd <workspace>] <peer> [brief]` | Open `pancode`, `claude-code`, `codex`, `opencode`, `antigravity` or `pi` (binaries `pancode`, `claude`, `codex`, `opencode`, `agy`, `pi`) in an owned pane. `pancode` refuses a brief. |

In a session with a pane host, the model's `panes` tool addresses panes and tabs by name. `open` takes either a `view` (`logs` or `shell`) or a shell `command` with a `name`. For example, `panes(action="open", view="shell", name="build", where="tab", tab="work")` opens a shell in the named tab. A command pane runs under the same policy and OS sandbox as a `bash` call, reaching only egress origins already granted: an ungranted origin is denied without a card. A raw `argv` stays operator-only through `/panes open`.
The model can `focus`, `rename`, `resize`, `zoom`, `park`, `wake`, `arrange` and `close`. `focus` and `zoom` move your keyboard, so each asks one confirmation card first. `park` keeps the process running out of sight. `handoff` opens a peer. `send` works only on a handoff pane; `wait` and `read` work on a handoff pane or a command pane, and they replace driving the pane host's CLI through `bash`. A shell or logs pane cannot be driven. `send` delivers a prompt of at most 8,192 bytes, or one interrupt key (`esc` or `ctrl+c`), and nothing else, so no field types raw text or presses a key that could accept an approval; a prompt to a second PanCode session becomes a turn on that session's own queue, labelled as coming from this one, and it refuses a peer that is blocked on its operator. On a peer, `wait` waits up to 120 seconds by default (at most 600) for the peer to settle and reports `blocked` when the peer is asking its operator. On a command pane, `wait` takes a literal `match` or a `regex`, waits 30 seconds by default (at most 600), and on a match returns the matched line and the last 200 lines by default (at most 400); after a timeout, read or wait again. Without `match` or `regex`, `wait` on a command pane waits up to 120 seconds by default (at most 600) for its command to exit and reports how it ended, which reads as success only for exit code 0, so a long command can run where you watch it while the model waits for its result. `read` returns the last 120 lines by default (at most 400) under the untrusted-content banner, because what a peer or command prints is unverified, with secrets masked as in `bash` output. Once a command pane's process has exited, `read` reports how it ended. A brief or a prompt leaving the session passes the same information-flow check as a handoff brief. Its `list` action reports the `extension` dock as `visible`, `hidden`, or `closed`. See
[Tool Usage](tool-usage.md).

### Showing, hiding and closing docks

The `extension` dock below the session pane is the pane-host surface with a show, hide and close lifecycle, while `Alt+W` toggles the in-process Agents hub ([Fleet Dispatch](fleet-dispatch.md)) and `Alt+K` toggles the in-process Board panel. A dock is in one of three states:

| State | Meaning |
| --- | --- |
| `visible` | The dock is in the layout beside the session pane. |
| `hidden` | The pane is parked out of sight with its process still running. |
| `closed` | No process. |

An extension that opens a dock pane can declare a global key for it, and the program inside the pane can send the same action back to PanCode through a tap file. The first tap acts at once, with no delay while PanCode waits to see whether a second tap follows. A second tap of the same key within 400 ms (`DOCK_DOUBLE_TAP_MS` in `src/lib/panes/dock-keys.ts`) reaches the extension as a double tap. A double tap spends both taps, so a third quick tap starts a fresh pair. Taps for one dock run in order, so a double tap that lands while the first tap's move is still in flight is handled after the move settles. The [music pack](../../hub/packs/extensions/music/README.md), for example, shows or hides its pane on a tap and closes it on a double tap.

**Parking.** Hiding moves the pane with Herdr's `pane.move` into one tab labelled `pancode parked` in the PanCode workspace. Every parked surface of a session shares that tab, and Herdr removes the tab when its last pane leaves. Showing a parked dock moves it back beside the session pane at the share it held before it was hidden, so a divider you dragged survives the round trip. Showing never focuses the pane by itself. A pane you move out of the parking tab yourself counts as visible from then on. The `panes` tool's `park` and `wake` actions use the same parking tab for any owned pane.

Showing a dock is refused, and the dock stays hidden, when the session pane is too small for the dock's floor (see Dock geometry).

**Zoomed tab.** Herdr refuses to move a pane into or out of a zoomed tab. PanCode does not leave zoom ahead of a move. After that refusal it runs `pane.zoom off` on the session pane, which focuses it, and retries the move once.

**Crash safety.** Parked docks are out of sight, so a crash could leave a hidden extension pane running with nothing on screen. Docks carry `dock` and `pid` tokens. Before preparing its own surfaces, a new session closes every pane in the `pancode parked` tab of its workspace that carries PanCode's ownership token, a `dock` token, and the `pid` of a process that no longer exists. Panes owned by a live process, visible docks, and surviving unrelated parked utility or terminal panes are never touched.

### What closes what

- A pane the operator closed from herdr is treated as closed the moment herdr
  reports it, so the next open starts a fresh pane rather than acting on a pane
  that is not there.
- `/panes close shell`, `/panes close logs`, `/panes close all` close the
  utility panes. `/panes close all` and `/panes close <label>` also close docks, hidden or not.
- `/quit` in PanCode's private pane host closes every pane in the host, shell and logs
  panes included, then stops the host, so nothing outlives the session and the next launch
  starts from a single session pane. The host never restores an earlier layout.

## The Board panel

The Board panel runs directly inside PanCode in any terminal (with or without panes) and shows titled documents of status rows, key and value rows, tables, image references, and text. It has three built-in views: Data (the datasets the session read, wrote, or queried, with their shape and grain), Chart (the figures its turns produced), and Experiment (the project's model runs against their baselines), built from the [board facts](analytics.md#board-facts) PanCode records and analysis code writes. Each view is a [`pancode.board.view/v1`](../architecture/board-views.md) document.

| Surface | What it does |
| --- | --- |
| `/board` | Toggle the in-process Board panel (or return to Chat when it is already open). |
| `/board <view>` | Open the Board panel directly on that view: its id (`data`, `chart`, `experiment`) or title in any case. An unknown name lists the available ids. |
| `/board hide` | Close the Board panel back to Chat (warns if Board is not open). |
| `/board close` | Close the Board panel back to Chat (warns if Board is not open). |
| `Alt+K` / `Alt+4` | Toggle or jump to the in-process Board panel (`pancode.board.toggle` / `pancode.panel.board`; `Ctrl+G` then `k` or `4` on terminals without Alt). |

Keys inside the Board panel:

| Key in the Board panel | What it does |
| --- | --- |
| `Tab`, `]` / `Shift+Tab`, `[` | Next or previous view |
| `1` to `9` | Jump to that view |
| `Up`, `Down` (`k`, `j`) | Move between rows that open; scroll when the view has none |
| `PgUp`, `PgDn` (`Ctrl+U`, `Ctrl+D`), `Home`, `End` (`g`, `G`) | Scroll |
| `Enter`, `Right` (`l`) | Open the status or table row under the cursor one level down, such as one dataset |
| `Left`, `Backspace` (`h`) | Back up one level |
| `r` | Run the view again |
| `/` | Close the Board panel and start a slash command in the composer |
| `Esc`, `Alt+K`, `Ctrl+G k` | Close the Board panel and return to Chat |

Board views load in-process when first shown and on `r`. After a turn in which the main agent ran a tool that can change files or when new board facts are stored, reloads coalesce and refresh the active view while marking other views stale until visited. A new or resumed session refreshes the list of views. An image section draws inline up to 18 rows using Kitty graphics where the terminal draws them, half-block cells otherwise, and text captions for SVG or 16-color terminals. At narrow widths the active tab stays visible with previous/next markers, and at 1-2 body rows the panel shows a single-line resize fallback rather than clipped headers.

`/view board` continues to list the same views inside `/view` (highlighting the Board tab in the top bar), previewing each view with the same layout and listing drill-down rows below it.

## Dock geometry

The extension pane below the session is a dock. The Agents hub (`Alt+W`) and Board panel (`Alt+K`) run in-process inside PanCode. Each dock has a fixed side, a default share of the session pane's height, and a floor in cells:

| Dock | Side | Default share | Floor | Session pane needs at least |
| --- | --- | --- | --- | --- |
| extension | below | `0.3` | 12 rows | 24 rows |

An extension pane may ask for its own share and a higher floor of up to 24 rows when it opens. A share is capped at half the axis, and the floor wins over a smaller share. A dock whose floor exceeds half of the session pane's axis is refused with `the <slot> dock needs <n> rows and at most half of <m> is available; enlarge the anchor pane before trying again`. Showing a hidden dock plans the same way, with the share the dock held when it was hidden, and a refusal leaves it hidden.

A divider you drag in herdr becomes the dock's new target share, and a dock you close stays closed. Opening or showing a dock never steals focus by itself. Repeating `/panes open logs` or `shell` moves the keyboard into the pane that is already there. Opening or showing an extension pane leaves the keyboard in PanCode.

## Settings

| Key | Default | What it controls |
| --- | --- | --- |
| `interface.panes.inEditorTerminal` | `false` | `true` opens PanCode's private pane host inside VS Code, JetBrains and Zed integrated terminals. Takes effect at the next start. |
| `interface.keybindings."pancode.board.toggle"` | `alt+k` | Rebind the board key. The leader entry `Ctrl+G` then `k` is fixed. |
| `fleet.history.journal` | `true` | Whether dispatched runs write their display feed to `<stateDir>/runs/<runId>/feed.jsonl`, which the Agents panel's live stream, the logs pane, and `fleet view` follow, and its structural projection to the run's telemetry journal. `/panes` prints it as `journal`. |

`interface.panes.inEditorTerminal` takes effect at the next start. In `/settings`, the pane keys are under Workspace, group Panes (`/settings workspace`). The keys are also in the
[Configuration Reference](configuration-reference.md).

## Troubleshooting

**`panes are inactive: this session started without panes`** on `/panes`: the session booted without the panes extension. Restart with
`pancode` in a plain terminal to open its own pane host.

**``panes are inactive: terminal panes are not installed. Run `pancode panes install`, then restart `pancode` ``**: PanCode's pinned herdr is missing, so the launch stayed in the plain terminal without a notice. Run `pancode panes install`, then start `pancode` again. `pancode doctor` shows the same gap as a WARN on the `terminal panes` row.

**`terminal panes are not available in this session: ...`**
on `/panes open logs` or `shell`: this pane-enabled session could not reach its pane host.
Quit and start bare `pancode` in a plain terminal.

**`no dispatched run has written a display feed under … yet`** on
`/panes open logs`: the logs pane follows a run's display feed and no run has
started in this state root, or `fleet.history.journal` is `false`. Dispatch something first.

**`the <slot> dock needs <n> rows …`**: the session pane is too small for the dock. Enlarge it and open again.

**A dock disappeared after a key press**: it was hidden, not closed. Look for the tab labelled `pancode parked` in the PanCode workspace, or press the dock's key again to show it. `/panes` marks a parked dock `hidden`, and the `panes` tool's `list` reports it as `hidden`.

**A dock closed when I wanted it hidden**: two taps of the same key landed within 400 ms, which the extension may treat as close (the music pack does). Tap once and wait.

## Where things live

| Path | What |
| --- | --- |
| `<data>/tools/<id>/<version>/` | Vendored programs with their license files and an install marker. |
| `<state>/runs/<runId>/feed.jsonl` | The run's display feed, which the Agents panel's live stream and the logs pane follow. |
| `<state>/telemetry/runs/<runId>/journal.jsonl` | The run's telemetry journal. |

Resolve `<data>` and `<state>` with `pancode paths`.
