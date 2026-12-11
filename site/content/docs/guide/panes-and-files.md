# PanTerm, panels, files and the Board

Use PanCode inside PanTerm with Home, side rails, agent tabs, attach, files and the Board.

## PanCode in PanTerm

Bare `pancode` runs in the terminal you start it from. The installer also places PanTerm, PanCode's own terminal window, beside `pancode` on Linux x64, WSL, macOS and Windows x64, and your app menu or Start Menu opens PanCode in it.

Inside PanTerm, PanCode runs fullscreen at your monitor's refresh rate with a visible tab strip and bundled font. Inside tmux, Zellij or screen, PanCode runs in that pane like any other program.

## Panos at home and the side rail

A new PanTerm window, or a launch in your home folder, opens the Home screen. It lists recent projects, recent sessions and actions to open a folder, create a project or start there. Set `interface.home: off` to skip Home.

In fullscreen PanTerm, press **Alt+H** or **Left** on an empty composer to toggle the side rail. Switch between **THREADS** and **FOLDERS** with **Tab** or a click. Goal threads open or focus their own PanTerm tab with per-thread routes and attached sandbox folders. **FOLDERS** browses your home folder and `interface.linkedFolders`.

## Agent tabs and panes

Under **THREADS**, the **agents** section lists this session's creator, child sessions, running workers and other live sessions on this machine with their heartbeat state. Open a row's menu to message an agent, focus or open its tab, or close an owned session.

Dispatched workers can open read-only live view tabs while keeping keyboard focus on Panos. Panos manages tabs and split panes (`Cmd+D` and `Cmd+Shift+D`) through the `terminal` tool over `PANTERM_CONTROL`, asking confirmation past 8 tabs or for unowned surfaces, and coordinates sessions through one-hop `agents` mail.

## The window folder hook

When `install.sh` installs PanTerm (without `--no-modify-path`), it adds a `# >>> pancode: window folder report >>>` prompt hook to `~/.bashrc` and `~/.zshrc`. Active only when `PANTERM_PANE` is set, it emits OSC 7 at each prompt so PanTerm tracks every pane's folder, including inside WSL. `pancode uninstall` removes the block cleanly when unchanged.

## Attach to a running session

Run `/attach observe`, `/attach approve` or `/attach pair` to open an owner-only Unix socket (`live/<id>.attach.sock`), then connect from another terminal, over SSH or in a PanTerm `pancode-view` pane with `pancode session attach <id>`.

| Role | What the client can do |
| --- | --- |
| `observe` | Watch the live transcript and request `:brief` status |
| `approve` | Answer approval cards and `ask_user` prompts, run `:ask`, receive `page_operator` alerts and send `talk` check-ins |
| `pair` | Send operator messages, steers and `:interrupt` (also used by `skill:panvoice`) |

## Move between panels

The Agents hub, Tasks, the Board panel and Views run inside PanCode in any terminal. On an empty composer, **Down** opens Agents, **Right** opens Tasks, **Up** recalls earlier messages, and **Left** expands or collapses the PanTerm side rail. **Alt+1** to **Alt+5** jump to Chat, Agents, Tasks, Board and Views.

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
