You can use PanCode to coordinate the coding agents you already have installed. Give a peer a focused assignment, follow a managed run where the connector supports it, and review its output before accepting the change.

::: note Version scope
The supported peers are Claude Code, Codex, OpenCode, Pi, and Antigravity. Their modes and controls differ. Install and authenticate each peer's own CLI before configuring it in PanCode.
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

## Choose managed work or an interactive handoff

The three commands answer different needs. Pick by whether you want a recorded run or a place to work with the peer yourself. An ACP peer is one PanCode drives over the Agent Client Protocol; a headless connection runs the peer's own CLI once for the task.

::: compare
| Command | What happens | What PanCode records |
| --- | --- | --- |
| `/run <agent-id> <task>` | A configured ACP peer such as `antigravity` runs the task; `acp:<id>` names one explicitly | The result and a sealed run record |
| `/run --connection <connection> <agent> <task>` | A configured headless connection runs it | The result and a sealed run record |
| `/panes peer <agent> [brief]` | A pane opens beside the conversation for you to work in | No run record |
:::

The [panes tutorial](/tutorials/panes-and-docks.html) covers the pane host. Do not infer that a pane completed a task because it opened. Do not infer that a run record contains every internal reasoning step or mediates every operation inside a peer-owned loop.

## Give one bounded assignment

::: prompt Assign to a peer
Inspect the parser's handling of empty input. Identify the existing tests and propose a regression test. Do not edit files.
:::

That last sentence is a task instruction, not an enforced boundary. For an enforced one, put `--read-only` before the task, as in `/run --read-only <agent> <task>`; an option typed after the task text becomes part of the task. PanCode admits a read-only run only on a peer whose own sandbox refuses every write, and refuses it before launch on every other peer, ACP peers included.

## Keep worker authority separate

A native worker, one of PanCode's own agents, inherits the main session's level inside its own permit and OS sandbox. At contained `yolo`, which is yolo's default, workers are dispatched as at `default`; at unconfined `yolo` a mediated worker runs the yolo way within its dispatch scope. A read-only worker stays at `default`.

Managed peer dispatches run at default permissions, even when the main session uses `yolo`, and each external agent runs its own tool loop.

A read-only run must leave every file outside PanCode's home unchanged. It is admitted only where the peer's own sandbox guarantees that, so check the peer before you rely on it.

::: compare
| Peer | Read-only headless run |
| --- | --- |
| Codex | Runs under its read-only sandbox mode |
| Claude Code | Refused before launch |
| Antigravity | Refused before launch |
| Pi | Refused before launch |
| OpenCode | Refused before launch |
:::

ACP peers may own their tools. Explicitly permitting peer-owned tools changes what PanCode can observe and mediate, so read the guide's permission limits before using such a peer on sensitive work. PanCode's own shell commands and native workers' commands run in an OS sandbox when one is available. External peers keep their own authority.

## Separate changes with a worktree

For supported headless dispatch, `--worktree` keeps a Git task branch for review. That helps you compare two proposed changes without mixing their working files.

A worktree is an organizational boundary. It does not confine a peer's filesystem or network access. Keep assignments narrow, inspect the branch and diff, and run the repository's checks before merging a result.

## Let candidates compete

To compare proposed changes without running each attempt yourself, ask Panos for a competition. Two to four candidates take the same task, each in its own scratch worktree and each on a connection and model you can name. A read-only judge ranks the verified results.

::: prompt Compete with a score
Have two candidates compete on speeding up the parser. Score them with the bench check, metric median_ms, lower is better. Keep the winner's branch for my review.
:::

The check must be declared in the project and print JSON that holds the metric. PanCode runs it on every verified candidate in a clean sandboxed checkout that keeps your check files, so no candidate can change its own scorer. The best score wins, and an exact tie goes to the judge.

A candidate can also be a team of up to four members, each in its own worktree, when a score decides. A kept winner stays on a `pancode/compete/<group>/<n>` branch until you ask Panos to apply it or discard the group. An envelope gives the whole competition one deadline, token allowance and run count. The [workers guide](/docs/guide/fleet-dispatch.html) lists the limits.

## Review before combining

::: result What to look for
A useful result may be a diagnosis, a patch, or a failed attempt that reveals a missing dependency. Look for the files it touched, the checks it ran, and the limits of its report. A claimed test result and an observed check are different evidence.
:::

When comparing agents, give them the same task and evaluate the actual output. Record the model, connector, setup, check results, and any costs you can substantiate. PanCode coordinating two peers does not make either one better.

::: limits
- Supported modes differ by peer, and some cannot receive live steering. The Antigravity CLI over ACP can.
- A pane is an interactive handoff; it produces no run record.
- Peer accounts, subscriptions, and usage limits stay with each peer's own provider.
:::

::: next
- [Run it unattended within limits](/tutorials/run-it-unattended-within-limits.html)
- [Ask several agents at once](/tutorials/ask-several-agents-at-once.html)
- [Project quality checks](/docs/guide/quality-policy.html)
- [Interoperability guide](/docs/guide/interop.html)
- [How scheduling works](/research/scheduling.html)
:::
