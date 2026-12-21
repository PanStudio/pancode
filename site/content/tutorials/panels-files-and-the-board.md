Look at a file, follow a worker and read the session's results without leaving the conversation. Every panel in the terminal opens from the empty composer and reads the same keys.

::: note Version scope
Written for PanCode 0.9.13. The panels run inside PanCode in any terminal, including herdr, tmux, Zellij, screen, and VS Code's integrated terminal. The native vertical left sidebar (`Ctrl+Shift+B`) and `Alt+I` Panes & Tabs manager run in the PanCode window.
:::

::: needs
- PanCode with one working model connection. The [first session](/tutorials/first-session.html) covers it.
- A project folder with a few files and, for the Board, a dataset or a figure the session produced.
:::

## Open panels from the empty composer

Start PanCode in your project:

```sh
pancode
```

With nothing typed, arrow keys open panels around the composer, and window shortcuts open the sidebar and pane manager:

::: compare
| Shortcut | What opens |
| --- | --- |
| Down (empty composer) | Agents: the session's workers, grouped by Needs input, Running and Completed |
| Right (empty composer) | Tasks: the task board |
| Up (empty composer) | Your earlier messages |
| `Ctrl+Shift+B` | Native vertical left sidebar in the PanCode window |
| `Alt+I` | Panes & Tabs manager in the PanCode window |
:::

Only the first press of a held arrow counts, so holding Down while walking back through history stops at the empty draft. With a draft, the arrows move the cursor as usual. **Alt+1** to **Alt+5** jump straight to Chat, Agents, Tasks, Board and Views, and `?` shows the key card.

## Move inside a panel

Agents, Tasks, the Board, Views, Settings and the interview all read one set of keys. Up and Down move between items. Enter or Right goes one level in, and Left or Backspace one level out. Tab and Shift+Tab move between sibling sections. Esc backs out one level, then closes the panel. `/` never leaves the panel; in Settings and Views it filters.

::: steps
### Follow a worker

Ask Panos for work that dispatches a worker, then press Down on the empty composer. Select the run and press Enter for its detail: the phase, the running call and the tail of its output. Press Enter or Right again to follow its live stream across the whole panel, including retries and fleet steps.

### Steer or cancel it

The panel's footer shows the actions the selected run offers. Press `Space` to open a steer field right under the run and reply without leaving the panel, `m` to prefill `@<runId>` in the composer, `r` to mark listed failures as read, and `x` twice to cancel a live worker. Left goes back to the list.
:::

## Use the sidebar, pane manager, context board and mux leads

In the PanCode window, press `Ctrl+Shift+B` to toggle the native collapsible, drag-resizable vertical left sidebar. It organizes Workspace and Projects with inline new-tab actions, conditional Islands cards, live tabs, a top-bar breadcrumb, and a waiting badge outside the TUI so the transcript keeps full terminal width.

Press `Alt+I` (`Ctrl+G` then `i`) to open the Panes & Tabs manager in the PanCode window. Focus, hide, move, rename, or close tabs and split panes, or toggle the quick shell with `Alt+~`. Set `window.restoreOnLaunch: true` in user settings to automatically reopen and resume saved tabs, sessions, and fleet host tabs at launch.

Outside the PanCode window, PanCode coordinates tabs and split panes through terminal multiplexers (`herdr`, `tmux`, and `zellij`), choosing the active host in precedence order: the PanCode window, `herdr`, `tmux`, then `zellij`. Panos manages agent panes through the `terminal` tool and coordinates child sessions with one-hop agent mail.

Press `Alt+K` or run `/context board` to open the live context board beside the transcript in any sufficiently wide fullscreen terminal, showing cached versus prefilled tokens and cache breakpoints. Run `/tour` for the four-step guided tour (**Meet Panos**, **Models and routes**, **Approvals**, and **Where to go next**).

::: capture panterm-home panterm-tour
Home boot and the four-step /tour overlay in the PanCode window.
:::

## Look at a file without leaving the draft

Type `@` in the composer. A bare `@` lists recent and changed files first. As you type, an exact file name ranks first, then names that start with what you typed, then deeper matches. Start with a folder name and a slash to search only that folder.

With a file selected, press Right. A read-only viewer opens above your draft and follows the selection as you move through the list. PgUp and PgDn page it, and Left closes it. Right on a folder opens the folder. Tab completes the reference, and Esc closes the list and keeps what you typed.

::: result What you get
The file reference goes into your message only when you complete it. Looking at a file sends nothing to the model.
:::

## Follow results on the Board

Press **Alt+4** or run `/board`. The Board panel has three views:

- Data lists the datasets the session read, wrote or queried, with their shape and grain.
- Chart shows the figures the session's turns produced.
- Experiment compares the project's model runs against their baselines.

Tab moves between views, and Enter opens a row one level down, such as one dataset. Press `r` to run a view again. The views refresh after a turn that could change files, and when analysis code records new board facts.

`/views` opens every artifact of the session as a full page: the transcript, evidence, finished runs with their sealed records, tool output and the same board views.

::: limits
- The native sidebar (`Ctrl+Shift+B`), `Alt+I` Panes & Tabs manager, and `window.restoreOnLaunch` apply to the PanCode window. Elsewhere, `herdr`, `tmux`, and `zellij` provide multiplexer pane control.
- Board images use Kitty graphics where the terminal supports them and half-block cells elsewhere. SVG figures and 16-colour terminals get a text caption.
- In the PanCode window, click `+` in the tab bar or use the sidebar's inline new-tab actions; in other terminals without a multiplexer, open separate tabs or windows.
:::

::: next
- [The PanCode window, panels, files and the Board](/docs/guide/panes-and-files.html)
- [Data analytics with PanCode](/docs/guide/analytics.html)
- [Coordinate the coding agents you already use](/tutorials/coordinate-your-coding-agents.html)
:::
