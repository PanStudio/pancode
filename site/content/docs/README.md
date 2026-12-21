# Install PanCode

Install, update, and launch PanCode on your machine.

## Install

Choose your platform below and install the latest release. On Windows, the installer recommends Linux (WSL 2) for the OS sandbox and native workers, and also offers Plain Windows. Connect a tool-calling model when you first open a project.

::: tabs Install method
### Linux and macOS

```sh
curl -fsSL https://pancode.dev/install.sh | sh
```

The installer verifies the release bundle's SHA-256 before unpacking it. It includes Node.js, needs no root and writes the launcher to `~/.local/bin/pancode`. Versions live under `~/.local/share/pancode-install` on Linux or `~/Library/Application Support/pancode/install` on macOS.

On an interactive desktop session, the installer sets up the PanCode window (packaged for native Linux x64 glibc 2.28+, macOS arm64 and macOS x64) and attempts to set up the background service. On Linux, the background service requires a running systemd user session.

Choosing `1) PanCode (default)` opens the PanCode window when available, and falls back to running `pancode` in your terminal otherwise. The Claude Agent SDK downloads only when you choose to install it.

Pass options after `sh -s --`. For example, `--modify-path` adds the launcher directory to your shell profile, `--gui` attempts launcher and background-service setup without asking, and `--include-claude-sdk` installs the SDK now:

```sh
curl -fsSL https://pancode.dev/install.sh | sh -s -- --modify-path
```

On an x64 login node with glibc 2.17 or newer, see [Install on a cluster](/docs/guide/hpc-clusters.html).

Linux uses bubblewrap (`bwrap`) when installed and usable. The macOS `sandbox-exec` profile has not been verified on a real Mac. Check your machine with [Sandbox and safety](/docs/guide/sandbox-and-safety.html).

### Windows

On interactive fresh installs, `install.ps1` offers two paths. Native Windows and WSL 2 keep separate homes, credentials, workspace trust and session history.

Run the PowerShell installer to choose `1) Linux (WSL 2, recommended)` for the OS sandbox and native workers when bubblewrap is available, or `2) Plain Windows` (no OS sandbox; native workers stay off by default).

```powershell
irm https://pancode.dev/install.ps1 | iex
```

Pass `-PlainWindows` to skip the WSL 2 offer and install directly on Windows:

```powershell
& ([scriptblock]::Create((irm https://pancode.dev/install.ps1))) -PlainWindows
```

From CMD (`C:\>` without `PS`), run the installer with:

```bat
powershell -NoProfile -Command "irm https://pancode.dev/install.ps1 | iex"
```

**Plain Windows** installs under `%LOCALAPPDATA%\pancode\install` with the `%USERPROFILE%\.local\bin\pancode.exe` launcher and needs no administrator rights. It bundles Node.js and places the PanCode window beside PanCode on Windows x64 (Windows ARM64 runs in your own terminal). Shell commands rely on approval rules.

**WSL 2 (Linux distribution shell):** you can also run the Linux installer directly inside an existing WSL 2 distribution. PanCode uses your distribution's Linux tools, sandboxes commands when bubblewrap (`bwrap`) is installed and usable, and opens the PanCode window on Windows for WSL x64.

```sh
curl -fsSL https://pancode.dev/install.sh | sh
```

WSL ARM64 runs in your own terminal. PowerShell shows `PS C:\>` at the prompt; if `curl ... | sh` does not recognize `sh`, you are in Windows rather than WSL.

### npm

With your own **Node.js 24.7.0 to <26, or 26.15.1+** (Node 26.0.0 to 26.15.0 is refused) on `PATH`:

```sh
npm install -g @panstudio/pancode
```

### bun

```sh
bun add -g @panstudio/pancode
```

bun installs the package, but `pancode` still runs on Node.js, so it needs **Node.js 24.7.0 to <26, or 26.15.1+** (Node 26.0.0 to 26.15.0 is refused) on `PATH` too.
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

On a new install, `pancode` opens **Guided setup** and starts a skippable four-step onboarding tour (`Meet Panos`, `Models and routes`, `Approvals`, `Where to go next`). Replay it any time with `/tour`; `pancode configure` runs setup again.

Pick a subscription, API key or server. Ordinary chat connections are tested, team setup files save on confirmation, and discovered local servers wait for approval. You need no PanCode account; your provider sets its prices.

After importing settings, use `pancode connections --probe --connection <id>` to check that the endpoint answers. Substitute your connection's ID.

Use `/config` to add another connection during a session. The [local desktop alpha](/docs/guide/gui.html) shares these settings and can run setup too.

## Update, roll back and remove

Installer installs update themselves in the background, at most once a day. On Linux and macOS, npm, pnpm, bun, and volta installs whose prefix you own update after an interactive session quits and no other process of that install remains.

Set `interface.autoUpdate: false` or `PANCODE_AUTO_UPDATE=0` to keep only the notice. `/upgrade` reviews an update from inside the terminal. From the shell, update with the tool that installed it:

| Installed with | Update | Remove the program |
| --- | --- | --- |
| Installer | `pancode upgrade`. The new version, with the Node.js it runs on, installs beside the current one and must start before the launcher switches to it. | `pancode uninstall` |
| npm | `pancode upgrade` | `npm uninstall -g @panstudio/pancode` |
| bun | `bun add -g @panstudio/pancode@latest`, then `pancode upgrade --post-install` | `bun remove -g @panstudio/pancode` |

The installer keeps the previous version. `pancode upgrade --rollback` makes it current again. An install made with an exact `--version` stays pinned to that version until you run the installer with `--version latest`.

If an upgrade is refused over a setting the installed version cannot repair, the installer prints the new version's own `doctor --fix` command to run.

`pancode uninstall` removes your settings, credentials, sessions and caches, the launcher, the desktop app's background service, every installed version of an installer install, and the package of an npm global install. It previews what it will delete, asks first, and stops with exit 1 while a session is open on this state directory.

Add `--keep-binary` to keep the program, `--keep-config` to keep settings and credentials, or `--dry-run` to only look. Removing the program with npm or bun keeps those files. Project `.pancode/` directories are never removed.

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
