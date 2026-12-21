# The PanCode window, panels, files and the Board

Use the PanCode window native sidebar, Home, agent tabs and panes, mux leads, attach, files and the Board.

## The PanCode window

Bare `pancode` runs in the terminal you start it from. On native Linux x64 (glibc 2.28+), WSL x64, macOS (arm64 and x64) and native Windows x64, the installer places the PanCode window (PanTerm 0.5.32-21) beside `pancode`, launched from your app menu, Start Menu or `~/Applications/PanCode.app`.

In the PanCode window, PanCode runs fullscreen at your monitor's refresh rate with a visible tab strip and bundled font (`interface.mode` and `interface.frameRate` override those defaults). On Linux GNOME under Wayland, the window uses an integrated title bar; KDE Plasma, X11, Windows and macOS keep native title bars.

## Panos at home and the native sidebar

Opening PanCode from your app launcher, Start Menu or the installer's choice `1` starts Panos in your home folder by default in the PanCode window (falling back to your terminal when no window can open), with no pre-boot menu or confirmation.

New tabs opened with `+` start independent home sessions, and `/restart` preserves them. Plain terminals in `~` keep the pre-boot Home list (`interface.home: off` skips it). Set `window.restoreOnLaunch: true` in user settings to reopen and resume saved tabs, sessions and fleet host tabs automatically when the PanCode window starts.

The PanCode window includes a native collapsible, drag-resizable vertical left sidebar toggled with **Ctrl+Shift+B**. It shows **Workspace** and **Projects** with inline new-tab actions, conditional **Islands** cards, and live tabs, while the top bar displays a breadcrumb and waiting badge. Keeping navigation in the window leaves the full terminal width for PanCode.

Your first interactive launch shows a once-only skippable four-step tour (`Meet Panos`, `Models and routes`, `Approvals`, `Where to go next`), or a one-line notice in screen-reader and ASCII mode, never on resume. Use **Left**/**Backspace**, **Right**, **Esc** to skip, or **Enter** to advance and send `Show me around PanCode` on step 4; replay with `/tour`.

## Agent tabs, panes and multiplexers

Press **Alt+I** (`Ctrl+G` then `i`) in the PanCode window to open the Panes & Tabs manager. From there you can focus, hide, show, move, rename or close visible tabs, splits, floats and hidden tabs, or toggle the quick shell (**Alt+~**) without restarting running processes.

Dispatched workers show on the Agents hub (**Alt+2** or `/fleet`), where pressing `o` opens a live worker view tab. Panos manages tabs and split panes through the `terminal` tool over `PANTERM_CONTROL` (asking confirmation past 8 owned surfaces or for unowned surfaces) and coordinates sessions through one-hop `agents` mail.

Outside the PanCode window, the `terminal` tool binds to `herdr`, `tmux`, or `zellij` through `TerminalBinding` when running inside one of those multiplexers (precedence: PanCode window, then `herdr`, `tmux`, `zellij`). Inside `screen`, PanCode runs in that pane like any other program.

## The window folder hook

When `install.sh` sets up the PanCode window with shell-profile edits enabled (without `--no-modify-path`), it adds a `# >>> pancode: window folder report >>>` prompt hook to qualifying `bash` and `zsh` startup files. It updates the active shell's file, plus the other shell's file only when it already exists (using an absolute `ZDOTDIR` for zsh).

Active only when `PANTERM_PANE` is set, the hook emits OSC 7 at each prompt so the PanCode window tracks each pane's folder, including inside WSL. `pancode uninstall` removes the block cleanly when unchanged.

## Attach to a running session

On Linux, macOS and WSL (not native Windows), run `/attach observe`, `/attach approve` or `/attach pair` to open an owner-only Unix socket (`live/<id>.attach.sock`), then connect from another terminal, over SSH or in a `pancode-view` pane with `pancode session attach <id>`.

| Role | What the client can do |
| --- | --- |
| `observe` | Watch the live transcript and request `:brief` status |
| `approve` | Answer approval cards and `ask_user` prompts, run `:ask`, receive `page_operator` alerts and send `talk` check-ins |
| `pair` | Send operator messages, steers and `:interrupt` (also used by `skill:panvoice`) |

## Move between panels

The Agents hub, Tasks, the Board panel and Views run inside PanCode in any terminal. On an empty composer, **Down** opens Agents, **Right** opens Tasks, and **Up** recalls earlier messages. **Alt+1** to **Alt+5** jump to Chat, Agents, Tasks, Board and Views.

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
