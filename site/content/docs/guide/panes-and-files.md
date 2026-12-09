# Terminal, files and the Board panel

Move between panels, look at files from the composer, and follow results on the Board.

## Run PanCode in your terminal

Bare `pancode` starts the session in the terminal you run it from. It starts no other program. For several sessions, open several terminal tabs or windows, one PanCode in each. To join a running session from a second terminal, run `/attach` in the first and `pancode session attach <id>` in the second.

Inside tmux, Zellij, screen or your own Herdr, PanCode runs in that pane like any other program. Inside your own Herdr it also reports its state and session to that Herdr, which can reopen it with `pancode --resume <id>`.

## Move between panels

The Agents hub, Tasks, the Board panel and Views run inside PanCode in any terminal. On an empty composer, **Down** opens Agents, **Right** opens Tasks, and **Up** recalls earlier messages. In fullscreen mode inside PanTerm, **Left** expands or collapses the side rail. **Alt+1** to **Alt+5** jump to Chat, Agents, Tasks, Board and Views.

Every panel reads the same keys:

| Key | What it does |
| --- | --- |
| Up, Down | Move between items |
| Enter, Right | Go one level in, such as a run's detail and then its live stream |
| Left, Backspace | Go one level out |
| Tab, Shift+Tab | Move to the next or previous section |
| `/` | Filter in Settings and Views; it never leaves the panel |
| Esc | Back out one level, then close the panel |

## Look at a file from the composer

Type `@` to pick a file reference. A bare `@` offers recent and changed files first. Typed letters rank an exact name first, then a name prefix, then deeper matches. A folder prefix searches only that folder.

With a file selected in the list, **Right** opens a read-only viewer above your draft. The viewer follows the selection as you move, **PgUp** and **PgDn** page it, and **Left** closes it. **Tab** completes the reference and **Esc** closes the list and keeps your text.

## Follow results on the Board

**Alt+4** or `/board` opens the Board panel. It has three views: Data lists the datasets the session touched with their shape and grain, Chart shows the figures its turns produced, and Experiment compares model runs against their baselines. `/board <view>` opens one directly, and **r** runs the view again.

`/views` opens the session's artifacts as a full page: the transcript, evidence, finished runs and their sealed records, tool output and every board view.
