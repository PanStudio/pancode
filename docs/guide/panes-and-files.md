# Panes and the Files Pane

The [TUI design contract](../architecture/tui-design.md) explains the layout and rendering rules behind these controls.

This page is the operator's path from a clean machine to a working files pane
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

- **The files tab.** A dedicated full-window file view tab (`files`). In a PanCode window it opens at boot while focus stays in PanCode. `/files` or
  `Alt+E` opens, reveals, or focuses the `files` tab; `Alt+E` inside the tab returns to PanCode while keeping the tab open,
  and two taps within 400 ms close it for real. Picking a file sends it back to the composer as an `@file`
  mention and returns the keyboard to the prompt. The engine behind it is
  yazi, a vendored file manager that `pancode panes install` provides.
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
- **The Agents hub and Board panel.** `Alt+W` (`Alt+2`, `/fleet`) toggles the in-process Agents hub (workers, collectives, and live coding-peer panes grouped by Needs input, Running, and Completed), and `Alt+K` (`Alt+4`, `/board`) toggles the in-process Board panel (Data, Chart, and Experiment views). Both run directly inside PanCode in any terminal, with or without panes. See [The board dock](#the-board-dock).
- **Extension panes.** An installed extension can run its own program in a pane in the `extension` dock slot below the session. The [music pack](../../hub/packs/extensions/music/README.md) uses it for focus radio.
- **Status.** PanCode reports session state on its pane as agent `pancode`: `working`, `blocked` while a tool call waits on an approval, and `idle`. A failed dispatch leaves a transcript notice.

PanCode acts only on panes it created, which carry a `pancode_owner` metadata token. A pane you opened yourself in herdr is never closed, zoomed, or retargeted. The hosting pane is the one exception: PanCode reports status on it, returns keyboard focus to it, and leaves zoom on its tab.

When an `@file` mention expands to an image and the routed model cannot accept images, PanCode refuses to submit the turn and prints `IMAGE_INPUT_UNSUPPORTED` with the route and up to five known vision-capable `connection/model` choices to pick in `/model`. When the active preset sets its `vision` slot, that sidecar describes the image instead and the turn proceeds.

In a pane-enabled session where the pane host did not answer, `/files` still works as a one-shot
in-terminal chooser: the file view takes over the terminal for one pick and returns to the session
with the selection in the composer. The logs and shell panes need a live pane host and say so. A
plain session that started without the pane layer (see [Turn panes on](#turn-panes-on)) loads no
pane code and has no files pane at all; `/panes`, `/files`, and `Alt+E` report why panes are inactive.

## Install, from a clean machine

PanCode bundles neither the pane host nor the files-pane engine in the npm
package. The package ships the engine's configuration (the profile under
`src/domains/panes/yazi/assets/`), and the binaries come from a registry that
pins each release's URL and sha256 per platform. Both installers (`install.sh`
and `install.ps1`) run `pancode panes install` on install and upgrade to
provision the pinned pane host and the pinned files-pane engine together
(reporting each outcome separately), and `pancode upgrade` refreshes both after
an npm, pnpm, or Bun upgrade when panes were already installed. Bare launch
never downloads the files-pane engine (and only updates an already-installed
pane host when its pin moved). PanCode runs only its own pinned files-pane
binaries; a copy on `PATH` is never used. For other programs, a copy already on
`PATH` wins over a vendored one when it clears the registry's minimum version.

| Component | Role | Pinned | Minimum on `PATH` |
| --- | --- | --- | --- |
| Panes | Pane host. PanCode hosts itself only on its own pinned copy; a copy on `PATH` is never used for hosting. | 0.9.5 | not used for hosting |
| Files | Files pane engine (and its helper binary). A copy on `PATH` is never used. | 26.9.1 | not used |

The registry is `src/lib/programs/registry.ts`. The pane host has pinned assets for Linux and macOS on x64 and arm64 and for Windows on x64. The Windows asset is a zip holding `herdr.exe` and the ConPTY runtime it loads from `conpty/`. On Windows the pane client talks to herdr over its named pipe, and PanCode's private host runs as a herdr `--session` named `pancode-<12 hex>`, so its socket and logs live under herdr's own config directory (`%APPDATA%\herdr\sessions\`, or `$XDG_CONFIG_HOME\herdr\sessions\` when that is set) while its managed config stays in the state directory. PanCode opened from PowerShell or Windows Terminal gets the same host, docks and keys as on Linux and macOS. New panes start herdr's PowerShell, and a shell, logs or files pane receives its command through the `PANCODE_PANE_RUN` variable, so the line PowerShell records in its history is the same inert runner each time. In the files pane, Yazi runs its keymap commands through `cmd.exe`, and the managed profile writes the Ctrl+Y and Alt+E bindings in that form. Windows on ARM has no herdr asset, so PanCode runs in the plain terminal there.

The first `/files` invocation reports any missing dependency and names its
install command (`pancode panes install`), and `doctor` reports the same
dependencies. After an npm, pnpm, or Bun install—or when an installer run was
offline—run `pancode panes install` to provision both components:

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
`pancode programs remove yazi` removes only PanCode's copy.

## Turn panes on

Panes are always on. Bare `pancode` in an interactive terminal opens PanCode's
own private pane host: it starts its pinned herdr, runs the session in
one of its panes and hands the terminal back when you quit. Each project gets
its own host. There is no question to answer and no setting to change. A
missing herdr is not downloaded at launch in a home that never had panes: the
session runs in the plain terminal without a launch notice, a pane feature such
as `/panes`, `/files` or `Alt+E` answers ``terminal panes are not installed. Run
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
Outside Windows, the files pane's Yazi alone uses a private runtime directory beside the host
socket as its `XDG_RUNTIME_DIR`, `XDG_STATE_HOME` and `TMPDIR`, and that
directory is removed with the host. PanCode writes the host's herdr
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
The files pane is a separate switch, off by default:

```yaml
interface:
  panes:
    files:
      enabled: true    # allow the files pane
```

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
rows. For example, run from a plain terminal with the files pane enabled and
a superseded vendored files engine, the diagnostics include:

```text
OK   terminal panes         pane host 0.9.5 (PanCode's pinned copy) at /home/you/.local/share/pancode/tools/herdr/0.9.5/herdr
WARN files pane             files pane 26.8.15 is superseded by 26.9.1; run `pancode panes install`
INFO files pane profile     /home/you/.cache/pancode/yazi/profile (missing); user config /home/you/.config/yazi is separate and untouched
OK   panes mode             PanCode's private pane host opens with bare `pancode`; this command is not running inside one
OK   panes layout           off
OK   panes journal dir      /home/you/.local/state/pancode/telemetry/runs is writable
```

A missing pinned herdr is a WARN that names `pancode panes install`; a bare launch installs it only in a home that already had panes, when the pinned version moved;
on a platform with no pinned herdr the row is INFO. A missing yazi is a WARN only while the files pane is enabled;
otherwise `files pane profile` reads `disabled by settings`. A missing asciinema is always INFO. Outside a pane host,
doctor prints only `panes mode` and `panes layout` and does not probe a socket. Run inside PanCode's own pane host, it adds
`panes socket`, `panes binary`, and `panes journal dir`. `panes binary` names the pinned herdr the private host runs, as the `terminal panes` row does; a herdr on PATH is never that binary.
The `panes mode` row reports what a bare `pancode` would do from where doctor runs, by the same rule the launcher uses.
From a pane of your own herdr it reads ``plain; bare `pancode` stays in this terminal (already inside a terminal multiplexer)``.
Inside PanCode's own host, or under tmux, zellij, screen, `TERM=dumb`, or an
editor's integrated terminal (VS Code, JetBrains, Zed), it says the launch stays
in the terminal and why; in an editor terminal it also names `/view` and the
`interface.panes.inEditorTerminal` override.
The `panes journal dir` row reads `has no run journal yet` when `<state>/telemetry/runs` does not exist and warns when it is not writable, because `fleet view` then has no transcript to follow.

The `files pane profile` row is `missing` (INFO) until the first open generates it, then
`current`. `stale` (WARN) means one of the engine version, PanCode's version, the `ya` path, the
vendored profile assets, or the theme changed since, and the next open regenerates it.
With the files pane enabled and usable `yazi` and `ya` binaries, `doctor --fix` regenerates a missing or stale profile and checks that each
generated TOML file parses before installing it. A failed generation leaves a failure marker in PanCode's cache. Later doctor runs keep reporting WARN `generation failed` until
regeneration succeeds or the operator resets the profile.

## Commands and keys

| Surface | What it does |
| --- | --- |
| `/files` | Open, reveal, or focus the full-window `files` tab and move the keyboard into it. In a pane-enabled session whose host did not answer, runs the one-shot in-terminal chooser; in a plain session without panes, reports that the files pane is inactive. |
| `Alt+E` | From PanCode focus, opens, reveals, or focuses the `files` tab (`pancode.files.toggle`; `Ctrl+G` then `e` on terminals without Alt). From inside the `files` tab, returns to PanCode while keeping the tab open. Two taps within 400 ms close the tab. See [Showing, hiding and closing docks](#showing-hiding-and-closing-docks). |
| `/files open` | Open the `files` tab, show it when hidden, or focus it when it is already open. The keyboard moves into it. |
| `/files hide` | Park the `files` tab out of the tab bar. Yazi keeps running and keeps its directory. Reports `the files tab is not open` when nothing is running. |
| `/files close` | Close the `files` tab and end Yazi, hidden or not. |
| `/files pick` | Borrow the `files` tab for one selection, then close it. In a pane-enabled session whose host did not answer, `/files` always behaves this way. |
| `/panes` | Shows whether panes are available, the files pane's state, each running dock's visibility and target share, open panes by name, and the commands to open a preset. When panes are available it also shows whether the journal is on. |
| `/panes open files\|logs\|shell` | Open a preset pane; a second open focuses the pane that is already there instead of splitting again. |
| `/panes open files --once` | The same one-shot pick as `/files pick`. |
| `/panes open <command…>` | Open an arbitrary command in a pane labelled with its first word. The model's `panes` tool cannot pass an argv; it opens a command pane through `command` instead, under bash's policy and the sandbox. |
| `/panes show <run-or-agent>` | Take the workers dock over for a live (running or retrying) run, matched by agent id substring first and run id prefix second, newest first. The dock behavior is in [Fleet Dispatch](fleet-dispatch.md). |
| `/panes zoom [target]` | Toggle zoom on a PanCode-owned pane (default: the watch pane). |
| `/panes close [target\|all]` | Close an owned pane or tab by its exact name (case-insensitive). With no target, close all PanCode-owned panes. Closing a tab leaves any panes PanCode does not own in place. |
| `/panes peer [--cwd <workspace>] <peer> [brief]` | Open `pancode`, `claude-code`, `codex`, `opencode`, `antigravity` or `pi` (binaries `pancode`, `claude`, `codex`, `opencode`, `agy`, `pi`) in an owned pane. `pancode` refuses a brief. |

In a session with a pane host, the model's `panes` tool addresses panes and tabs by name. `open` takes either a `view` (`files`, `workers`, `board`, `logs` or `shell`) or a shell `command` with a `name`. For example, `panes(action="open", view="shell", name="build", where="tab", tab="work")` opens a shell in the named tab. A command pane runs under the same policy and OS sandbox as a `bash` call, reaching only egress origins already granted: an ungranted origin is denied without a card. A raw `argv` stays operator-only through `/panes open`.
The model can `focus`, `rename`, `resize`, `zoom`, `park`, `wake`, `arrange` and `close`. `focus` and `zoom` move your keyboard, so each asks one confirmation card first. `park` keeps the process running out of sight. `show` follows a run in the workers dock. `handoff` opens a peer. `send` works only on a handoff pane; `wait` and `read` work on a handoff pane or a command pane, and they replace driving the pane host's CLI through `bash`. A shell or logs pane cannot be driven. `send` delivers a prompt of at most 8,192 bytes, or one interrupt key (`esc` or `ctrl+c`), and nothing else, so no field types raw text or presses a key that could accept an approval; a prompt to a second PanCode session becomes a turn on that session's own queue, labelled as coming from this one, and it refuses a peer that is blocked on its operator. On a peer, `wait` waits up to 120 seconds by default (at most 600) for the peer to settle and reports `blocked` when the peer is asking its operator. On a command pane, `wait` takes a literal `match` or a `regex`, waits 30 seconds by default (at most 600), and on a match returns the matched line and the last 200 lines by default (at most 400); after a timeout, read or wait again. `read` returns the last 120 lines by default (at most 400) under the untrusted-content banner, because what a peer or command prints is unverified, with secrets masked as in `bash` output. Once a command pane's process has exited, `read` reports how it ended. A brief or a prompt leaving the session passes the same information-flow check as a handoff brief. Its `list` action reports the `workers`, `board`, and `extension` docks as `visible`, `hidden`, or `closed`, and lists `files` as an owned tab and pane. Opening the `files` view reveals or focuses the `files` tab; `park` hides it again. See
[Tool Usage](tool-usage.md).

### Picking a file

The pane opens on the workspace directory with the keyboard in it. Yazi's default
keys apply: move with the arrow keys or `j`/`k`, enter a directory with `l` or `Enter`, go up with
`h`, and mark several files with `Space`. PanCode's managed profile adds three keys and changes two. `Ctrl+Y` sends the selection to
PanCode, `Enter` on a file sends the selection as `Ctrl+Y` does, and `Alt+E` returns the keyboard to PanCode while keeping the files tab open (twice quickly closes it). Yazi's `;` and `:` shell prompts start with a redirect, so a typed command's output is discarded (`;`) or goes to the terminal (`:`), never into the pane's event stream. In pick mode `Enter` on a file sends the selection and closes the pane.

What arrives in the composer is appended to the draft, never submitted. A
file becomes `@src/a.ts`; a directory (shown with a trailing `/`) or a path with spaces is inserted as
plain backticked text, because those cannot be file mentions. Up to 32 paths
and 4,096 characters land per pick, duplicates are skipped, and a notice
counts what was inserted. Picking `README.md`, for example, appends
`@README.md` to the draft, returns focus to the composer, and reports one added
path.

### Showing, hiding and closing docks

The dedicated `files` tab (`Alt+E`) uses a three-state lifecycle and double-tap close model, while `Alt+W` toggles the in-process Agents hub ([Fleet Dispatch](fleet-dispatch.md)) and `Alt+K` toggles the in-process Board panel. Each pane-host surface is in one of three states:

| State | Meaning |
| --- | --- |
| `visible` | The `files` tab is open in the tab bar, or the dock is in the layout beside the session pane. |
| `hidden` | The pane is parked out of sight with its process still running. |
| `closed` | No process. |

The first tap acts at once, with no delay while PanCode waits to see whether a second tap follows:

| State before | `Alt+E` (files tab) |
| --- | --- |
| `closed` | Opens the full-window `files` tab and moves the keyboard into Yazi. |
| `hidden` | Restores the parked `files` tab and moves the keyboard into Yazi. Yazi keeps its directory. |
| `visible` | From PanCode, focuses the `files` tab. From inside the `files` tab, returns focus to PanCode and keeps the tab open. |

A second tap of the same key within 400 ms (`DOCK_DOUBLE_TAP_MS` in `src/lib/panes/dock-keys.ts`) closes that surface for real and ends its process. A double tap spends both taps, so a third quick tap starts a fresh pair. Taps for one surface run in order, so a double tap that lands while the first tap's move is still in flight closes it after the move settles. The bare command `/files` opens, reveals, or focuses the `files` tab, and `/files hide` and `/files close` are the explicit park and close halves. None of them has a double-tap window.

**Parking.** Hiding moves the pane with Herdr's `pane.move` into one tab labelled `pancode parked` in the PanCode workspace. Every parked surface of a session shares that tab, and Herdr removes the tab when its last pane leaves. Showing a parked dock moves it back beside the session pane at the share it held before it was hidden, so a divider you dragged survives the round trip. Showing a parked `files` tab recreates its dedicated full-window `files` tab. Showing never focuses the pane by itself; `/files` and `Alt+E` focus Yazi as a separate step. A pane you move out of the parking tab yourself counts as visible from then on.

When Herdr declines a move, the notice names the reason (`the files tab did not hide: …`, `the files tab stayed hidden: …`). Showing a dock is also refused, and the dock stays hidden, when the session pane is too small for the dock's floor (see Dock geometry).

**Zoomed tab.** Herdr refuses to move a pane into or out of a zoomed tab. PanCode does not leave zoom ahead of a move. After that refusal it runs `pane.zoom off` on the session pane, which focuses it, and retries the move once.

**Keys inside the files tab.** A program inside a pane receives keyboard input, so the session's key handler does not receive `Alt+E` there. The `files` tab forwards `Alt+E` to PanCode, which returns keyboard focus to the composer while keeping the `files` tab open. The double-tap window stays PanCode's, so a quick second press closes the `files` tab.

- Alt+E inside Yazi: the managed profile binds `<A-e>` to a `pancode-dock` event published with `ya pub-to`. The event carries the session's pick token, and PanCode ignores a line with another token (counted in the `dropped` figure of `/panes`). This applies to the companion pane on `interface.panes.files.profile: managed`. The `user` profile has no PanCode keymap.

**Boot preparation.** After the first frame is committed, PanCode opens or pre-warms the `files` tab when `interface.panes.files.enabled` is `true` and a pane host is live, so boot never blocks the first paint. Under `interface.panes.layout: files` (the default in PanCode windows) or `cockpit`, it opens the full-window `files` tab while leaving keyboard focus in PanCode. Under other layouts (`off`, `workers`, `board`), it prepares the `files` tab parked in `pancode parked` without changing the tab bar or focus; a silent pre-warm failure closes quietly until an explicit open runs. A companion `files` tab that never reports back while still hidden or unrequested is closed without a notice; once explicitly revealed or focused, a timeout warns and reopens in pick mode.

**Crash safety.** Parked docks and parked `files` tabs are out of sight, so a crash could leave a hidden extension pane or Yazi process running with nothing on screen. Docks carry `dock` and `pid` tokens, and the managed `files` tab carries `role: files` and `pid`. Before preparing its own surfaces, a new session closes every pane in the `pancode parked` tab of its workspace that carries PanCode's ownership token, either a `dock` token or `role: files`, and the `pid` of a process that no longer exists. Panes owned by a live process, visible docks, and surviving unrelated parked utility or terminal panes are never touched.

### What closes what

- From PanCode focus, `/files close` closes the `files` tab. `Alt+E` and `/files` open, reveal, or focus the `files` tab; `Alt+E` inside Yazi returns focus to PanCode while keeping the tab open; `/files hide` parks the tab; and `Alt+E` pressed twice within 400 ms closes it. Yazi owns its own keys until `Enter` on a file or `Ctrl+Y` returns the selection and focus, or `Alt+E` returns to PanCode. A pane the
  operator closed from herdr is treated as closed the moment herdr reports
  it, so the next open starts a fresh tab rather than acting on a pane that is
  not there.
- `/panes close shell`, `/panes close logs`, `/panes close all` close the
  utility panes. `/panes close all` and `/panes close <label>` also close docks, hidden or not.
- `/quit` in PanCode's private pane host closes every pane in the host, shell and logs
  panes included, then stops the host, so nothing outlives the session and the next launch
  starts from a single session pane. The host never restores an earlier layout.

## The board dock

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

`/view board` continues to list the same views inside `/view` (highlighting the Board tab in the top bar), previewing each view with the same layout and listing drill-down rows below it. The standalone `pancode board view --watch` CLI remains available for external inspection of written board files, though opening Board from Chat no longer spawns an external dock pane.

## Dock geometry

The workers dock and the board (right of the session, sharing that column) and the extension pane (below) are docks. The files view opens as its own full-window `files` tab instead of splitting the session pane. Each dock has a fixed side, a default share of the session pane's width or height, and a floor in cells:

| Dock | Side | Default share | Floor | Session pane needs at least |
| --- | --- | --- | --- | --- |
| workers | right | `0.34` | 40 columns | 80 columns |
| board | right | `0.34` | 40 columns | 80 columns |
| extension | below | `0.3` | 12 rows | 24 rows |

The workers floor lets the dock open in an 80-column terminal. An extension pane may ask for its own share and a higher floor of up to 24 rows when it opens. A share is capped at half the axis, and the floor wins over a smaller share. A dock whose floor exceeds half of the session pane's axis is refused with `the <slot> dock needs <n> columns and at most half of <m> is available; enlarge the anchor pane before trying again` (`rows` for a dock below). Showing a hidden dock plans the same way, with the share the dock held when it was hidden, and a refusal leaves it hidden.

A divider you drag in herdr becomes the dock's new target share, and a dock you close stays closed. Opening or showing a dock or boot-opening the `files` tab (`interface.panes.layout: files` or `cockpit`) never steals focus by itself. The explicit actions that move the keyboard into a pane are the ones that open, reveal, or focus the `files` tab (`/files`, `Alt+E`, `/files open`, `/panes open files`, and the model's `panes` open of `files`) and repeating `/panes open logs` or `shell`. Opening or showing the workers dock with `Alt+W`, the board with `Alt+K` or `/board`, and an extension pane leave the keyboard in PanCode.

## Settings

| Key | Default | What it controls |
| --- | --- | --- |
| `interface.panes.files.enabled` | `false` | Whether `/files`, its key, `/panes open files`, and the `panes` tool may open the files tab (PanCode windows default to `true`). Refused with the key's name otherwise. |
| `interface.panes.files.mode` | `companion` | `companion` keeps the tab open across picks; `chooser` closes it after one selection. |
| `interface.panes.files.profile` | `managed` | `managed` runs the engine on PanCode's generated, themed profile; `user` runs it on the operator's own configuration, in which case picks use the one-shot chooser. |
| `interface.panes.files.followCwd` | `true` | Reopening an open or hidden tab pushes the conversation's working directory into it when that directory changed since Yazi last learned it. Showing a hidden tab otherwise leaves Yazi where it was. |
| `interface.panes.layout` | `off` | `files` opens the full-window `files` tab at boot without stealing focus (PanCode windows default to `files`); `workers` opens the workers dock; `board` opens the board; `cockpit` opens the workers dock and, when `interface.panes.files.enabled` is `true`, the `files` tab. All close on `/quit`. Takes effect at the next start. |
| `interface.panes.workers.ratio` | `0.34` | Share of the terminal width the workers dock takes, `0.05` through `0.5`, floored at 40 columns. Read when the pane opens. |
| `interface.panes.board.ratio` | `0.34` | Share of the terminal width the board takes, `0.05` through `0.5`, floored at 40 columns. Read when the pane opens. |
| `interface.panes.inEditorTerminal` | `false` | `true` opens PanCode's private pane host inside VS Code, JetBrains and Zed integrated terminals. Takes effect at the next start. |
| `interface.keybindings."pancode.board.toggle"` | `alt+k` | Rebind the board key. The leader entry `Ctrl+G` then `k` is fixed. |
| `fleet.history.journal` | `true` | Whether dispatched runs write their display feed to `<stateDir>/runs/<runId>/feed.jsonl`, which the logs pane, the workers dashboard and `fleet view` follow, and its structural projection to the run's telemetry journal. `/panes` prints it as `journal`. |
| `interface.keybindings."pancode.files.toggle"` | `alt+e` | Rebind the files key. The leader entry `Ctrl+G` then `e` is fixed. |

Every `interface.panes.*` key except `layout` and `inEditorTerminal` applies without a restart. In `/settings`, the files keys are under Workspace, group Files pane,
and the other pane keys are in the same area, group Panes (`/settings workspace`). The keys are also in the
[Configuration Reference](configuration-reference.md).

## Theme

The files pane is themed from PanCode's own palette. Every color in the
engine's generated theme comes from the semantic roles in
[theme-roles.ts](../../src/core/theme-roles.ts) projected through the palette in
[theme-token-hex.ts](../../src/core/theme-token-hex.ts), rendered when the managed profile is generated on open
and stamped into the profile, so a palette change regenerates the profile on
the next open. The palette has a projection for a dark terminal, a light terminal, and an unknown
background. PanCode picks one from `PANCODE_THEME` (`dark`, `light` or `neutral`), then the terminal's reply to a
startup background query, then `COLORFGBG`, then falls back to the unknown-background projection.
The managed profile also shows hidden files and git status.

With `interface.panes.files.profile: user`, nothing is themed and the engine runs on your own configuration.

PanCode's generated profile lives under the cache root at `yazi/profile` and
never touches `~/.config/yazi`. `pancode programs reset-profile yazi`
deletes it; the next open rebuilds it.

## Troubleshooting

**`panes are inactive: this session started without panes`** on `/panes`, or
**`the files pane is inactive: this session started without panes`** on `/files` or `Alt+E`: the session booted without the panes extension. Restart with
`pancode` in a plain terminal to open its own pane host.

**``panes are inactive: terminal panes are not installed. Run `pancode panes install`, then restart `pancode` ``** (or the same ending after `the files pane is inactive`): PanCode's pinned herdr is missing, so the launch stayed in the plain terminal without a notice. Run `pancode panes install`, then start `pancode` again. `pancode doctor` shows the same gap as a WARN on the `terminal panes` row.

**`terminal panes are not available in this session: ...`**
on `/panes open logs` or `shell`: this pane-enabled session could not reach its pane host.
Quit and start bare `pancode` in a plain terminal. Inside a pane-enabled session whose host did not answer, `/files`
still falls back to a one-shot in-terminal chooser; in a session started without the pane layer, `/files` reports `the files pane is inactive: ...`.

**`the files pane is disabled by interface.panes.files.enabled`** (from `Alt+E` or the `panes` tool), or **`The files pane is off. …`** from `/files`: set that
key to `true`, or flip Files pane under `/settings workspace`.

**``files pane <version> is not installed; run `pancode panes install` ``** (or
`is incomplete` / `is superseded`): PanCode uses only its own pinned files-pane
engine and ignores any copy on `PATH`. Run the command in the message (with
`--force` when the install is incomplete).

**`no dispatched run has written a display feed under … yet`** on
`/panes open logs`: the logs pane follows a run's display feed and no run has
started in this state root, or `fleet.history.journal` is `false`. Dispatch something first.

**`the <slot> dock needs <n> rows …`** (or `columns` for the workers dock): the session pane is too small for the dock. Enlarge it and open again.

**The pane opened but nothing arrived after `Ctrl+Y`**: within five seconds
of opening, PanCode expects the pane to report its directory; if that never
comes it says `the files pane did not report back in time; reopening it in
pick mode` and retries with the one-shot chooser, whose picks arrive through
a file instead of the event stream. `/panes` shows `file pane: … lastLine=`
and a `dropped` count of lines that carried another session's token.

**`doctor` warns `files pane profile … (stale)`**: nothing to do; the next
open regenerates it. `programs reset-profile yazi` forces it.

**A dock disappeared after a key press**: it was hidden, not closed. Look for the tab labelled `pancode parked` in the PanCode workspace, or press the dock's key again to show it. `/panes` marks a parked dock `hidden`, and the `panes` tool's `list` reports it as `hidden`.

**A dock closed when I wanted it hidden**: two taps of the same key landed within 400 ms, which closes the dock and ends its process. Tap once and wait.

**`the files tab did not hide: …` or `the files tab stayed hidden: …`**: the pane host declined the move. The reason follows the colon.

## Where things live

| Path | What |
| --- | --- |
| `<data>/tools/<id>/<version>/` | Vendored programs with their license files and an install marker. |
| `<cache>/yazi/profile/` | PanCode's generated engine profile: `yazi.toml`, `keymap.toml`, `theme.toml`, `init.lua`, a git-status plugin, and a stamp of the inputs. |
| `<cache>/yazi/sessions/` | Per-pane transport files and `.owner.json` receipts (host, PID and process birth token), removed when the pane closes. An open sweeps receipts older than a day only when the recorded local owner is demonstrably dead. Live, unknown, foreign-host and unowned transports are retained. The plain-terminal chooser removes its files after every invocation. |
| `<state>/runs/<runId>/feed.jsonl` | The run's display feed, which the logs pane follows. |
| `<state>/telemetry/runs/<runId>/journal.jsonl` | The run's telemetry journal. |
| `<state>/watch-selection`, `<state>/watch-dock-taps` | The request and tap files shared with the workers dashboard. See [Fleet Dispatch](fleet-dispatch.md). |

Resolve `<data>`, `<cache>`, and `<state>` with `pancode paths`.
