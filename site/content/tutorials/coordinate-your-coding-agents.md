Give an installed coding agent one part of a change and get its result back in PanCode with a sealed run record.

::: note Version scope
The supported peers are Claude Code, Codex, OpenCode, GitHub Copilot CLI (over ACP), Pi, and Antigravity. Their modes and controls differ. Install and authenticate each peer's own CLI before configuring it in PanCode.
:::

::: needs
- PanCode with one working model connection. The [first session](/tutorials/first-session.html) covers it.
- A peer's CLI installed and signed in under its own account.
- An assignment whose answer you can check against the repository.
:::

## See which peers PanCode can use

```sh
pancode interop inspect --json
pancode configure --interop
```

The first command reports what PanCode can find; the second configures interoperability. In a terminal conversation, `/hub interop` shows the available connections. The [interoperability guide](/docs/guide/interop.html) covers the mode for each peer.

::: capture tui-interop cli-interop-inspect
What PanCode detected on a machine with peer CLIs installed but not signed in.
:::

## Choose how PanCode runs the peer

Pick by how the peer is configured. An ACP peer is one PanCode drives over the Agent Client Protocol; a headless connection runs the peer's own CLI once for the task.

::: compare
| Command | What happens | What PanCode records |
| --- | --- | --- |
| `/run <agent-id> <task>` | A configured ACP peer such as `antigravity` runs the task; `acp:<id>` names one explicitly | The result and a sealed run record |
| `/run --route <connection> <agent> <task>` | A configured headless connection runs it | The result and a sealed run record |
:::

A managed run returns a result; the external agent still owns its internal tool loop. To work in a peer's own interface instead, run its CLI in another terminal tab.

## Give one bounded assignment

::: prompt Assign to a peer
Inspect the parser's handling of empty input. Identify the existing tests and propose a regression test. Do not edit files.
:::

That last sentence is a task instruction, not an enforced boundary. For an enforced one, put `--read-only` before the task, as in `/run --read-only <agent> <task>`; an option typed after the task text becomes part of the task. PanCode admits a read-only run only where the peer's sandbox refuses writes or PanCode mediates and denies every write and command.

## Keep worker authority separate

A native worker, one of PanCode's own agents, inherits the main session's level inside its own permit and OS sandbox. At contained `yolo`, which is yolo's default, workers are dispatched as at `default`; at unconfined `yolo` a mediated worker runs the yolo way within its dispatch scope. A read-only worker stays at `default`.

Managed peer dispatches run at default permissions, even when the main session uses `yolo`, and each external agent runs its own tool loop.

A read-only run must leave every file outside PanCode's home unchanged. It is admitted only where the peer's own sandbox guarantees that, or for `agy acp` under `pancode-policy` or `deny-all` governance, where PanCode denies every write and command and stops the run if `agy` leaves default mode.

::: compare
| Peer | Read-only dispatch |
| --- | --- |
| Codex (`codex-cli`) | Runs under its read-only sandbox mode |
| Antigravity (`agy acp`) | Runs under `pancode-policy` or `deny-all` governance with all writes and commands denied |
| Claude Code (`claude-code`) | Refused before launch (use `claude-sdk` for mediated read-only runs) |
| Pi (`pi-cli`) | Refused before launch |
| OpenCode (`opencode-cli`) | Refused before launch |
:::

ACP peers may own their tools. Explicitly permitting peer-owned tools changes what PanCode can observe and mediate, so read the guide's permission limits before using such a peer on sensitive work. PanCode's own shell commands and native workers' commands run in an OS sandbox when one is available. External peers keep their own authority.

## Separate changes with a worktree

For supported headless dispatch, `--worktree` keeps a Git task branch for review. That helps you compare two proposed changes without mixing their working files.

A worktree is an organizational boundary. It does not confine a peer's filesystem or network access. Keep assignments narrow, inspect the branch and diff, and run the repository's checks before merging a result.

## Smart worker routing and parallel planning

When a worker route lists multiple targets, PanCode keeps your listed order (after measured history, if enabled) while the head target is unconstrained. If the head is full, near a fresh credential-matched quota limit, or over a cost bound, PanCode promotes at most one listed alternative using deterministic cross-process reservations.

`pancode routes --why`, dispatch plan cards, and telemetry display those `Live` routing reasons without inventing unlisted models.

When several `architect` workers plan in parallel, PanCode resolves distinct plan paths strictly under `.pancode/artifacts/` from each task's `intent.expected_outputs` or `intent.write_roots`. That prevents false writer conflicts on `.pancode/artifacts/PLAN.md` while still catching genuinely overlapping writes.

## Shared workspace ledgers and urgent interrupts

Sessions and workers in the same trusted workspace share findings, claims, releases, reviews, messages, previews, and submissions through workspace ledgers. Coord-only entries, claim ownership, blinded competition slots, and one-hop task control or urgent interrupts stay isolated.

To stop a stalled command in a direct child session, explicit urgent agent mail from the direct creator or operator rail aborts foreground `bash` or `run_script` calls with partial output (`abortCause: "urgent-mail"`) without cancelling the turn.

Live sessions publish metadata-only `active-tool.json` snapshots (tool name, start time, last-output time, byte count, and sibling count; never arguments or output text). `agents` `list` and `status` show elapsed time, output bytes, silence age, and a check-progress cue after 120 seconds of silence.

## Let candidates compete

To compare proposed changes without running each attempt yourself, ask Panos for a competition. Two to four candidates take the same task, each in its own scratch worktree and each on a connection and model you can name. A read-only judge ranks the verified results.

::: prompt Compete with a score
Have two candidates compete on speeding up the parser. Score them with the bench check, metric median_ms, lower is better. Keep the winner's branch for my review.
:::

The check must be declared in the project and print JSON that holds the metric. PanCode runs it on every verified candidate in a clean sandboxed checkout that keeps your check files, so no candidate can change its own scorer. The best score wins, and an exact tie goes to the judge.

A candidate can also be a team of up to four members, each in its own worktree, when a score decides. A kept winner stays on a `pancode/compete/<group>/<n>` branch until you ask Panos to apply it or discard the group.

An envelope gives the whole competition one deadline, token allowance and run count. The [workers guide](/docs/guide/fleet-dispatch.html) lists the limits.

## Review before combining

::: result What to look for
A useful result may be a diagnosis, a patch, or a failed attempt that reveals a missing dependency. Look for the files it touched, the checks it ran, and the limits of its report. A claimed test result and an observed check are different evidence.
:::

When comparing agents, give them the same task and evaluate the actual output. Record the model, connector, setup, check results, and any costs you can substantiate. PanCode coordinating two peers does not make either one better.

::: limits
- Supported modes differ by peer, and some cannot receive live steering. The Antigravity CLI over ACP can.
- Peer accounts, subscriptions, and usage limits stay with each peer's own provider.
:::

::: next
- [Run it unattended within limits](/tutorials/run-it-unattended-within-limits.html)
- [Ask several agents at once](/tutorials/ask-several-agents-at-once.html)
- [Project quality checks](/docs/guide/quality-policy.html)
- [Interoperability guide](/docs/guide/interop.html)
- [How scheduling works](/research/scheduling.html)
:::
