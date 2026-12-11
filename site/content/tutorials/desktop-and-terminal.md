Open PanCode in its own window for the full workspace, or run `pancode` in any terminal emulator. Open a session on the web with `/web` or `pancode gui --open` when you want a browser window for your projects and conversations. It runs on your machine.

## PanCode in its own window and in any terminal

Open PanCode from your app menu, Start Menu, `~/Applications/PanCode.app` or installer choice `1` to boot straight into Panos at home in the PanCode window, or run bare `pancode` inside any terminal emulator:

```sh
cd /path/to/your/project
pancode
```

![PanCode 0.9.9 home boot in the PanCode window: Panos ready at home beside the expanded HOME, THREADS, and FOLDERS side rail populated with bookshelf-api, calibration-lab, and lab-tools, plus Open a folder, New project, and the Ask Panos composer with local qwen4-35b.](/assets/tui-boot.webp)

The PanCode window ships on native Linux x64 (glibc 2.28 or newer), WSL x64, macOS (arm64 and x64) and native Windows x64 with its own bundled font, system light and dark themes, monitor refresh-rate tracking, tabs and split panes (`Cmd+D` and `Cmd+Shift+D`, or Split Right and Split Down in the Tab menu on macOS).

In a fullscreen PanCode window, the mouse-ready `HOME | THREADS | FOLDERS` side rail starts expanded (on `HOME` at home and `THREADS` in a project). Toggle it with `Alt+H` or focus it with `Left` on an empty composer. Projects and sessions open in new tabs (focusing open session tabs instead of duplicating), and Panos can open, focus and close agent tabs and panes.

::: capture panterm-home panterm-home-menu panterm-rail panterm-tabs-panes
The PanCode window in practice: home boot, the HOME row menu, the FOLDERS rail, and project tabs with split panes.
:::

On Windows and WSL, closing a running PanCode window hides it in the notification area instead of ending your session. In every terminal, PanCode combines the conversation, tool calls, permissions, five panels (`Alt+1` Chat, `Alt+2` Agents, `Alt+3` Tasks, `Alt+4` Board, `Alt+5` Views) and the first-run tour (six steps in the PanCode window, four outside; replay with `/tour`).

![PanCode 0.9.9 in the PanCode window on calibration-lab: Panos inspects temperature.mjs, fixes the kelvin <= 0 boundary check to kelvin < 0, and runs the declared test check with exit 0.](/assets/tui-verify.webp)

Each tool call stays on its own line with its result, so you can see what ran before you read the answer. `/views` opens the recorded calls and their output.

::: capture anim-fix-a-test
:::

During a turn, **Enter** queues a message that PanCode reads at the next pause between tool calls, **Alt+S** sends it now, and **Escape** cancels the run.

On a permission card, **Enter** allows the call. **Esc** denies it, which skips that call and leaves the run going. **Alt+X** stops the turn.

## PanCode on the desktop

From a terminal, run:

```sh
pancode gui --open
```

The command opens the local application with its access link, and a browser stays signed in for 7 days while the server runs. Open a workspace folder, describe a task, edit routes, and choose a model and thinking level from the composer.

Pass `--listen <ip>` to serve the app on one private network address, such as a tailnet, and use the machine switcher to open another SSH host's PanCode from the same window.

The rail on the left groups tasks by workspace. The Session column on the right shows the workspace's Git state, the model, context, usage, the plan, artifacts, changes, and run records as the task runs.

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
