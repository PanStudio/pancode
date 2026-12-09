# Terminal, files and the Board panel

The [TUI design contract](../architecture/tui-design.md) explains the layout and rendering rules behind these controls.

This page covers where a PanCode session draws, how to look at files from the composer, and the Board panel.

## The terminal PanCode runs in

Bare `pancode` boots straight into the terminal it was started in. It starts no
other program and installs nothing beyond PanCode itself. PanTerm is the
terminal window the installer places beside PanCode and the app launcher's
PanCode entry opens. In PanTerm, unless your settings set `interface.mode` or
`interface.frameRate`, PanCode runs fullscreen with the side rail and draws at
the refresh rate of the monitor its window is on, so a 120 Hz display gets 120
frames a second ([terminal-host.ts](../../src/core/terminal-host.ts)). Several sessions are several terminal or PanTerm tabs or
windows, one PanCode in each. To join a running session from a second terminal, use
`/attach` or `pancode session attach` (see [Interactive slash commands](commands-and-modes.md#interactive-slash-commands)).

The Agents hub (`Alt+W`, `Alt+2`, `/fleet`) and the Board panel (`Alt+K`, `Alt+4`, `/board`) run inside PanCode in any terminal. See [The Board panel](#the-board-panel) and [Fleet Dispatch](fleet-dispatch.md).

Started from a pane of your own herdr (`HERDR_ENV=1` with `HERDR_SOCKET_PATH`
and `HERDR_PANE_ID` set), PanCode runs in that pane and reports itself to your
herdr as an agent: its state (`working`, `blocked` while a permission ask or
question waits on you, `idle`) and its session, with
`pancode --resume <session id>` as the command that resumes it, for herdr to
show and reopen. A clean quit releases the pane.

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
| `Alt+K` / `Alt+4` | Toggle or jump to the in-process Board panel (`pancode.board.toggle` / `pancode.panel.board`; `Ctrl+G` then `k` or `4` on terminals without Alt). |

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
| `Alt+K`, `Ctrl+G k` | Close the Board panel and return to Chat |

Board views load in-process when first shown and on `r`. After a turn in which the main agent ran a tool that can change files or when new board facts are stored, reloads coalesce and refresh the active view while marking other views stale until visited. A new or resumed session refreshes the list of views. An image section draws inline up to 18 rows using Kitty graphics where the terminal draws them, half-block cells otherwise, and text captions for SVG or 16-color terminals. At narrow widths the active tab stays visible with previous/next markers, and at 1-2 body rows the panel shows a single-line resize fallback rather than clipped headers.

`/views board` continues to list the same views inside `/views`, previewing each view with the same layout and listing drill-down rows below it.

## Settings

| Key | Default | What it controls |
| --- | --- | --- |
| `interface.keybindings."pancode.board.toggle"` | `alt+k` | Rebind the board key. The leader entry `Ctrl+G` then `k` is fixed. |
| `fleet.history.journal` | `true` | Whether dispatched runs write their display feed to `<stateDir>/runs/<runId>/feed.jsonl`, which the Agents panel's live stream and `fleet view` follow, and its structural projection to the run's telemetry journal. |

The keys are also in the [Configuration Reference](configuration-reference.md).

## Where things live

| Path | What |
| --- | --- |
| `<data>/tools/<id>/<version>/` | Vendored programs (`pancode programs`) with their license files and an install marker. |
| `<state>/runs/<runId>/feed.jsonl` | The run's display feed, which the Agents panel's live stream and `fleet view` follow. |
| `<state>/telemetry/runs/<runId>/journal.jsonl` | The run's telemetry journal. |

Resolve `<data>` and `<state>` with `pancode paths`.
