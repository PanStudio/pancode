## 1. Install PanCode

Run this in a Linux, macOS or WSL 2 terminal. The installer bundles Node.js, needs no root, and includes the PanCode window on native Linux x64 (glibc 2.28 or newer), macOS (arm64 and x64) and WSL x64.

On Windows, run `irm https://pancode.dev/install.ps1 | iex` in PowerShell. The installer offers `1) Linux (WSL 2, recommended)` or `2) Plain Windows` with the native Windows x64 PanCode window, and `-PlainWindows` skips the offer. For npm or bun, install Node.js 24.7.0 to <26, or 26.15.1+ (refusing Node 26.0.0 to 26.15.0); see [Install PanCode](/docs.html).

```sh
curl -fsSL https://pancode.dev/install.sh | sh
```

## 2. Connect a model and check your routes

Choose `1` at the installer's start prompt, or open PanCode from your app menu, Start Menu or `~/Applications/PanCode.app`, to open the PanCode window on Panos at home by default (falling back to your terminal when no window can open). Bare `pancode` in any terminal opens directly in that terminal:

```sh
cd /path/to/your/project
pancode
```

On first launch, choose a detected sign-in, API key or model server, or pick **Set up something else**. For an ordinary chat connection, setup sends a short test request and assigns `routes.main`. Choose a model that supports tool calling. Importing a [team setup file](/tutorials/set-up-a-lab-from-one-setup-file.html) saves the settings you confirm without that chat test.

After setup, inspect your role assignments with `pancode routes` or `/routes`, or apply a computed plan across your configured connections with `pancode routes plan --apply`. After an import, check reachability with `pancode connections --probe --connection <id>`.

::: capture tui-configure-saved
:::

Already connected? Skip setup. To add a server by URL, use **Connect by endpoint** in `pancode configure`. The [connection guide](/docs/guide/configuration-and-connections.html) lists the options. For a connection that stops answering, run:

```sh
pancode doctor
```

## 3. Open a workspace

In the PanCode window, launching from your app menu opens Panos at home by default beside the collapsible, drag-resizable vertical left sidebar (toggle with `Ctrl+Shift+B`). The sidebar lists Workspace and Projects with inline new-tab actions, conditional Islands cards, live tabs, a top-bar breadcrumb, and a waiting badge.

On Linux GNOME under Wayland, the PanCode window uses an integrated title bar, while other compositors keep native title bars. Set `window.restoreOnLaunch: true` in user settings to reopen and resume saved tabs, sessions, and fleet host tabs at launch. Outside the PanCode window, PanCode coordinates panes in `herdr`, `tmux`, and `zellij`.

On your first run, PanCode opens a four-step guided tour (**Meet Panos**, **Models and routes**, **Approvals**, and **Where to go next**). Replay it any time in an interactive terminal with `/tour`.

Starting bare `pancode` inside a project opens Panos there directly, while starting it in `~` shows the pre-boot Home list. Prefer a browser? The [workspace walkthrough](/tutorials/desktop-and-terminal.html) covers `/web` for the current session and `pancode gui --open` for the web workspace.

::: capture panterm-home panterm-tour
PanCode opens into Panos at home in the PanCode window and walks through the workspace on first run.
:::

## 4. Ask a focused question

Try this request:

> Explain how this repository builds and runs its tests. Identify the main entry points and suggest one verification task. Do not change files yet.

In the calibration project, PanCode read `package.json`, `README.md` and the two JavaScript files to identify `npm test`. Look for the test command in your own repo. Naming a command is different from running it.

## 5. Make the next task specific

Now name one failure and the check that should pass:

> The absolute-zero test fails. Find the cause, fix it, and run the test check.

::: capture cast-first-task
:::

The fix in `temperature.mjs` changed `kelvin <= 0` to `kelvin < 0`. Exactly zero kelvin is valid. The test check then exited with status `0`.

Use your project's real test name. Read the diff and the check output yourself before you commit the change.

While PanCode works on a turn, messages you send appear immediately in a queued preview tail (`You · sending`, `You · queued · steer`, `later`, or `held`) without splitting the streaming reply. In fullscreen chat, `Ctrl+click` opens OSC 8 hyperlinks and `http://` or `https://` URLs.

## Keep going

Quit and run `pancode --continue` to return here, or pick a goal thread from history with `/resume`. In the PanCode window, use the sidebar (`Ctrl+Shift+B`) to switch between projects and live tabs.

Inside a session, `/model` switches models, `/routes` shows routes, `Alt+1` to `Alt+5` switch panels, `Alt+I` manages tabs and panes, and `/help` lists commands. Ask [“Show me around PanCode”](/docs/guide/show-me-around.html).

::: next
- [Let PanCode work without watching every call](/tutorials/let-it-work-with-containment-and-rewind.html)
- [A numerical change, checked with PanCode](/tutorials/temperature-calibration.html)
- [Commands and modes](/docs/guide/commands-and-modes.html)
:::
