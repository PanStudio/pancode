::: needs
- Key-based, noninteractive SSH from this machine to the host, with the host key already in `known_hosts`.
- Node.js 24.7.0 to <26, or 26.15.1+ (refusing Node 26.0.0 to 26.15.0) and npm on the host's noninteractive SSH `PATH`, or PanCode already installed there at your exact version.
- The project at the same absolute path on both machines, on shared storage or as matching clean Git checkouts.
- A model route the worker can reach from the host.
:::

## Choose where the tools run

PanCode calls your own machine `local`. A remote model alone leaves the tools here. To run the tools on a second machine, add it to `fleet.hosts`.

::: diagram remote-placement
:::

## Add and check a host

::: steps
### Preview the setup

From the project root:

```sh
pancode fleet hosts setup build-box --host build-box
```

`--host` takes an SSH alias, hostname or address; an alias brings its user, port and key from your SSH configuration. This command saves the host, probes it, and stops at a preview of any install or checkout, so nothing is written on the host. Setup also accepts the flags of `fleet hosts add`, such as `--labels` and `--max-workers`.

### Install the exact build and record the check

```sh
pancode fleet hosts setup build-box --yes
```

When the host lacks your exact PanCode build, setup packs the build you are running, copies it over SSH, checks its digest and installs it under the host's `~/.local/share/pancode/workers/`. It needs no sudo and edits no shell profile.

When the host has nothing at the project's path, setup clones your current branch there from a Git bundle it sends over SSH. Then it records the check that admits the host for this project.

### Confirm readiness

```sh
pancode fleet hosts list
pancode doctor
```

The list shows each host's readiness for this project and the age of its check. `doctor` adds a `fleet host build-box` row with the SSH address, the remote version and the project check. Rerun `pancode fleet hosts setup --all --yes` after you upgrade or rebuild PanCode, and after you land a change.
:::

To check an existing host without installing anything, run `pancode fleet hosts test build-box --record`. Without `--record`, PanCode shows the result but does not save it. Use `pancode fleet capacity` to check whether the recorded resources fit the workload.

In `/settings workers`, choose **Add SSH host** or **Find my machines**. From a shell, `pancode fleet hosts discover` lists candidates. Discovery grants no SSH access. Removing a registration with `pancode fleet hosts remove build-box` leaves the remote files in place.

::: capture tui-settings-fleet
:::

## Prepare the project

| Arrangement | What PanCode verifies | Work it admits |
| --- | --- | --- |
| Shared storage at the same absolute path | A file written here is readable on the host. | Read-only and editing workers on that storage. |
| Independent checkout at the same absolute path | Both trees are clean, with the same HEAD and root history. | Read-only work, and edits through an isolated task worktree. |

Setup clones a Git project onto a host that has nothing at its path and fast-forwards a clean host checkout that is behind. PanCode does not map one path to another, install project dependencies or stage datasets.

Prepare those yourself. A recorded check binds the host's connection details, this project and your PanCode build, so changing any of them needs a new recorded check.

## Run a worker on the host

Name the host in the request. Keep the first task read-only:

::: prompt Pin one task to a host
Use a read-only scout on build-box to read the README and explain this project's test command.
:::

Panos sets `host` on that dispatch, and the dispatch plan approval still applies. A pinned host that is offline, unchecked or out of date fails the dispatch with a reason instead of running elsewhere. A run that loses its SSH channel partway can retry on another eligible host, and the run record names each move.

When no host is named and no default is set, an attended session at the `default` autonomy level may ask once which host to use for substantial work, offering `local` and suitable checked hosts. PanCode remembers the answer for the rest of the session. Headless runs and `yolo` sessions never ask.

## Set a default host

To route unpinned workers to a host by default, set `host` on `routes.agents` (or on a specific agent such as `routes.coder`) with `pancode routes set agents --host build-box`, or in your user settings:

```yaml title=~/.config/pancode/settings.yaml
routes:
  agents:
    host: build-box
```

`local` keeps unpinned work here without asking. Placement checks the host named on the dispatch first, then the session's answer, then the resolved route's `host` list (narrowest scope first), then `local`. Adding a host never moves work on its own.

## Return edits from an independent checkout

An editing dispatch to a host with an independent checkout needs `worktree: true`. Ask Panos for an isolated task worktree and name the files the worker may change.

PanCode creates a branch on the host at the approved baseline, commits the worker's edits there, and fetches the commit over SSH. It checks the baseline and permitted paths before verification and guarded apply.

A failed transfer or check keeps the host branch for recovery. `pancode fleet land` lists and lands task branches kept for later. The host's original checkout stays at its old commit until `pancode fleet hosts setup --all --yes` fast-forwards it, which the next dispatch there needs.

## Follow the result and recover after restarts

Alt+2 opens Agents, which shows queued, running and finished work with the host each run used. From another terminal, `pancode fleet status` and `pancode fleet view <runId>` read the same durable records.

If you lose the connection, reopen PanCode before the finished result expires. The host keeps it for up to eight hours. Rebooting the host prevents recovery. Wait for PanCode to verify the local record and report `safeToStop` for this job before releasing the machine.

## Follow a child session on another host

For agent mail, both machines need 0.9.14. Register the host in your user `fleet.hosts`, not just in project settings. Ask Panos to list sessions with the `agents` tool (`to="@<hostId>"`) or check a child (`to="session:<id>@<hostId>"`). Other sessions in the workspace can exchange messages but cannot interrupt that child.

## On a cluster

A cluster node can be a host when your site allows it. On Linux x64 with glibc 2.28 or newer, install without root:

```sh
curl -fsSL https://pancode.dev/install.sh | sh
```

The installer refuses to run under sudo and carries its own Node.js. Keep the node's version equal to yours.

If `pancode` is not on the node's noninteractive SSH `PATH`, pass the launcher's full path to `fleet hosts add` with `--entry '<path> worker'`. Registering a host does not reserve a compute node; the [cluster guide](/docs/guide/hpc-clusters.html) covers scheduler work.

::: limits Host permissions
- Without a working OS sandbox, a remote host refuses native workers unless you explicitly allow unsandboxed work. Check `pancode doctor --verbose` on Linux or WSL 2.
- A remote worker opens the host's store. A write grant needs a trusted `store.projectId` in the tracked `.pancode/settings.yaml` and matching shared storage.
:::
