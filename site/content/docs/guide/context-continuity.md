# Save and resume work

Resume conversations, manage context, and prepare a handoff.

## Pick up a conversation

Use `/resume` to reopen a terminal conversation. Give it a recognizable name with `/rename` before you leave. On the desktop, pick the conversation from **Overview** or **Sessions**.

`/tree` revisits the conversation; `/rewind` restores files. Use `/fork [name]` at an assistant turn to try a different approach without changing the original conversation. The desktop shows **Branches** in the Session column.

## Find sessions from the shell

`pancode session list` shows open sessions on this state directory, from any host that shares it, with host, pid, and last heartbeat. `pancode session terminate <id>` asks the owning process to exit. `pancode session history` lists saved sessions, `pancode --resume <id or prefix>` reopens one, and `pancode --continue` reopens the most recent session for the project.

## Keep long work focused

Open `/context` to inspect context usage, output reservation, remaining headroom, and any pending handoff. With `context.compaction.auto` (`true` by default), PanCode starts summarization asynchronously on a frozen prefix snapshot while your foreground turn continues, then applies the summary at a clean turn or tool boundary and rebases newer turns.

Branch navigation, `/rewind`, a route change, or manual compaction discards an in-flight background summary cleanly. You can also request a focused summary at any time:

```text
/context compact Keep the objective, decisions, changed files, test results, and remaining work.
```

For a fresh session with a stated goal, use `/handoff <goal>`. When moving work between agents, make sure the handoff includes evidence and unresolved questions, then review what the receiving agent does.

To keep a session well under the model's window, start it with `pancode --max-context-tokens <N>`. `pancode run` takes the same flag. It caps the context budget and never enlarges the server's window.

## Cross-session recall and Home map

Idle Look back (`context.memory.surfaces.history`, `off` by default) reviews future opted-in closed sessions for lessons when set to `on`. Older sessions lacking lookback metadata are ineligible, and PanCode reads zero transcript bytes from ineligible, unclosed, headless, or flow-restricted sessions. See [Memory and lessons](/docs/guide/proactive-memory.html).

Enable the opt-in per-machine Home map (`context.homeMap.enabled: true`, `false` by default; `ignore` and `extraRoots` tune what it scans) to save a bounded folder index in `home-map.json` (mode `0600`). It supplies orientation context, start-screen project suggestions, and folder completions for `/cwd`.

## Recover an interrupted handoff

If `/context` shows a pending handoff, use its exact ID:

```text
/context recover <handoffId> reduce
/context recover <handoffId> deliver
```

Choose `reduce` when the reduction has not committed and another attempt remains; choose `deliver` when a validated commit exists. If the continuation still cannot fit, compact more history first.

A restarted process records an interrupted handoff as paused and waits for your recovery command. A fork receives earlier notes as recall; it does not inherit permission to resume the parent's handoff.
