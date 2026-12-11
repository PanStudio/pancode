## 1. Install PanCode

Run this in a Linux, macOS or WSL terminal. The installer bundles Node.js and PanTerm, PanCode's own terminal window, and needs no root. For PowerShell, npm or bun, see [Install PanCode](/docs.html).

```sh
curl -fsSL https://pancode.dev/install.sh | sh
```

## 2. Connect a model and check your routes

Open PanCode from your app menu or Start Menu to boot PanTerm straight into Panos at home, or run `pancode` in a repository you know from any terminal:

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

In PanTerm, the window opens straight into Panos at home beside the mouse-ready `HOME | THREADS | FOLDERS` side rail. Click or select a project or session from the rail to open it in a new tab, or run `/tour` for a first-run walkthrough. Starting `pancode` inside a project opens Panos there directly. Prefer a browser? The [desktop walkthrough](/tutorials/desktop-and-terminal.html) covers the local desktop alpha.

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

Quit and run `pancode --continue` to return to this conversation, or pick a goal thread in `/resume` or PanTerm's `HOME | THREADS | FOLDERS` rail. Inside a session, `/model` switches models, `/routes` shows your route table, `Alt+1` to `Alt+5` switch panels, and `/help` lists commands. For a guided tour, run `/tour` or ask [“Show me around PanCode”](/docs/guide/show-me-around.html).

::: next
- [Let PanCode work without watching every call](/tutorials/let-it-work-with-containment-and-rewind.html)
- [A numerical change, checked with PanCode](/tutorials/temperature-calibration.html)
- [Commands and modes](/docs/guide/commands-and-modes.html)
:::
