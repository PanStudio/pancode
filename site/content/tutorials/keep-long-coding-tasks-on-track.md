::: steps Prepare a task for the next session
### Give the project a starting point

From the project root, create a `PANCODE.md` handbook and index the code:

```sh
pancode context init
pancode context index
```

Check the build and test commands in `PANCODE.md`. Panos can use the code index to find the right function, but ask it to read the function before changing it.

### Inspect before the context fills

Run `/context` to check how much room remains after PanCode reserves space for the answer. Open `/context board` (`Alt+K`) to see cached tokens and cache breakpoints beside the conversation. In the web app, open **Context** or **Branches** in the Session column.

::: capture tui-context tui-tree
Use `/tree` to return to a decision on another branch.
:::

### Keep decisions, not logs

By default, PanCode starts to make room at 80% of the model's known window or earlier if the request reaches the working budget. When the window is unknown, `context.compaction.maxTokens` sets the trigger. PanCode drops old tool output first, then summarizes older messages if needed.

To decide what survives a long test log, request a summary yourself:

```text
/context compact Keep the objective, decisions, changed files, test results, and remaining work.
```

::: result After compaction
Read the continuation. Compaction reduces history; it does not prove that the model kept every fact. If an important constraint disappears, restate it with its source.
:::

### Hand off the next change

`/handoff <goal>` prepares a continuation around a stated goal. A useful goal says what the receiving session should do next and which work must stay intact.

::: prompt Example handoff goal
/handoff Fix the empty-input parser bug: keep the failing case in tests/parser.test.ts, the chosen approach of validating before tokenizing, and rerun the parser tests before finishing.
:::

Handoffs are bound to the active conversation branch and its decisions. A fork can recall earlier notes without inheriting permission to resume its parent's pending transition. Use `/tree` and `/fork` deliberately, and confirm which branch you are continuing.

To return to a session after quitting, pick its goal thread from history in `/resume`, run `pancode --resume <id>`, or run `pancode --continue`. Goal threads keep every session that advances one goal together across forks, restarts and folder changes. In the PanCode window, the vertical sidebar (`Ctrl+Shift+B`) switches between projects and live tabs.
:::

## Resume a paused handoff

If `/context` shows a pending handoff, use its exact ID:

```text
/context recover <handoffId> reduce
```

```text
/context recover <handoffId> deliver
```

Choose just one command. Use `reduce` if PanCode has not saved the summary and can try again. Use `deliver` if PanCode already validated and saved it.

A restarted process records an interrupted handoff as paused and waits for your command. Do not create a new handoff just because a pending one looks unfamiliar.

## Steer the task board

Open `/tasks` to see the plan Panos receives at the start of each turn.

Select a row. Press `i` to insert a step after it, `J` or `K` to move a pending step, or `x` to drop one. Panos sees the edit on its next turn or tool result and keeps the step you added when it revises the plan.

## Keep memory reviewable

Proactive memory is separate from the working context. Open `/memory` and use its **Review** tab to approve a proposed lesson with `a`, or press `x` twice to reject it; an observation about one repository should not quietly become a rule for every project.

::: capture panterm-memory
:::

Global, procedural, runtime, and agent lessons wait for you. A repository note can become a lesson automatically once two other sessions demonstrate it with no contradiction, and a later contradiction demotes it.

To undo an accidental deletion, run `/forget undo`. A purge cannot be undone. Use `pancode memory log` to inspect the decisions, or `pancode memory consolidate` to merge duplicate notes without calling a model.
