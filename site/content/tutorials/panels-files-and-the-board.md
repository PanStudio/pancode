Open a dedicated file browser tab or companion shell beside your conversation. Herdr hosts these panes. Hiding a pane leaves its process running.

::: note Version scope
Bare `pancode` in an interactive terminal opens its own private pane host, with no question to answer. In PanCode windows, the dedicated `files` tab is enabled by default. Keys, commands, and settings may change. The pane host has builds for Linux, macOS, and Windows x64; elsewhere PanCode runs in the plain terminal.
:::

::: needs
- The pane host and Yazi file browser. The installer provisions both and a launch after an upgrade installs the new pin. After an npm or bun install, or when the installer could not fetch them, run `pancode panes install`; until then PanCode starts in the plain terminal without a launch notice.
:::

## Turn panes on

Panes are on whenever the terminal allows them. Start PanCode in your project:

```sh
pancode
```

It opens its own pane host and hands the terminal back when you quit. The host is PanCode's own pinned copy of Herdr; a Herdr of yours on `PATH`, with its config and sessions, is never used or touched.

A session started inside tmux, Zellij, screen or your own Herdr stays in that pane, in the plain terminal with no pane layer: `Alt+W` (Agents hub) and `Alt+K` (Board panel) still work directly inside PanCode. Inside your own Herdr, PanCode also reports its state and session to that Herdr's pane.

## Files tab and extension dock

::: compare
| Surface | Key | Where it opens | Also enable |
| --- | --- | --- | --- |
| Files tab | Alt+E | Dedicated full-window `files` tab | `interface.panes.files.enabled` (default on in PanCode windows) |
| Extension dock | Extension key (e.g. `Alt+A` for music) | Below the conversation | Installed extension pack |
:::

From PanCode, `Alt+E` opens, reveals, or focuses the `files` tab; from inside Yazi, `Alt+E` returns focus to PanCode while keeping the tab open. `/files hide` parks the tab out of the tab bar while Yazi keeps its directory. Press `Alt+E` twice quickly to close the tab and end Yazi. Quitting PanCode closes all owned panes.

Drag a divider to resize a dock; the size is kept when you hide and show it. A dock never takes more than half the window, and one that cannot fit says how much room it needs. `/panes` prints which panes and docks are visible, hidden, or closed. The same keys are under Ctrl+G, then `e`, `w`, or `k`.

## Pick files with Yazi

`/files` or Alt+E opens Yazi and moves the keyboard into it. Select files and press Ctrl+Y. PanCode appends them to your draft as `@path` references and returns you to the composer without sending anything. One pick carries up to 32 paths.

Yazi runs on a profile and theme that PanCode generates, so your own Yazi configuration is untouched. Set `interface.panes.files.profile: user` to use yours instead. `/files hide` and `/files close` do what the key does.

## Watch workers live

Alt+W opens the in-process Agents hub directly inside PanCode in any terminal (with or without panes): workers, collectives, and live coding-peer panes grouped by Needs input, Running, and Completed.

Move with the arrow keys or `j`/`k`, press Enter to toggle inline details, and press `l` or Right to open a run's live `feed.jsonl` stream full-panel (automatically following retries and fleet steps); Esc or Left returns to the list. You can also run `/panes open logs` in a PanCode window to tail the newest run's feed in a companion pane.

## Let Panos run a command in a pane

Ask Panos to start a long-running command, such as a dev server or a test watcher, in a pane of its own. The command runs under the same rules and OS sandbox as Panos's shell commands, with only the network origins already granted.

Panos can wait for a line of its output and read what it printed, with secrets masked. An exited pane reports its exit code, and closing a pane stops its command.

::: limits
- `/panes peer <agent> [brief]` opens another coding agent in a pane for you to work in. It is a handoff with no run record.
- Command panes, like every pane, need PanCode's own pane host. Inside tmux, Zellij, screen or your own Herdr there are none.
:::

::: next
- [Files and terminal panes guide](/docs/guide/panes-and-files.html)
- [Coordinate the coding agents you already use](/tutorials/coordinate-your-coding-agents.html)
- [Run workers on another machine with hosts](/tutorials/run-workers-on-another-machine.html)
:::
