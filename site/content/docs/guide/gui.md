# The desktop app

Open the desktop alpha, keep tasks in one window, and read the Session column.

## Open PanCode on the web

Run `/web` inside a session to open that session in your browser (or print its address where no browser can open), or run `pancode gui --open` to open the web workspace. PanCode serves it from `127.0.0.1` on your machine; it shares your saved connections and settings, and also connects to remote PanCode hosts.

```sh
pancode gui --open
```

`pancode gui --open` connects to an existing foreground or background service when one is running, or starts a server; pass `--foreground` when you want a private server tied to the current terminal. On Linux with a systemd user session, including WSL, you can install the background service directly:

```sh
pancode gui background install --open
```

The installer attempts to set up the background service on interactive desktop sessions (on Linux and WSL, this requires a running systemd user session). The service listens on port 4343, or 7373 when another program holds 4343. It uses saved credentials, so store a key that lives only in your shell with `pancode auth login <connection>`.

`pancode gui` prints one link ending in `#ticket=`. The ticket opens one browser window once, within 60 seconds, and the browser then keeps its own short-lived sign-in.

Live status distinguishes **Not connected** from **Reconnecting**. **Not connected** means authentication was rejected and retrying stopped; run `pancode gui` again or paste a fresh link into **Launch link**. **Reconnecting** means the event stream dropped and the app is retrying automatically.

## One window, many tasks

Launching again brings the open PanCode window forward under WSL, when the app is installed through Chrome or Edge, and on a Linux desktop with `wmctrl`, `xdotool` or sway when the background app is running. Otherwise it opens a new browser tab. Open a second window on purpose with **Open in new window** in a task's menu.

Any number of tasks can be open. Up to four turns run at once by default, and the `interface.guiTurnCapacity` setting allows 1 to 16. A further turn shows **Waiting for a slot** and starts when one frees.

A task with no running turn that no window has shown for five minutes is paused. Its conversation stays readable, and **Resume task** continues it.

Use the workspace menu to switch projects. In the sidebar, look for an approval or a question beside a session that needs your input.

## Read the Session column

Beside each conversation, the Session column shows the workspace's path, branch and Git state, the model and its health, context, tokens and cost, the plan, artifacts, changed files, branches, agents, and evidence from run records. It updates as the task runs. **App activity** counts working, queued, and approval-waiting tasks across workspaces.

Type `/` in the composer for session commands such as `/context`, `/usage`, `/tree`, `/fork`, and `/handoff`.

Expand a file under **Changes** to review its diff. To change which models work on the task, open **Settings**, **Models**, then **Who does what**.

## Approvals

With **Ask first**, Panos can read and edit workspace files. On Linux and WSL 2 with a working sandbox, contained shell commands can run without a prompt. The safety judge reviews commands that need to leave the sandbox. If it cannot decide, check the command and folder before you choose **Allow once** or **Reject**.

**Run without approvals** takes a second confirmation. With the default confinement, PanCode declines calls that need your approval. The choice lasts until the task closes or pauses.

If a project carries settings, hooks, safety rules, extensions, or plugins you have not approved, the app lists the ignored files above the conversation with the command that reviews them.
