# Install PanCode

Install, update, and launch PanCode on your machine.

## Install

Choose your terminal below and install the latest release. On Windows, use WSL2 for command sandboxing. Connect a tool-calling model when you first open a project.

::: tabs Install method
### macOS, Linux and WSL

```sh
curl -fsSL https://pancode.dev/install.sh | sh
```

The installer verifies the release bundle's SHA-256 before unpacking it. It includes Node.js, needs no root and writes the launcher to `~/.local/bin/pancode`. Versions live under `~/.local/share/pancode-install` on Linux or `~/Library/Application Support/pancode/install` on macOS.

On an interactive desktop session, the installer also sets up PanTerm (PanCode's own terminal window) and the optional desktop app. At the closing start prompt, choosing `1) PanCode (default)` opens the PanCode window when a desktop session and PanTerm are present, and otherwise runs `pancode` in your terminal. The Claude Agent SDK downloads only when you choose to install it.

Pass options after `sh -s --`. For example, `--modify-path` adds the launcher directory to your shell profile, `--gui` sets up the desktop app without asking, and `--include-claude-sdk` installs the SDK now:

```sh
curl -fsSL https://pancode.dev/install.sh | sh -s -- --modify-path
```

On an x64 login node with glibc 2.17 or newer, see [Install on a cluster](/docs/guide/hpc-clusters.html).

Linux and WSL2 use bubblewrap when available. The macOS `sandbox-exec` profile has not been verified on a real Mac. Check your machine with [Sandbox and safety](/docs/guide/sandbox-and-safety.html).

### PowerShell

Native Windows runs without a command sandbox; WSL2 is the better-tested route. The native installer includes Node.js and adds the launcher to your user `PATH` without administrator rights. Release checks cover package startup on Windows.

```powershell
irm https://pancode.dev/install.ps1 | iex
```

PowerShell shows `PS C:\>` at the prompt. If `curl ... | sh` reports that `sh` is not recognized, you are in Windows rather than WSL.

### CMD

The same best-effort install, started from CMD.

```bat
powershell -NoProfile -Command "irm https://pancode.dev/install.ps1 | iex"
```

CMD shows `C:\>` without the `PS`. If you see `'irm' is not recognized as an internal or external command`, you ran the PowerShell command in CMD; use the command above.

### npm

With your own **Node.js 22.19 or newer** on `PATH`:

```sh
npm install -g @panstudio/pancode
```

### bun

```sh
bun add -g @panstudio/pancode
```

bun installs the package, but `pancode` still runs on Node.js, so it needs **Node.js 22.19 or newer** on `PATH` too.
:::

## Confirm the installation

Open a new terminal and run:

```sh
pancode --version
```

It prints the installed version. If the shell says `pancode: command not found`, the launcher directory is not on your `PATH` yet. Add the line the installer printed to `~/.bashrc` or `~/.zshrc`, or install again with `--modify-path`:

```sh
export PATH="$HOME/.local/bin:$PATH"
```

`command -v pancode` shows which file the name runs. If it is not `~/.local/bin/pancode`, an older install comes first on your `PATH`; remove it or reorder `PATH`. `pancode doctor` checks the installation and connections.

## Open a project

```sh
cd /path/to/your/project
pancode configure
pancode
```

On a new install, `pancode` opens **Guided setup** and starts a short skippable onboarding tour (replay with `/tour`); `pancode configure` runs setup again. Pick a subscription, API key or server. Ordinary chat connections are tested, team setup files save on confirmation, and discovered local servers wait for approval. You need no PanCode account; your provider sets its prices.

After importing settings, use `pancode connections --probe --connection <id>` to check that the endpoint answers. Substitute your connection's ID.

Use `/config` to add another connection during a session. The [local desktop alpha](/docs/guide/gui.html) shares these settings and can run setup too.

## Update, roll back and remove

Installer installs update themselves in the background, at most once a day. On Linux and macOS, npm, pnpm, bun, and volta installs whose prefix you own update after an interactive session quits and no other process of that install remains. Set `interface.autoUpdate: false` or `PANCODE_AUTO_UPDATE=0` to keep only the notice. `/upgrade` reviews an update from inside the terminal. From the shell, update with the tool that installed it:

| Installed with | Update | Remove the program |
| --- | --- | --- |
| Installer | `pancode upgrade`. The new version, with the Node.js it runs on, installs beside the current one and must start before the launcher switches to it. | `pancode uninstall` |
| npm | `pancode upgrade` | `npm uninstall -g @panstudio/pancode` |
| bun | `bun add -g @panstudio/pancode@latest`, then `pancode upgrade --post-install` | `bun remove -g @panstudio/pancode` |

The installer keeps the previous version. `pancode upgrade --rollback` makes it current again. An install made with an exact `--version` stays pinned to that version until you run the installer with `--version latest`.

If an upgrade is refused over a setting the installed version cannot repair, the installer prints the new version's own `doctor --fix` command to run.

Upgrading a 0.9.8 installer install with `pancode upgrade` also provisions PanTerm during post-install and keeps the desktop launcher synced across upgrades and `--rollback`. When an upgrade removes retired routing keys, `pancode upgrade` and `pancode doctor` name them and point to `pancode routes plan --apply`.

`pancode uninstall` removes your settings, credentials, sessions and caches, the launcher, the desktop app's background service, every installed version of an installer install, and the package of an npm global install. It previews what it will delete and asks first, and it stops with exit 1 while a session is open on this state directory. Add `--keep-binary` to keep the program, `--keep-config` to keep settings and credentials, or `--dry-run` to only look. Removing the program with npm or bun keeps those files. Project `.pancode/` directories are never removed.

If pancode.dev is unreachable, the latest GitHub release carries the installer, at `https://github.com/PanStudio/pancode/releases/latest/download/install.sh`. Run it with `--version <x.y.z>`, because the file that says which version is latest lives on pancode.dev.

## Give PanCode a useful first task

Start with a read-only question:

> Explain how this repository builds and runs its tests. Do not change files.

Then ask for one change with a finish line, such as the test that must pass:

> The test in tests/test_solver.py fails. Make the smallest fix, run the tests, show me the diff, and tell me anything you could not verify.

`/views` shows the evidence for the change, `/usage` what it cost, and `/rewind` restores your files from the snapshot taken before it. The same task runs from a script, which prints the answer and exits with a status your CI can read:

```sh
pancode run --read-only "Summarize this repository and how to run its tests."
```

Follow the [desktop and terminal walkthrough](/tutorials/desktop-and-terminal.html), or try [a numerical change with seven tests](/tutorials/temperature-calibration.html).

## Keep going

- [Connect a model](/docs/guide/configuration-and-connections.html): setup, model selection, and saved settings.
- [Commands and shortcuts](/docs/guide/commands-and-modes.html): the controls you'll use most.
- [Tools and permissions](/docs/guide/tool-usage.html): understand changes and review checks.
- [Check your installation](/docs/guide/doctor.html): diagnose a connection or setup problem.

## When you need more detail

These web guides cover the essentials. Detailed documentation ships with PanCode; ask it to look up the bundled guide for the feature you're using. Each page also links to its full source guide.
