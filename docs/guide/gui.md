# PanCode on the desktop

PanCode on the desktop (alpha) is a local workspace in your browser. `pancode gui` serves it from your machine. In it you start and follow tasks, answer approvals, review changes and artifacts, and manage settings, connections and fleet machines. It drives the same PanCode runtime as the terminal: PanCode in the terminal, headless runs (`pancode run`) and the desktop app share one configuration, one credential store and one session ledger, and the desktop app lists every project the terminal has worked in.

The desktop app is an Agent Client Protocol (ACP) client served by a small local HTTP server. `pancode --help` and `pancode --help --all` list `pancode gui` as the alpha graphical application. PanCode in the terminal stays the primary interface. Source lives in `apps/pancode-gui/`; the CLI entry is `src/cli/gui.ts`.

## What the application is

- **A client of `pancode acp`.** For every open task that is not parked the server starts one child, `pancode acp --cwd <workspace> --permission-timeout 605000`, and speaks ACP over its stdio. All model calls, tools, safety decisions and session writes happen in that child under the same rules as a terminal session. See [ACP](../architecture/acp.md) for the protocol and [Safety Model](../architecture/safety-model.md) for the admission rules the child enforces.
- **A local server.** A Hono server bound to `127.0.0.1` serves the built client, a JSON API described by an OpenAPI document at `/api/openapi.json`, and one Server-Sent Events stream at `/api/events`. There is no WebSocket. The hub keeps the last 4096 events or 8 MiB, and a reconnecting client resumes from its `Last-Event-ID`. When that cursor belongs to an earlier server run or has been evicted, the stream sends a `resync` event and the client refetches. A stream whose unsent backlog passes 8.5 MiB is closed.
- **Unlimited tasks, bounded work.** The number of open tasks has no limit. A task that nothing has touched for 5 minutes is parked and its child stops. A parked task stays readable and gets a child again only when the person chooses `Resume task`. At most 4 turns run at once across all projects by default, and a further turn waits for a slot. The `interface.guiTurnCapacity` setting sets the limit from 1 to 16. See [Tasks, parking and turn slots](#tasks-parking-and-turn-slots).
- **Built and shipped with the package.** The server bundle is `dist/gui/server.js`, with two worker bundles beside it and the client under `dist/gui/client`. A checkout that has not run `pnpm run build` answers `pancode gui` with exit code 2 and a message that says the graphical application has not been built there and names `pnpm run build`.

## Starting the application

### Start the GUI

Start the GUI with `pancode gui --open` to open the desktop app. Under WSL, from the Chrome or Edge installed app, and on a Linux desktop with a window tool when `gui` reuses the background app, an existing app window is focused. On native Windows PowerShell and local WSL2, `gui` opens the installed PanCode desktop app (the installed PWA, or a standalone Chrome or Edge app window), and on macOS a Chrome, Edge or Chromium app window (`--app=<url>`), rather than a browser tab; with none of those browsers installed it opens the default browser. Elsewhere a launch opens a browser tab; see [Launches that focus the window](#launches-that-focus-the-window). Over SSH PanCode never opens a browser, even with `--open`, and prints the URL instead. For a persistent login service, use `pancode gui background install`.

```text
pancode gui [--path </app/path>] [--open | --no-open] [--foreground | --reuse-background]
            [--port <0-65535>] [--listen <ip>] [--idle-exit <duration>] [--log-file <file>] [--token-stdin]
pancode gui background install [--handover] [--port <1-65535>] [--listen <ip>]
pancode gui background status|start|open|restart [--if-idle]|stop|uninstall
pancode gui launcher install|status|uninstall
```

`pancode gui --help` prints this synopsis and exits 0. The help text also says that, under WSL, the Start Menu shortcut brings the open app window to the front and opens an app window only when none is open, that `pancode gui` focuses the open window the same way, and that `--path` then shows that page in it. An error prints one line on stderr and exits 1. A checkout without the built bundle exits 2.

### Choosing a server

A bare `pancode gui` first looks for this home's running foreground `--listen` app. If it finds one, it prints fresh links without restarting it. Otherwise it uses:

- **The background app**, when this installation has one installed (Linux, macOS or Windows). `gui` starts the service if it is stopped, waits for it to answer (up to 15 seconds), prints the launch link, opens the app when a browser opens (under WSL an app window that is already open is focused and, when `--path` names a page, shown that page, see [One app window](#one-app-window)) and returns the terminal. If the running app reports a different PanCode version and is idle, `gui` restarts it first. If the app is busy, `gui` prints a line naming both versions and the command that restarts it.
- **A private server** for this terminal. It listens on `127.0.0.1` on a free port, prints its launch link on stdout and runs until Ctrl+C. SIGINT, SIGTERM and SIGHUP (the terminal closing) close the server, stop every owned ACP child and exit.

`gui` falls back to a private server with a printed reason when the background app's files cannot be verified, when the background app belongs to another PanCode installation, or when the service manager will not start it. It changes nothing in those cases.

### Flags

| Flag | Meaning |
| --- | --- |
| `--path </app/path>` | Opens a particular page of the desktop app. The value must be an absolute app path without `?`, `#`, backslashes, control characters, `.` or `..` segments. Default `/`. Under WSL, when `gui` reuses the background app and its window is already open, the window is brought forward and shown the page, see [One app window](#one-app-window). |
| `--open` / `--no-open` | `--open` opens the app on a local desktop. `--no-open` never does and wins when both are given. With neither, the app opens by itself only from a local interactive terminal on a desktop: macOS, native Windows, Linux with `DISPLAY` or `WAYLAND_DISPLAY`, or WSL. Over SSH (`SSH_CONNECTION`, `SSH_CLIENT` or `SSH_TTY` set) nothing opens, even with `--open`, and the URL is printed. A script that launches the GUI passes `--no-open`. |
| `--foreground` | Always start a private server, even when a background app is installed. |
| `--reuse-background` | Fail instead of starting a private server when an installed background app cannot be verified, belongs to another installation or will not start. With no background app installed it fails too (exit 1) and names `pancode gui background install`. Cannot be combined with `--foreground`, `--port`, `--listen`, `--token-stdin`, `--idle-exit` or `--log-file`. |
| `--port <0-65535>` | Listen on this port. `0`, the default, picks a free port. A private server never falls back to another port. Implies `--foreground`. |
| `--listen <ip>` | Also listen on this address of this machine, on the same port, so a browser on another machine can open the app. The value is one IP address other than loopback, such as the machine's tailnet address, never a host name, `0.0.0.0` or `::`. See [From another machine](#from-another-machine). Implies `--foreground`. |
| `--idle-exit <duration>` | Stop the private server after it has been idle this long, such as `30m`; a bare number is milliseconds, at most 2147483647. Idle means no open HTTP response (the event stream included), no running operation, CLI child or setup, no pending worker call and no busy session. Implies `--foreground`. |
| `--token-stdin` | Read the launch token from the first line of stdin, and stop the server when stdin ends; a signal that stops the server also ends it while stdin stays open. A parent that starts the server over SSH uses it, so the token never appears in a process list. The launch line then names only the address, because the parent already holds the token. Implies `--foreground`. |
| `--log-file <file>` | Append lifecycle lines (listening, stopped) to a private file. The file must be a regular, single-link file owned by the current user and is chmod 0600. Request bodies and launch URLs are never written. Implies `--foreground`. |

Two further flags exist for PanCode's own use. `--persistent <server.json>` is how the background service starts the server from its credential file; it conflicts with `--port`, `--listen`, `--token-stdin`, `--idle-exit`, `--fixture` and `--open`. `--fixture` starts fabricated tool fixtures in an isolated scratch home and works in source mode only.

Launch output is one link on stdout, and a second line with a link for other machines when the server also listens on a `--listen` address. A private server prints `[pancode:gui] http://127.0.0.1:<port><path>#ticket=<ticket>`, a single-use launch ticket rather than the launch token. A `gui` that reuses the background app prints a link with a launch ticket, `#ticket=<ticket>`, which opens one client once within 60 seconds. The browser a launch opens always gets a fresh ticket link, so the launch token never reaches the opener's command line or the page. The ticket itself does: while the opener runs, and for the life of a browser that the link starts cold, other local users can read the single-use, 60 second ticket from that process's argv. Whoever spends it first opens a client. Guidance lines go to stderr and only when stderr is a terminal, so a pipe or script receives the link alone.

## Background app

`gui background` keeps one server at a stable address from login so the browser can install the desktop app as a standalone window and stay signed in. It is a per-user service: a systemd user unit on Linux (WSL counts when the distribution runs systemd), a launchd LaunchAgent in `~/Library/LaunchAgents` on macOS, and a Task Scheduler logon task under `\PanCode\` on native Windows, started through `conhost.exe --headless` so no console window opens. Any other platform prints an `unavailable` report; `status`, `stop` and `uninstall` exit 0 there and the other subcommands exit 2.

| Subcommand | Behavior |
| --- | --- |
| `install [--handover] [--port N] [--listen IP] [--prefix DIR]` | Checks platform desktop launchers for conflicts up front, writes the service files, enables and starts the unit, waits for readiness, then installs the platform launcher (`.desktop` entry on Linux, `~/Applications/PanCode.app` on macOS, Start Menu `PanCode.lnk` on native Windows, plus WSL Windows shortcuts under WSL). `--port` pins a port (1 to 65535), and `--listen` names the address other machines reach the app at (see [From another machine](#from-another-machine)). A reinstall keeps the port and the listen address the app already has; changing either takes an uninstall first. The reported `origin` carries the port the app listens on, which is 7373 while another program holds 4343. Run `pancode gui background open` afterwards to open the app. |
| `status` | Prints JSON: `status` (`absent` or `installed`), `directory`, `unit`, `port`, `configuredPort`, `origin`, `configuredListen` (the requested network IP, or `null`), `network` (the confirmed network origin, or `null` when not ready), `active`, `enabled`, `pid`, `ready`, `running` (the version the app reports), `idle`, `desktop` (`installed`, `absent` or `conflict`) and `windows` (`unsupported`, `absent`, `installed` or `modified`). |
| `start` | Starts the unit and prints the ready origin. |
| `open` | Starts the unit and opens the app, or focuses its window under WSL. If no opener works it prints the link. |
| `restart [--if-idle]` | Restarts the unit so it loads a newly installed version. When this installation's Node or entry paths differ from the recorded ones, it first rewrites the config, the unit and the platform launcher to the current paths, so the app is pinned to the version that ran the command. On Windows `restart` waits for the scheduled task to finish stopping before starting it again; on macOS `launchctl bootout` waits until the job leaves the launchd domain before bootstrapping again. With `--if-idle`, restarts only when the app reports idle (no running operation, CLI child, setup or busy session, and no open session) and otherwise leaves it alone and says why: busy, stopped or not reporting idleness. A parked task holds no child, so it does not count as an open session. |
| `stop` | Stops the unit until the next login or the next `pancode gui`. |
| `uninstall` | Disables and stops the unit, removes the platform launcher (Linux `.desktop` entry, macOS `PanCode.app`, native Windows or WSL shortcuts) it owns, deletes the service files and removes the directory when it is empty. |

`--directory <absolute path>` overrides the service directory for any subcommand. `--handover`, `--port`, `--listen` and `--prefix` belong to `install` only, and `--if-idle` to `restart` only.

### Port selection

The background app listens on its configured port, `127.0.0.1:4343` by default, and on `127.0.0.1:7373` when another program holds that port. Every launcher and readiness check probes the same two ports in the same order, and only a listener that proves it holds the background app's launch token counts. `status` reports the live port as `port` and the configured one as `configuredPort`. An app configured for 7373 has no fallback. A private server never falls back: it listens on the port it was given, or on any free port for `--port 0`.

### Files `gui background install` writes

All service files live in `<state>/gui/background/` unless `--directory` says otherwise. `<state>` is PanCode's state root: `$XDG_STATE_HOME/pancode`, or `~/.local/state/pancode` when that variable is unset, on Linux. The directory must be canonical, owned by the user and mode 0700. Every sandbox PanCode builds hides `<state>/gui` as a whole directory, and the typed file tools refuse paths under it, so a contained command cannot read `server.json`.

| File | Content |
| --- | --- |
| `server.json` | Mode 0600. Port, a 43-character random launch token that every start of the app replaces, PanCode's four directory roots, the package root, the `PATH` at install time, the Node and entry paths, and the desktop prefix. |
| `pancode-gui-<12 hex>.service` | The systemd user unit on Linux; `dev.pancode.gui.<12 hex>.plist` on macOS (carrying `AssociatedBundleIdentifiers` for `dev.pancode.PanCode`), copied into `~/Library/LaunchAgents` on enable; `pancode-gui-<12 hex>.task.json`, the logon task's command, on Windows. The hex is the first 12 characters of the SHA-256 of the directory path. |
| `owner.json` | Ownership record holding hashes of the config and unit. Every later command verifies it and refuses to touch files that do not match. |
| `macos-app.json` | Present on macOS. Private ownership manifest (`mode 0600`) recording `appPath`, `entry`, and SHA-256 hashes of `Contents/Info.plist`, `Contents/Resources/PanCode.icns` and `Contents/MacOS/PanCode`. |
| `windows.json` | Present on native Windows (`mode: "win32"`) and under WSL (`mode: "wsl"`). Records the Windows shortcut and icon paths and their SHA-256 hashes. |

The unit runs `<node> [--import <tsx loader>] <entry> --persistent <server.json>` with `Restart=on-failure`, `RestartSec=1`, `KillMode=control-group`, `TimeoutStopSec=15`, `UMask=0077` and `WantedBy=default.target`. It is activated with `systemctl --user enable --now -- <unit file>`. The service environment comes from `server.json`: the install-time `PATH`, `PANCODE_PACKAGE_ROOT`, and `PANCODE_CONFIG_DIR`, `PANCODE_DATA_DIR`, `PANCODE_STATE_DIR` and `PANCODE_CACHE_DIR` pinned to the roots at install time. Sessions started from the background app therefore use PanCode's saved credentials. A provider key that exists only in a terminal environment is not visible to them, so `install` ends with a reminder to run `pancode auth login <connection>`.

Reinstalling from the same installation (another version of the same native install counts) with moved Node or entry paths rewrites the config and unit and reloads systemd. Reinstalling with a different port or desktop prefix fails until `uninstall` has run. Reinstalling from another installation fails with `Background setup belongs to another installation. Run: pancode gui background install --handover`. `install --handover` transfers the service to this installation while keeping its port and desktop location: it requires the same four PanCode data roots, refuses while the running app has active work or cannot report that it is idle, then rewrites the config, unit and desktop entry to this installation's paths and restarts the unit, which draws a new launch token. `pancode doctor --fix` performs the same handover for a verified idle service.

### Ownership across native upgrades

Every upgrade of a native install lands in a new `<install root>/versions/<version>/lib/node_modules/pancode` prefix, and the background app records the prefix that installed it. Two prefixes count as one installation when they are the same real path, or when both sit under one installer root whose `install.json` has `kind` `pancode-installer`, `schema` 1 or 2, and a `current` prefix inside that root's `versions/` directory. A bare `gui`, `gui --reuse-background`, `gui background install` and `restart`, `reset` and `uninstall` therefore accept an app or desktop entry that the previous version installed. A package outside such a root, or under a different root, is refused as another installation, and the command changes nothing.

### Desktop entry and macOS app bundle

After the service is ready on Linux, `install` writes `$XDG_DATA_HOME/applications/dev.pancode.PanCode.desktop` (`~/.local/share/applications/` when `XDG_DATA_HOME` is unset or relative) and an ownership record `dev.pancode.PanCode.desktop.owner.json` beside it with mode 0600. When PanCode's terminal command resolves (the installer's launcher, or a built checkout's CLI), the entry's `Exec` runs `launch.sh` under PanCode's PanTerm configuration directory: it finds PanTerm under `<data>/tools/panterm/<version>/` at launch time and opens PanCode in it, or in your default terminal when PanTerm is missing, and the entry's right-click actions are `New PanCode window`, `Open a folder…` and your recent project folders. Otherwise `Exec` runs `<node> [--import <loader>] <entry> background open --directory <dir>`. `--prefix` replaces the data directory. An existing entry that is not PanCode's is never replaced.

On macOS, `install` creates `~/Applications/PanCode.app` (or `<prefix>/PanCode.app` with `--prefix`) with `Contents/Info.plist` (`CFBundleIdentifier` `dev.pancode.PanCode`), `Contents/Resources/PanCode.icns` packed from the shipped PNG brand assets, and `Contents/MacOS/PanCode`, ignoring macOS `-psn_*` Finder arguments. When PanCode's terminal command resolves, it opens PanCode in the newest PanTerm under `<data>/tools/panterm/<version>/bundle.noindex/`, or in Terminal.app when PanTerm is missing. Otherwise it invokes the stable installer launcher (`pancode gui background open --directory <dir>`) when available, or the direct Node entry. The LaunchAgent plist includes `AssociatedBundleIdentifiers` naming `dev.pancode.PanCode`. Ownership is tracked by SHA-256 hashes in `<state>/gui/background/macos-app.json`, and an existing or modified `PanCode.app` that cannot be verified is left alone.

### Windows and WSL shortcuts

On native Windows, `install` creates `PanCode.lnk` in the user's Start Menu Programs folder (`%APPDATA%\Microsoft\Windows\Start Menu\Programs`, or `--prefix`), which runs a PowerShell launcher script that finds PanTerm at launch time and opens PanCode in it, or in `conhost.exe` when PanTerm is missing, with `New PanCode window`, `Open a folder…` and up to five recent project folders in its Jump List, alongside a content-hashed `pancode-<hash>.ico` under `%LOCALAPPDATA%\pancode\gui\<hash>\`. Task Scheduler already starts the background service at sign-in.

Under WSL with Windows interop, `install` also creates `PanCode.lnk` in the Windows Start Menu Programs folder and `PanCode (background).lnk` in the Windows Startup folder, plus a `pancode-<hash>.ico` under `%LOCALAPPDATA%\pancode\gui\`, named after the first eight hex digits of its content hash so Windows shows a new icon after an update instead of a cached one; a reinstall points the shortcuts at the new file and deletes the old one. When Windows PanTerm is installed, the Start Menu shortcut opens PanTerm running PanCode in the WSL distribution, and the Startup shortcut also starts that PanTerm hidden in the notification area, so the first Start Menu click shows a session that is already running. Without PanTerm, the Start Menu shortcut wakes WSL, runs `background open`, starts the service and opens the app, or focuses its window when one is open (see [One app window](#one-app-window)). The Startup shortcut always runs `background start`, which wakes WSL and starts the service. The shortcut records PanTerm's path, so after PanTerm is installed, moved or removed, an upgrade or `pancode doctor --fix` retargets it. A shortcut that already exists and is not PanCode's is left alone. Under WSL a failure here is reported in the install output and does not fail the install.

## From another machine

The machine you open is where your next action happens. Open a server from a phone, and its folder picker, projects and sessions belong to the server, not the phone. Switch back to your laptop and its conversations are where you left them. Nothing moves between machines.

To keep a laptop conversation and run just one job on the server, [send a worker](fleet-dispatch.md#host-setup) instead. Only the worker needs the laptop project on the server.

**With PanCode on both machines, use the machine switcher.** On the laptop, register the server with `pancode fleet hosts add <id> --host <SSH alias or address>` or `Add host` on the Hosts page. Choose it in the [switcher](#switching-machines). SSH carries the connection; the server need not expose a network listener. The browser stays at the address it first opened, even when that was a network link rather than loopback.

**With only a browser on the other machine, let the server listen on the network.** `--listen <ip>` adds one address of the server next to loopback:

```text
server$ tailscale ip -4
100.101.102.103
server$ pancode gui --listen 100.101.102.103 --port 4343
[pancode:gui] http://127.0.0.1:4343/#ticket=<ticket>
[pancode:gui] From another machine: http://100.101.102.103:4343/#ticket=<ticket>
```

Open the second link in a browser on any machine that reaches that address. Like every launch link it works once, but within 10 minutes rather than 60 seconds, so it can be carried to the other machine by hand. The first link still works on the server itself. For another browser or an expired link, leave that server running. In another terminal on the server, run `pancode gui --no-open` with the same installation and PanCode home. Open the fresh network link in a new tab.

For a server that keeps running after the terminal closes, install the background app with the address: `pancode gui background install --listen 100.101.102.103`. After that, `pancode gui` on the server, for example `ssh server pancode gui`, prints a fresh loopback link and, when the network listener is ready, a separate network link for another browser. On a Linux server nobody logs in to at a desktop, `loginctl enable-linger` lets the user service start at boot.

- **The address is an IP address of the server, never a name.** A server's own name commonly resolves to loopback on the server itself, and PanCode does not guess an interface. When the address is not one of the machine's, a private server stops with an error that lists the machine's addresses. The background app keeps serving loopback and retries the address every 5 seconds. In `pancode gui background status`, `configuredListen` is the requested IP. `network` is null until the running app confirms the network listener is ready; loopback readiness alone does not confirm it.
- **The server answers to three hosts and no others:** `127.0.0.1`, the `--listen` address and the machine's own host name, each with the port. `http://<host name>:<port>` therefore works in a browser that resolves the server's name, as MagicDNS does on a tailnet. Any other `Host`, a longer DNS name for the same machine included, is refused with 421. Loopback keeps listening, so launchers, the background app's tools and the machine switcher work as before.
- **Staying signed in.** A browser signs in once with a launch link and stays signed in while it returns within 7 days and the server keeps running. A laptop that slept or a phone that was locked comes back without a new link. `Forget this browser` signs it out, and a server restart signs every browser out.
- **Plain HTTP.** The network address serves HTTP, not HTTPS, so the network itself must keep the traffic private. A tailnet encrypts it between machines. On a LAN or cluster network that other people share, anyone who can read the traffic can take over the session, so use the machine switcher or an SSH tunnel there instead. PanCode does not put the app on the internet, and a tunnel or proxy in front of it is outside what PanCode supports.
- **What a browser on plain HTTP lacks.** It cannot install the app as a standalone window or keep the offline recovery page, because browsers allow those only on HTTPS or loopback. `Browse this computer` answers that the folder dialog would open on the server's screen, so the path is typed instead. Everything else works the same.

A browser that holds a launch link is the operator of that PanCode: it can do everything the app can do on the server, as the user who started it. There are no reduced or read-only remote clients.

### Walkthrough: open two machines from one browser

Use two machines you control on the same private tailnet. Call the first one the *laptop* and the second one the *server*. Install the same PanCode build on both. Use a clean disposable Git project on a branch and test accounts: a browser admitted to either app has the full authority of the account running it. The browser device needs network access, not PanCode. In the commands below, replace `LAPTOP_IP` and `SERVER_IP` with each machine's own tailnet IPv4 address, shown in its Tailscale app or by `tailscale ip -4`.

1. **Check a project's worker host.** From the disposable project on the laptop, run the following, replacing `lab` with the server's working SSH alias. The first command previews setup; run the second only if the proposed install or checkout is intended. This requires working noninteractive SSH. See [Host setup](fleet-dispatch.md#host-setup) if the project is missing or the check fails.

   ```sh
   pancode fleet hosts setup lab --host lab
   pancode fleet hosts setup lab --yes
   pancode gui --no-open --listen LAPTOP_IP
   ```

   Leave the GUI running. On the browser device, open the laptop's **From another machine** link. Open the disposable project by its path **on the laptop**, then go to **Hosts**, select that project under **Project context**, and select `lab`. The machine switcher should name the laptop. Under **Workers for this project**, look for **Ready for this project** or a specific reason it is not ready. This is the last worker check. **Open its PanCode** is a separate connection; it need not say **Connected** yet.

2. **Open the server directly, twice.** On the server, using the installation and account SSH will reach, run `pancode gui --no-open --listen SERVER_IP`. Leave it running. Open its **From another machine** link in a second tab. The switcher should now name the server. Open the disposable project there. In a second terminal **on the server**, with the same PanCode home, run `pancode gui --no-open` (no `--listen`). Open the fresh network link in a third tab. Both server tabs should show the same machine and list the project you opened. Each link works once within 60 seconds; get a fresh one rather than restarting the app.

3. **Reach that same server through the laptop.** In the original laptop tab, choose `lab` in the machine switcher. The address should keep the laptop's host and port but gain `/m/lab/`. The switcher should name the server, and its projects should agree with the direct server tab. Visit **Hosts** there: it lists the server's registered hosts, not the laptop's. Switch back to the laptop and check that its own project is still there. Switching the view does not move a project or dispatch a worker.

A browser assistant can do the visual checks in an already-open test tab. Give it only the test tabs and ask it to read the host labels, switch to `lab`, compare the project lists, and switch back. Have it stop on an unexpected prompt. It needs neither a launch link pasted into chat nor permission to send a message, approve a tool or change settings.

To finish, stop each foreground GUI with `Ctrl+C` in its original terminal. If a step differs, use [Report a problem](#report-a-problem) and review the draft before sending it. Include the step, PanCode build (`pancode version --build`), browser and OS, whether you opened a direct or switched view, and the expected and actual label or error. Use machine aliases and just the path (for example `/m/lab/`); omit full launch URLs, tickets, credentials and private project names.

## Standalone desktop launcher

`pancode gui launcher install|status|uninstall [--prefix DIR]` manages the platform launcher without a background service on Linux and macOS. On Linux `--prefix` defaults to `$XDG_DATA_HOME` (`~/.local/share`) and writes `dev.pancode.PanCode.desktop`; on macOS `--prefix` defaults to `~/Applications` and writes `PanCode.app` with its manifest under `<state>/gui/background/macos-app.json`. The launcher opens a private server (`--open --idle-exit 60000`, or `pancode gui --open` through the stable installer launcher on macOS). Output is JSON. `status` reports `absent`, `installed`, `unavailable` (launch paths no longer exist) or `conflict` (the entry or bundle is not PanCode's), and `conflict` or `unavailable` exits 1.

## One app window

The desktop app is built around one window. A launch that finds that window brings it forward, and a second window opens only when the person asks for one inside the desktop app.

### Launches that focus the window

The launchers that go through the app opener are the WSL Start Menu shortcut, the Linux desktop entry of the background app, `gui background open`, and a bare `gui` or `gui --open` that reuses the background app. A private server started by `gui --foreground` or `--port` opens its link through the system opener and does not focus anything.

- **Under WSL.** With the Windows shortcuts that `gui background install` created, the launcher runs the app script installed beside them in Windows PowerShell, with a 30 second limit. The script finds the app's windows by the browser profile PanCode manages for it, not by title, and uses Chrome or Edge only (`PanCode needs Chrome or Edge to open its desktop window.` otherwise). It brings the first connected window forward only when the app reports that a window holds an open event stream and the window was opened on the same address in the same mode, as the installed app or as an `--app` window. A window titled `PanCode (not connected)` never counts. Otherwise it closes the managed profile's windows and opens a fresh one, as the installed app when the browser has it installed and with `--app=<url>` otherwise. Without those shortcuts the launcher opens a standalone window with `--app=<url>` in Chrome or Edge, or uses the system opener when neither is installed. A file whose bytes no longer match `windows.json` is left alone, and the launch fails with `Windows launcher files were changed; run pancode doctor --fix.`
- **Chrome or Edge installed app.** The web manifest of the background app declares `launch_handler` with `client_mode` `focus-existing`, so launching the installed app again focuses its existing window. The window then navigates to the launched page only when that page is not `/` and differs from the page it shows, so a bare launch leaves a window on the task it was showing.
- **Native Linux.** A bare `gui` or `gui --open` that reuses the background app first tries to bring an open app window forward, with `swaymsg` under sway (`SWAYSOCK` set) and then `wmctrl` or `xdotool` under X11 (`DISPLAY` set). A window matches when its title is one the app composes, alone or followed by the browser's name, so a browser window matches only while the app is its front tab. When no tool is installed, no window matches or the tool fails, the launch opens a tab with `xdg-open`. Other Wayland compositors offer no such tool and get a tab. So does every other launcher, including `gui background open`, the desktop entry and a launch with no background app, which starts its own server.
- **macOS.** Launches check `/Applications` and `~/Applications` for Google Chrome, Microsoft Edge and Chromium in that order and open a chromeless app window with `--app=<url>`. When none is installed, PanCode falls back to `open` and a default browser tab. Focusing an existing window needs the Chrome or Edge installed app.

A window that lost its credential, such as one left on screen after the background app restarted, is titled `PanCode (not connected)`. None of these launchers raises it, so a launch brings a connected window forward or opens the fresh link instead. A `gui` that reuses the background app also asks the app first, with `POST /api/launch` and no path, whether any window holds an open event stream, and opens the fresh link without focusing anything when none does. Close the old window.

### A launch that names a page

Under WSL, and on native Linux when a window tool brought the window forward, when `gui` reuses the background app and finds its window open, `--path <page>` shows the page in that window. The launcher focuses the window first. When the page is not `/`, it then sends `POST /api/launch` with the path. The server accepts only a path that the client router owns, publishes an `app.launch` event on the event stream when a window holds an open stream, and answers 200 with `shown` saying whether one did. Every open window hears the event, and a window navigates only when it has focus on arrival or gains it within 1.5 seconds, the event is less than 10 seconds old and the page differs from the one it shows. The age check keeps an event replayed after a reconnect from moving a window.

A bare `gui`, `gui --path /` and the Start Menu shortcut name no page and leave the window on the task it shows. A launch that found no window opens one on the page through its URL. With `--no-open` nothing is focused and nothing is shown.

When the app does not answer 200, `gui` still leaves the window in front and prints `[pancode:gui] The open window was brought forward but could not be shown that page. Open the printed URL in it.` on stderr. A bare `gui` restarts an app of another version that reports itself idle before it opens anything, so this case arises when that app is busy or does not report idleness, after the line that names both versions. It also arises with `--reuse-background`, which neither compares versions nor restarts.

### A second window

`Open in new window` in a task's rail menu and in the top bar's Task actions menu, `Ctrl/Cmd+Shift+N`, and the palette command `Open session in a new window` open a pop-up window of the current size on that task. A saved task is loaded first, so the new window finds it open. The new window opens a client with the credential this browser remembers and gets a credential of its own, so it is a separate client (see [Clients and session control](#clients-and-session-control)). In a browser tab the browser keeps `Ctrl/Cmd+Shift+N` for itself, so use the menu there. Each window opens its own event stream.

### Clients and session control

Every window, tab, script and proxying app is a separate client with its own id and label, and every authenticated API response carries the id of the client that sent the request in `X-Pancode-Client`. A browser window labels itself `Browser window`. A second client with the same label becomes `Browser window 2`, then `Browser window 3`, so a refusal identifies one window. A sleeping window keeps its name for as long as its client record is retained, even while it is not shown as present. A reload keeps the window's id and label.

Each open task has one controlling client. Creating, loading or forking a task gives the requesting client control when nobody present holds it. Every other client views the task: it reads the transcript, follows the live event stream, reports that it shows the task and reads artifacts, but a write to the task (a turn, steering, cancelling, answering an approval, changing autonomy, mode or model, closing, deleting or forking) is refused with 409. The Problem body names the holder in `control.controller` and its detail reads `<label> controls this session. Take control to act on it here; <label> will be told.` A viewing window's message box does not send these writes (see below); a script or other client that sends one gets this refusal.

A viewing window shows a banner above the transcript, `<label> controls this task. You can follow it here. Take control from the message box to send messages, answer approvals or change it from this window.`, and rechecks the holder every 15 seconds. Its message box offers nothing the server would refuse: the field reads `Viewing. <label> controls this session.`, and its Send, Stop, Attach, Actions and delivery buttons, and the fields inside its model, autonomy and message-options menus, are disabled. The row above the field reads `Viewing · <label> controls this session.` beside the window's one `Take control` button. `Take control` sends `POST /api/sessions/:id/control`, the only request that moves control away from a present holder, and the message box is usable as soon as it answers. The server then publishes a `session.control` event naming the new holder and the previous one, and the previous holder's window shows `<label> took control of a session`, its own viewer banner and a disabled message box. `GET /api/sessions/:id/control` names the holder and the asking client.

A holder counts as present while it has an event stream open or has sent a request within the last 30 seconds. Once a holder has gone, for example a closed tab, the next client to write claims the task without taking control explicitly, as an ACP session whose owner disconnected does. A fork or a committed handoff moves the live task to a new session id, and control moves with it to the client that asked. Closing or deleting a task releases control.

## Tasks, parking and turn slots

A task is one conversation with its own ACP child, listed under its workspace in the left rail.

### Unlimited tasks

The server accepts any number of open tasks, and starting, reopening or resuming one closes no other. Every open task holds a child process until it is parked.

### Parking

The server checks open tasks every 200 ms. A task is parked when 5 minutes have passed since a request, a turn or a window last touched it and it is at rest: bound to its session, no turn, no branch change, handoff draft or context command in progress, no recurring job or worker still running, no request waiting on its child, no route or option change in progress, steering and follow-up queues known to be empty, and a child that can load a session again. A message held in a queue, for example after a stopped turn, therefore keeps the task's child running. Parking stops the child and keeps the task's snapshot in memory. The rail still lists it as an open task, marked `Paused`. A task nobody has typed into is closed instead of parked.

A window that shows an open or starting task reports it to the server every 60 seconds (`POST /api/sessions/:id/view`), which keeps the child running. The server resumes a parked task when it receives that call, but a window never sends it for a paused task, so showing a paused task, from the rail, the palette or a link, wakes nothing.

A paused task stays readable. The top bar status chip, the rail row and the Session column's Task state read `Paused`. A banner above the transcript reads `Paused. You can read the conversation below.` with a `Resume task` button and the line `Resume when you want to continue. New requests wait for a slot when other work is running.` The composer keeps its draft editable. Send, attachments and the slash palette are unavailable, and a draft with text shows `This session is paused. Resume it before sending.`

`Resume session` (`Resuming…` while it runs) sends `POST /api/sessions/:id/load` with the task's workspace and is the desktop app's only action that starts the child again. The new child uses `session/resume` when it announces the stable capability and `session/load` otherwise, and the replay is not projected again because the kept snapshot already holds the transcript. The client refetches the per-session reads that the old child answered. Choices that lived in the old child do not survive: working freedom returns to the `safety.autonomy` setting and the thinking level to its setting, and the route comes from the session's stored connection and model. The draft stays and can be sent once the task is open.

When a resume fails, a warning banner reads `Could not resume this session.` with the reason, and the `Resume session` button stays for another attempt.

A child that ends without the server asking parks its task the same way: the running turn fails with `The PanCode engine process for this session ended unexpectedly.`, pending approvals are withdrawn, and the task's notices gain `The engine process ended unexpectedly. Resume the session to continue from the saved session.` with the child's last stderr lines, kept only in memory. `Resume task` reloads the saved session in a new child; nothing restarts on its own. A task nobody typed into closes instead. A second `Stop` after one PanCode did not confirm within 10 seconds parks the task the same way.

The server keeps at most 32 parked snapshots. When more than 32 are parked, the oldest is closed and dropped from memory, and the task reopens from its saved row in the task list like any other saved task. A parked task has no child, so it does not count as an open session when the server decides whether it is idle.

### Turn slots

At most 4 turns run at once across all projects by default. The `interface.guiTurnCapacity` setting sets the limit from 1 to 16; see the [settings inventory](configuration-and-connections.md#settings-inventory). A change made in the app's settings applies to the next turn: a raised limit starts waiting turns at once, and a lowered one lets running turns finish and holds new ones. A change made elsewhere applies when the GUI server restarts. A turn submitted while the limit is reached is recorded at once and reads `Waiting for a slot` in its thread, in the top bar status chip, in the Session column's Task state, on its rail row in place of the age, and under `Running now` in the right sidebar. It goes to the model when a running turn ends, oldest first. Replayed turns and waiting turns hold no slot, and neither do side questions, drafts or handoffs, which are not turns.

`Stop` cancels a waiting turn without contacting its child. A message sent into a waiting turn (steering, queueing or interrupting) is refused with `This turn is waiting for a slot. It can take a message once it starts.`

### Opening a task while the connection is unhealthy

A new task's child may report a health fact, such as a local model server that is down, before the server has bound the session's identifier. The server ignores a frame that arrives before the binding, so the task still opens.

## Installer integration

`scripts/install.sh` and `scripts/install.ps1` set up the background app and platform launcher after a managed install on Linux (WSL included), macOS and Windows. [Installation and Lifecycle](installation-and-lifecycle.md) owns the installer contract; the options are:

| Option | Effect |
| --- | --- |
| `--gui` / `-Gui` or `PANCODE_INSTALL_GUI=1` | Runs `pancode gui background install --json`. On systems other than Linux, macOS and Windows it warns that the graphical background service runs on Linux, macOS and Windows only and names `pancode gui`. |
| `--no-gui` / `-NoGui` or `PANCODE_INSTALL_GUI=0` | Skips graphical setup and leaves an existing desktop app alone. |
| `--yes`, `-y` / `-Yes` | Accepts defaults and prints next steps without showing the start choice prompt. |
| neither (default `ask`) | Sets up the background service automatically on an interactive desktop session (not over SSH, CI or a background update); skips otherwise. |

`PANCODE_INSTALL_GUI` takes `1` or `0`. A value other than those and the default `ask` fails the installer with `PANCODE_INSTALL_GUI must be 1 or 0, got '<value>'`. In the default `ask` mode, when `gui background status` already reports `installed`, the installer checks that `server.json` points inside this install root's `versions/` directory before treating the service as ready. The installer does not echo the command's JSON and never passes `--handover`: an app owned by another installation is left alone with a warning naming `gui background install --handover`. On success it states where to open PanCode (including `~/Applications/PanCode.app` on macOS, the Start Menu on native Windows, or the Windows Start Menu under WSL only when the Windows shortcut succeeded), warns `Windows desktop setup failed: <reason>; run pancode doctor --fix` if the WSL shortcut failed, and reminds you to save shell-only provider keys with `pancode auth login <connection>`. If setup fails it warns `the graphical background service was not set up. Retry with: pancode doctor --fix (verified service handover waits until active work finishes)`.

On an interactive desktop session where the graphical app is ready (and neither `--yes`/`-Yes` nor `--no-gui`/`-NoGui` was given), both installers ask `How would you like to start PanCode?` with `1) PanCode (default)`, `2) Desktop app in your browser`, and `3) Later`. Otherwise a completed install prints its next step (`Run: pancode` when the installed binary cannot name one) and, unless `--no-gui`/`-NoGui` was given, `Desktop app: pancode gui`. `scripts/maint/install-local.sh` ends with `Run: pancode` and `Desktop app: pancode gui`. `scripts/install.cmd` only downloads and runs `install.ps1`.

`pancode upgrade` runs `gui background restart --if-idle` after replacing the package when `<state>/gui/background/owner.json` exists, and a busy app stays on its old version until `pancode gui background restart`. `pancode uninstall` removes the verified service and platform launcher across Linux, macOS and Windows. `pancode reset --state` and `reset --all` remove the verified service with the launcher it owns across all three platforms; independent Linux desktop launchers stay, while on macOS an owned standalone `~/Applications/PanCode.app` is removed (and a foreign or modified one stops the reset) so wiping state never orphans the bundle. A build without the desktop app bundle cannot verify ownership: `uninstall` reports the files as skipped, leaves them and keeps `<state>/gui`, and `reset` stops with exit code 1 and preserves PanCode state.

## Address, token and request checks

The server binds `127.0.0.1`, and one more address of the machine only when `--listen` names it ([From another machine](#from-another-machine)).

- **Launch token.** A private server draws 32 random bytes (43 URL-safe characters) per launch. The background app draws a new token the same way on every start and publishes it to `server.json`, with the ownership record that covers it, before it listens. Launchers and desktop shortcuts read the token from that file after they start the app. The browser never stores the launch token. A launcher never sends it either: it asks `POST /api/auth/challenge`, which needs no credential, for a single-use challenge (43 URL-safe characters, valid for 60 seconds, signed by the server rather than stored, so no number of requests pushes one out), posts an HMAC-SHA256 proof of the token over that challenge and the port it dialed to `POST /api/auth/clients`, and trusts the listener only when the server answers with a matching proof. A challenge works once: a matching proof spends it, so a captured proof opens nothing again, and the server checks the proof against its own port, so a proof relayed from another port is refused. A launcher that holds a credential asks `POST /api/auth/launch-ticket` for a launch ticket: 43 URL-safe characters, single use, valid for 60 seconds, at most 64 outstanding. A ticket asked for with the `--listen` address as its Host, which is how a launcher mints the link for another machine, is valid for 10 minutes. The ticket travels in the launch link's URL fragment, which the browser never sends to a server. The client removes it from the address bar and spends it on `POST /api/auth/clients`. The launch token itself is never accepted as a bearer and is refused with 401.
- **Client credentials.** The exchange answers with a client id, a label and a credential of 32 random bytes that lives 7 days from its issue. The server keeps only its SHA-256 digest and looks a presented credential up by that digest. The client rotates it with `POST /api/auth/rotate` every 7.5 minutes while its window is open, and the replaced credential keeps working for 60 seconds so requests already in flight still land. The lifetime is how long a window may stay silent, asleep or closed, and still return signed in. A launcher's own client, opened with a proof of the launch token, lives 15 minutes, because a launcher can prove the token again at any time. The browser remembers its latest live credential in `localStorage`, and a window that opens or reopens without a ticket, or that missed rotation (for example a laptop that slept), presents that credential to `POST /api/auth/clients` to open a client of its own and asks to resume its old id. A resume is granted only when no live credential holds that id, so a duplicated tab or a copied id becomes a new client. The server holds at most 256 clients. A new client first clears expired ones that hold no event stream, then, at the limit, the ones without an event stream that were seen longest ago.
- **Authentication.** Every `/api/*` request except the exchange, and every `/m/<id>/api/*` request for another machine (see [Switching machines](#switching-machines)), needs `Authorization: Bearer <credential>`. Static assets need no token. A refused credential makes the window open a client again once. When that is refused too, the remembered credential is dropped from browser storage and the page shows a reconnect prompt. Its `Launch link` field accepts the `#ticket=` link that `pancode gui` prints, or only its `#ticket=<ticket>` part, and `Connect this browser` opens a client with that ticket. The form accepts only links for this page's exact origin (scheme, host and port); a bare `#ticket=` part names no address, so it is spent at this page's own. If the link names another address or port, open it directly in a new tab; this page will not use it.
- **Event stream tickets.** `EventSource` cannot set headers, so a window first asks `POST /api/events/ticket` for a single-use ticket that is valid for 30 seconds, and opens `/api/events?ticket=<ticket>`. A ticket opens one stream for the client that asked for it. No URL carries the launch token or a credential, and `?token=` is not accepted.
- **Signing out.** `Forget this browser` in General settings first signs the window out with `POST /api/auth/revoke`, sent with the window's own credential. From that response on, the credential, the one still in rotation grace and the client's unspent tickets are refused with 401, its open event streams close, and every task it controlled is released with a `session.control` event, so a viewing window can take it at once. The window then removes the remembered credential, its client id and unsent drafts, and reloads to the launch-link prompt. The other open windows of the same browser are told through a `BroadcastChannel` and sign out the same way. A server that cannot be reached is not asked; the credential then lapses at its expiry, and the forgetting still happens. The `/m/<id>` prefix never forwards a sign-out, which would revoke the local server's own credential at the host instead.
- **Revocation and rotation.** Credentials and tickets live only in the server process, so `gui background restart`, `stop`, an idle exit or any other end of the server revokes all of them. After that, a window shows the reconnect prompt, and `pancode gui` opens a fresh launch link. A private server's launch token changes with every launch. The background app's launch token changes on every start of the service, so a token read from `server.json` earlier stops working at the next start.
- **Host and Origin.** A request whose `Host` is not the loopback address or, with `--listen`, that address or the machine's host name, each with the server's port, is refused with 421. A request with an `Origin` header that is not the origin of the `Host` it was sent to is refused.
- **Response headers.** Every response carries a strict Content-Security-Policy (`default-src 'self'`, same-origin scripts, no framing, no `object-src`), `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Permissions-Policy` denying camera, microphone, geolocation, payment and USB, and `Cross-Origin-Opener-Policy` and `Cross-Origin-Resource-Policy` of same-origin.
- **Body limits.** API bodies are limited to 64 KiB, except a turn request, which may carry images and files up to 1 MiB.
- **Installable app assets.** `manifest.webmanifest`, `sw.js` and the offline page are served only by the background app. The service worker caches only the public recovery page. Conversations, API responses and tokens never enter its cache. The cache is named by the `cacheName` constant in `sw.js`, `pancode-recovery-v` and a number raised whenever a cached file changes, and activating the worker deletes every cache whose name starts with `pancode-recovery-` and differs from it. The favicon is the mark on a transparent ground. The 192 and 512 pixel app icons set the mark at 80% on black. `index.html` references the favicon and `manifest.webmanifest` the two app icons, each with a `?v=` query of the first 12 hex characters of the file's SHA-256, so a browser fetches an icon when it changes. `apps/pancode-gui/client/public/brand/provenance.json` records the full digests and the icon treatment.

### What the server exposes

- The built client, the JSON API described by `/api/openapi.json` (generated into `apps/pancode-gui/contracts/openapi.json`) and the event stream. The installable-app assets belong to the background app only.
- A session's artifacts. `GET /api/sessions/:id/artifacts` and `POST /api/sessions/:id/artifacts/read` pass through to the child's `_pancode/artifacts/list` and `read`, only for an open session whose child announced the capability. A read returns at most 2000 lines, and a protected artifact returns its protection record and a refusal reason, never the file.
- A session's board. `GET /api/sessions/:id/board/views` lists the views and runs nothing; `POST /api/sessions/:id/board/views/load` loads one view, or one level down with an `open` word; `GET /api/sessions/:id/board/image` serves one PNG, JPEG, GIF, WebP or SVG image of at most 8 MiB from inside the session's workspace, or a notebook output's image, and refuses a path outside the workspace, a link out of it, and a file whose bytes are not the image its name says; `GET /api/sessions/:id/board/figures` lists the figures the session's turns produced; `GET /api/sessions/:id/board/datasets/:word` returns the first rows of a CSV, TSV or `.xlsx` dataset the session touched. The board's facts changing sends a `board.changed` event.
- `POST /api/sessions/:id/view`, which reports that a window shows a task and resumes a parked one before it answers. It changes nothing durable and keeps no command record.
- `POST /api/launch`, which tells a launcher whether a window holds an open event stream and carries the page a launch named to the open windows as an `app.launch` event. It accepts only a path that the client router owns, changes nothing durable and keeps no command record.

### What the server does not expose

- It never listens on a non-loopback address unless `--listen` names one, and never on all interfaces.
- It runs no generic command. The CLI children it starts come from a closed table in `apps/pancode-gui/server/cli-commands.ts`: `fleet hosts` list, add, remove and test, `agents --json`, `verifiers inspect --json`, `usage report --repo <workspace> --days 30 --json`, `fleet verify <id> --json`, `connections use` and `connections remove`, `auth logout <connection>`, `models --json --offline`, `arena` list, standings, show, vote and run, `research` list, status, report and start, `config trust <surface>` preview and approve, `memory list --json` and `memory approve|reject <id>`, and `session terminate <id> --reason "taken over in PanCode on the desktop" --json` when another window takes over a session. Every argument is checked against the command's contract. The only free text is an arena prompt, passed after `--`, an arena vote's `--note` and a research `--goal`, and children are spawned without a shell.
- It makes no outbound network request of its own. Each server isolate replaces `fetch` with a function that throws. Only the pinned toolchain downloader keeps network access, and the `ssh` channels to a fleet host that a person opened from the machine switcher (see [Switching machines](#switching-machines)) are the only other outbound connections.
- It serves no file outside the built client directory, resolved through `realpath`.
- It does not serve documentation. The Help dialog links to the public site and names the installed `docs/` directory, and PanCode retrieves those pages with `pancode_docs`.
- It never answers an approval for the person. See [Permissions and approvals](#permissions-and-approvals).

## How the server reaches the PanCode runtime

The server keeps three channels to the runtime, and every one passes through a small number of files.

1. **ACP children for conversations.** `apps/pancode-gui/server/process-policy.ts` is the only module allowed to create processes or threads. `startAcpChild` resolves the command in this order: the absolute path in `PANCODE_WEB_CLI` (a `.js`, `.cjs` or `.mjs` file runs under the current Node), the checkout's `dist/cli/index.js`, then `pancode` on `PATH`. It runs `acp --cwd <canonical workspace> --permission-timeout 605000` and creates the child as its own process group. `runPancodeCommand` starts the fixed CLI children above the same way, and `startConfigureChild` runs `configure --gui-host` for the setup wizard with prompt replies on stdin.
2. **Two worker threads for reads and writes.** A `reads` pool (two to four lanes) and a single serial `ops` thread load adapters from `apps/pancode-gui/server/pancode/adapters/`. Adapters import a fixed allowlist of root modules: toolchain, doctor and system inspection, hub inventory and actions, extension manager, the evidence domain, the telemetry read model and its loader, dispatch state and types, settings layers, controls and navigation, config classification, provider registry and credential storage, session history, and the report domain. `apps/pancode-gui/tests/boundaries.test.ts` fails when a file outside the adapters imports `src/`, when a socket or process is created outside the chokepoint, or when a dynamic import is not a literal. Writes (`settings.write`, `tools.install`, `tools.remove`, `hub.apply`, `interop.decide`, `sessions.recover`, `machines.mutate`) go to the `ops` thread, together with `hub.plan`, `hub.release` and the report dialog's `reports.*` calls, so mutations stay strictly ordered.
3. **Re-exports for the main thread.** `apps/pancode-gui/server/pancode/http-shims.ts` is the only root-module import the HTTP thread has. It re-exports the package root resolver, the XDG directory resolver, process identity (liveness and birth token), the version reader, the running build id and running-build record, the telemetry count and spend renderers, the workspace secret path list, the ACP context status method name, and the ACP transport, error classes and wire types (types only). Everything else the HTTP thread knows about PanCode arrives through a worker or an ACP child.

The ACP child reports its capabilities in `initialize`, and the client enables a feature only when the matching `agentCapabilities._meta` key is present. A newer or older child therefore loses a feature rather than breaking the session.

## State locations

| What | Where |
| --- | --- |
| Conversations and their ledger | PanCode's normal session ledger in the state root, shared with the terminal. |
| Settings the desktop app writes | The user layer of `settings.yaml` in the config root. Project and command-line values outrank it, and the page says so on an overridden control. |
| Provider credentials | PanCode's credential store, written by `pancode auth login` and by the setup wizard's `configure` child. The desktop app keeps no separate copy. |
| Recent workspaces | `<state>/gui/workspaces.json`, at most 40 entries, merged with the ledger's project list. A directory that no longer exists keeps its record and stops being offered until it returns. Concurrent reads of the list share one scan in flight, and a finished scan is never cached. |
| ACP child ownership | `<state>/gui/children.json` plus `children.locks/` and `workspaces.locks/`. Each row holds the owner process and the child's PID and birth token. At start the server reaps children whose owner died and recovers their ledgers. |
| Background app | `<state>/gui/background/`, listed above. |
| Browser | `sessionStorage` holds the window's client id (`pancode-client`), unsent drafts and interview answers. The live credential is written to `pancode-client-handoff` only as the page unloads, read back and removed as the reloaded page starts, so a reload needs no exchange. The handoff names the `#ticket=` link it was bought with, so a page opened from a different link exchanges that link instead of inheriting it. The launch token is never stored. `localStorage` holds the theme choice, the last project, the sidebar and right-sidebar state and widths, the Session column view, the Enter-sends choice, the transcript detail tier (`pancode-gui-output-detail`), the messages this browser sent (`pancode-prompt-history`, the newest 100; a message over 4000 characters is not kept) and the latest live credential with its expiry (`pancode-credential`), which lets a reopened window open its own client. |

## Shell layout

The shell has two modes. Work mode shows tasks (conversations) grouped by workspace, with Home, the workspace task lists, Search and Explore. Settings mode holds everything a person inspects or configures: the settings pages, Hub, Programs, System, Hosts, Usage, Metrics & telemetry, Traces, Fleet, Evidence, Research and Arena. Both use one resizable left rail and a main area. Work mode adds a right sidebar. At 1440 pixels of width and wider the right sidebar docks beside the work and resizes by dragging its edge. Narrower, it opens over the task as a slide-over. At 760 pixels or narrower the left rail becomes a drawer. The left rail resizes by dragging its edge and collapses with `Ctrl/Cmd+\`.

### Left rail

The rail has a header with the brand mark, which turns while any task is working, the running version and a collapse button. The version reads `v<version>`, for example `v0.9.0-dev`, from the `pancode` field of `GET /api/meta`, so it is the version of the server the window talks to. The brand link is named `PanCode <version> home`, and the version's tooltip reads `Running PanCode <version>`. A panel fills the middle of the rail and a footer closes it.

The Settings panel shows on `/settings` and its subpages. Every other route shows the work panel. The Hub, Programs, System, Hosts, Usage, Traces, Fleet and Evidence pages are Settings mode pages that hide the right sidebar, and the rail keeps the work panel on them. A browser that opens an address the app does not know gets HTTP 404 with PanCode's own not-found page and a Go to Home link; a script or other client that does not ask for HTML gets the `not_found` problem document, and an unknown `/api` address always answers with a problem document.

The footer holds a System link to `/system`, a light and dark switch and the Settings gear, which opens `/settings/general`. The System link names the server's platform (`Linux`, `macOS`, `Windows`, the reported platform string otherwise, or `Local`) and one status word. Its tooltip adds a detail line and, once the installation was checked, `Last checked <time>`. The rail runs the installation checks itself about a second after the window connects, when the browser is idle, and shares that result with the System page. A reload shows the last check's result at once (the tab keeps its severities, time and the server's platform, no paths or details, in `sessionStorage` as `pancode-system-status`), so the link names the platform instead of `Local` before the runtime reports, while the new check runs.

| Status word | When |
| --- | --- |
| `Connecting`, `Reconnecting`, `Offline` | The event stream is connecting, interrupted, or not connected. A first connection does not hide a result the tab already holds. |
| `Checking` | Connected, and the first check in this tab has not answered yet. The detail line reads `Checking PanCode installation diagnostics.` |
| `Unverified` | Connected, and the system read failed or returned no findings. |
| `1 issue`, `N issues` | At least one finding has level `error`. The count is the number of errors. |
| `1 warning`, `N warnings` | No finding has level `error` and at least one has level `warn`. |
| `Ready` | Findings exist and none is an error or a warning. |

#### Work panel

- **New session** (`Ctrl/Cmd+Shift+O`) starts a task in the current workspace, or returns to that workspace's untouched draft instead of starting a second child. **Sessions** opens `/sessions`. **Open project** (`Ctrl/Cmd+O`) opens a path box that completes `~`, drive and WSL spellings as you type, or the operating system's folder dialog (the Windows dialog under WSL and on Windows, `zenity` or `kdialog` on Linux, `osascript` on macOS). Above them, **Search** opens the command palette and **Explore** opens a drawer that lists every page in four groups: Workbench, Capabilities, Research activity and Settings.
- **Workspaces**, with a search button for the command palette. Workspaces appear current first, then most recently opened; ten show before `Show N more workspaces`. A workspace row toggles its task list, shows the path on hover and carries a `+` button, `New session in <name>`. The current workspace starts expanded. Each workspace lists six tasks before `Show N more`. A row shows a state mark (working pulse, approval dot, failed dot), the title, which is the task's label or its first request, and a compact age. A waiting turn shows `Waiting for a slot` and a paused task shows `Paused` in place of the age.
- A row menu offers Rename (also F2 in the top bar), `Open in new window`, and Close task for an open or paused task (disabled while it works) or Delete for a saved one after a `Delete for good?` confirmation whose `Keep` button takes focus. Opening a saved row loads its ledger into a fresh session.
- A closed task stays in the rail, on the `All tasks` page and in the palette's task list as its saved row, and reopens from that row. A task closed before PanCode answered has no saved row and leaves the list, because the ledger lists a session only when it records an assistant reply or a tool call.

#### Settings panel

A `Back to work` link at the top returns to the last page outside Settings mode, or to `/` when there was none. `Settings`, `Capabilities` and `Activity` groups name the pages for what a person comes to do:

| Group | Pages |
| --- | --- |
| Settings | General, Models, Safety and limits, Context and memory, Advanced |
| Capabilities | Hub, Programs, System, Hosts |
| Activity | Usage, Metrics & telemetry, Traces, Fleet, Evidence, Research, Arena, Sessions |

`Help and shortcuts` at the end of the panel opens the keyboard and vocabulary reference.

### Switching machines

The machine switcher names the machine whose projects and sessions the window shows. Its menu starts with the machine serving the browser address, then lists that machine's registered SSH hosts. Switch back there at any time. The Hosts page separates opening a host's PanCode from checking whether it can run workers for the selected project.

Opening a host uses two SSH channels:

- **Command channel.** The host's CLI looks for one verified running app for its home and installation. Direct and switched windows then share one server, including session control. Closing the connection leaves that app running. If none is available, the switcher starts a private GUI that exits on disconnect or after 10 idle minutes. If several matching apps are running, stop the extras and retry.
- **Forward.** A second `ssh -N` forwards a free loopback port on this machine to the host's GUI port, with `ExitOnForwardFailure=yes` and without sharing a multiplexed master connection. Its `LocalCommand` prints one line once ssh has set up the forward, and the local server contacts the forwarded port only after that line. A forward that prints nothing within 30 seconds, or that exits before the host's GUI has answered through it, fails the attach.
- **Version gate.** The host must run the same PanCode version and, when both sides report one, the same build, because the browser client comes from this machine. Otherwise the host shows `Version mismatch` and names `pancode fleet hosts install <id> --yes`.
- **Reconnects.** A failed or broken connection is retried up to five times, after 1, 2, 4, 8 and 16 seconds. When the last retry fails too, the host stays `Failed` until it is opened again.

Once the host is ready, the window navigates to `/m/<id>/`. Under that prefix the API client, the event stream and new windows go to `/m/<id>/api`, which this machine's server checks against the window's own credential and origin and then proxies through the forward. The local server proves the host's launch token to open a host credential per window, labelled `<label> via <this host>`, so the host attributes each window and applies session control to it separately. The browser's own credential exchange and ticket requests are answered by the local server, never forwarded: under the prefix the proxy refuses the credential routes (`/api/auth/challenge`, `/api/auth/clients`, `/api/auth/rotate`, `/api/auth/revoke`, `/api/auth/launch-ticket` and `/api/events/ticket`) with 404, so a window cannot mint a launch ticket on the host, compared after percent-decoding and without a trailing slash, and a path whose percent-encoding is malformed with 400. A stream opens here on the browser's ticket and travels to the host on the local server's host credential. The browser never holds the host's token or credentials. A refusal from the host reads as the host being unavailable, so the browser keeps its own credential, and the next request proves the host's launch token again. Switching is a full page navigation, so nothing cached for one machine carries into another. Stopping the local server stops every SSH channel it opened.

### Right sidebar before a task

With no task open, the docked right sidebar is titled `Overview`. It shows the current project and its path with an `All sessions` link, the model connection with a link to change it, and `Running now`, which lists up to eight tasks that are working, starting, waiting for a slot or waiting for approval, with a worker count.

### Task screen top bar

From left to right: the sidebar toggle and New task button (shown while the rail is collapsed), the task title (click or F2 to rename), a Task actions menu (Rename task, Open in new window, Project settings, All tasks in the project, Close task), then these chips:

| Chip | Shows |
| --- | --- |
| Project | The project name; links to its task list. |
| Status | `Needs your approval`, `Waiting for a slot`, `Working` with elapsed time, `Waiting on N workers`, `Starting`, `Paused`, `Closed`, `Unavailable` or `Last turn failed`, plus `recovered after a server interruption` when the server re-bound the task. |
| Context ring | Percent of the context window used. Opens the Context window view. For a task that is not open the ring is grey and its title ends with `· last known`. |
| Quota | `Quota <percent>`, shown only when a provider window of the task's plan reports 80% used or more, naming the fullest window and its reset time on hover. Warning colour from 80%, failure colour from 100%. Opens Usage and quota. |
| Spend | Token count and cost, each only when some of it was measured or estimated. With neither, the chip is absent. Opens Usage and quota. |
| Changes | Added and removed line counts of applied edits. Opens the Changes view. |

The last button shows or hides the right sidebar (`Ctrl/Cmd+Shift+\`). The ring and spend update while a turn runs, from the telemetry described under [Live telemetry](#live-telemetry), and from PanCode's settled accounting after it ends.

A saved task that another process holds open shows read-only under a label such as `Live in the terminal since 10:02`, `Running headless`, `Open in another app` or `Open in another process`, with a `Take over` button. Take over asks the holder to end and resumes the task here; when the holder's heartbeat has stopped it releases the task instead, and a holder that cannot be asked to end must be closed where it runs.

A completed context compaction that summarized nothing (it only evicted or masked older tool output, which stays recallable) reads `Complete · no summary`, as in the terminal.

### Session column

The right sidebar of a task, headed `Session details`, is one column of sections read top to bottom. Nothing in it is measured by the browser; each line is a value the session reported. A section with more to say opens a drill-in with a `Back` button (Esc).

| Section | Shows | Drill-in |
| --- | --- | --- |
| Task | State (`Paused` for a parked task, then `Working`, `Waiting for a slot`, `Failed`, `Stopped`, `Stopped early`, `Complete`, `Not started`), the title, turn count and elapsed time. | none |
| App activity | Counts across every workspace this server holds, read as `N working · N queued`, with `· N need approval` added when any wait. `working` includes tasks that are starting, `queued` means waiting for a slot, and the counts include this task. A parked task is not counted. Each other active task is a link to it by title, with its workspace and its state beside it (`Working`, `Starting`, `Waiting for a slot` or `Needs your approval`). With none, the section reads `This is the only active session.` or `No work is running or queued.` | none |
| Workspace | The session's working directory, then its Git branch (or `Detached HEAD`), `Uncommitted changes`, `Clean working tree` or `Working tree not reported`, and the ahead and behind counts; `No Git repository` otherwise. Shown once the session has reported a workspace. | none |
| Model | The route the next turn will use (connection, model, thinking level) with its health word: Healthy, Not checked, Degraded, Unavailable, Checking. | Opens the composer's route picker, whose route form can `Save as default`, or the saved route page. |
| Context | A stacked meter of what fills the window, its percent and a legend. `estimated` appears until the provider reports usage. | Context window: PanCode's context ledger by category and the window. |
| Usage | Two figures. `Tokens` is a compact count with the full count on hover. `Cost` uses the terminal's wording: `~<amount> est` when estimated, `<amount> +?` when some calls are unpriced, `$0.00 local` for a free local-native runtime, `$0.00 free (declared)` or `$0.00 free (zero-rates)` for a connection priced free, `$0.00 free (mixed)` when free calls named different rules, `$0.00 free` when no rule was recorded, and `Unpriced` when no cost is known. `No usage reported yet.` appears before any usage. | Usage and quota: spend per provider and model, and each provider's cached quota report. |
| Plan | The plan steps with a done count, plus counts of the person's tasks and active decisions. | Tasks and decisions: the board. The person's tasks change through the same `tasks` command family the terminal uses. The plan is read-only. Superseding a decision sends a correction to PanCode as the person's own request. |
| Artifacts | One line naming run records, outputs and session records. Shown when the child announces artifacts. | Artifacts: see [Artifacts](#artifacts). |
| Changes | Files changed and waiting-for-approval counts with a diffstat. | Changes: every file the task edited with the diff of each call, then other paths its tools touched. |
| Branches | Fork points in the session tree. Shown when the child announces branch support. | Continue from an earlier turn, or fork a new conversation from it. Files in the project are not rewound. |
| Agents | Live and total dispatched workers. Shown when workers exist or fleets can start. | The worker tree with run identifiers, the run record line of each settled worker, the dispatch record, and a collapsed form that previews and runs a playbook. |
| Evidence | Settled dispatched runs (the latest six) and their assessed evidence, each with First pass or Retried and links to the evidence and run pages. Shown when a settled run or evidence exists. | none |

### Live telemetry

The ACP child pushes session telemetry and the server forwards it to every window as a `session.telemetry` event that merges into the task's snapshot, so the top bar and the Session column update without a poll. Usage and the plan also have pull calls that a child without push support still answers.

| Source | Frame | Feeds |
| --- | --- | --- |
| Usage | `usage_update` with `used` and `size`, a cost only for a measured personal charge, `_meta["pancode/context"]` (the context ledger) and `_meta["pancode/usage"].session` (token totals and cost) | The context ring and Context section, which prefer the pushed ledger over `_pancode/context/ledger`. The spend chip and Usage section show the pushed totals while a turn runs and until the settled read model figures arrive. The Usage drill-in labels them `Live totals`. |
| Plan | `plan` with up to 100 entries (`pending`, `in_progress`, `completed`, `blocked`, each with an optional reason) and a truncation flag | The Plan section and the Plan drill-in's plan. A truncated plan shows `The plan shows its first 100 steps.` Without a pushed plan, both read the plan from `_pancode/session/board`. |
| Workspace | `_meta["pancode/workspace"]` on the `session/new`, `session/load` and `session/resume` results and on `session_info_update` | The Workspace section. |
| Trust | `_meta["pancode/trust"]` on the same results | The notice under [Untrusted project files](#untrusted-project-files). |
| Notices | `agent_message_chunk` frames and `session_info_update` frames marked `_meta["pancode/notice"]` | The task's newest 32 distinct notice texts. |
| Budget | `_meta["pancode/budget"]` on a cost ceiling notice | The budget banner described below. |
| Memory guardian | `_meta["pancode/memory"]` on `session_info_update` | A `Memory reviewing` or `Memory waiting` mark beside the task title while the session is live. |
| Eggs | `_meta["pancode/eggs"]` on `session_info_update` | The rubber duck badge while `/eggs` has it active. |
| Telemetry | `_pancode/telemetry/update`, coalesced by the child to at most 10 per second | Forwarded to the windows as a `telemetry.updated` event naming the moved topics; the window re-reads those telemetry views and folds nothing itself. |
| Readouts | `_pancode/session/readouts`, a whole frame at most 4 times a second, sent once the GUI opts in at initialize | Top-bar chips in the engine's words: yolo and its confinement, the yolo window (`YOLO paused` once it halts, with the reason on hover), the token rate and provider retry while a turn runs, and the armed skills. A narrow bar keeps only yolo and the pause. |
| Judge | `_meta["pancode/admission"]` on an in-progress `tool_call_update` | The live status reads `Waiting for the safety judge` until the judge admits the call. |

The pushed usage totals also say when a token amount is a partial sum or a cost is estimated or partly unpriced, so the live view never shows a partial figure as a total. A token or cost figure no call reported reads `not measured`, there, in the Session column's Usage drill-in and on the Usage and Traces pages.

A `session.reset` after a branch switch drops the pushed usage and plan and keeps the workspace and trust facts. A resume or fork reports its own workspace and trust again.

Each settled turn closes with one outcome line: the time taken, prompt and output tokens, a known cost and the tool call count. Opening the line lists every reported figure under Model, Usage, Speed, Cache, Cost, Tools and Context. The `Detailed` transcript tier adds a second line with the turn's route (connection · model), first token, total latency, output speed, the prompt with its cache-read share (`12,436 (90 cached)`), output, reasoning tokens, model calls, tool time, the slowest tool, and the compactions that happened during the turn. A figure the turn did not report is left out. Tool time is the engine's own span for each call, permission waits excluded, sent as `pancode/toolTiming` on the call's terminal update and carried as `durationMs` on the timeline item; the GUI server keeps no clock of its own. At the same tier each settled tool row ends with its own span. A replayed call has a span when the session recorded one, so the line reads `<time> over <n> of <m>` when only some calls were timed. The route is the connection and model the engine reports in `pancode/turn`: for a live turn the connection its last model call actually ran on, for a replayed turn the recorded model and the route the session ledger held when it ran.

A turn the agent ended normally is `Done` only when its stop reason is `end_turn`. A turn cut at the model's output limit (`max_tokens`), ended by a step limit or the loop guard (`max_turn_requests`), refused by the model (`refusal`) or ended with any other reason reads `Stopped early` in the warning tone, on the live chip, the outcome line and the Task section, with a sentence naming the cause and the raw stop reason under the outcome line. The Cache group lists the provider's `Read` and `Written` figures and derives no hit rate from them.

### Transcript detail and rendering

The picker beside Find and the composer's `…` menu choose how much of each turn the transcript shows. The tiers are the terminal's `interface.outputDetail` values under the desktop app's own names. `Compact` (`compact`) hides reasoning previews and the figures on a successful turn's outcome line. `Standard` (`standard`) shows the one-line outcome. `Detailed` (`detailed`) adds the second line and each tool row's span described under [Live telemetry](#live-telemetry). No tier hides an approval, a failure or a stopped turn. The tier is a choice of this browser: it is kept in `localStorage` as `pancode-gui-output-detail`, applies to every window of the browser, starts at `Standard` and never reads the `interface.outputDetail` setting. Switching it restyles the transcript without rendering settled turns again.

Answers render Markdown with these additions:

- A `[^label]` reference links to its `[^label]: text` note, which renders where the answer wrote it.
- A `diff` code block tints each added and removed line across the block's full width.
- A code span that names a file reads as a path and opens a [file preview](#file-previews). It counts as a path when it holds a `/` and either ends in an extension or starts with `.` or `~`, or when it is a bare name with a known source or document extension. A `:<line>`, `:<line>:<column>` or `#L<line>` suffix names the line.
- A Mermaid diagram 420 pixels wide or narrower shortens its header buttons to `Source` and `Copy`.

### Budget banner

When a paid request reaches the session cost ceiling, the request parks inside the turn and the task shows a banner above the transcript beside the approval banner (`apps/pancode-gui/client/chat/BudgetBanner.tsx`). It reads `Paid requests are paused at the session cost ceiling.`, or `above` once spend has passed it, with the spend against the ceiling and the context tokens the next call would send. `Raise ceiling to $<n>` writes the suggested ceiling to `safety.limits.sessionCostUsd` through the same settings write the Settings page uses, and `Open setting` opens that row for another value. The engine re-reads the ceiling while the request waits, so a saved raise resumes the turn within about a second; the banner then reads `Ceiling raised to $<n>.` and clears when the turn produces output. A raise that fails to save says why in the banner.

### Artifacts

The Artifacts drill-in reads the session's `/views` artifacts through `_pancode/artifacts/list` and `_pancode/artifacts/read`, available when the child announces `_meta["pancode/artifacts"]`. Without the capability the drill-in says `This connection does not expose saved artifacts. You can still review file edits and paths reported in the conversation.` with a `Review file changes` button.

- **List.** Rows show the title, an optional subtitle, the category and `Protected` where a read returns only a protection record. The child lists the newest 200 rows in each category, and the drill-in notes `Showing the newest N artifacts in each category.` when it clipped. A `Kind` filter narrows the list to one of the categories the child announced, which are `message-path` (what became of each operator message, from the session's telemetry journal), `accountability`, `evidence`, `run` (finished runs by their sealed run record), `dispatch`, `task-ledger`, `workspace`, `tool-output`, `protected-artifact`, `compaction`, `prompt-manifest` and `audit` (the safety decisions in the session's telemetry journals). The list refetches when a turn settles, and a `Refresh` button reads it again.
- **Read.** A body loads in pages of 500 lines with `Previous` and `Next` and a `Lines a-b of n` counter. Lines render literally in a code block, never as Markdown or HTML. `Show details` switches to the artifact's details view where it has one. A protected artifact shows the child's refusal reason in place of its content, and `N oversized lines were shortened by PanCode.` appears when lines were clipped to fit a page. A page is also bounded by the child to 512 KiB of encoded lines.

### Board

The Board drill-in, in the Work group of a task's views, shows the same board views as the terminal's [Board panel](panes-and-files.md#the-board-panel): PanCode's Data, Chart and Experiment views, as tabs (`apps/pancode-gui/client/chat/BoardViewsPanel.tsx`). A view draws its status rows with their state, key and value rows, tables with the highlighted row marked, text, and image sections as pictures that open full size. A status or table row that opens goes one level down, `Back` returns, and `Refresh` runs the view again. The app validates every document again before drawing it, and a document it refuses shows one failed row with the reason.

Opening a dataset row in the Data view adds a Preview table: the first 50 rows of a CSV or TSV file or of an `.xlsx` workbook's first sheet, with the column types and blank counts the session's profile recorded and a note when the file changed since. Under the answer of a settled turn that ran a tool that may change files, the figures written during that turn appear as pictures; a replayed turn shows none, and the Chart view still lists every figure.

The views refresh when the session's board facts are rewritten, which the server watches and announces as a `board.changed` event, and again after a settled turn that ran an edit, a deletion, a move, a command or an MCP or extension tool.

### File previews

A code span in an answer that names a file (such as `package.json` or `lib/util.ts:42`; [Transcript detail and rendering](#transcript-detail-and-rendering) lists what counts as one) is a button. It opens a read-only preview through `GET /api/workspaces/:id/file?path=`, scrolled to and marking the named line. The server answers for regular files inside the workspace only: an absolute path outside it, `~`, a `..` segment or a link that resolves outside reads `outside`; the secret names the agent's own read tool refuses (`.env*`, `*.pem`, `*.key` and the rest of the workspace secret list) and anything under `.git` read `withheld`; folders and special files such as a FIFO read `not-a-file`, a NUL in the first 8,000 bytes reads `binary`. The server opens the resolved file without following a link and without waiting on a FIFO, so a path swapped for a link after the check reads `outside`. A preview reads at most 256 KiB and ends on the last whole line it read; a longer file says so. The dialog lays out at most 600 lines, centred on the named line, and names the range it shows. Nothing is written.

### Worker run records

A terminal fleet frame carries `_meta["pancode/run-result"]`, the compact facts of the run's settled and sealed run record, and the server accepts it only when its `runId` equals the run identifier. One line then appears in three places: under a dispatched worker's tool block and response in the transcript, under each settled worker in the Agents drill, and in the Evidence section. The line reads `Execution ok` (or the outcome word), `conformance <pass|fail|not-reached|unmeasured>`, `trust: <status>`, the validation clause, the token count, the elapsed time and the placement (`worktree <branch>` or `current workspace`). The outcome, conformance and trust read `not reported` when absent, and the other parts are left out. A `Run record` link opens the run's dispatch page on Fleet. A run record that could not be read shows `Run record unavailable`. A late record updates a settled worker in place.

### Restoring files

Before a turn first changes files, and before every destructive command, PanCode snapshots the task's files when the project is a Git work tree and safety snapshots are on. **Restore files…** in the task actions menu, the palette row **Restore files from a snapshot**, or typing `/rewind` or `/undo` opens **Restore workspace files**, the terminal's `/rewind`. It reads the snapshots through `_pancode/session/snapshots`, available when the agent announces `_meta["pancode/snapshots"]`; otherwise it says `File snapshots are not available for this session.`

- **List.** The newest 100 snapshots, newest first: time, why it was taken, the tool that triggered it, a `Turn <n>` link when the turn is in this window, and how many files differ from now.
- **Preview.** Choosing one lists what it would restore, remove and keep (each kept file with its reason) and Git refs to fix by hand. Each list shows at most 500 paths. Gitignored files, the Git index, HEAD and branches are never changed.
- **Restore.** `Restore files`, then `Confirm restore`. PanCode first snapshots the current files, so the result names the undo point. Restoring is refused while a turn runs or an approval waits; the list and preview stay readable. A parked or closed task says `Resume the task to use this.`

### Downloading a transcript

**Download transcript as HTML** and **Download transcript as Markdown**, in the task actions menu and the palette, save what the terminal's `/export` writes for the current branch, named `<task title>-<YYYY-MM-DD>.html` or `.md`. The server runs the task's `export` command into `.pancode/exports/gui-download-<uuid>`, reads the file (at most 16 MiB), and deletes it, so nothing is left in the project. Typing `/export` is unchanged: it writes into the project as in the terminal.

### Untrusted project files

PanCode ignores project surfaces the operator has not approved. Settings, hooks and safety use exact file bytes; extensions and plugins use installed package identities. The surfaces are `settings`, `hooks`, `safety`, `extensions` and `plugins`. The session's start result lists each ignored file, and the task pane's `Project trust` section holds a disclosure titled `Project files were ignored`. It says `PanCode ignored these project files because you have not trusted them. Review a surface to see exactly what it contains, then trust it to apply it to this project.` Each surface gets one row with its files, its verdict (`untrusted` or `changed`) and a `Review` button. For `extensions` and `plugins` the file is the project's `.pancode/extensions/state.json` or `.pancode/plugins/state.json`, shown as an absolute path.

#### Project trust

`Review` opens `Review <surface> for <project>`. The dialog reads `pancode config trust <surface> --json` in the project and shows the verdict in words (`Not trusted yet` or `Changed since you trusted it`), every file path with its full text as plain monospaced text, the scripts hooks run, and the packages for extensions and plugins. Control characters and bidirectional overrides show as `\u00XX`. A file longer than 256 KB shows its first 256 KB and `Showing the first 256 KB of <size>.` The content hash sits under `Technical details`.

`Trust <surface>` runs `pancode config trust <surface> --hash <contentHash>` with the hash of the preview on screen. It is disabled while a turn runs in the task (`Wait for the current turn to finish.`) and when no file is readable. If the files changed after the preview, the dialog says `The files changed after you opened this review. Review them again.` and reads them again. After an approval the task's engine is asked to re-read trust: a resting task restarts and the surface leaves the list. When the surface is still listed, the dialog says `Trusted. Start a new task or resume this one to apply it.` Revoking trust stays a terminal action.

On the Effective settings page, a source issue for an untrusted project file shows PanCode's own message with a `Review` button that opens the same dialog for the selected project. `/trust` in the composer points to the task pane's `Project trust` section. See [Commands and Modes](commands-and-modes.md) for the trust commands.

#### Reviewing lessons

The board's memory section lists `Waiting for review (<n>)`: every pending lesson in the data directory, newest first, at most 200, read through `pancode memory list --json`. Each row shows the scope (with the repository for `repo` lessons), key, lesson, `Applies when` and `Avoid when` lines, confidence and evidence references. `Approve` and `Reject` run `pancode memory approve <id>` and `pancode memory reject <id>`; the row leaves the list and the board says `Approved <id>.` or `Rejected <id>.` A decision that fails shows its reason under the row, for example `Lesson <id> is no longer waiting for review.` when the record is gone. A proposal made from the board reads `Proposed <id>. Review it under Waiting for review.`

### Transcript formats

Answers render as GitHub-flavoured Markdown from the token tree, never as HTML. Math is typeset to MathML by KaTeX, fetched the first time a formula is shown: `$…$` and `\(…\)` inline, `$$…$$` and `\[…\]` as display math whether on their own lines or inside a sentence, and a ` ```math ` fence as display math once it closes. A dollar amount (`$5 and $10`), an escaped `\$`, code and an escaped citation such as `\[12\]` stay text. TeX that does not parse is shown as written.

A table scrolls sideways and down inside its own frame with its header row pinned. A column of measurements, including scientific notation, units and `±` uncertainties, sets right-aligned in tabular figures and never breaks a value across lines, whichever way the author aligned it. **Copy table** pastes into a spreadsheet as cells.

A fenced block is highlighted once it settles and scrolls near the view, with each grammar fetched on first use. Beside the web and systems languages, the grammars cover Python (`py`, `ipython`, `pyx`), C and C++ (`h`, `hpp`, `cc`, `cu`), Fortran (`f`, `f90`, `f08` and the other standard years), Julia, R, MATLAB and Octave, Bash, CMake, YAML, TOML, INI, JSON (`jsonl`, `ndjson`, `ipynb`), LaTeX and logs. A batch script fenced as `slurm`, `sbatch`, `pbs` or `bsub` reads as Bash with its `#SBATCH`, `#PBS`, `#BSUB`, `#$`, `#COBALT` and `# flux:` lines set as scheduler directives rather than comments. A `log` block sets error and warning levels in weight as well as colour.

Each code block names its language and offers Copy, and Wrap when a line runs past a reading column. A block longer than 24 lines settles at the height it streamed in, names its length, and fades at the bottom edge; **Show all N lines** opens it to full length and **Collapse** returns it. Tool output longer than its well offers the same control once the call finishes.

A `diff` or `patch` block tints added and removed lines across the full width. When it carries `@@` hunk ranges, a gutter numbers each line in the old and new file; the gutter is not part of a selection or of Copy.

A long `json` block, and a finished tool output that is a JSON object or array, offers **Tree**: a folded view, loaded on first use, where the top level is open, each nested object or array names its size (`{4 keys}`, `[250 items]`) and opens on click, and a long level shows 100 entries at a time. JSON past 1 MB stays text.

### Composer and slash palette

The composer rests as one line with its send button. The keyboard hint line under it appears while the composer has focus, and stays while files are attached because it names them. A refusal, a paused task or a running turn still shows its note at rest. Its `+` menu attaches files, opens the command palette, interrupts a running turn and toggles `Enter sends`. `@path` adds a project file. Images (PNG, JPEG, GIF, WebP, at most four) and UTF-8 text files (at most four, 128 KiB each) ride the request, bounded together at 900,000 base64 characters because the child reads each request from one 1 MiB stdio line; a text file weighs twice its size. While a turn runs, a delivery switch chooses `Now` (lands between tool calls) or `After this turn` (waits in the follow-up queue). Queued messages show above the field and can be taken back into it. They stay listed after the turn ends while the task is open, for example when a stopped turn leaves held messages, and `Send now` is offered only while a turn runs. `Stop` cancels the turn, including one that is waiting for a slot. `Enter` sends, `Shift+Enter`, `Alt+Enter` and `Ctrl/Cmd+J` add a line and `Ctrl/Cmd+Enter` always sends. `↑` at the start of the field recalls the messages this browser sent, and `Ctrl/Cmd+R` searches them: the query matches anywhere in a message, newest first, each row shows the line it hit, `↑`/`↓` or `Ctrl/Cmd+R` again move between matches, `Enter` puts the message in the field and `Esc` returns to the draft unchanged. While the field has focus, the hint line ends with the draft's size, `~<n> tokens`: an estimate at about four characters a token for the typed text and attached text files. `@` files, read when the message is sent, and images are named as not counted in its tooltip. The `…` menu also carries the transcript detail tier (`Compact`, `Standard`, `Detailed`), the same choice as the picker beside Find. A working-freedom control shows `Ask first` or `Auto-run`; see below.

A draft whose first character is `/` and that has one line opens the slash palette. It lists only what the open session can serve, because a row that would refuse is not shown:

| Group | Entries |
| --- | --- |
| PanCode commands | The catalog the child exposes through `_pancode/commands/list`, run through `_pancode/commands/invoke`. A hub command lists its verbs only, because the bare form is refused over ACP. Arguments are validated against the catalog grammar: at most 32 elements of at most 4 KiB, with no quotes or control characters. |
| Session | `tree` (Branches), `fork`, `handoff`, `btw` (side question), `draft` (several drafts, judged), `extensions` and `fleet run`, each listed when the child announced the matching capability, and `report`, always listed, which opens the [Report a problem](#report-a-problem) dialog. |
| Open beside | `context`, `usage`, `tasks` and `decisions`, which open the Session column's drill-ins. |
| Also works | The terminal names below that this task can serve and no earlier group lists. |
| Prompt templates | The loaded prompt templates no earlier row, catalog command or extension command owns, each with its description and argument hint as the terminal's palette shows them; a reference card reads `reference · <description>` and a template that cannot expand reads `unavailable: <reason>`. Picking a template with an argument hint leaves the line open for its arguments, one without a hint runs at once as in the terminal, and an unavailable one does nothing. |
| Extension commands | The loaded extensions' commands the child announces, no earlier row owns, each with its description. Picking one runs it at once; the extension answers the line itself, with no model turn. |

`\/` at the start of a line sends a literal slash. A `/name` that matches no catalog command, typed name, loaded template or extension command shows `/<name> is not available in this app. Type / to see what is. Start the line with \/ to send it as text.` and `Send` stays unavailable, so the line is never sent. The child would refuse it anyway. While you type, a name counts only once a space follows it, so a prefix the palette is still matching is not flagged; a send attempt judges the whole line as it stands until you edit it. Before the command list loads, the composer cannot tell a template from a typo, so it sends the line and the child decides.

#### Typed commands

A line whose first word is not a catalog command or a prompt template is checked against the terminal's names before it is sent. Each runs the app's own control and never becomes a turn; the draft is cleared as it is after a catalog command. A name that needs a capability the task did not announce shows `/<name> is not available in this session.` The Help dialog lists the same table under Commands.

| Typed | Effect |
| --- | --- |
| `/compact [text]`, `/init` | Run the catalog commands `context compact` (with the rest of the line) and `context init`. |
| `/model`, `/thinking` | Open the model control beside Send. |
| `/new`, `/clear` | Start a new task in the current project. |
| `/status`, `/cost`, `/usage` | Open Usage beside the conversation. |
| `/help` | Open the help dialog. |
| `/settings`, `/config`, `/login` | Open Settings, or its saved connections page (`/settings/connections`) for `/login`. |
| `/tree`, `/fork` | Open Branches. |
| `/resume`, `/hub`, `/research` | Open Sessions, the hub or Research. |
| `/rename <name>` | Rename the task. Without a name it says how. |
| `/rewind`, `/undo` | Open Restore workspace files. |
| `/btw <question>`, `/draft <request>` | Answer the side question or draft the request in a panel, when the task announced the matching capability. A bare `/btw` or `/draft` is the Session row of the slash palette. |
| `/reload` | Run the task's `/reload [settings\|hub\|extensions\|prompts\|mcp\|all]` and show its report, when the task advertises the command; otherwise reload the task's extension runtimes, when the task announced extensions. |
| `/views` | Open the task's artifacts beside the conversation. |
| `/quit`, `/exit` | Say where that is done instead; nothing else happens. |
| `/restart`, `/upgrade`, `/extensions dev` | Say `/<name> is a terminal command and has no equivalent in this app.` |
| `/trust` | Points to the task pane's `Project trust` section, where each ignored surface has a `Review` button. |

`/btw` and `/draft` read the conversation and answer in a panel. Neither becomes a turn or context for the next request. `/handoff` drafts a document for the person to read and edit, and starts a new conversation only after approval.

### Command palette and shortcuts

`Ctrl/Cmd+K` opens the command palette: new task, open workspace, jump to a saved or open task (up to 40 listed), open this task in a new window, stop the running turn, close the session, every page (Sessions and Hosts included), dismiss notices and help. With a task open, a `This session` group lists the task's catalog commands: one that needs no arguments runs as if typed in the composer, and one that needs arguments ends in `…` and puts `/<name> ` in the composer to finish. `Ctrl/Cmd+/` opens the reference, which lists every binding from one table. Other bindings:

| Keys | Action |
| --- | --- |
| `Ctrl/Cmd+.` | Stop the running turn of the open task, through the same path as `Stop`. Nothing happens when no turn runs. A stop that reaches the server after its turn ended is refused, and the notice reads `Nothing stopped` with the reason. A stop the server confirms reads `Stop confirmed`, and the button stays `Stopping…` until the turn's last update arrives. |
| `Alt+M` | Open the model control beside Send. |
| `Alt+O` | Open the transcript detail menu. |
| `Alt+Y` | Open the autonomy menu. It never changes the level by itself. |
| `Alt+S` | In the composer while a turn runs: send the draft now, between tool calls. |
| `Alt+E` | In the composer: start an `@` file mention. |
| `Alt+Q` | In the composer while messages wait on the engine: go to the queued messages. |
| `Alt+L` | Open the hub. |
| `Alt+U`, `Alt+W` | In a conversation: show or hide the task overview, or the live agents. |
| `Alt+A`, `Alt+R`, `Alt+X` | `Approve once`, `Deny`, or `Deny and stop` (when the request offers it) for a pending approval. |
| `Esc`, `Esc` | In the composer while a turn runs: stop it. |
| `Up` / `Down` | In the composer with the caret at the start: recall sent messages. |
| `Ctrl/Cmd+Shift+L`, `Ctrl/Cmd+Shift+N`, `Ctrl/Cmd+Alt+A` | Focus the composer, open the task in a new window, open the live agents view. |
| `F2` | With the task name in the header focused: rename the task. `Enter` or `Esc` ends the rename and leaves focus on the name. |
| `Up` / `Down`, `j` / `k`, `Home` / `End` | In the rail's task list: move between tasks. |
| `Left` / `Right`, `Home` / `End` | On a focused tab (Help topics, the hub, run details): move to and show the next topic. |

The palette opens near the top of the window and names pages as the rail does (`Usage`, `External coding agents`). `Esc` closes it and returns focus to where it was, or to the message box when nothing had focus. `Ctrl/Cmd+.` in the message box stops the turn and types nothing. Alt chords match the physical key, so they work on macOS where Option types a character. The model and autonomy chords do nothing while the task is parked or closed, and every global chord is silent while a dialog is open. The palette and the reference open at once, before their code has loaded, and what you type lands in their search field. `New session`, by chord, by the rail or from the palette, leaves focus in the new task's message box. `Report a problem` from the reference opens over it: `Esc` closes the report and returns to the reference's button. The reference writes chords one way everywhere, keys joined by ` + ` and drawn as keycaps.

### Report a problem

The `Report a problem` dialog drafts a report to PanCode's maintainers over the same report plan as `/report` in the terminal and `pancode report`. It opens from the command palette, the Help dialog, `/report` in the slash palette, and `Report this` on a failed turn's outcome line or on a failed run in the Agents drill-in, which fills the draft from that session. After a failed turn the page may also show a notice with a `Review a report` link and a `Dismiss` button, when the report domain's offer rules and the `report.offers` setting allow it. `Review` beside an unsent draft in General settings opens the dialog on that saved draft instead of a new one. An agent's draft opens this way too, and only `Send report` sends it, after you have reviewed its masked text in the dialog.

The dialog has three steps, and nothing is sent before the `Send report` button on the last one:

- **Review.** A title and the fields `What happened`, `What you expected` and `How to reproduce`, the masks PanCode applied (each one a toggle unless it is always masked), and the text exactly as it will be sent. `Update preview` plans the draft again after an edit.
- **Attach.** `Build bundle` builds a diagnostic bundle for review without writing or attaching it, with `Include the conversation excerpt` as an option. The step lists what the bundle leaves readable, what it replaces with anonymous names, what it keeps and what it never keeps, and `View bundle` shows each member read-only.
- **Send.** The actions sending will take, in order, the choice between `Do not attach a bundle; send only the text` and attaching the bundle reviewed on the Attach step, a credit choice labelled with what it sends, and `Check daily for a reply to this report`. Reasons the report cannot be sent yet are listed under `Cannot send yet:`. When the report may already exist, nothing is sent and the dialog offers `Add to #<n>`, `File a new report` or `Do nothing`.

The dialog works through `GET /api/workspaces/:id/reports`, `POST /api/workspaces/:id/reports/plan`, `PATCH /api/workspaces/:id/reports/:draft`, `POST /api/workspaces/:id/reports/:draft/bundle`, `POST /api/workspaces/:id/reports/:draft/send` and `POST /api/workspaces/:id/reports/offer`. The report domain runs on the `ops` thread and posts through the operator's own `gh` or browser, as the terminal flow does.

## Pages

| Page | Content |
| --- | --- |
| Setup wizard (`/setup`) | Opens full window on a machine with no connection at all, and from Models for adding or repairing one. On a first run, `Explore without a model` on the welcome step opens System, Programs, Hub, Settings and the other pages that need no model; Home and conversations keep showing setup until a connection is saved. It runs `pancode configure --gui-host` as a child, with prompt replies on stdin. A first run offers detected routes (including installed vendor CLIs), renders one-confirm SDK component installs (`copilot-sdk`, `claude-sdk`), offers `Check again` for hosted Copilot CLI sign-in without cancelling setup, presents subscription model role assignments as one reviewable batch diff, and offers the first-run interop checklist. Adding a chat connection ends on one short test message and saves when the model answers. The wizard shows that it is waiting on the test. When the model does not answer it reads `The model did not answer the test message.`, saves nothing, and offers `Try again` and the other choices the terminal setup offers. |
| Home (`/`) | Until a connection and a workspace both exist, two onboarding steps. Afterwards a composer with four starter cards (leading with **Show me around PanCode**) that starts a task in the chosen project. With no workspace open, the onboarding step's `Open workspace` is the only empty state; a recovery notice appears only while the list loads, when it fails, or when the chosen workspace is no longer listed. |
| Sessions (`/sessions`) | Every open task across projects and what it waits on, under the heading `Your work, in motion`. The rail's Sessions link opens it. |
| All tasks (`/workspaces/:id/sessions`) | One project's open tasks and saved history, with search, a sort (`Newest activity`, `Oldest activity`, `Name A–Z`) and the filters `All work`, `Open sessions`, `Needs you` and `Saved history`. A saved row offers Rename, and a rename that fails reopens with the typed name for another try. A saved task that has ended and is not open offers Delete, which asks `Delete its saved conversation for good?` and puts focus on `Keep`. |
| General | Appearance (dark, the default for a new install; light; or system, which follows the device), a link to connections, keyboard shortcuts, `Support & problem reports` (the selected project's saved drafts and sent problem reports, read from `GET /api/workspaces/:id/reports`, with `Review` on each unsent draft and `Refresh reports`), and `About PanCode`: version, installation and this browser's connection. |
| Models | Runtime-registry controls for the default route, plus Connections, Routing (the active preset, its slots, the fleet default and the slot each agent dispatches on) and Add a connection. Connections probe, select and remove connections through the fixed CLI table. |
| Safety and limits | The registry's permission, limit and spending controls, including `safety.autonomy`, which sets the default for new tasks. A task that is already open keeps the level it was bound to until it is parked, and a task that resumes starts from the setting. |
| Context and memory | Compaction and memory controls. |
| Advanced | Every other registry control with search, an `Effective settings` view (what is in force and which layer set it) and a Sources and timing view. Every control shows its source layer and when a change takes effect: applies now, next request or next session. |
| Hub (`/hub`) | Tabs for Catalog, Agents, Skills, Prompts, Playbooks, Extensions and Verifiers. The Catalog tab reviews a hub plan and applies it through the ops thread. The Extensions tab lists installed extensions, which run code and are not plugins, with their admission state. |
| Skills (`/skills`) | The skills available in the current project, with a search box and a link to the hub for installing or removing packs. The rail has no link to it; the Explore drawer and the command palette list it as `Skills`. The Hub page has its own Skills tab. |
| Programs (`/programs`) | Pinned external tools, how each resolves (PATH or the vendored copy), and install and remove operations with progress. |
| System | Installation findings, PanCode folders, and detected coding agents under `External coding agents` (`/system/interop`) with accept and decline decisions. |
| Hosts (`/hosts`) | The active machine's registered SSH hosts and worker readiness for the selected project. At the machine where the browser connected, Open switches to the host's own GUI (see [Switching machines](#switching-machines)). |
| Usage | The 30-day `usage report` for the workspace, read from the telemetry read model: spend, token composition, origins, models, skills and suggestions, the report's step pipeline, tool decision and permission decision counts, and an Economics section: extra charge, API equivalent, seat credits, local energy and cash per currency, one row per funding pool, each declared fee once per pool and period, and the reference price rows with their as-of dates. Estimates are labelled, and the headline cost figure is the route price. |
| Traces, Fleet, Evidence | Run history, newest write first (`/api/traces/runs`), with each run's numbers, timeline and cost from the telemetry read model (`/api/telemetry/runs/:runId`, `/timeline`, `/cost`); saved fleet executions, collectives, dispatched workers and the `Run journals` list, which pages through `/api/telemetry/runs`; and each run's evidence with its findings and provenance, read from its sealed run scope. A compromised run's verdict line is the sentence the TUI worker card prints, naming the check that decided it, plus `The record seal is intact.` when the seal verified. A run's checks list one row per sealed fact (verification, typed checks, host checks, contract conformance and quality, response schema, and `Claimed checks`), only under a seal that verifies. `Claimed checks` reads `<n> of <m> claims grounded`; it fails when the run executed no command that could have produced a claimed pass, and warns `These checks passed before a later edit to <paths> and need a rerun.` when a claimed check passed before a later edit (`apps/pancode-gui/client/pages/traces/run-record-checks-model.ts`). |

Settings pages write only the user layer, through the same validated writer as `/settings`. With no workspace open the pages read and edit the user layer alone, since no project layer applies. Pages that read one project's records or resolve its settings name it in a `Project context` picker, and a link to a project that is no longer open says so and asks for another. The desktop app hides terminal-only controls (smooth streaming, interface mode, frame rate, scrollbar, terminal progress and keybindings), shows desktop-notification settings read-only, and asks for confirmation before settings that expose project resource roots, delete run journals or load plugin packages. Structured collections without a guided editor are read-only and point to `/settings` in a terminal. Review settings (`safety.review.*`) apply to terminal sessions only, because ACP runs never fire the review.

## Arena page

The Arena page (`/arena`) runs [`pancode arena`](../../hub/packs/extensions/arena/README.md) for the project chosen in `Project context`, so it needs the `extension:arena` pack (`pancode hub install extension:arena`). The server runs the CLI as a child process, so a match from the GUI and one from a terminal are the same record under `.pancode/data/arena/`. It is a Settings mode page listed in the rail under Activity, and the command palette lists it as `Arena`.

- **New match** takes a prompt and 2 to 4 contenders. Each contender is a connection picked from the configured connections plus a model id. It also takes an optional suite and check, and each contender's timeout (600 seconds by default). The form uses the pack's 1000 USD per-contender default cap; use `arena run --max-cost-usd` in a terminal for a lower one. While the match runs, the form shows its progress and a `Cancel match` button. A cancelled match keeps its partial record in the list.
- **The match list** shows every match with its contender count, status, suite and vote, or `awaiting your vote`.
- **A match** shows one column per blind label with the answer, the diff, the counts and the check result. Before a vote, the same identifying details are hidden and redacted as in `arena show`. The vote panel offers `A is better` (and so on for each label), `Tie` and `All bad`, with an optional note. After the vote, the names are revealed. `Change vote` replaces it, and the journal keeps the earlier one.
- **Standings** count wins, losses, ties and both-bad votes per connection/model. They show an Elo rating once a contender has 5 votes.

## Research page

The Research page (`/research`) runs `pancode research` for one project, chosen in its `Project context` picker. It is a Settings mode page listed in the rail under Activity, and the command palette lists it as `Research`. See [Research: a verified hill climb](research-and-arena.md#research-a-verified-hill-climb) for what a campaign does.

The campaign list shows the project's campaigns newest first, from `research list`, with each one's objective, state or stop reason and how many iterations were kept. Selecting one opens it from `research status <id>`:

- What the campaign froze when it opened: the objective, the budget and spend, the gates, the scope, the protected paths, the research branch with its best commit, and the agent's connection and model.
- The A/A line: whether the base measured against itself was quiet or noisy, with its grade.
- A best-so-far chart. It starts at the A/A base median and steps only at a ratchet, so the line moves only toward the objective.
- The iteration timeline. Each iteration shows its outcome (ratcheted, or archived with the reason), its grade, its gates, its commit, its hypothesis verdict, its cost and the files it changed.
- Regrade, which runs `research report <id>` and shows each recomputed grade and whether it agrees with the journal. A disagreement is a result shown on the page, not an error.

Amounts are rendered by the server with the same renderer as the terminal, and an unknown cost reads as unknown, never as zero.

New campaign opens a form for `research start`. The check is picked from the project's verifier catalog and the connection from its connections. The form also takes the metric, the direction, the minimum improvement, the trial pairs, the gates, the scope globs (one per line, so a brace glob such as `src/**/*.{ts,tsx}` keeps its commas), the iteration, wall and cost caps, `--allow-unpriced`, a goal, and a model. The agent runs at the default autonomy. The page never offers yolo, `--keep` or `--allow-noisy`, and the server refuses a goal or scope that starts with a dash.

A started campaign runs as an operation that the page follows live. Its progress lines fill a run log, and the page selects the campaign once its first line names it. A workspace runs one campaign at a time, because concurrent benchmarks distort each other's measurements: while one runs, New campaign is disabled and the server refuses another start with 409. The campaign list names the running operation, so the page picks the run log and Stop campaign up again after it was left, reloaded or opened in another window. Stop campaign cancels the operation: the server sends SIGTERM, the CLI archives the iteration in flight as interrupted, journals the stop and removes its worktrees, and SIGKILL follows only if that takes longer than 15 seconds. A campaign without a wall cap is stopped the same way after 12 hours, and one with a cap 5 minutes past it if the CLI has not stopped by then. Shutting the GUI down stops every running campaign this way. The open campaign view refreshes every 3 seconds while the campaign runs.

The page reads and writes through four routes: `GET /api/workspaces/:id/research/campaigns`, `GET /api/workspaces/:id/research/campaigns/:campaignId`, `GET /api/workspaces/:id/research/campaigns/:campaignId/report`, and `POST /api/workspaces/:id/research/campaigns`, which returns `202` with an operation id.

## Permissions and approvals

An approval is the child's `session/request_permission` request, shown as a card pinned above the transcript. The card does not trap focus; the person can keep reading while it waits. The server holds one pending permission per session and shows the request's own title and kind, matched to its tool row by `toolCallId` within the active turn; a request with no row, such as the `/report --bundle` consent, reads `Approval needed`. A request it cannot show (no pair of one-time choices, another session's id, no active turn, or a second one while one waits) is answered `cancelled`, the session keeps running, and the task's notices say it was declined.

- **Choices.** `Approve once` and `Deny`, which tells PanCode no and lets the turn continue. A third choice, `Deny and stop`, appears only when PanCode offered an option with the id `reject-and-stop`; it also denies every other parked request and cancels the turn. When the request carries a session scope, `Approve for this session` also approves unchanged reruns of the same scripts outside the sandbox for the rest of the session. A sandboxed command's request to reach a network origin offers `Deny`, which refuses that origin for the session, and `Approve for this session`, which lets the session's sandboxed commands reach it until the session ends. There is no allow-always choice on the wire.
- **What the card states.** The facts PanCode classified and bounded upstream under `_meta["pancode/decision"]`: tier and label, who requested it, authorization, consequence and reversibility sentences, action class, affected scope, the target the call acts on, and for a shell command up to nine plain-language steps. The card also names why the call stopped (the safety-net rule or the autonomy level) on an `Asked because` row, the size and SHA-256 digest of a parked write or edit on a `Mutation` row, and on a `Task` row the operator's last typed request with the job, continuation, peer message or yolo resume that is asking. A command whose effect PanCode could not classify reads `Not classified. PanCode has no reading of what this command changes.` on its `Effect` row. No model-authored prose reaches the card. A request without those facts shows `Unclassified`. A plan-scale dispatch is titled as the terminal card names it, such as `2 workers run in parallel`, and lists each run's agent, task and placement with the plan hash, cost ceiling and deadline from `pancode/dispatchPlan`. The plan preview heads that list with the run count and how the runs proceed, such as `Dispatch plan · 2 runs · in parallel`; a sequential plan reads `one after another, stops at the first failure` (`apps/pancode-gui/client/chat/approval-model.ts`). A worker's escalation, forwarded when the client opted into `pancode/workerPermissions`, names the worker, the approval authority (`main` or `operator`), the timeout and the fallback from `pancode/workerAsk`, and the card retires when PanCode sends `_pancode/permission/withdraw`.
- **Clock.** The card escalates after 45 seconds (`APPROVAL WAITING · ESCALATED`, with an assertive announcement) and the request expires after 600 seconds. The card states the deadline in the terminal card's words, `No answer in 9m 59s (at 15:47) stops this turn; the call does not run.` On expiry the server cancels the turn and resolves the parked request as cancelled. PanCode is not told no. A forwarded worker request expires at the worker's own `timeoutMs` when that is shorter, and its expiry leaves the turn running. The child's own `--permission-timeout` is 605000 ms, so the desktop app's budget always fires first.
- **Keyboard and signals.** `Alt+A` is `Approve once`, `Alt+R` is `Deny` and `Alt+X` is `Deny and stop` when the request offers it, from anywhere while an approval waits and no dialog is open. A pending approval sets a marker in the tab title and the task's rail row, and a turn that ends or is cancelled withdraws the card.
- **Working freedom.** The control beside the composer sets the task's autonomy through `session/set_mode`. `Ask first` is `default`: reads, edits and shell commands contained in the OS sandbox run, destructive workspace operations run after a workspace snapshot, and the safety judge reviews what escapes containment, so only what it cannot decide, plan-scale dispatch and other operator-only decisions wait for this card. `Run without approvals` is `yolo`: it runs without stopping for you. Each choice in the menu shows the engine's own description of that mode, and a mode the desktop app does not know shows as `Mode: <id>`, with both choices disabled, until it is changed from a terminal session. Yolo is [contained](../architecture/safety-model.md#contained-and-unconfined) by default: the OS sandbox, workspace snapshots and the safety judge stay on, dispatch plans run, and a call that would need the operator is refused back to PanCode instead of asked. Unconfined yolo, the skip-permissions mode where only the yolo floor, rules in an approved `.pancode/safety.yaml` and the run's ceilings stop a call, applies only when the operator's own settings chose it (`safety.yoloConfinement: unconfined`, accepted once). Choosing `Run without approvals` counts as the operator's yolo acceptance but never chooses unconfined yolo, and PanCode refuses it as root outside a container. Choosing it needs a second, confirming press, lasts until the task closes or is parked, and is disabled while a turn runs. A task that resumes from parking starts at the `safety.autonomy` setting.
- **Interviews.** When PanCode calls `ask_user`, the desktop app shows the questions as a card and returns the reviewed answers with `Ctrl/Cmd+Enter`. A round the runtime marks `operator_only` carries an `Operator only` line under the card's heading, because no agent or policy answers it in your place. A turn abort, a session switch or a close cancels a round that is still waiting.
- **MCP server requests.** When an MCP server asks for input during a call, the desktop app shows the server's name and message. A form shows its fields with their defaults and a review page listing what the server will receive, then Send, Decline or Cancel. A link shows its full URL, its domain, and any warning about a lookalike host; Open in browser opens it in a new tab only when you choose, and a call that waits then offers Retry once you finish there, or Cancel. Requests from tools that ask at once wait in order. A turn abort, a session switch or a close cancels what is still waiting.

See [Safety Model](../architecture/safety-model.md) for how the child classifies a call and [Information Flow](information-flow.md) for the source labels it attaches.

## ACP frames the application consumes

The desktop app initializes ACP protocol version 1 as client `pancode-gui`, with no file-system or terminal client capability, and opts into `pancode/events` (fourteen kinds), `pancode/toolProgress`, `pancode/queue` (the follow-up queue is pushed as `_pancode/session/queue_changed` rather than polled), `pancode/readouts`, `pancode/interviews`, `pancode/elicitation` and `pancode/workerPermissions`.

| Frame | Use |
| --- | --- |
| `agent_message_chunk`, `agent_thought_chunk`, `user_message_chunk` | Text only. A message chunk carrying `_meta["pancode/notice"]` becomes a notice row. The yolo continuation notice (key `turn.continued`) is drawn inline in the turn where it happened; other engine notices go to the Session column. User chunks carry replayed history. |
| `tool_call`, `tool_call_update` | Tool cards with title, kind, locations, raw input and output, and cumulative partial output replacing the running row. A raw value over 32 KiB is reduced to a truncated snippet; image bytes are replaced by an omitted marker first. A settled call's images (png, jpeg, gif or webp, at most 4, 1 MiB each and 1 MiB together) are drawn under the card's body, and a screenshot's `file:` link is listed with them. |
| `usage_update`, `plan` | Projected into the task's telemetry. See [Live telemetry](#live-telemetry). They are not transcript rows. |
| `config_option_update` | Updates the task's route and options. |
| `session_info_update` | Its `_meta["pancode/workspace"]`, when present, updates the telemetry's workspace snapshot. Nothing else in it is projected. |
| `current_mode_update`, `available_commands_update` | Accepted and not projected. Mode and command catalog are read through their own calls. |
| `_meta["pancode/replay"]`, `["pancode/agent"]` | Replay turn markers on `session/load` and per-frame agent attribution. |
| `_pancode/event` | Fourteen kinds: `run.enqueued`, `run.started`, `run.progressed`, `run.completed`, `run.failed` and `safety.loop_blocked` become fleet rows, `evidence.assessed` becomes an evidence row in the Evidence section, and `compaction.ended`, `context.warning_raised`, `safety.tool_budget_exceeded`, `provider.health_changed` and `run.scope_notice_raised` become session health notices. `context.activity_changed` reports a running context operation; one that names another workspace is treated as an upstream ACP error and fails the turn, and a finished operation refreshes the task's context, usage, artifacts, tree and board. `job.changed` keeps the job strip at the transcript's live edge current, one row per recurring job with its counts, next due time, last outcome and the pause, resume, cancel and cancel-now controls `/loop` admits. An unrecognized kind is logged on stderr and dropped. |

The results of `session/new`, `session/load` and `session/resume` carry `_meta["pancode/workspace"]` and `_meta["pancode/trust"]`, which seed the telemetry. A terminal `_pancode/event` frame may carry `_meta["pancode/run-result"]`, which supplies the run record line (see [Worker run records](#worker-run-records)). The Artifacts drill-in calls `_pancode/artifacts/list` and `_pancode/artifacts/read`. A `sessionUpdate` kind the desktop app does not know is logged as `dropped an unrecognized ACP sessionUpdate kind` and dropped without failing the turn. Metadata updates that arrive before `session/new` has bound the session identifier are ignored. The pull calls `_pancode/context/ledger`, `_pancode/telemetry/session`, `_pancode/telemetry/cost`, `_pancode/telemetry/quota` and `_pancode/session/board` supply the settled figures and the detail views. [ACP](../architecture/acp.md) documents what the server pushes.

## Related pages

- [Commands and Modes](commands-and-modes.md) for the terminal interface and the CLI table.
- [Configuration, Connections, Runtimes, and Auth](configuration-and-connections.md) for connections, the settings layers and the guided setup.
- [Installation and Lifecycle](installation-and-lifecycle.md) for the installer, upgrade and uninstall.
- [Environment Variables](environment-variables.md) for the directory overrides the background service pins.
