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
and `TERM=dumb` runs and inside tmux, Zellij or screen. Only the interactive
session activates panes. `pancode run`, `pancode acp` and dispatched
workers never load the pane layer.

## What you get

Inside its pane host, PanCode can open panes beside the session pane. On
`/quit` in its own host, it closes every pane; as a guest in your herdr, it
closes its docks and leaves utility panes open:

- **The files pane.** A file view docked below the session. `/files` or
  `Alt+E` shows it and moves the keyboard into it. The same key from PanCode focus, or `Alt+E` inside the pane, hides it again with Yazi still
  running in its directory, and two taps within 400 ms close it for real. Picking a file sends it back to the composer as an `@file`
  mention and returns the keyboard to the prompt. The engine behind it is
  yazi, a vendored file manager installed on request with
  `pancode programs install yazi`.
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
- **The workers dock.** `Alt+W` opens or shows the workers dashboard in a dock to the right of the session and leaves the keyboard in PanCode. The dashboard lists a card for every live run and for the newest 24 finished runs. When the session pane is too narrow for the dock, or the pane host refuses the split, `Alt+W` opens the Fleet Runs board instead and says why. The dashboard, its keys and the per-run
  takeover are documented with the fleet in [Fleet Dispatch](fleet-dispatch.md). This page covers the utility panes and the dock contract below.
- **The board dock.** `Alt+K` or `/board` opens the board to the right of the session: the analysis views that show what a turn produced and what a project's checks say, cycled with `Tab` inside the pane. It shares the right-hand column with the workers dock. See [The board dock](#the-board-dock).
- **Extension panes.** An installed extension can run its own program in a pane in the `extension` dock slot below the session. The [music pack](../../hub/packs/extensions/music/README.md) uses it for focus radio.
- **Status and toasts.** In guest mode PanCode reports session state on the hosting pane as agent `pancode`: `working`, `blocked` while a tool call waits on an approval, and `idle`. A finished dispatch can raise a herdr toast per `interface.panes.notifications`, and a failed run also leaves a transcript notice.

PanCode acts only on panes it created, which carry a `pancode_owner` metadata token. A pane you opened yourself in herdr is never closed, zoomed, or retargeted. The hosting pane is the one exception: PanCode reports status on it, returns keyboard focus to it, and leaves zoom on its tab.

When an `@file` mention expands to an image and the routed model cannot accept images, PanCode refuses to submit the turn and prints `IMAGE_INPUT_UNSUPPORTED` with the route and up to five known vision-capable `connection/model` choices to pick in `/model`. When the fleet profile named `vision` (`fleet.profiles.vision`) is configured, that sidecar describes the image instead and the turn proceeds.

