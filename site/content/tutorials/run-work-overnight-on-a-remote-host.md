Start long work on a machine that stays on, close your laptop, and collect the result in the same session the next morning. The worker keeps going on its host while the laptop sleeps, and PanCode picks it up when you return.

::: note Version scope
Written for PanCode 0.9.8 and checked with a Linux laptop. The host is any machine PanCode can reach over SSH, such as a desktop at home or a lab workstation, and it must stay awake.
:::

::: needs
- Key-based, noninteractive SSH from the laptop to the host, with the host key already in `known_hosts`.
- Node.js 22.19 or newer and npm on the host's noninteractive SSH `PATH`.
- The project as a Git checkout on a branch, committed and clean, on the laptop.
- A model route the worker can use from the host.
:::

## How the night works

PanCode runs on your laptop in its own pane host, the terminal layer that bare `pancode` opens for a folder. The worker runs on the host. When the laptop sleeps, the SSH link to the host eventually drops. The worker notices, keeps working to the run's own time limit, and records its output on the host.

When the worker finishes while you are away, it exits and leaves its output and exit status under the host's PanCode state directory. The host makes no further decisions: it grants nothing, retries nothing and starts nothing new. When the laptop wakes, PanCode reconnects to the host, replays what the worker wrote, and the run settles as if you had watched it.

## Prepare the host once

::: steps
### Add the host and preview the setup

From the project root on the laptop:

```sh
pancode fleet hosts setup workstation --host workstation
```

Setup saves the host, probes it over SSH and stops at a preview. On a fresh host the preview names both changes it would make:

```text
workstation: checking workstation over SSH
  project root /home/you/projects/app missing on host (provide shared storage or a matching clean checkout at this path); pancode not found on the host's SSH PATH (run 'pancode fleet hosts setup workstation --yes', or set fleet.hosts[].pancodeEntry)
  Install client PanCode 0.9.8 on workstation (workstation).
  …
  Create the project checkout at /home/you/projects/app on workstation: branch main at commit b0710460.
  Transfer a Git bundle of main (…) over SSH; the host needs no access to the project's remote.
  Set the clone's origin to https://example.invalid/app.git.
  Uncommitted local changes are not sent. Setup stops if the path exists on the host; it never overwrites or deletes.
  Run 'pancode fleet hosts setup workstation --yes' to install and create the checkout, then record.
```

### Install, clone and record

```sh
pancode fleet hosts setup workstation --yes
```

Setup installs the exact PanCode build you run under the host's `~/.local/share/pancode/workers/`, clones the project at the same absolute path from a Git bundle it sends over SSH, and records the check that admits the host:

```text
  Installed and version-verified.
  Created /home/you/projects/app at commit b0710460.
workstation: checks passed (recorded)
  project=independent commit=b07104608245abee287e468d0ce2012dde573437
  sandbox=bwrap
```
:::

The same setup is available in the terminal interface: `/settings workers`, then **Add SSH host**, then **Set up this host**. The card lists the changes before you confirm them.

## Start the work and leave

::: steps
### Open PanCode in its own pane host

Run bare `pancode` in the project folder from a plain terminal window, not inside tmux, zellij, screen or another multiplexer. PanCode opens its private pane host for that folder, which is what lets the session outlive the window.

### Ask for backgrounded work on the host

Name the host, ask for an isolated worktree, and say it runs in the background. Put every decision the task needs into the request, because nobody answers its questions while you are away.

::: prompt Send long work to the host
In the background (detach it), launch a coder on workstation in an isolated worktree for this long task: … I will be away; collect and land it when I am back.
:::

The approval card says where the worker runs and that it starts in the background:

```text
1 worker start in the background
scope   writes in the workspace · … · host workstation
```

Allow it. The Fleet strip under the prompt shows the run, and Panos is free for other requests.

### Detach, then close the lid

Press Ctrl+B, then Q. That detaches the window from PanCode's pane host and leaves the session running on the laptop:

```text
PanCode workspaces are still open. Run `pancode` to return to them.
```

Now close the terminal window or the lid. Closing the window without detaching first ends the session instead, as it would for any program in a plain terminal.
:::

## Come back and collect

::: steps
### Rejoin the session

Open a terminal in the same folder and run `pancode` again. It rejoins the session you detached from, with the conversation where you left it. PanCode reconnects to the host by itself. A worker still running continues where it was, and one that already finished is replayed from what it left on the host.

### Ask Panos what happened

::: prompt Collect the overnight work
I'm back. What happened on workstation? Collect it and land it.
:::

Panos reads the finished run and offers to land its branch on your checkout:

```text
Panos asks you · Land task branch?
The agent asks to land kept branch pancode/task/0qmsp9qnsvio
• 414a3a8 PanCode remote task 0qmsp9qnsvio
```

Choose **Land**. The worker's commit arrives on your branch the same way an attended run's would.

### Bring the host up to date

Landing moves your branch past the host's checkout, so the next dispatch there is refused until the host has the new commit. Setup fast-forwards a clean host checkout on the same branch:

```sh
pancode fleet hosts setup --all --yes
```

```text
workstation: checking workstation over SSH
  Fast-forwarded /home/you/projects/app from 409d1158 to 131ef973.
workstation: checks passed (recorded)
```
:::

From any other terminal, `pancode fleet status` lists the run with its host, and `pancode fleet view <runId>` shows what it did.

::: limits
- Keep PanCode running: detach from its pane host rather than quitting it. This walkthrough covers a session that stays open on the laptop.
- The run stops at its own time limit, the per-run limit on the approval card, whether or not you are back.
- The host must stay awake and reachable. When PanCode cannot reconnect within five minutes of waking, the run fails and PanCode cleans up the host.
- A request that needs your answer while you are away does not get one. Give the task what it needs up front.
- The host's checkout must be clean and on the same branch for setup to fast-forward it; a dirty or diverged one is refused with the reason.
:::

::: next
- [Run workers on another machine with hosts](/tutorials/run-workers-on-another-machine.html)
- [Files and terminal panes](/docs/guide/panes-and-files.html)
- [Fleet guide](/docs/guide/fleet-dispatch.html)
- [How scheduling works](/research/scheduling.html)
:::
