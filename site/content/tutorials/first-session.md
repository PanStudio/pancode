## 1. Install PanCode

Run this in a Linux, macOS or WSL 2 terminal. The installer bundles Node.js, needs no root, and includes the PanCode window on native Linux x64 (glibc 2.28 or newer), macOS (arm64 and x64) and WSL x64. On native Windows, run `irm https://pancode.dev/install.ps1 | iex` in PowerShell (with the PanCode window on Windows x64); for npm or bun, see [Install PanCode](/docs.html).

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

In the PanCode window, launching from your app menu opens Panos at home by default beside the expanded, mouse-ready `HOME | THREADS | FOLDERS` side rail. When window tab control is active, selecting a project or session in `HOME` opens it in a new tab (an open session tab is focused instead of duplicated); otherwise it opens in place.

On your first run, PanCode opens a guided tour (four core steps, plus a side-rail step when the rail is shown and a tabs step when window tab control is active; replay any time with `/tour`).

Starting bare `pancode` inside a project opens Panos there directly, while starting it in `~` shows the pre-boot Home list. Prefer a browser? The [workspace walkthrough](/tutorials/desktop-and-terminal.html) covers `/web` for the current session and `pancode gui --open` for the web workspace.

::: capture panterm-home panterm-tour
PanCode opens into Panos at home by default beside the HOME rail, and walks through the workspace on first run.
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

## Keep going

Quit and run `pancode --continue` to return to this conversation, or pick a goal thread in `/resume` or the `HOME | THREADS | FOLDERS` rail. Inside a session, `/model` switches models, `/routes` shows your route table, `Alt+1` to `Alt+5` switch panels, and `/help` lists commands. For a guided tour, run `/tour` or ask [“Show me around PanCode”](/docs/guide/show-me-around.html).

::: next
- [Let PanCode work without watching every call](/tutorials/let-it-work-with-containment-and-rewind.html)
- [A numerical change, checked with PanCode](/tutorials/temperature-calibration.html)
- [Commands and modes](/docs/guide/commands-and-modes.html)
:::
