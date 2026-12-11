# The PanCode window, panels, files and the Board

Use the PanCode window with Home, side rails, agent tabs, attach, files and the Board.

## The PanCode window

Bare `pancode` runs in the terminal you start it from. On native Linux x64 (glibc 2.28+), WSL x64, macOS (arm64 and x64) and native Windows x64, the installer places the PanCode window beside `pancode`, and your app menu, Start Menu or `~/Applications/PanCode.app` opens PanCode in it.

By default in the PanCode window, PanCode runs fullscreen at your monitor's refresh rate with a visible tab strip and bundled font (`interface.mode` and `interface.frameRate` override those defaults). Inside tmux, Zellij or screen, PanCode runs in that pane like any other program.

## Panos at home and the side rail

Opening PanCode from your app launcher, Start Menu or the installer's choice `1` starts Panos in your home folder by default in the PanCode window (falling back to your terminal when no window can open), with no pre-boot menu or confirmation. New tabs opened with `+` start independent home sessions, and `/restart` preserves them. Plain terminals in `~` keep the pre-boot Home list (`interface.home: off` skips it).

In a fullscreen PanCode window, the side rail starts expanded: on **HOME** in a home-folder session and on **THREADS** in a project. Toggle it with **Alt+H** or focus it with **Left** on an empty composer (both are PanCode TUI bindings). Switch between **HOME**, **THREADS** and **FOLDERS** with **Tab**, **Shift+Tab**, `h`, `t`, `f` or header clicks.

**HOME** lists **Recent projects** (or **Projects**), **Resume a session** and **Start** (**Open a folder…**, **New project…**, **Start here**). When window tab control is active, projects and resumed sessions open in new tabs, and an already-open session tab is focused instead; otherwise new-tab rail actions are hidden and selections open in place. **THREADS** manages goal threads and **FOLDERS** browses `~` and `interface.linkedFolders`.

All three views support mouse click, hover, wheel scrolling and right-click menus (**Open in new tab** when window tab control is active, **Open here**, **Copy path** in **HOME**). With the rail focused, use `j`/`k` or arrows to move, **Enter** to open, digits `1` to `9` to quick-open in **HOME**, and **Esc** to return to the composer.

Your first interactive launch shows a once-only skippable onboarding tour: four core steps, plus a side-rail step when the rail is shown and a tabs step when window tab control is active (or a one-line notice in screen-reader and ASCII mode), never on resume. Navigate with mouse or arrow keys, press **Esc** to skip, replay with `/tour`, or press **Enter** on the last step to ask Panos `Show me around PanCode`.

## Agent tabs and panes

Under **THREADS**, the **agents** section lists this session's creator, child sessions, running workers and other live sessions on this machine with their heartbeat state. Open a row's menu to message an agent, focus or open its tab, or close an owned session.

Dispatched workers can open read-only live view tabs while keeping keyboard focus on Panos. Panos manages tabs and split panes through the `terminal` tool over `PANTERM_CONTROL` (asking confirmation past 8 owned surfaces or for unowned surfaces) and coordinates sessions through one-hop `agents` mail.

## The window folder hook

When `install.sh` sets up the PanCode window with shell-profile edits enabled (without `--no-modify-path`), it adds a `# >>> pancode: window folder report >>>` prompt hook to qualifying `bash` and `zsh` startup files (the active shell's file, plus the other shell's file only when it already exists, using an absolute `ZDOTDIR` for zsh when set). Active only when `PANTERM_PANE` is set, it emits OSC 7 at each prompt so the PanCode window tracks each pane's folder, including inside WSL. `pancode uninstall` removes the block cleanly when unchanged.

## Attach to a running session

On Linux, macOS and WSL (not native Windows), run `/attach observe`, `/attach approve` or `/attach pair` to open an owner-only Unix socket (`live/<id>.attach.sock`), then connect from another terminal, over SSH or in a `pancode-view` pane with `pancode session attach <id>`.

| Role | What the client can do |
| --- | --- |
| `observe` | Watch the live transcript and request `:brief` status |
| `approve` | Answer approval cards and `ask_user` prompts, run `:ask`, receive `page_operator` alerts and send `talk` check-ins |
| `pair` | Send operator messages, steers and `:interrupt` (also used by `skill:panvoice`) |

## Move between panels

The Agents hub, Tasks, the Board panel and Views run inside PanCode in any terminal. On an empty composer, **Down** opens Agents, **Right** opens Tasks, **Up** recalls earlier messages, and **Left** focuses the side rail in the PanCode window (expanding it if collapsed). **Alt+1** to **Alt+5** jump to Chat, Agents, Tasks, Board and Views.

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
