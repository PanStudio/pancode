## 1. Install PanCode

Run this in a Linux, macOS or WSL terminal. The installer includes Node.js and needs no root. For other install methods, see [Install PanCode](/docs.html).

```sh
curl -fsSL https://pancode.dev/install.sh | sh
```

## 2. Connect a model

Open a terminal in a repository you know and start PanCode:

```sh
cd /path/to/your/project
pancode
```

On first launch, choose a detected sign-in, API key or model server, or pick **Set up something else**. For an ordinary chat connection, setup sends a short test request. Choose a model that supports tool calling. Importing a [team setup file](/tutorials/set-up-a-lab-from-one-setup-file.html) saves the settings you confirm without that chat test.

After an import, check reachability with `pancode connections --probe --connection <id>`, using the connection ID from your file.

::: capture tui-configure-saved
:::

Already connected? Skip setup. To add a server by URL, use **Connect by endpoint** in `pancode configure`. The [connection guide](/docs/guide/configuration-and-connections.html) lists the options. For a connection that stops answering, run:

```sh
pancode doctor
```

## 3. Open a workspace

Setup opens the conversation in the directory where you started. Next time, run `pancode` there to open it directly. Prefer a browser? The [desktop walkthrough](/tutorials/desktop-and-terminal.html) covers the local desktop alpha.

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

Quit and run `pancode --continue` to return to this conversation. Use `pancode --resume` to pick another. Inside a session, `/model` changes models, `/config` manages connections and `/help` lists commands. For a guided tour, ask [“Show me around PanCode”](/docs/guide/show-me-around.html).

::: next
- [Let PanCode work without watching every call](/tutorials/let-it-work-with-containment-and-rewind.html)
- [A numerical change, checked with PanCode](/tutorials/temperature-calibration.html)
- [Commands and modes](/docs/guide/commands-and-modes.html)
:::
