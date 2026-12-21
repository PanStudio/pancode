Start long work on a machine that stays on, close your laptop, and collect the result in the same session the next morning. The worker keeps going on its host while the laptop sleeps, and PanCode picks it up when you return.

::: note Version scope
Written for PanCode 0.9.13. The host is any machine PanCode can reach over SSH, such as a desktop at home or a lab workstation, and it must stay awake.
:::

::: needs
- Key-based, noninteractive SSH from the laptop to the host, with the host key already in `known_hosts`.
- Node.js 24.7.0 to <26, or 26.15.1+ (refusing Node 26.0.0 to 26.15.0) and npm on the host's noninteractive SSH `PATH`.
- The project as a Git checkout on a branch, committed and clean, on the laptop.
- A model route the worker can use from the host.
:::

## How the night works

PanCode runs on your laptop and the worker runs on the host. When the laptop sleeps, the SSH link eventually drops. The worker keeps running to its time limit and writes its output to an AES-256-GCM encrypted remote spool keyed with HKDF-SHA256 per-lane keys.

The remote spool expires after an 8-hour monotonic window on the host and fails closed if the host reboots. While you are away, the host makes no new decisions: it grants nothing, retries nothing, and starts nothing new.

When the laptop wakes, or even after your local PanCode process restarts, recovery reconnects to the host, replays the encrypted spool into sealed local telemetry, and records write-ahead apply intents. Only after verifying the sealed local record on disk does PanCode send an Ed25519 post-seal deletion receipt.

`safeToStop` is derived strictly from verified durable facts: a confirmed deletion receipt and zero unaccounted or unreturned work. Only then does status report that this job no longer needs the host, while reminding you to check other jobs and host disk billing yourself.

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
  Install client PanCode 0.9.13 on workstation (workstation).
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
### Open PanCode in the project folder

Run bare `pancode` in the project folder. Keeping the terminal open (or running inside `tmux` or `screen`) lets PanCode reconnect automatically on wake. If your local PanCode process restarts overnight, startup recovery reconnects to the host while the remote spool remains within its 8-hour window.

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

### Close the lid

Remote workers keep running on the SSH host after your laptop sleeps. On Windows (including WSL using the Windows PanCode window), closing the window hides it to the tray while the tray is active and a session is running; Quit PanCode in the tray ends the sessions. On Linux or macOS, keep it open or use tmux or screen.

While the host running PanCode stays awake on Linux, macOS or WSL (not native Windows, where Unix attach sockets are unavailable), open `/attach pair` and install `skill:panvoice` to check status or steer from your phone over Tailscale.
:::

## Come back and collect

::: steps
### Rejoin the session

Open the laptop and return to the PanCode terminal, or reattach the tmux or screen session. The conversation is where you left it. PanCode reconnects to the host by itself. A worker still running continues where it was, and one that already finished is replayed from what it left on the host.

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

## Watch remote sessions across registered hosts

If you also run child PanCode sessions on registered SSH hosts, Panos can inspect them over the SSH mail relay without switching terminals. Every outbound host comes strictly from your user `fleet.hosts` settings; unregistered or project-only hosts are refused.

The relay authenticates both sides with mutual HMAC-SHA256 challenge-response and workspace fingerprints. Panos lists allowed remote sessions with `agents` `list` (`to="@<hostId>"`) and watches a direct child's tasks and active tool progress with `agents` `status` (`to="session:<id>@<hostId>"`). Launch-authenticated direct children support one-hop task control and urgent creator-to-child command interrupts.

Remote same-workspace peers allow `message`, `reply`, and `withdraw` of their own unread messages or replies only, with non-child task control and peer interrupts rejected. Relays also block operator rail mail, and removing or editing a host registration immediately fences the relay.

::: limits
- Single-host SSH recovery covers disconnects and local PanCode restarts within the host's 8-hour monotonic spool window. A host reboot invalidates the monotonic window and fails closed.
- `safeToStop` confirms only that this job's sealed local record and deletion receipt are complete. It never powers down a machine or accounts for other jobs or continuing storage charges.
- The run stops at its own time limit, the per-run limit on the approval card, whether or not you are back.
- A request that needs your answer while you are away does not get one. Give the task what it needs up front.
- The host's checkout must be clean and on the same branch for setup to fast-forward it; a dirty or diverged one is refused with the reason.
:::

::: next
- [Run workers on another machine with hosts](/tutorials/run-workers-on-another-machine.html)
- [Fleet guide](/docs/guide/fleet-dispatch.html)
- [How scheduling works](/research/scheduling.html)
:::
