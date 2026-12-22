Keep the conversation on your laptop and send a worker's tools to another machine. Register that machine as a host and check it for this project before assigning a task.

::: note Version scope
Written for PanCode 0.9.13. Hosts use the SSH access you already have. They do not grant access to shared systems or replace a cluster's scheduler and data rules.
:::

::: needs
- Key-based, noninteractive SSH from this machine to the host, with the host key already in `known_hosts`.
- Node.js 24.7.0 to <26, or 26.15.1+ (refusing Node 26.0.0 to 26.15.0) and npm on the host's noninteractive SSH `PATH`, or PanCode already installed there at your exact version.
- The project at the same absolute path on both machines, on shared storage or as matching clean Git checkouts.
- A model route the worker can reach from the host.
:::

## What a host is

A host is a machine that can run PanCode workers: a laptop, a desktop, a cluster node, an allocation on a cloud VPS, or anything else that can run them. Your own machine is the implicit host `local`, which always exists. Every other host is an SSH entry in `fleet.hosts` that you add.

::: diagram remote-placement
:::

Where a worker runs and where its model runs are separate choices. A local worker calling a remote model endpoint runs its tools here.

A worker placed on `build-box` runs its tools on `build-box`, so `localhost` in its connection URL means `build-box` itself. A worker there using a cloud model sends input from that host.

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

To work step by step instead, `pancode fleet hosts add gpu-node --host gpu-node` registers a host without probing it. `pancode fleet hosts install gpu-node` previews the install and `--yes` runs it.

`pancode fleet hosts test gpu-node --record` records the check; a plain `test` only observes. `--max-workers` sets concurrent worker slots and starts at one.

In the terminal, `/settings workers` opens the Workers area. **Add SSH host** asks for a name and an SSH address, then offers **Set up this host** or a test.

Each host row shows its check evidence and has **Set up this host**, **Test** and **Remove this host**. Set up lists the changes it would make on the host before you confirm them.

Labels such as `--labels gpu,build` are your declarations. They do not prove the hardware or memory a host has. Removing a host with `pancode fleet hosts remove gpu-node` leaves its remote files in place.

### Find my machines

```sh
pancode fleet hosts discover
pancode fleet hosts setup gpu-node --host gpu-node.example-tailnet.ts.net
```

`pancode fleet hosts discover` (and **Find my machines** in `/settings workers`) lists your own computers from `tailscale status --json` and SSH config aliases, and marks the ones already registered.

From Tailscale it filters out other users' peers, tagged or shared peers and phones, notes that Windows computers cannot run workers, and shows online or offline status without checking SSH readiness.

It grants no SSH access. Prefer a checked LAN endpoint when both machines share a network; PanCode uses only the address you configure.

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

Remote SSH runs buffer output in an AES-256-GCM encrypted spool on the host (keyed with HKDF-SHA256 per-lane keys) with an 8-hour monotonic expiry that fails closed on host reboot. If your local PanCode process restarts before a run finishes, startup recovery reconnects, replays the spool, and records write-ahead apply intents.

Only after verifying the sealed local telemetry on disk does PanCode send an Ed25519 post-seal deletion receipt. `safeToStop` is derived strictly from verified durable facts (confirmed deletion receipt and zero unaccounted work), never from an unverified flag.

## Agent mail and task watching across hosts

You can also coordinate sessions on registered hosts over the SSH mail relay. Both machines need PanCode 0.9.14 or later. Outbound hosts are pinned strictly from user `fleet.hosts` settings; unregistered or project-only hosts are refused, and relay sessions verify mutual HMAC-SHA256 challenge-response handshakes and workspace fingerprints.

Panos lists allowed sessions on a host with `agents` `list` (`to="@<hostId>"`) and watches a direct child's tasks and active tool progress with `agents` `status` (`to="session:<id>@<hostId>"`). Launch-authenticated direct children on fleet hosts support one-hop task control and urgent creator-to-child command interrupts.

Remote same-workspace peers allow `message`, `reply`, and `withdraw` of their own unread messages or replies only: non-child task control and peer command interrupts are rejected. Cross-host relays carry agent mail only and block operator rail mail.

## On a cluster

A cluster node can be a host when your site allows it. Install PanCode there without root:

```sh
curl -fsSL https://pancode.dev/install.sh | sh
```

The installer refuses to run under sudo and carries its own Node.js. Keep the node's version equal to yours.

If `pancode` is not on the node's noninteractive SSH `PATH`, pass the launcher's full path to `fleet hosts add` with `--entry '<path> worker'`. PanCode does not submit scheduler jobs; the [cluster guide](/docs/guide/hpc-clusters.html) covers scheduler work.

::: limits
- SSH access, the exact PanCode build and the same absolute project path are prerequisites.
- Dependencies and datasets need your own staging; there is no path mapping, and setup only clones or fast-forwards a Git checkout.
- Edits from an independent checkout need an isolated task worktree and pass the usual verification and apply gates.
- A host's worker slots limit concurrency. They are not a scheduler allocation, and a login node is not a compute node.
- A host with no OS sandbox refuses native workers unless its `fleet.hosts` entry sets `allowUnsandboxed: true`.
- A worker on a host opens that host's store, so store grants to a remote worker need `store.projectId` in the project's tracked `.pancode/settings.yaml`.
- Site rules and schedulers still govern where work may run.
:::

::: next
- [Fleet guide](/docs/guide/fleet-dispatch.html)
- [Install on a cluster](/docs/guide/hpc-clusters.html)
- [Run work overnight on a remote host](/tutorials/run-work-overnight-on-a-remote-host.html)
- [Your first session with PanCode](/tutorials/first-session.html)
- [How scheduling works](/research/scheduling.html)
:::