In a `pancode --with-panes` session where no pane host answered, `/files` still works: the file view takes over the terminal
for one pick and returns to the session with the selection in the composer.
The logs and shell panes need a pane host and say so. A session that started without the pane layer (see [Turn panes on](#turn-panes-on)) has no files pane at all, and `/panes`, `/files` and `Alt+E` say how to start one with panes.

## Install, from a clean machine

PanCode bundles neither the pane host nor the files-pane engine. The npm
package ships the engine's configuration (the profile under
`src/domains/panes/yazi/assets/`), and the programs are downloaded only
when an operator asks, from a registry that pins each release's URL and
sha256 per platform. A copy already on `PATH` wins over a vendored one when it
clears the registry's minimum version.

| Program | Role | Pinned | Minimum on `PATH` |
| --- | --- | --- | --- |
| herdr | Pane host. PanCode hosts itself only on its own pinned copy; a herdr on `PATH` is never used for that. | 0.9.5 | not used for hosting |
| yazi | Files pane engine; the install also provides its `ya` helper. | 26.8.15 | 26.8.15 |

The registry is `src/lib/programs/registry.ts`. herdr has pinned assets for Linux and macOS on x64 and arm64 and for Windows on x64. The Windows asset is a zip holding `herdr.exe` and the ConPTY runtime it loads from `conpty/`. On Windows the pane client talks to herdr over its named pipe, and PanCode's private host runs as a herdr `--session` named `pancode-<12 hex>`, so its socket and logs live under herdr's own config directory (`%APPDATA%\herdr\sessions\`, or `$XDG_CONFIG_HOME\herdr\sessions\` when that is set) while its managed config stays in the state directory. PanCode opened from PowerShell or Windows Terminal gets the same host, docks and keys as on Linux and macOS. New panes start herdr's PowerShell, and a shell, logs or files pane receives its command through the `PANCODE_PANE_RUN` variable, so the line PowerShell records in its history is the same inert runner each time. In the files pane, Yazi runs its keymap commands through `cmd.exe`, and the managed profile writes the Ctrl+Y and Alt+E bindings in that form. Windows on ARM has no herdr asset, so PanCode runs in the plain terminal there.

The first `/files` invocation reports any missing dependency and names its
install command. `doctor` reports the same dependencies. Downloads occur only
through the explicit install commands:

```bash
npm install -g @panstudio/pancode
pancode configure
pancode programs install herdr     # the installers and `pancode panes install` do this for you
pancode programs install yazi
```

Install verifies the registry's checksum before publishing the executable.
`pancode programs list` shows the selected binary and version. If a `PATH` copy
is below the registry's minimum version, the listing explains why PanCode selects
the vendored copy or requests installation.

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
PanCode's), bare `pancode` opens its private host nested inside that pane,
with the prefix `ctrl+shift+b` (or `ctrl+]`) so your outer `ctrl+b` keeps
working. `pancode --with-panes` instead joins the herdr you are in as a guest.

A launch stays in the plain terminal for `run`, `acp`, a non-terminal stdin or
stdout, `TERM=dumb`, a session already inside tmux, zellij or screen, an
editor's integrated terminal (VS Code family via `TERM_PROGRAM=vscode`,
including Cursor, Windsurf, VSCodium, Remote-SSH and WSL terminals; JetBrains
via `TERMINAL_EMULATOR=JetBrains-JediTerm`; and Zed via `ZED_TERM`), and a
launch from a pane of PanCode's own host. A plain session loads no pane code.
In an editor terminal, board content stays reachable through `/view`, dock
toggles and pane commands explain why panes are off and point to `/view`, and
`interface.panes.inEditorTerminal: true` (restart) forces PanCode's private pane
host on; `--with-panes` keeps its meaning of joining an existing herdr session
as a guest. Its command palette lists `/panes` dimmed with `needs a pane host;
this session has none` (or `off in <editor> terminal; use /view` inside an
editor terminal).
The files pane is a separate switch, off by default:

```yaml
interface:
  panes:
    files:
      enabled: true    # allow the files pane
```

`--with-panes` applies only to the interactive session; given before a
subcommand such as `run` it is refused with exit 2.

Guest mode needs three things, checked in this order: `HERDR_ENV=1` in the
environment (herdr sets it in every pane it opens), a herdr socket that
connects, and a ping answered inside one second. The sockets tried, in order,
are `HERDR_SOCKET_PATH`, `sessions/<HERDR_SESSION>/herdr.sock` and `herdr.sock`, the last two under herdr's config
directory (`$XDG_CONFIG_HOME/herdr`, else `~/.config/herdr`). Inside PanCode's
private host, herdr sets `HERDR_SOCKET_PATH` to the host's own socket.

### A second terminal in the same folder gets its own panes

Opening PanCode in a folder whose pane host another open terminal still shows never joins that terminal's session. The second launch prints `PanCode: this folder already has a PanCode in another terminal; this one has its own panes.` and starts its own private host with its own session and full panes. A folder has up to four hosts. A launch takes them in slot order and rejoins the first one whose session no open terminal shows, which is a host you detached from. When all four are shown in other terminals, the launch prints ``PanCode: terminal panes unavailable (this folder's pane host is in use by another terminal, pid N, so this terminal starts its own session). Continuing in this terminal.`` and runs without panes, with its own session, until one of the four exits (#420). A pane host per launch is verified on Linux only.

The host key includes the canonical project and state directories: symlink aliases reuse the host, while separate PanCode roots and separate git worktrees get separate hosts, including on Windows. Non-terminal stdin or `TERM=dumb` skips hosting. This is implemented in [workspace launch](../../src/domains/panes/workspace/launch.ts).

When the creator launcher receives SIGTERM, or SIGHUP because its terminal closed, it verifies the workspace identity and publishes the exit marker before detaching. If that is the host's last workspace, the launcher stops the host directly rather than closing the workspace under possibly delayed attached clients; otherwise it closes only the verified workspace. Terminating a reattached launcher leaves the original workspace running. The launcher then exits 129 after SIGHUP and 143 after SIGTERM. A closed terminal therefore ends that terminal's session and leaves no host behind, as it would in a plain terminal; leave PanCode running by detaching from herdr instead.

When PanCode inside the pane crashes or ends on a signal, it still records its exit status. The launcher disposes of the workspace, prints `PanCode workspace ended with exit code N` on stderr (followed by the pane's last error lines when it captured any), and exits with that status (for example 1 or 143), so the outer terminal and any script around it see the failure ([workspace-launch.ts](../../src/cli/workspace-launch.ts)).

## What doctor says

`pancode doctor` never fails an install for missing panes; the rows are
warnings that name the next step. The tool rows come first, then the pane
rows. For example, run from a plain terminal with the files pane enabled and
an outdated files engine, the diagnostics include:

```text
OK   external tool herdr    pane host 0.9.5 (PanCode's pinned copy) at /home/you/.local/share/pancode/tools/herdr/0.9.5/herdr
WARN external tool yazi     PATH copy /home/you/.local/bin/yazi is 26.1.22, below the 26.8.15 floor, and nothing is vendored (install with `pancode programs install yazi`)
INFO external tool croc     not found (install with `pancode programs install croc`)
INFO files pane profile     /home/you/.cache/pancode/yazi/profile (missing); user config /home/you/.config/yazi is separate and untouched
OK   panes mode             PanCode's private pane host opens with bare `pancode`; this command is not running inside one
OK   panes layout           off
OK   panes journal dir      /home/you/.local/state/pancode/telemetry/runs is writable
```

A missing pinned herdr is a WARN that names `pancode panes install`; a bare launch installs it only in a home that already had panes, when the pinned version moved;
on a platform with no pinned herdr the row is INFO. A missing yazi is a WARN only while the files pane is enabled;
otherwise `files pane profile` reads `disabled by settings`. A missing croc is always INFO. Outside a pane host,
doctor prints only `panes mode` and `panes layout` and does not probe a socket. Run inside a pane host, it adds
`panes socket`, `panes protocol` and `panes binary`. `panes binary` names the pinned herdr the private host runs, as the `external tool herdr` row does; a herdr on PATH is never that binary.
The `panes mode` row reports what a bare `pancode` would do from where doctor runs, by the same rule the launcher uses.
From a pane of your own herdr it reads ``nested; bare `pancode` opens PanCode's private pane host inside this herdr pane ...``
and names `pancode --with-panes` as the way to join that herdr as a guest; this row is OK even when your herdr does not answer.
Inside PanCode's own host, or under tmux, zellij, screen, `TERM=dumb`, or an
editor's integrated terminal (VS Code, JetBrains, Zed), it says the launch stays
in the terminal and why; in an editor terminal it also names `/view` and the
`interface.panes.inEditorTerminal` and `--with-panes` overrides. When a host
answers, `panes protocol` reads `server <version>, protocol <n>; PanCode's optional methods need 17 (satisfied)`. Below 17, toasts and agent focus fall back, and docks open as plain splits that cannot be hidden.
The `panes journal dir` row reads `has no run journal yet` when `<state>/telemetry/runs` does not exist and warns when it is not writable, because `fleet view` then has no transcript to follow.

The `files pane profile` row is `missing` (INFO) until the first open generates it, then
`current`. `stale` (WARN) means one of the engine version, PanCode's version, the `ya` path, the
vendored profile assets, or the theme changed since, and the next open regenerates it.
With the files pane enabled and usable `yazi` and `ya` binaries, `doctor --fix` regenerates a missing or stale profile and validates it with
yazi before installing it. A failed generation leaves a failure marker in PanCode's cache. Later doctor runs keep reporting WARN `generation failed` until
regeneration succeeds or the operator resets the profile.

## Commands and keys

| Surface | What it does |
| --- | --- |
| `/files` | Show or hide the files pane. A closed or hidden pane is opened or shown below the session and the keyboard moves into it. A visible pane is hidden and Yazi keeps running. |
| `Alt+E` | The same single tap from PanCode focus (`pancode.files.toggle`; `Ctrl+G` then `e` on terminals without Alt). Two taps within 400 ms close the pane. See [Showing, hiding and closing docks](#showing-hiding-and-closing-docks). |
| `/files open` | Open the pane, show it when hidden, or focus it when it is already visible. The keyboard moves into it. |
| `/files hide` | Hide the pane. Yazi keeps running and keeps its directory. Reports `the files pane is not open` when nothing is running. |
| `/files close` | Close the pane and end Yazi, hidden or not. |
| `/files pick` | Borrow the pane for one selection, then close it. Outside herdr, `/files` always behaves this way. |
| `/panes` | Mode, availability, host version and protocol, socket, effective settings (`enabled`, `notifications`, `layout`, `journal`), the files settings, the files pane's state, docks, every PanCode-owned pane, and the presets. The `docks:` line lists each running dock with its pane id and target share, and marks a parked dock `hidden`. |
| `/panes open files\|logs\|shell` | Open a preset pane; a second open focuses the pane that is already there instead of splitting again. |
| `/panes open files --once` | The same one-shot pick as `/files pick`. |
| `/panes open <command…>` | Open an arbitrary command in a pane labelled with its first word. Operator-only; the model's `panes` tool cannot do this. |
| `/panes show <run-or-agent>` | Take the workers dock over for a live (running or retrying) run, matched by agent id substring first and run id prefix second, newest first. The dock behavior is in [Fleet Dispatch](fleet-dispatch.md). |
| `/panes zoom [target]` | Toggle zoom on a PanCode-owned pane (default: the watch pane). |
| `/panes close [target\|all]` | Close one PanCode-owned pane, or all of them (the default). A target matches a pane id exactly, then a label substring, then a purpose, newest first. |
| `/panes peer [--cwd <workspace>] <peer> [brief]` | Open `pancode`, `claude-code`, `codex`, `opencode`, `antigravity` or `pi` (binaries `pancode`, `claude`, `codex`, `opencode`, `agy`, `pi`) in an owned pane. `pancode` refuses a brief. |

The model has the same doors, with exceptions. Its `panes` tool exists only in a session whose pane host answered,
and takes eight actions: `list`, `show`, `open`, `handoff`, `send`, `wait`, `read` and `close`. It opens only the three presets (`files`, `logs`, `shell`), and never opens arbitrary argv or zooms (zooming steals focus). `send`, `wait` and `read` work only on a handoff pane and replace driving the pane host's CLI through `bash`. `send` delivers a prompt of at most 8,192 bytes, or one interrupt key (`esc` or `ctrl+c`), and nothing else, so no field types raw text or presses a key that could accept an approval; a prompt to a second PanCode session becomes a turn on that session's own queue, labelled as coming from this one, and it refuses a peer that is blocked on its operator. `wait` waits up to 120 seconds by default (at most 600) for the peer to settle and reports `blocked` when the peer is asking its operator. `read` returns the last 120 lines by default (at most 400) under the untrusted-content banner, because what a peer prints is its unverified claim. A brief or a prompt leaving the session passes the same information-flow check as a handoff brief. Its `list` action reports the files, workers and extension docks as `visible`, `hidden` or `closed`. Opening the `files` preset shows a hidden files pane. The model has no action that hides a dock. See
[Tool Usage](tool-usage.md).

### Picking a file

The pane opens on the workspace directory with the keyboard in it. Yazi's default
keys apply: move with the arrow keys or `j`/`k`, enter a directory with `l` or `Enter`, go up with
`h`, and mark several files with `Space`. PanCode's managed profile adds three keys and changes two. `Ctrl+Y` sends the selection to
PanCode, `Enter` on a file sends the selection as `Ctrl+Y` does, and `Alt+E` hides the pane and returns the keyboard to PanCode. Yazi's `;` and `:` shell prompts start with a redirect, so a typed command's output is discarded (`;`) or goes to the terminal (`:`), never into the pane's event stream. In pick mode `Enter` on a file sends the selection and closes the pane.

What arrives in the composer is appended to the draft, never submitted. A
file becomes `@src/a.ts`; a directory (shown with a trailing `/`) or a path with spaces is inserted as
plain backticked text, because those cannot be file mentions. Up to 32 paths
and 4,096 characters land per pick, duplicates are skipped, and a notice
counts what was inserted. Picking `SECURITY.md`, for example, appends
`@SECURITY.md` to the draft, returns focus to the composer, and reports one added
path.

### Showing, hiding and closing docks

The files dock (`Alt+E`) and the workers dock (`Alt+W`, covered in [Fleet Dispatch](fleet-dispatch.md)) share one key model. A dock is in one of three states:

| State | Meaning |
| --- | --- |
| `visible` | The pane is in the layout beside the session pane. |
| `hidden` | The pane is parked out of sight with its process still running. |
| `closed` | No process. |

The first tap acts at once, with no delay while PanCode waits to see whether a second tap follows:

| State before | `Alt+E` (files) |
| --- | --- |
| `closed` | Opens the pane and moves the keyboard into Yazi. |
| `hidden` | Shows the pane at its remembered share and moves the keyboard into Yazi. Yazi keeps its directory. |
| `visible` | Hides the pane. |

A second tap of the same key within 400 ms (`DOCK_DOUBLE_TAP_MS` in `src/lib/panes/dock-keys.ts`) closes that dock for real and ends its process. A double tap spends both taps, so a third quick tap starts a fresh pair. Taps for one dock run in order, so a double tap that lands while the first tap's move is still in flight closes the dock after the move settles. The bare command `/files` makes the single tap, and `/files hide` and `/files close` are the explicit halves. None of them has a double-tap window.

**Parking.** Hiding moves the pane with Herdr's `pane.move` into one tab labelled `pancode parked` in the PanCode workspace. Every hidden dock of a session shares that tab, and Herdr removes the tab when its last pane leaves. Showing moves the pane back beside the session pane at the share the dock held before it was hidden, so a divider you dragged survives the round trip. Showing never focuses the pane; the files key focuses Yazi as a separate step. `pane.move` exists from Herdr protocol 14. The dock tier that calls it floors at protocol 17, so hiding needs protocol 17 or later in practice. A pane you move out of the parking tab yourself counts as visible from then on.

When Herdr declines a move, the notice names the reason (`the files pane did not hide: …`, `the files pane stayed hidden: …`). A show is also refused, and the dock stays hidden, when the session pane is too small for the dock's floor (see Dock geometry).

**Zoomed tab.** Herdr refuses to move a pane into or out of a zoomed tab. PanCode does not leave zoom ahead of a move. After that refusal it runs `pane.zoom off` on the session pane, which focuses it, and retries the move once.

**Keys inside the dock.** A program inside a dock pane receives keyboard input, so the session's key handler does not receive Alt+E there. The files dock forwards the key to PanCode, which hides the pane and returns keyboard focus to the composer. The double-tap window stays PanCode's, so a quick second press closes the dock.

- Alt+E inside Yazi: the managed profile binds `<A-e>` to a `pancode-dock` event published with `ya pub-to`. The event carries the session's pick token, and PanCode ignores a line with another token (counted in the `dropped` figure of `/panes`). This applies to the companion pane on `interface.panes.files.profile: managed`. The `user` profile has no PanCode keymap.

**Hidden at boot.** After the first frame is committed, PanCode prepares the docks hidden so the first key press only shows them and boot never waits on the pane host. The files dock is prepared when `interface.panes.files.enabled` is `true` and a pane host is live. This changes neither the layout nor the keyboard. A failure is silent. The key that wants the dock finds it absent, opens it as it would a closed dock and reports the reason if that fails too. A companion files pane that never reports back while still hidden is closed without a notice.

**Crash safety.** A parked dock is out of sight, so a crash could leave a hidden extension pane playing with nothing on screen. Each dock carries a `dock` and a `pid` token. Before preparing its own docks, a new session closes every pane in the `pancode parked` tab of its workspace that carries PanCode's ownership token, a `dock` token, and the `pid` of a process that no longer exists. Panes owned by a live process and docks visible in the layout are never touched.

### What closes what

- From PanCode focus, `/files close` closes the files pane. `Alt+E` and `/files` hide a visible pane, and `Alt+E` pressed twice within 400 ms closes it. Yazi owns its own keys until Ctrl+Y returns the selection and focus, or Alt+E hides the pane. A pane the
  operator closed from herdr is treated as closed the moment herdr reports
  it, so the next toggle opens rather than trying to hide a pane that is
  not there.
- `/panes close shell`, `/panes close logs`, `/panes close all` close the
  utility panes. `/panes close all` and `/panes close <label>` also close docks, hidden or not.
- `/quit` in PanCode's private pane host closes every pane in the host, shell and logs
  panes included, then stops the host, so nothing outlives the session and the next launch
  starts from a single session pane. The host never restores an earlier layout.
- `/quit` as a guest in your own herdr (`pancode --with-panes`) closes the docks PanCode
  manages, hidden ones included: the files pane, the workers dock, the board and an extension pane. It
  preserves a shell or logs pane you opened. Utility panes there have their own lifetime and
  are not reclaimed by the next session, so `/quit` prints what it left, one line after the
  terminal is restored:

  ```text
  PanCode left 1 pane open in herdr: shell (wK:p2A). Utility panes stay when a session ends; the docks closed with it. Next time run `/panes close all` before `/quit` to take them with you, or close it now with `herdr pane close <paneId>`.
  ```

  Nothing is printed when only docks were open.

## The board dock

The board is one pane to the right of the session that shows views: titled documents of status rows, key and value rows, tables, image references and text. Three views are PanCode's own: Data (the datasets the session read, wrote or queried, with their shape and grain), Chart (the figures its turns produced) and Experiment (the project's model runs against their baselines), built from the [board facts](analytics.md#board-facts) PanCode records and analysis code writes. A pack declares a view in its manifest as a command whose output is a [`pancode.board.view/v1`](../architecture/board-views.md) document, such as a course overview printed by `tools/check.py --json` ([Board views](authoring-plugins.md#board-views)). The board runs a pack's view only for a loadable, non-foreign plugin copy, and only in a folder whose project plugins you have trusted; elsewhere the view shows one `not run` row naming `/trust`. Where your main shell runs sandboxed, a pack's view command runs in that sandbox with the network denied, so a uv project needs `pancode prepare` first. | Surface | What it does |
| --- | --- |
| `/board` | Show the board, or park it when it is visible. |
| `/board <view>` | Show the board on that view: its full id (`data`, `chart`, `experiment`, or `plugin:<name>/<id>` for a pack view), or, when only one view matches, the part after the last `/` or the title in any case, such as `/board lab`. A name that fits several views lists their ids to choose from, and an unknown name lists the ids there are. |
| `/board hide` | Park the board; its views keep their place. |
| `/board close` | Close the board and end its pane. |
| `Alt+K` | The same single tap as `/board` (`pancode.board.toggle`; `Ctrl+G` then `k` on terminals without Alt). Two taps within 400 ms close the board. |
| `interface.panes.layout: board` | Open the board at boot. |

The board and the workers dock share the right-hand column. Showing one parks the other first, with its process still running, so `Alt+W` and `Alt+K` swap them. Opening or showing the board leaves the keyboard in PanCode; click the pane, or use herdr's focus keys, to use its own keys:

| Key in the board pane | What it does |
| --- | --- |
| `Tab`, `]` / `Shift+Tab`, `[` | Next or previous view |
| `1` to `9` | Jump to that view |
| `Up`, `Down` (`k`, `j`) | Move between rows that open; scroll when the view has none |
| `PgUp`, `PgDn` (`Ctrl+U`, `Ctrl+D`), `Home`, `End` (`g`, `G`) | Scroll |
| `Enter`, `Right` (`l`) | Open the status or table row under the cursor one level down, such as one lab of a course overview or one dataset |
| `Left`, `Backspace` (`h`) | Back up one level |
| `r` | Run the view again |
| `q` | Park the board and return the keyboard to PanCode |
| `Alt+K` | The board key, as from PanCode |

The pane only draws. PanCode runs the views and writes each document under the state directory (`board-selection.json` and `board/<session>/`, see [Artifact placement](../architecture/artifact-placement.md)), and the pane validates every file again before drawing it. A view loads when the pane first shows it and again on `r`. After a turn in which the main agent ran a tool that can change files (anything but the read, search and interact tools), the shown view runs again if it declares `refresh: turn`, and the other such views are marked stale and load when you turn to them. A new or resumed session, and `/reload hub`, refresh the list of views. A view that fails, such as a command that exits 1, shows one failed row with the reason instead of its content. An image section draws as a picture, up to 18 rows: Kitty graphics where the terminal around the pane draws them, half-block cells otherwise, and its alt text and path for SVG or a 16-color terminal; the path stays under it as the caption. The pane reads at 40 columns: a status row moves its detail to the next line, and the footer drops key words before keys.

Without a pane host, `/board` and `Alt+K` answer `the board dock is inactive: ...` with the reason (in an editor terminal, the editor's name and the override) and point to `/view board`, which lists the same views and previews each one with the same layout. Opening a view there lists each of its rows that opens as an entry below it, so every level the dock reaches is reachable in `/view` too.

## Dock geometry

The workers dock and the board (right of the session, sharing that column), the files pane (below) and the extension pane (below) are docks. Each has a fixed side, a default share of the session pane's width or height, and a floor in cells:

| Dock | Side | Default share | Floor | Session pane needs at least |
| --- | --- | --- | --- | --- |
| workers | right | `0.34` | 40 columns | 80 columns |
| board | right | `0.34` | 40 columns | 80 columns |
| files | below | `0.3` | 12 rows | 24 rows |
| extension | below | `0.3` | 12 rows | 24 rows |

The workers floor lets the dock open in an 80-column terminal. An extension pane may ask for its own share and a higher floor of up to 24 rows when it opens. A share is capped at half the axis, and the floor wins over a smaller share. A dock whose floor exceeds half of the session pane's axis is refused with `the <slot> dock needs <n> columns and at most half of <m> is available; enlarge the anchor pane before trying again` (`rows` for a dock below). Showing a hidden dock plans the same way, with the share the dock held when it was hidden, and a refusal leaves it hidden.

A divider you drag in herdr becomes the dock's new target share, and a dock you close stays closed. Opening or showing a dock never steals focus by itself. The explicit actions that move the keyboard into a pane are the ones that open or show the files pane (`/files`, `Alt+E`, `/files open`, `/panes open files`, the model's `panes` open of `files`, and the files pane that `interface.panes.layout: cockpit` opens at boot) and repeating `/panes open logs` or `shell`. Opening or showing the workers dock with `Alt+W`, the board with `Alt+K` or `/board`, and an extension pane leave the keyboard in PanCode.

## Settings

| Key | Default | What it controls |
| --- | --- | --- |
| `interface.panes.files.enabled` | `false` | Whether `/files`, its key, `/panes open files`, and the `panes` tool may open the files pane. Refused with the key's name otherwise. |
| `interface.panes.files.mode` | `companion` | `companion` keeps the pane open across picks; `chooser` closes it after one selection. |
| `interface.panes.files.profile` | `managed` | `managed` runs the engine on PanCode's generated, themed profile; `user` runs it on the operator's own configuration, in which case picks use the one-shot chooser. |
| `interface.panes.files.followCwd` | `true` | Reopening an open or hidden pane pushes the conversation's working directory into it when that directory changed since Yazi last learned it. Showing a hidden pane otherwise leaves Yazi where it was. |
| `interface.panes.files.ratio` | `0.3` | Share of the terminal height the files dock takes, `0.05` through `0.5`, floored at 12 rows. Also the share a files dock prepared hidden at boot starts with. |
| `interface.panes.layout` | `off` | `workers` opens the workers dock at boot; `board` opens the board; `cockpit` opens the workers dock and, when `interface.panes.files.enabled` is `true`, the files pane, visible. Both close on `/quit`. Takes effect at the next start. Independent of the hidden-at-boot preparation of the files dock. |
| `interface.panes.notifications` | `failures` | Which finished runs raise a herdr toast: `failures` (failed and timed-out runs), `all` or `off`. A failure also leaves a transcript notice unless this is `off`. |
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

What is not themed by PanCode is herdr's own chrome: the sidebar, tab bar,
borders, and agent rows come from herdr's `config.toml`, and herdr has no
per-pane styling on its socket. `pancode panes theme` takes no arguments and prints PanCode's tokens
as a herdr `[theme.custom]` block (`accent`, `green`, `red`, `yellow`, `selection_bg`, `active_row_bg`) drawn for the detected background, dark when unknown.
Paste it into herdr's `config.toml` and reload herdr's config. Writing or merging that block on your behalf would cross PanCode's rule of
writing nothing outside its own roots, so it is not offered (#273).
With `interface.panes.files.profile: user`, nothing is themed and the engine runs on your own configuration.

PanCode's generated profile lives under the cache root at `yazi/profile` and
never touches `~/.config/yazi`. `pancode programs reset-profile yazi`
deletes it; the next open rebuilds it.

## Troubleshooting

**`panes are inactive: this session started without panes`** on `/panes`, or
**`the files pane is inactive: this session started without panes`** on `/files` or `Alt+E`: the session booted without the panes extension. Restart with
`pancode` in a plain terminal to open its own pane host, or run
`pancode --with-panes` inside herdr.

**``panes are inactive: terminal panes are not installed. Run `pancode panes install`, then restart `pancode` ``** (or the same ending after `the files pane is inactive`): PanCode's pinned herdr is missing, so the launch stayed in the plain terminal without a notice. Run `pancode panes install`, then start `pancode` again. `pancode doctor` shows the same gap as a WARN on the `external tool herdr` row.

**`the pane layer is not available in this session: HERDR_ENV is not 1 …`**
on `/panes open logs` or `shell`: PanCode is not running inside a pane host.
Quit and start bare `pancode` in a plain terminal. `/files`
still works as a one-shot pick in this state.

**`the files pane is disabled by interface.panes.files.enabled`** (from `Alt+E` or the `panes` tool), or **`The files pane is off. …`** from `/files`: set that
key to `true`, or flip Files pane under `/settings workspace`.

**`the files pane engine is not available: not found …`**: the message
ends with the install command, `pancode programs install yazi`; run it. If a
copy is on `PATH`, the message says which version it found and which floor it
missed.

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

**`the files pane did not hide: …` or `the files pane stayed hidden: …`**: Herdr declined the `pane.move`. The reason follows the colon. Hiding needs protocol 17 or later; `/panes` and `doctor` show the host's protocol.

**A pane survived `/quit`**: it was a shell or logs pane. See "What closes
what" above.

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
