::: note Check the recovery window
Keep the host awake. It retains the encrypted output for up to eight hours after the worker finishes. Rebooting that host prevents recovery, even if you reconnect before the deadline.
:::

::: needs
- Key-based, noninteractive SSH from the laptop to the host, with the host key already in `known_hosts`.
- Node.js 24.7.0 to <26, or 26.15.1+ (refusing Node 26.0.0 to 26.15.0) and npm on the host's noninteractive SSH `PATH`.
- The project as a Git checkout on a branch, committed and clean, on the laptop.
- A model route the worker can use from the host.
:::

## Prepare the host once

::: steps
### Add the host and preview the setup

From the project root on the laptop:

```sh
pancode fleet hosts setup workstation --host workstation
```

Check the address, the version to install and the proposed checkout path. This first command saves the host locally and previews remote changes without making them.

### Install, clone and record

```sh
pancode fleet hosts setup workstation --yes
```

PanCode copies the matching build, creates the checkout at the same absolute path if needed and records the project check. Run `pancode fleet hosts list` to confirm readiness. Install project dependencies and copy any datasets separately.
:::

The same setup is available in the terminal interface: `/settings workers`, then **Add SSH host**, then **Set up this host**. The card lists the changes before you confirm them.

## Start the work and leave

::: steps
### Open PanCode in the project folder

Run bare `pancode` in the project folder. Keeping the terminal open (or running inside `tmux` or `screen`) lets PanCode reconnect automatically on wake. If your local PanCode process restarts overnight, startup recovery reconnects to the host while the remote spool remains within its 8-hour window.

### Start a background worker

Name the host, ask for an isolated worktree, and say it runs in the background. Put every decision the task needs into the request, because nobody answers its questions while you are away.

::: prompt Send long work to the host
Start a detached coder on workstation in an isolated worktree. Fix the empty-input parser test and run the test suite. Keep the branch for review. Do not push.
:::

Verify that the approval says `host workstation` and that the worker will run in the background. Check the time limit before you approve. The worker cannot ask you for new permissions while you are away.

### Disconnect the laptop

Wait for the worker to start before closing the lid. The job runs until it finishes or hits its own limit. Leave the host running.
:::

## Come back and collect

::: steps
### Rejoin the session

Open the laptop and return to the PanCode terminal, or reattach the tmux or screen session. The conversation is where you left it. PanCode reconnects to the host by itself. A worker still running continues where it was, and one that already finished is replayed from what it left on the host.

### Ask Panos what happened

::: prompt Collect the overnight work
Collect the finished run from workstation. Show me the diff, the checks and any files that could not be applied. Wait for me before landing the branch.
:::

Check the run ID with `pancode fleet view <runId>`. If the result is complete and the checks passed, ask Panos to land that branch and confirm **Land**.

### Bring the host up to date

Landing moves your branch past the host's checkout, so the next dispatch there is refused until the host has the new commit. Setup fast-forwards a clean host checkout on the same branch:

```sh
pancode fleet hosts setup --all --yes
```

:::

## Decide when to release the host

Check `pancode fleet status`. PanCode verifies the saved local record before it tells the host to delete its copy. `safeToStop` applies to this job only. Check other jobs and storage charges before you shut down a rented machine.
