Before a long session fills, open `/context`. Decide which objective, files, decisions and outstanding checks the next turn needs. Read the handoff before you rely on it.

## Four ways to manage session context

::: diagram context-controls
:::

## Give the project a starting point

A project handbook orients the model toward the repository's structure and rules. The context commands prepare a `PANCODE.md` handbook and a structural code index called the codemap.

```sh
pancode context init
pancode context index
```

Review generated project material as you would any other change. Keep build commands and verification expectations specific to the project: an incorrect handbook makes the wrong answer easier to repeat.

The codemap locates structural information without reading every file into the conversation. It does not replace reading a function before changing its behavior.

For cross-project navigation, opt into the per-machine Home map by setting `context.homeMap.enabled: true` in user settings (default `false`). PanCode builds a bounded map of folders under your home directory and `context.homeMap.extraRoots` (skipping `context.homeMap.ignore`) to feed prompt orientation, start-screen suggestions, and `/cwd` completions.

## Inspect before the context fills

In the terminal, `/context` shows usage, output reservation, remaining headroom, and any pending handoff, while `/context board` (`Alt+K`) opens a live context board beside the fullscreen transcript showing cached tokens, prefilled tokens and cache breakpoints. On the desktop alpha, the Session column has **Context** and **Branches** cards, and typing `/` in the composer offers `/context`, `/tree`, `/fork`, and `/handoff`.

::: capture tui-context tui-tree
The terminal's context window, and a forked conversation in /tree.
:::

Watch what you are accumulating. A large test log, an old exploration branch, and a current design decision should not carry the same weight. Ask the agent to cite the file or tool result behind an important conclusion instead of a remembered paraphrase.

## Reduce with a stated purpose

By default (`context.compaction.auto: true`), PanCode runs automatic compaction asynchronously in the background when context approaches the threshold and rebases the newer conversation suffix onto the summary so active work is not blocked. Manual `/context compact` and overflow recovery stay available when `context.compaction.auto` is `false`.

```text
/context compact Keep the objective, decisions, changed files, test results, and remaining work.
```

::: result After compaction
Read the continuation. Compaction reduces history; it does not prove that the model kept every fact. If an important constraint disappears, restate it with its source.
:::

## Hand off a defined continuation

`/handoff <goal>` prepares a continuation around a stated goal. A useful goal says what the receiving session should do next and which work must stay intact.

::: prompt Example handoff goal
/handoff Fix the empty-input parser bug: keep the failing case in tests/parser.test.ts, the chosen approach of validating before tokenizing, and rerun the parser tests before finishing.
:::

Handoffs are bound to the active conversation branch and its decisions. A fork can recall earlier notes without inheriting permission to resume its parent's pending transition. Use `/tree` and `/fork` deliberately, and confirm which branch you are continuing.

To return to a session after quitting, pick its goal thread from history in `/resume`, run `pancode --resume <id>`, or run `pancode --continue`. Goal threads keep every session that advances one goal together across forks, restarts and folder changes. In the PanCode window, the vertical sidebar (`Ctrl+Shift+B`) switches between projects and live tabs.

## Recover an interrupted transition explicitly

If `/context` shows a pending handoff, use its exact ID:

```text
/context recover <handoffId> reduce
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

Run `pancode memory consolidate` (with optional `--distill`) for model-free hygiene, `pancode memory forget` to remove or expire records with a 30-day undo window (`pancode memory undo`), and `pancode memory log` to inspect the append-only decision journal.

To review past sessions in this repository while idle, opt in with `context.memory.surfaces.history: "on"` (default `"off"`). Idle Look back reads only future operator-started sessions that opted in and confirmed at close, skipping older, restricted, headless, and agent-launched sessions, and proposes grounded lessons for review.

`routes.memory` (or a [route set](/tutorials/switch-models-with-route-sets.html)) chooses where memory's model calls run, and `routes.side` acts as its group fallback. With no model route set, memory stays on rules. Turning **Proactive memory** off stops task memory, the memory section of the prompt and the `memory_note` tool.

Stored memory is not fine-tuning of the underlying model. Its value depends on selection, scope, and whether it is still relevant.

::: limits
- A summary is a model's reduction, so check it against sources when it matters.
- A handoff belongs to the branch that prepared it; a fork recalls its notes but cannot resume it.
- Only lessons influence later sessions, and a repository note can become one automatically after two other sessions demonstrate it, so check `/memory`.
:::

::: next
- [Run a research campaign and a blind arena](/tutorials/run-a-research-campaign-and-a-blind-arena.html)
- [Continuity guide](/docs/guide/context-continuity.html)
- [PanHub](/docs/guide/panhub.html)
- [How memory works](/research/memory.html)
:::
