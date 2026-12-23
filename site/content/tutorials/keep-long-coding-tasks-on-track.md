## Give the project a starting point

A project handbook orients the model toward the repository's structure and rules. The context commands prepare a `PANCODE.md` handbook and a structural code index called the codemap.

```sh
pancode context init
pancode context index
```

Check the build and test commands in `PANCODE.md`. Panos can use the code index to find the right function, but ask it to read the function before changing it.

## Inspect before the context fills

In the terminal, `/context` shows usage, output reservation, remaining headroom, and any pending handoff, while `/context board` (`Alt+K`) opens a live context board beside the fullscreen transcript showing cached tokens, prefilled tokens and cache breakpoints. On the desktop alpha, the Session column has **Context** and **Branches** cards, and typing `/` in the composer offers `/context`, `/tree`, `/fork`, and `/handoff`.

::: capture tui-context tui-tree
The terminal's context window, and a forked conversation in /tree.
:::

## Keep decisions, not logs

By default, PanCode can summarize older messages in the background as the conversation reaches `context.compaction.maxTokens`. It keeps the messages that arrived while the summary was being written. If a provider rejects an oversized request, PanCode can compact and retry once.

To decide what survives a long test log, request a summary yourself:

```text
/context compact Keep the objective, decisions, changed files, test results, and remaining work.
```

::: result After compaction
Read the continuation. Compaction reduces history; it does not prove that the model kept every fact. If an important constraint disappears, restate it with its source.
:::

## Hand off the next change

`/handoff <goal>` prepares a continuation around a stated goal. A useful goal says what the receiving session should do next and which work must stay intact.

::: prompt Example handoff goal
/handoff Fix the empty-input parser bug: keep the failing case in tests/parser.test.ts, the chosen approach of validating before tokenizing, and rerun the parser tests before finishing.
:::

Handoffs are bound to the active conversation branch and its decisions. A fork can recall earlier notes without inheriting permission to resume its parent's pending transition. Use `/tree` and `/fork` deliberately, and confirm which branch you are continuing.

To return to a session after quitting, pick its goal thread from history in `/resume`, run `pancode --resume <id>`, or run `pancode --continue`. Goal threads keep every session that advances one goal together across forks, restarts and folder changes. In the PanCode window, the vertical sidebar (`Ctrl+Shift+B`) switches between projects and live tabs.

## Resume a paused handoff

If `/context` shows a pending handoff, use its exact ID:

```text
/context recover <handoffId> reduce
```

```text
/context recover <handoffId> deliver
```

These are two different recoveries, not two commands to run in turn. Choose **reduce** when the reduction has not committed and another attempt remains; choose **deliver** when the validated commit exists. The [continuity guide](/docs/guide/context-continuity.html) explains those states.

A restarted process records an interrupted handoff as paused and waits for your command. Do not create a new handoff just because a pending one looks unfamiliar.

## Steer the task board

When Panos tracks a multi-step task, `/tasks` shows its board, and the open board is restated to Panos at the start of every turn.

On one of Panos's rows, `i` inserts a step after it, `J` and `K` move a pending row past its neighbour, and `x` drops a live one. Panos hears of each edit on its next turn or tool result, and a step you added survives its next plan.

## Keep memory reviewable

Proactive memory is separate from the working context. Open `/memory` and use its **Review** tab to approve a proposed lesson with `a`, or press `x` twice to reject it; an observation about one repository should not quietly become a rule for every project.

::: capture panterm-memory
:::

Global, procedural, runtime, and agent lessons wait for you. A repository note can become a lesson automatically once two other sessions demonstrate it with no contradiction, and a later contradiction demotes it.

To undo an accidental deletion, run `/forget undo`. A purge cannot be undone. Use `pancode memory log` to inspect the decisions, or `pancode memory consolidate` to merge duplicate notes without calling a model.
