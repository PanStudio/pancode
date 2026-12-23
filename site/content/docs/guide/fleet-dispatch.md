# Workers and fleets

Assign focused tasks and combine workers into a workflow.

## Delegate a focused task

A worker can inspect tests while you continue the conversation. Give it a goal, the files it may change and the checks it should return.

```sh
pancode agents
pancode run "Inspect the parser's test coverage and report gaps. Do not edit files." --agent verifier
```

Use an agent ID from your installed catalog: `coder` makes changes, `tester` adds tests, `reviewer` judges a diff, and `debugger` and `verifier` only check. Add `--worktree` to `/run` to give an editing worker its own branch, or `--read-only` to make sure it changes nothing.

A worker's answer stays out of the conversation until you run `/fleet share <runId>`, or start it with `--share`.

In the terminal, `/run <agent-id> <task>` starts a worker. The same command with a configured ACP peer's id, or `acp:<id>`, delegates to that peer. The **Workers** area of `/settings` chooses worker defaults without changing the chat model.

## Follow the work

Alt+2, or Down on an empty composer, opens the **Agents** hub to inspect active runs in any terminal. Select a running worker and use the displayed steer or cancel action, or press Enter or Right to open its detail and again to follow its live stream full-panel. You can also send an addressed message:

```text
@<agentId-or-runId-prefix> Focus on empty input and report the existing tests.
```

A steering message first reports queued, then received when the worker acknowledges it. Some external runtimes have no live steering channel; the interface identifies that limit. Review each run's recorded result before using its conclusions.

Use `pancode evidence inspect <runId> --json` to see attempts, checks, review and what landed. The record identifies the agent and the version of its definition.

## Check capacity and choose a route

Run `pancode fleet capacity` before dispatch. It uses recorded information about your machines and routes to report `fits`, `blocked` or `unknown` with a reason. It starts nothing. PanCode checks again when work begins.

With several models on one route, use `pancode routes --why coder` to see how load, quota and remaining budget affected the choice. To switch workers across child sessions, ask Panos to change a route with `team` scope. A child's own override still wins.

## Permissions, sandbox, and merges

On Linux and WSL 2, use `pancode doctor --verbose` to check for working bubblewrap. With `safety.sandbox: auto`, a local host without a sandbox refuses native workers unless you set `safety.sandboxUnconfinedLocalWorkers: true`. Use `required` to refuse unsandboxed workers.

Worker shell egress defaults to `off`. Configure `safety.egress.workers` (`proxied` with allowed origins or `open`) to allow worker network access.

Your own session's shell commands run in the same kind of sandbox at `default` and at contained `yolo`, which is yolo's default. At unconfined `yolo` they do not, and workers keep theirs. A worker's ordinary asks go to the safety judge by default (`fleet.permissions.mode: judge`).

When a worker's task branch would merge with a failing or unrun check, the terminal asks first with a **Merge task branch?** card showing the branch, changed paths, and the check. The card opens on **Keep branch**.

Headless runs keep the branch, and so do ACP sessions whose client cannot answer questions. `pancode fleet land` lists the branches finished runs kept, previews one, and lands it.

## Run a playbook when you need one

```sh
pancode playbook list
pancode fleet run sdlc --var task="Add empty-input handling to the parser"
pancode fleet status
```

For a script, `fleet run --output-format json` prints one result document. `fleet run --detach` returns once the fleet is recorded, `pancode fleet wait <fleetRootId>` prints the result and exits with its code, and `pancode fleet list` shows this project's fleets.

A playbook combines workers into a workflow such as a review gate, competing solutions, or a council. Copy a built-in playbook with `pancode playbook new <name> --from sdlc`, check it with `pancode playbook validate <name>`, and inspect the approval preview before starting.

The `sdlc` steps work and commit in your checkout, so there is nothing to land afterwards. See [the playbook tutorial](/tutorials/run-a-playbook-and-land-it.html).

When Panos starts a playbook with read roots, write roots or relevant paths, every step gets them. A playbook call that also names expected outputs or checks is refused rather than dropping them. A playbook whose steps run in worktrees can start while another plan is running.

## Compete, score and share a budget

Ask Panos for competing attempts when one try at a change is not enough. Each candidate works in its own scratch worktree, and a read-only judge picks the winner.

Name a declared check that prints a number, the metric, and whether lower or higher is better. PanCode then measures every verified candidate itself and keeps the best score, breaking an exact tie through the judge.

Scoring runs in a clean sandboxed checkout that keeps your check files, test configuration and scripts, so a candidate cannot change the scorer. A candidate can be a team of up to four members, each in its own worktree. Candidates times members is at most eight, and a team larger than one needs a scoring check.

A parallel batch or a competition can share one envelope: a deadline, a token allowance and a run count, with retries counted. An envelope with fewer runs than tasks is refused before anything starts.

To drop kept branches or compete groups you no longer want, ask Panos to discard them. One Discard card asks you once. From the shell, `pancode fleet land <run id> --discard` previews dropping one kept run's branch and worktree, and adding `--yes` deletes them.

## Give workers MCP tools

A recipe names exact `mcp_<id>__<tool>` capabilities, and admission refuses an untrusted or stale server. Grant one project server with `pancode mcp trust <id>`, then check it with `pancode mcp test <id>`, which launches only a trusted server. Add `--network` to `mcp trust` to allow it network inside the worker sandbox.

## Run workers on another machine

Remote native workers use SSH and need the same PanCode version and the project at the same absolute path on each host. Add a host with `pancode fleet hosts add`, or in the terminal under `/settings workers`.

A host receives work only after `pancode fleet hosts test <id> --record` passes for this project; the record lasts one day. Adding a host moves nothing by itself: unpinned work stays local.

For agent mail, register the host under `fleet.hosts` in user settings and run 0.9.14 on both ends. Panos can list sessions on a host with the `agents` tool (`to="@<hostId>"`) and follow a child session (`to="session:<id>@<hostId>"`). Peers can exchange messages but cannot steer each other's tasks.

If the local process restarts, reconnect before the remote result expires. The host keeps a finished result for up to eight hours. A host reboot prevents recovery. Check `safeToStop` for this job before releasing the host.

## When a worker stops or fails

A worker has no operator watching it, so `fleet.permissions.mode` decides what happens when it needs an approval. The default, `judge`, sends a local worker's ordinary request to the main session's safety judge while that session runs at `default`; elsewhere it denies.

A refused shell command goes back to the worker as a tool result, and the third refusal ends the run with exit 3 and outcome `permission_required`. The reason names every refused command. Under `fail`, the first refusal ends the run.

Some failures retry automatically and some never do:

- A provider 429 retries on another connection after at least one second; a 401 or 403 also moves to another connection, and a 408 retries.
- Other provider 4xx errors, cancellation, policy and permission refusals, and deterministic outcomes such as `worker_no_work` never retry.
- A worker that returns without the expected evidence, such as a verifier with no check results, can retry once on another model.
- No attempt retries automatically after it ran a state-changing call, or when its records cannot prove the checkout unchanged.
- Backoff starts at 500 ms, doubles, and stops at 60 seconds.

A remote host that fails its channel twice in a row is marked offline. Its in-flight runs settle as `stalled` and retry without that host, and each reroute is recorded on the run.

Read the stop reason in **Agents** or with `pancode fleet status` before retrying by hand. The [dispatch mechanics reference](../architecture/worker-dispatch-mechanics.md) gives the full failure taxonomy and exit codes.
