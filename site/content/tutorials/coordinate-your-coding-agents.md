::: needs
- PanCode with one working model connection. The [first session](/tutorials/first-session.html) covers it.
- A peer's CLI installed and signed in under its own account.
- An assignment whose answer you can check against the repository.
:::

::: steps Give a peer a read-only task
### See which peers PanCode can use

```sh
pancode interop inspect --json
pancode configure --interop
```

The first command reports what PanCode can find; the second configures interoperability. In a terminal conversation, `/hub interop` shows the available connections. The [interoperability guide](/docs/guide/interop.html) covers the mode for each peer.

::: capture tui-interop cli-interop-inspect
:::

### Choose how PanCode runs the peer

Pick by how the peer is configured. An ACP peer is one PanCode drives over the Agent Client Protocol; a headless connection runs the peer's own CLI once for the task.

::: compare
| Command | What happens | What PanCode records |
| --- | --- | --- |
| `/run <agent-id> <task>` | A configured ACP peer such as `antigravity` runs the task; `acp:<id>` names one explicitly | The result and a sealed run record |
| `/run --route <connection> <agent> <task>` | A configured headless connection runs it | The result and a sealed run record |
:::

A managed run returns a result; the external agent still owns its internal tool loop. To work in a peer's own interface instead, run its CLI in another terminal tab.

### Assign one part of the change

::: prompt Assign to a peer
Inspect the parser's handling of empty input. Identify the existing tests and propose a regression test. Do not edit files.
:::

That last sentence is a task instruction, not an enforced boundary. For an enforced one, put `--read-only` before the task, as in `/run --read-only <agent> <task>`; an option typed after the task text becomes part of the task. PanCode admits a read-only run only where the peer's sandbox refuses writes or PanCode mediates and denies every write and command.
:::

## Keep worker authority separate

A managed peer runs with default permissions even when you use `yolo` for the main session. It can still run its own tools. Check the peer before relying on `--read-only`:

::: compare
| Peer | Read-only dispatch |
| --- | --- |
| Codex (`codex-cli`) | Runs under its read-only sandbox mode |
| Antigravity (`agy acp`) | Runs under `pancode-policy` or `deny-all` governance with all writes and commands denied |
| Claude Code (`claude-code`) | Refused before launch (use `claude-sdk` for mediated read-only runs) |
| Pi (`pi-cli`) | Refused before launch |
| OpenCode (`opencode-cli`) | Refused before launch |
:::

## Separate changes with a worktree

For supported headless dispatch, `--worktree` keeps a Git task branch for review. That helps you compare two proposed changes without mixing their working files.

A worktree is an organizational boundary. It does not confine a peer's filesystem or network access. Keep assignments narrow, inspect the branch and diff, and run the repository's checks before merging a result.

## Review the result

Open `/views` to find the worker's run ID. Inspect its attempts, checks and review from the project folder:

```sh
pancode evidence inspect <runId> --json
```

Compare the files it changed with your request. For the read-only parser task, look for a specific untested case and confirm it against the tests. For an editing task, run your project's checks before accepting the branch.

To compare changes without seeing the model names, use [Arena and climb](/docs/guide/arena-and-climb.html).
