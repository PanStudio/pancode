# The PanCode window, panels, files and the Board

The [TUI design contract](../architecture/tui-design.md) explains the layout and rendering rules behind these controls.

This page covers the PanCode window, Panos at home, agent tabs and panes, the window folder hook, attaching to a running session, viewing files from the composer, and the Board panel.

## The terminal PanCode runs in

Bare `pancode` boots straight into the terminal it was started in. It starts no
other program and installs nothing beyond PanCode itself. On Linux x64 (glibc
2.28 or newer), WSL, macOS and native Windows x64, the installer places the
PanCode window (`0.5.32-10`, built on Rio `v0.5.32`) beside PanCode, and the app
launcher, Start Menu or `~/Applications/PanCode.app` opens PanCode in the exact
window version this build ships. In
the PanCode window, unless your settings set `interface.mode` or
`interface.frameRate`, PanCode runs fullscreen with the side rail and draws at
the refresh rate of the monitor its window is on, following the monitor when
the window moves ([terminal-host.ts](../../src/core/terminal-host.ts)). The
window bundles its own font, follows system light and dark appearance, keeps
the tab strip visible even with one tab, and updates window and tab titles with
the active thread or session name. Several sessions are separate tabs, splits
or terminal windows, one PanCode in each.

On native Windows and WSL, when the notification-area tray icon is active and a
tab still has a live process running, closing the PanCode window hides it to the
notification area and keeps its sessions running (click the tray icon to open
PanCode or a new tab, or choose Quit PanCode to end those sessions; a window
with no live process closes as usual, and on Linux and macOS closing the window
closes its sessions). On Windows and WSL, `Ctrl+V` and `Shift+Insert` paste
alongside `Ctrl+Shift+V` (so dictation tools sending `Ctrl+V` reach PanCode),
while `Ctrl+Backspace` and `Alt+Enter` pass through to PanCode (see
[PanCode window shortcuts](keyboard-and-terminals.md#pancode-window-shortcuts)).
On Linux under X11, the PanCode window requires `libxkbcommon.so.0`,
`libxkbcommon-x11.so.0` and `libxcb-xkb.so.1` at runtime.

The Agents hub (`Alt+2`, `/fleet`) and the Board panel (`Alt+4`, `/board`) run
inside PanCode in any terminal. See [The Board panel](#the-board-panel) and
[Fleet Dispatch](fleet-dispatch.md).

## Panos at home

When the PanCode window is available, opening PanCode from your app launcher,
Start Menu, `~/Applications/PanCode.app` or the installer's choice `1` opens it
straight into a Panos session in your home folder by default (or your most
recent project folder when `interface.launchTarget` is `last-project`, falling
back to home if that folder is gone;
[pancode.ts](../../src/cli/pancode.ts),
[window-launch.ts](../../src/lib/panterm/window-launch.ts)); without a window
launcher, choice `1` and the launcher fall back to opening PanCode in your
terminal.
There is no pre-boot Home menu and no home-folder confirmation prompt there.
New tabs opened with the tab bar's `+` button start independent home sessions,
and `/restart` preserves the home session across restart
([restart-handoff.ts](../../src/core/restart-handoff.ts)). Tabs opened for a
project folder, a resumed session or a staged child session start directly in
that target instead.

Plain terminals launched in your home folder or a system folder are unchanged:
they show the pre-boot Home list before starting a session
([home-screen.ts](../../src/cli/home-screen.ts),
[home-entries.ts](../../src/domains/session/home-entries.ts)), with recent
projects, recent sessions, **Open a folder**, **New project**, **Start here**
and automatic focus relaunch after an upgrade activates a new build. Set
`interface.home: off` in user settings to skip that pre-boot Home list in plain
terminals and keep the startup folder confirmation prompt.

Inside a fullscreen PanCode window, the collapsible side rail sits beside the
transcript and starts **expanded**
([interactive-surface.ts](../../src/entry/boot/interactive-surface.ts),
[sidebar-rail.ts](../../src/interactive/sidebar-rail.ts)): on **HOME** in a
home-folder session and on **THREADS** in a project session. Toggle it with
`Alt+H` (`Ctrl+G` then `h`) or by clicking its edge, and focus it with `←` on
an empty composer (expanding it if collapsed) or **Focus left rail** in `Ctrl+G`.

The side rail has three views (**HOME**, **THREADS** and **FOLDERS**). Switch
between them with `Tab`, `Shift+Tab`, `h`, `t`, `f` or by clicking a view tab
in the rail header:

- **HOME** ([home-rail-actions.ts](../../src/interactive/home-rail-actions.ts),
  [home-entries.ts](../../src/domains/session/home-entries.ts)) lists **Recent
  projects** (or discovered **Projects** when no recent session is recorded),
  **Resume a session** (the two newest sessions of each of the first three
  recent projects) and **Start** (**Open a folder…**, **New project…**, **Start
  here**). Activating a project or resumed session opens it in a **new tab**;
  if that session already has an open tab, the PanCode window focuses the
  existing tab instead of duplicating it
  ([thread-tabs.ts](../../src/lib/panterm/thread-tabs.ts)). When the window
  control channel is unavailable, window-only tab actions (**Open in new tab**
  in **HOME**, **New thread** in **FOLDERS**, and **Focus tab**, **Open tab**
  and **Close** on `agents` rows) are hidden rather than shown disabled, and
  activating a row opens in place, messages a live session or inspects a worker
  run, or prints the shell command to run there.
- **THREADS** lists open goal threads ordered **Needs you**, **Active** and
  **Parked**, with **Settled** and **Archived** folded below, filtered to the
  current folder unless you switch to all folders. Each goal owns every session
  that advances it across forks, restarts and folder changes, and opens or
  focuses its own tab. The thread header (`Ctrl+G` then `e`) shows the goal,
  config chip, an **Open on the web** control (shown only where a browser can
  open), attached folders and sessions (refreshing live when a session is
  renamed). **Open on the web** and `/web` open this session in the local web
  view, reusing a running web service or starting a private one that ends with
  this PanCode; where no browser can open, `/web` prints the plain address and
  `pancode gui --no-open --path /sessions/<id>` for a fresh signed-in link
  ([thread-header.ts](../../src/interactive/thread-header.ts),
  [web-open.ts](../../src/interactive/web-open.ts)). Per-thread routes and
  autonomy layer above `.pancode/settings.local.yaml`, and attached folders
  join the sandbox writable roots for that thread's sessions and local workers.
  A folderless goal starts in an owner-only scratch directory.
- **FOLDERS** browses your home folder and any extra roots in
  `interface.linkedFolders` (also offered in the Windows Start Menu Jump List),
  showing git branches on repository roots and keeping dot-folders behind `.`.
  Its menu starts a thread in a folder (**New thread**, shown when tab control
  is active), attaches a folder to the current thread, creates a project, links
  or unlinks a root, and moves an unused project to Trash after confirmation.

All three views support full mouse interaction (click, hover and scroll wheel)
and keyboard navigation when focused: `↑`/`↓`, `j`/`k` and `PgUp`/`PgDn` move
through rows, `Enter` activates the selected row, digits `1` to `9` quick-open
entries in **HOME**, and `Esc` closes an open popup or returns focus to the
composer. Right-clicking a row (or pressing `m`, Menu, `Shift+F10` or `→` while
focused) opens its context menu; in **HOME**, project and session row menus
offer **Open in new tab** (when tab control is active), **Open here** and
**Copy path** (**Start here** offers **Open in new tab** when active and
**Copy path**). Drag the rail's right edge to resize it (saved across tabs and
restarts), double-click the edge to return to the default width, and hover or
select a clipped row to show the hidden part of its name on the selection band.

### First-run tour

On your first interactive terminal launch, PanCode shows a once-only skippable
onboarding tour after the first painted frame
([onboarding-tour.ts](../../src/interactive/onboarding-tour.ts),
[startup.ts](../../src/interactive/application/startup.ts)) and records
`<stateDir>/welcome/tour-seen` ([welcome-seen.ts](../../src/core/welcome-seen.ts))
so it never repeats automatically. It never opens on `--resume`, the resume
picker, a YOLO-at-boot hold card or a `/restart` handoff.

In the PanCode window with an active control channel, the tour has six anchored
steps (**Meet Panos**, **The side rail**, **Projects and tabs**, **Models and
routes**, **Approvals**, and **Where to go next**); without a
control channel **Projects and tabs** is hidden (leaving five steps when the
side rail is available, or the four base steps without the rail). Navigate
with mouse hover and clicks or with `→`/`Enter` (next), `←`/`Backspace` (back)
and `Esc` (skip). The final step offers `Enter` (or clicking its button) to
send Panos `"Show me around PanCode"`. In screen-reader
(`PANCODE_SCREEN_READER=1`) or ASCII mode (`PANCODE_ASCII=1`, `TERM=dumb`,
`TERM=unknown`, or a bare `C` or `POSIX` locale), first launch prints a one-line notice instead of an overlay,
and `/tour` prints a numbered text overview. Replay the tour any time in an
interactive terminal with `/tour`.

## Agent tabs and panes

In the PanCode window, Panos and the operator share one workspace of tabs and
split panes (splits open through the `terminal` tool on every OS, and from
Split Right and Split Down in the Tab menu on macOS, while `Cmd+D` and
`Cmd+Shift+D` pass through to PanCode; see
[PanCode window shortcuts](keyboard-and-terminals.md#pancode-window-shortcuts)):

- **Rail `agents` section.** Under `THREADS` in the side rail, the `agents`
  section lists this session's creator, direct child sessions and running
  dispatched workers, followed by dimmed rows for other live sessions on this
  machine ([sidebar-agents.ts](../../src/interactive/sidebar-agents.ts),
  [sidebar-agent-tabs.ts](../../src/interactive/sidebar-agent-tabs.ts)). Live
  heartbeat states show as `!` (waiting on operator), `○ idle`, `◐` (working)
  or ended. Right-clicking a row (or pressing `m`, Menu, `Shift+F10` or `→`
  while focused) opens actions to message the agent, inspect a worker run, and
  (when tab control is active) focus or open its tab or close an owned session;
  pressing `Enter` runs the row's primary action (focusing or opening its tab
  when tab control is active, or messaging a live session or inspecting a
  worker run otherwise).
- **Worker tabs open on request.** Dispatching a worker opens no tab; its run
  shows on the Agents hub. With tab control active, pressing `o` on a run there
  (or choosing the open action on a worker row in the side rail) opens the slim
  PanCode worker view in a PanTerm tab (showing the worker's messages, tool
  calls, diffs, and command output, with in-tab `Space` steer and `x` cancel
  controls while the run is live), or goes to the tab that run already has;
  that tab stays until you close it. A worker tab Panos opens through the
  `terminal` tool closes itself after its run ends, once you are not looking at
  it, and the run stays readable on the Agents hub; `pancode fleet view` stays
  plain text in other terminals and scripts
  ([sidebar-agent-tabs.ts](../../src/interactive/sidebar-agent-tabs.ts),
  [run.ts](../../src/interactive/worker-view/run.ts),
  [fleet-view.ts](../../src/cli/fleet-view.ts)).
- **The `terminal` tool and `PANTERM_CONTROL`.** The PanCode window exposes a
  local owner-only control channel (`PANTERM_CONTROL`; on Linux and macOS the
  socket lives at `<runtime dir>/pancode/control-<hash>.sock` when a private
  runtime directory exists and the path fits the Unix socket length limit, else
  `<config-dir>/control.sock`) that Panos uses through the
  [`terminal` tool](tool-usage.md#terminal-manage-window-tabs-and-panes-by-name)
  to `list`, `open`, `move`, `focus`, `show`, `hide`, `title`, `resize`,
  `close`, `send`, `reorder`, `group`, `fold`, `pin`, `color`, `mark`, `stack`,
  `zoom`, `swap`, `layout` and `next-waiting` on tabs and panes by name
  ([terminal-surface.ts](../../src/tools/terminal-surface.ts),
  [terminal-arrange.ts](../../src/tools/terminal-arrange.ts)):
  - `open` creates tabs, hidden tabs, splits (`where: "right"` or `"down"`), or
    floats (`where: "float"`, with optional `rect` in thousandths) of kind
    `panos` (a child PanCode session in `cwd`, receiving its creator and
    initial task through staged mail via `PANCODE_MAIL_LAUNCH`), `worker-view`
    (a dispatched run), `dashboard` (without `run`, this session's task board,
    defaulting to a float; with `run`, a fleet board in a tab or split),
    `pancode-view` (an attached view of a live session) or `command` (an
    unsandboxed shell command that asks like unsandboxed `bash`).
  - `reorder`, `group`, `fold`, `pin`, `color` and `mark` arrange and decorate
    strip tabs and groups; manual fold collapses a group into a stack without
    hiding its tabs, while the selected tab's group always draws unfolded.
  - `stack` reorders floats without changing focus, `zoom` lets one tiled pane
    fill its tab while siblings keep running, `swap` exchanges two live panes
    between their slots, `title` on a pane sets its label separately from the
    program's OSC title, `next-waiting` focuses the next pane waiting for
    input, and `layout` reads a tab's split tree and floats or applies a saved
    arrangement atomically over the same live panes.
  - Every mutating action waits for the watch stream (`watch-window-2`, falling
    back to `watch-window` on older windows) to confirm the change and answers
    with the changed surface rows.
  - `open` with `host: "<fleet host id>"` and kind `panos` or `command` opens
    the tab on that host: the tab runs `ssh` into a tmux session `pc-<name>`
    that runs the host's PanCode or the command. The session lives on the host's
    `tmux -L pancode` server, so closing the tab only detaches and opening the
    same `host` and `name` again reattaches. `cwd` is a path on the host and is
    required for a Panos. The host is read from your user settings only, and the
    open asks like a command
    ([host-tab.ts](../../src/domains/dispatch/host-tab.ts)).
  - `open-tab` and `open-pane` accept per-pane `NAME=value` environment entries
    passed only to the new pane's program (never `PANTERM_*`, `WSLENV`, or
    names with `:` or `/`, and automatically forwarded into WSL via `WSLENV` on
    Windows).
  - `list` and `title` events render stale split panes before reading them, so
    a background split peer's current title is reported without changing focus.
  - `open` returns an error when a launched process exits non-zero immediately
    (leaving its output open in the window), and `send` refuses keys to an
    exited pane.
  - Managing surfaces this session opened is free up to 8 open surfaces; acting
    on an unowned surface or opening past the cap asks operator confirmation.
- **Cross-session agent mail.** Panos coordinates child sessions and workers
  through the one-hop [`agents` tool](tool-usage.md#agents-one-hop-cross-session-agent-mail)
  (`list`, `send`, `assign`, `status`, `reply`) rather than typing keystrokes
  into another PanCode tab. The host enforces one-hop parent/child reach and
  refuses operator-started sessions with the reason.

## The window map and visibility rule

Every PanCode reader that inspects the PanCode window shares one window map
([window-map.ts](../../src/tools/window-map.ts)). Interactive TUI sessions keep
the map current via PanTerm's `watch-window-2` push stream with no polling
(falling back to 21-field `watch-window` or a full listing on older windows) and join each tab and pane
with live session heartbeats and the dispatch run ledger. One-shot worker
`context(scope="workspace")` calls and web-app Mission Control snapshots
(`/api/v1/window-surfaces`, refreshed periodically and on Refresh) read a single
snapshot without retaining a subscription and join surfaces with live session
heartbeats without a dispatch-ledger lookup.

- **Single visibility rule.** In the local PanCode window, every agent answer
  about the window—for main sessions, child and grandchild sessions, and
  dispatched workers—is projected through `visibleSurface()`. Every agent sees
  every surface's metadata (kind, sanitized title, folder, who opened it, what
  runs in it, state, focus, hidden and floating flags, and neighbour placement),
  and never sees screen contents, pane environment variables or control
  authority through the map. Visibility is strictly separate from management:
  seeing a surface grants no control over a surface an agent did not open;
  ownership and operator confirmation rules in
  [terminal-surface.ts](../../src/tools/terminal-surface.ts) govern actions
  separately.
- **One-call neighbour queries.** Sessions read the whole window in one call
  with [`terminal`](tool-usage.md#terminal-manage-window-tabs-and-panes-by-name)
  `list` ([terminal.ts](../../src/tools/terminal.ts)), and dispatched workers
  read it through `context(scope="workspace")`
  ([context/index.ts](../../src/tools/context/index.ts)). Both report `sameTab`
  and direct split neighbours (`left`, `right`, `above` or `below` via
  `paneSides()`) from the window's pane layout.
- **One state vocabulary everywhere.** The tab strip, side rail, Agents hub,
  worker tabs, web app and window map all share the same five states from
  [surface-state.ts](../../src/core/views/surface-state.ts): `idle`, `working`,
  `waiting for input`, `done` and `failed`. Lists (side rail, Agents hub,
  hidden menu and web app) draw `○`, `●`, `!`, `✓` and `✗`; PanTerm's tab strip
  leaves `idle` tabs unmarked and draws `●`, `!`, `✓` and `✗` for the four
  active and settled states. A pane waiting for input is marked by push across
  the PanCode window (tab strip, hidden count badge, side rail and Agents hub,
  including on hidden surfaces) and appears on the next Mission Control refresh
  in the web app.

## Hidden surfaces

In the PanCode window, commands and read-only views that do not need to stay on
screen can run in hidden tabs with no place in the tab strip
([terminal-surface.ts](../../src/tools/terminal-surface.ts),
[window-map.ts](../../src/tools/window-map.ts)):

- **Launching hidden.** Pass `hidden: true` or `where: "hidden"` to
  [`terminal`](tool-usage.md#terminal-manage-window-tabs-and-panes-by-name)
  `open` to start a command or view tab directly off the strip. Hidden applies
  only to tabs (not splits or floats).
- **Moving between visible and hidden.** Use `terminal` `hide` to take a
  visible tab out of the strip and `show` to put it back. Use `move` with
  `where: "hidden"` (or `hidden: true`) to move a pane into a hidden tab, or
  `move` with `tab`, `right`, `down` or `float` to bring it back on screen.
  Nothing restarts when a surface moves between visible and hidden.
- **PanCode sessions stay visible.** A PanCode session (`kind: "panos"` or any
  tab running a live session) may need operator input, so it never opens hidden
  and its tab cannot be hidden or moved into a hidden tab.
- **Strip limit and saved layouts.** Hidden tabs do not count toward the
  28-tab visible strip limit and are excluded when saving `workspace.json`
  window layouts. When saving a layout fails, the PanCode window reports the
  problem in PanCode's own words.
- **Always-visible badge and the Agents hub list.** Whenever at least one tab
  is hidden, the tab strip shows an always-visible hidden count badge. Open the
  Agents hub (`Alt+2`, `/fleet`) to see every hidden tab in one **Hidden tabs**
  list below the dispatched runs
  ([dispatch-board-tabs.ts](../../src/interactive/dispatch-board-tabs.ts),
  [sidebar-agent-tabs.ts](../../src/interactive/sidebar-agent-tabs.ts)). Each
  row shows the tab's name, what runs in it, its state, its live process-tree
  memory on Linux (`<n.n> MB proc`, excluding the window's own scrollback
  buffer), and its folder (never its screen contents). On a hidden tab row, `o`
  shows the tab and goes to it, `h` puts it back in the strip without switching
  focus, and `x` twice closes it; on a dispatched run row, `h` hides its open
  worker tab.

### Per-surface memory cost and capacity

Measured on Linux x64 with PanTerm `0.5.32-16`:

| Surface | Window memory | Real memory (window + process) | Approximate capacity |
| --- | --- | --- | --- |
| Idle hidden shell (`/bin/sh`) | 0.08 MB | 0.19 MB | ~5,000+ per GB of RAM (OS file-descriptor and PID limits are reached before RAM) |
| Full 10,000-line scrollback hidden shell (`/bin/sh`) | 7.47 MB | 7.59 MB | ~130 per GB of RAM (~1,580 in 12 GB on a 16 GB machine) |
| Idle PanCode session (visible) | 0.23 MB | 101.78 MB (101.55 MB Node.js/PanCode process) | ~10 per GB of RAM (~115 in 12 GB on a 16 GB machine, ~235 in 24 GB on a 32 GB machine) |

Memory usage on Windows and macOS is platform-dependent (on Windows, an idle
hidden shell measured 0.50 MB working set and 0.60 MB private memory).

## Panes & tabs manager and quick shell

In a local PanCode window, you can manage tabs, splits, floating panes, hidden
tabs, and your quick shell directly without asking Panos
([panterm-panes-overlay.ts](../../src/interactive/panterm-panes-overlay.ts),
[panterm-panes-model.ts](../../src/interactive/panterm-panes-model.ts),
[panterm-shell.ts](../../src/interactive/panterm-shell.ts)).

- **Open the Panes & Tabs manager.** Press `Alt+I` (`Ctrl+G` then `i`), or
  click the **Panes** chip in the footer strip. Press `Alt+I`, `Esc` or `q`
  again to close it. Outside a local PanCode window, the footer chip and
  `Ctrl+G i` menu entry are hidden, and `Alt+I` reports that a local PanCode
  window is required.
- **Live window view.** The manager subscribes to PanTerm's live window stream
  and lists every visible tab (with nested split and floating panes, direct
  neighbour badges `left`/`right`/`above`/`below`, and shared `●`/`!`/`✓`/`✗`/`○`
  state marks) followed by a **Hidden tabs** section.
- **Keyboard actions.**
  - `↑`/`↓`, `j`/`k`, `PgUp`/`PgDn`, `Home`/`End`: move selection.
  - `Enter` or `f`: focus the selected tab or pane (showing a hidden tab first)
    and close the manager.
  - `h`: hide a visible tab or pane (parking it without restarting) or show a
    hidden tab. Tabs running a live PanCode session refuse to hide so they stay
    reachable when they ask for input.
  - `m`: open the move picker to move the selected pane without restarting to
    (1) a new tab, (2) split right of your current pane, (3) split below your
    current pane, (4) float over your current tab, or (5) hidden/parked.
  - `r`: rename the selected tab inline; submit an empty title to restore the
    automatic title.
  - `x`: close the selected surface. Exited surfaces close immediately; running
    surfaces require pressing `x` (or clicking `[Close]`) a second time to
    confirm, and your current PanCode pane refuses to close from here.
  - `~`: toggle the quick shell live while the manager stays open.
- **Mouse controls.** Click a row to select it, double-click a row to focus it,
  scroll with the mouse wheel, or click `[Focus]`, `[Hide]`/`[Show]`, `[Move]`,
  `[Rename]`, `[Close]` and `[Shell]` in the bottom action bar.
- **Quick shell (`Alt+~`).** Press `Alt+~` (or click **Shell** in the footer
  strip, or `Ctrl+G ~`) to toggle a 50/50 interactive user shell split beside
  your PanCode pane (to the right when wider than tall, otherwise below).
  Toggling it hides (parks) and restores the same shell without restarting it.
  Exiting the shell with status `0` closes the pane cleanly, and `Ctrl+G !`
  closes the quick shell pane explicitly.

## The window folder hook

When `install.sh` installs the PanCode window on Linux, macOS or WSL with PATH
edits enabled (omitted under `--no-modify-path`), it appends a guarded prompt
hook block to qualifying shell startup files: your login shell's `~/.bashrc` or
`~/.zshrc` (or `$ZDOTDIR/.zshrc` when `ZDOTDIR` is an absolute path), plus the
other file only when it already exists ([install.sh](../../scripts/install.sh)):

```sh
# >>> pancode: window folder report >>>
if [ -n "${PANTERM_PANE:-}" ]; then
	__pancode_window_folder() { local __rc=$?; printf '\033]7;kitty-shell-cwd://%s%s\033\\' "${HOSTNAME:-${HOST:-}}" "$PWD"; return "$__rc"; }
	if [ -n "${ZSH_VERSION:-}" ]; then
		autoload -Uz add-zsh-hook && add-zsh-hook precmd __pancode_window_folder
	elif [ -n "${BASH_VERSION:-}" ]; then
		case ";${PROMPT_COMMAND:-};" in
			*";__pancode_window_folder;"*) ;;
			*) PROMPT_COMMAND="__pancode_window_folder${PROMPT_COMMAND:+;$PROMPT_COMMAND}" ;;
		esac
	fi
fi
# <<< pancode: window folder report <<<
```

The hook runs only inside a PanCode window pane (`PANTERM_PANE` set) and
preserves the previous command's exit status. At every prompt it emits an OSC 7
working directory sequence (`kitty-shell-cwd://<host><cwd>`), so the PanCode
window always knows each pane's current folder, including inside WSL where the
window on Windows cannot inspect Linux `/proc` directly, and so a folder
reported by an exited PanCode session does not linger after returning to the
shell.

`pancode uninstall` removes the block cleanly when it is unchanged, and leaves
a block you edited in place while noting that in the uninstall summary
([uninstall.ts](../../src/cli/uninstall.ts)).

## Attach to a running session

To observe, approve or pair with an interactive session from a second terminal,
over SSH, or in another pane, open an attach socket inside the running
session with `/attach`:

```text
/attach observe
/attach approve
/attach pair
/attach off
```

You can open the line before sending a message, either with `/attach` in the
chat or at launch with `pancode --attach observe|approve|pair`. For example,
`pancode --attach pair` starts in chat and lets a pair send the first message.
`pancode --resume <id> --attach observe` opens an existing chat for observers.
To open attach automatically for every interactive session, set `session.attach`
to `observe`, `approve`, or `pair` in user settings (default `off`; project
settings are ignored). An explicit `--attach` flag overrides `session.attach`,
and `/attach off` closes the socket for that session. Attach is off by default
and headless `pancode run` and `pancode acp` are unchanged by `session.attach`.

`pancode session list --json` lists the live session `id` and `attachAvailable`.
The first turn keeps that id. Closing an otherwise empty chat leaves no history entry.

Both forms listen only on an owner-only Unix socket (`live/<id>.attach.sock`,
mode `0600`) with no TCP listener ([host.ts](../../src/domains/attach/host.ts)).
Native Windows has no Unix attach socket, so `/attach` (including `/attach pair`)
is unavailable there; WSL sessions run on Linux and support it. Bare `/attach`
reports status. Changing sessions drops the clients and opens the line for the
new session. `/attach off` or exit closes it.

Connect from another terminal (or over `ssh <host>`) with
`pancode session attach`:

```bash
pancode session attach <id> --role observer
pancode session attach <id> --role approver --label laptop
pancode session attach <id> --role pair --json
```

From another machine run `ssh -t <host> pancode session attach <id> --role pair`.

A client holds the lower of `--role` (default `observer`) and the host's
`/attach` ceiling:

| Role | What the attached client can do |
| --- | --- |
| `observe` (`observer`) | Watch the live transcript and request a model-free status summary (`:brief`). |
| `approve` (`approver`) | Everything in `observe`, plus answer approval cards (`:approve`, `:deny`), reply to forwarded `ask_user` rounds (`:reply`), ask side questions (`:ask`), receive `page_operator` push alerts (`page`/`page.ack`), and send `talk` check-ins through `routes.comms`. |
| `pair` | Everything in `approve`, plus send operator-authored messages, steers and `:interrupt`. Compatible with `skill:panvoice` (`pancode hub install skill:panvoice`) for phone voice control over Tailscale. |

In the PanCode window, `terminal(action="open", kind="pancode-view", session="<id>")`
opens an attached view in a tab or split pane. It checks the target session id,
platform and live attach socket up front, refusing immediately on Windows or
when `/attach` is not open instead of opening a failing pane. See
[Interactive slash commands](commands-and-modes.md#interactive-slash-commands)
for the full `/attach` and protocol v2 command set.

## Viewing files from the composer

Type `@` in the composer to pick a file reference. A bare `@` offers recent and
changed files first; typed letters rank an exact name first, then a name prefix,
then deeper matches, and a folder prefix scopes the search to that folder.

While a file row is selected in the `@` list, `Right` opens a read-only viewer of
that file above the draft, and `Right` on a folder row opens the folder. `Up` and
`Down` keep moving the list and the viewer follows the selection. `PgUp` and
`PgDn` page the viewer, and `Left` closes it. The viewer reads at most 512 KiB
of a file, says so for a larger one, shows a binary file as one line, and lists
a folder's entries. `Tab` completes the reference and `Esc` closes the list and
keeps your text.

`/views` browses the session's artifacts; its `o` on an artifact with a file shows
the path, or in a VS Code family terminal opens the file in the editor window.

## The Board panel

The Board panel runs directly inside PanCode in any terminal and shows titled documents of status rows, key and value rows, tables, image references, and text. It has three built-in views: Data (the datasets the session read, wrote, or queried, with their shape and grain), Chart (the figures its turns produced), and Experiment (the project's model runs against their baselines), built from the [board facts](analytics.md#board-facts) PanCode records and analysis code writes. Each view is a [`pancode.board.view/v1`](../architecture/board-views.md) document.

| Surface | What it does |
| --- | --- |
| `/board` | Toggle the in-process Board panel (or return to Chat when it is already open). |
| `/board <view>` | Open the Board panel directly on that view: its id (`data`, `chart`, `experiment`) or title in any case. An unknown name lists the available ids. |
| `/board hide` | Close the Board panel back to Chat (warns if Board is not open). |
| `/board close` | Close the Board panel back to Chat (warns if Board is not open). |
| `Alt+4` | Open the in-process Board panel, or return to Chat when it is already open (`pancode.panel.board`; `Ctrl+G` then `4` on terminals without Alt). |

Keys inside the Board panel:

| Key in the Board panel | What it does |
| --- | --- |
| `Tab`, `]` / `Shift+Tab`, `[` | Next or previous view |
| `1` to `9` | Jump to that view |
| `Up`, `Down` (`k`, `j`) | Move between rows that open; scroll when the view has none |
| `PgUp`, `PgDn` (`Ctrl+U`, `Ctrl+D`), `Home`, `End` (`g`, `G`) | Scroll |
| `Enter`, `Right` | Open the status or table row under the cursor one level down, such as one dataset |
| `Left`, `Backspace` | Back up one level |
| `r` | Run the view again |
| `Esc` | Back out of an opened row, then close the Board panel and return to Chat |
| `Alt+4`, `Ctrl+G 4` | Close the Board panel and return to Chat |

Board views load in-process when first shown and on `r`. After a turn in which the main agent ran a tool that can change files or when new board facts are stored, reloads coalesce and refresh the active view while marking other views stale until visited. A new or resumed session refreshes the list of views. An image section draws inline up to 18 rows using Kitty graphics where the terminal draws them, half-block cells otherwise, and text captions for SVG or 16-color terminals. At narrow widths the active tab stays visible with previous/next markers, and at 1-2 body rows the panel shows a single-line resize fallback rather than clipped headers.

`/views board` continues to list the same views inside `/views`, previewing each view with the same layout and listing drill-down rows below it.

## Settings

| Key | Default | What it controls |
| --- | --- | --- |
| `interface.home` | `"auto"` | `auto` shows the pre-boot Home list when starting in a plain terminal in a home or system folder (opening PanCode from its launcher into the PanCode window boots straight into Panos at home with the HOME side rail); `off` skips the pre-boot list and keeps the startup folder prompt. |
| `interface.launchTarget` | `"home"` | `home` or `last-project`: what the first tab of a newly opened PanCode window opens (Home when the last project folder is gone), user settings only. |
| `interface.windowStartState` | `"remembered"` | `remembered` or `maximized`: whether a newly opened PanCode window restores its saved size and position or opens maximized, user settings only. |
| `interface.openAtLogin` | `false` | Opens the PanCode window minimized when you sign in to the computer, managing PanCode's own sign-in entry without touching others, user settings only. |
| `interface.linkedFolders` | `[]` | Extra absolute workspace roots shown in the side rail's FOLDERS view and in the Windows Start Menu Jump List (user settings only). |
| `interface.optionAsAlt` | `"auto"` | `auto`, `both` or `left`: which macOS Option key runs PanCode shortcuts in the PanCode window and the desktop app (user settings only). |
| `interface.keybindings."pancode.panel.board"` | `alt+4` | Rebind the board key. The leader entry `Ctrl+G` then `4` is fixed. |
| `fleet.history.journal` | `true` | Whether dispatched runs write their display feed to `<stateDir>/runs/<runId>/feed.jsonl`, which the Agents panel's live stream and `fleet view` follow, and its structural projection to the run's telemetry journal. |

The keys are also in the [Configuration Reference](configuration-reference.md).

## Where things live

| Path | What |
| --- | --- |
| `<data>/tools/<id>/<version>/` | Vendored programs (`pancode programs`) with their license files and an install marker. |
| `<state>/runs/<runId>/feed.jsonl` | The run's display feed, which the Agents panel's live stream, PanTerm worker view tabs, and `fleet view` follow. |
| `<state>/runs/<runId>/feed-outputs.jsonl` | Redacted diffs and command output previews rendered in PanTerm worker view tabs. |
| `<state>/telemetry/runs/<runId>/journal.jsonl` | The run's telemetry journal. |

Resolve `<data>` and `<state>` with `pancode paths`.
