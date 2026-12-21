Open PanCode in its own window for the full workspace, or run `pancode` in any terminal emulator. Run `/web` inside a session to open that session in your browser (or print its address where no browser can open), or run `pancode gui --open` to open the web workspace on your machine.

## PanCode in its own window and in any terminal

Open PanCode from your app menu, Start Menu, `~/Applications/PanCode.app` or installer choice `1` to open the PanCode window on Panos at home by default (falling back to your terminal when no window can open), or run bare `pancode` inside any terminal emulator:

```sh
cd /path/to/your/project
pancode
```

![PanCode home boot in the PanCode window: Panos ready at home with demo projects bookshelf-api, calibration-lab, and lab-tools, plus Open a folder, New project, and the Ask Panos composer.](/assets/tui-boot.webp)

The PanCode window ships on native Linux x64 (glibc 2.28 or newer), WSL x64, macOS (arm64 and x64), and native Windows x64 with its own bundled font, system light and dark themes, and monitor refresh-rate tracking. On Linux GNOME under Wayland, it draws an integrated title bar while SSD compositors keep native title bars.

On Windows, `install.ps1` offers `1) Linux (WSL 2, recommended)` or `2) Plain Windows` with the native Windows x64 PanCode window, and `-PlainWindows` skips the offer.

Inside the PanCode window, press `Ctrl+Shift+B` to toggle the native collapsible, drag-resizable vertical left sidebar. It lists Workspace and Projects with inline new-tab actions, conditional Islands cards, live tabs, a top-bar breadcrumb, and a waiting badge so the transcript keeps full terminal width.

Press `Alt+I` to focus, hide, move, rename, or close tabs and split panes in the PanCode window. Set `window.restoreOnLaunch: true` in user settings (ignored in project layers) to reopen and resume saved tabs, sessions, and fleet host tabs at launch. Outside the PanCode window, PanCode coordinates panes in `herdr`, `tmux`, and `zellij`.

::: capture panterm-home panterm-tabs-panes
The PanCode window in practice: home boot and project tabs with split panes.
:::

On Windows (including WSL using the Windows PanCode window), while the notification-area tray icon is active and a tab's session is still running, closing the window hides it to the tray instead of ending your session; choosing Quit PanCode from the tray ends the sessions. On Linux and macOS, closing the window ends its sessions.

In every terminal, PanCode combines the conversation, tool calls, permissions, five TUI panels (`Alt+1` Chat, `Alt+2` Agents, `Alt+3` Tasks, `Alt+4` Board, `Alt+5` Views), and the four-step first-run tour (**Meet Panos**, **Models and routes**, **Approvals**, and **Where to go next**; replay with `/tour`).

![PanCode in the PanCode window on calibration-lab: Panos inspects temperature.mjs, fixes the kelvin <= 0 boundary check to kelvin < 0, and runs the declared test check with exit 0.](/assets/tui-verify.webp)

Each tool call stays on its own line with its result, so you can see what ran before you read the answer. `/views` opens the recorded calls and their output.

::: capture anim-fix-a-test
:::

During a turn, **Enter** queues a message that PanCode reads at the next pause between tool calls, **Alt+S** sends it now, and **Escape** cancels the run.

Messages sent while a turn is busy render immediately in a transient queued preview tail (`You · sending`, `You · queued · steer`, `later`, or `held`) without splitting the streaming reply. In fullscreen chat, `Ctrl+click` opens OSC 8 hyperlinks and `http://` or `https://` URLs.

On a permission card, **Enter** allows the call. **Esc** denies it, which skips that call and leaves the run going. **Alt+X** stops the turn.

## PanCode on the desktop

From a terminal, run:

```sh
pancode gui --open
```

The command opens the local application with its access link, and a browser stays signed in for 7 days while the server runs. Open a workspace folder, describe a task, edit routes, and choose a model and thinking level from the composer.

Pass `--listen <ip>` to serve the app on one private network address, such as a tailnet, and use the machine switcher to open another SSH host's PanCode from the same window.

The sidebar orders workspaces by recency in the workspace menu and prioritizes active or waiting session rows. The Session column shows Git state, model, context, usage, plan, artifacts, collapsible file diffs, and run records as a task runs, while interactive interviews route directly to the waiting session.

Connection banners distinguish **Reconnecting** from **Not connected** while keeping the conversation and results you already loaded visible. **Reconnecting** means the event stream dropped and the app is retrying automatically. **Not connected** means authentication was rejected and retrying stopped; run `pancode gui` again or paste a fresh launch link.

You can keep any number of tasks open in one window. Launching again brings that window forward under WSL, when the app is installed through Chrome or Edge, and on a Linux desktop with `wmctrl`, `xdotool` or sway when the background app is running. Otherwise it opens a new browser tab.

Up to four turns run at once by default, set by `interface.guiTurnCapacity` from 1 to 16, and later ones wait for a slot. A task with no turn running and no window showing it for five minutes is paused with its conversation kept, and opening it again brings it back. A task you never typed into closes instead.

With the default **Ask first** setting, PanCode reads, edits files in the workspace, and runs commands it recognizes, such as read-only inspection and the project's test runners, without stopping. An unrecognized shell command, a large dispatch plan, or anything that publishes outside the project waits for you. The approval names the call, what allowing it authorizes, and what it can affect.

The same control can be switched to **Run without asking** for one task after a second confirmation. The cards stop, and by default the sandbox, snapshots, and safety judge stay on. A turn that changed files ends with a card that opens the changes for review. Type `/` in the composer to list session commands.

A first run with no model connection opens on guided setup, which asks the same questions as `pancode configure`.

::: capture gui-home gui-task gui-approval gui-setup
The desktop from a new task to a finished one: the composer, the answer with its tool calls, a waiting approval, and guided setup.
:::

The desktop is in alpha and covers a subset of terminal workflows. Treat it as an optional way to use PanCode, and keep the terminal available for commands that the desktop does not yet expose.

On Linux with a systemd user session, you can install the optional background application, which starts at login and appears in your app menu. The installer offers the same step, and `--gui` accepts it without asking:

```sh
pancode gui background install --open
```

For an optional Linux desktop entry, run `pancode gui launcher install`. The background service and launcher each have an `uninstall` command. The [desktop app guide](/docs/guide/gui.html) covers those options.

## Choose where to begin

Start in the terminal if you work mostly from a shell or need the primary set of PanCode workflows. Start on the desktop if you prefer browsing projects and working with attachments in a visual interface.

Both launch commands use the installed PanCode package. You do not need an account on this website. Your model connections use your own local server, institutional endpoint, or cloud provider.

Try [a temperature-calibration example with recorded checks](/tutorials/temperature-calibration.html), or follow [your first session](/tutorials/first-session.html) for a concrete task to try in either workspace.
