Look at a file, follow a worker and read the session's results without leaving the conversation. Every panel in the terminal opens from the empty composer and reads the same keys.

::: note Version scope
Written for PanCode 0.9.9. The panels run inside PanCode in any terminal, including tmux, Zellij, screen and VS Code's integrated terminal. The side rail appears only in a fullscreen PanCode window.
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

With nothing typed, the arrow keys open the panels around the composer:

::: compare
| Key on an empty composer | What opens |
| --- | --- |
| Down | Agents: the session's workers, grouped by Needs input, Running and Completed |
| Right | Tasks: the task board |
| Left | Focus the side rail (expanding it if collapsed), in a fullscreen PanCode window |
| Up | Your earlier messages |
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

## Use the side rail, context board and agent panes

Opening PanCode from your app menu starts Panos at home by default in the PanCode window, with its `HOME | THREADS | FOLDERS` side rail expanded (on `HOME` at home and `THREADS` in a project). Toggle it with `Alt+H` (`Ctrl+G` then `h`) or click its edge, and focus it with `Left` on an empty composer or **Focus left rail** in `Ctrl+G`.

Switch views with `Tab`, `Shift+Tab`, `h`, `t`, `f` or header clicks. All three views support mouse click, hover, wheel scrolling and right-click menus (`Open in new tab` when window tab control is active, `Open here`, `Copy path` in `HOME`), plus `1` to `9` quick-open in `HOME`.

With window tab control active, selecting a project or session opens a new tab and focuses an already-open session tab instead of duplicating it.

Press `Alt+K` (a PanCode TUI binding) or run `/context board` to open the live context board beside the transcript in any sufficiently wide fullscreen terminal, showing cached versus prefilled tokens and cache breakpoints as calls land.

In the PanCode window, Panos can also open, focus and close agent tabs and split panes, and resize a split pane's share, through its `terminal` tool, and coordinate child sessions with one-hop agent mail. Run `/tour` for the guided tour (four core steps, plus a side-rail step when the rail is shown and a tabs step when window tab control is active).

::: capture panterm-home panterm-home-menu panterm-rail panterm-tour
The HOME rail, its row context menu, the FOLDERS view, and step 2 of the six-step /tour overlay in the PanCode window.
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
- The side rail needs a fullscreen PanCode window. Elsewhere Left on an empty composer does nothing.
- Board images use Kitty graphics where the terminal supports them and half-block cells elsewhere. SVG figures and 16-colour terminals get a text caption.
- In the PanCode window, click `+` in the tab bar to open a new tab (or open projects and sessions in new tabs from the `HOME` rail when window tab control is active); in other terminals, open several tabs or windows, one PanCode in each.
:::

::: next
- [The PanCode window, panels, files and the Board](/docs/guide/panes-and-files.html)
- [Data analytics with PanCode](/docs/guide/analytics.html)
- [Coordinate the coding agents you already use](/tutorials/coordinate-your-coding-agents.html)
:::
