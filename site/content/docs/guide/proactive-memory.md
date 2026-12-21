# Memory and lessons

See what PanCode remembers, approve lessons, or turn memory off.

## What memory does

Open `/memory` to inspect the requirements, environment facts and failed attempts kept for this task. Memory starts on with background lessons (`side`) and model-assisted corrections and bank upkeep (`model`); set those surfaces to `rules` for rule-only mode with no model calls. Model steps use your chat connection unless you assign a separate one.

## Notes have to be demonstrated

What PanCode keeps across sessions is a note: a claim bound to a command that succeeded or a file that was read. The agent writes one with the `memory_note` tool, and a failed command followed by its fix is filed by rule. A note becomes a lesson only after two other sessions demonstrate it, or after you approve it.

A stored lesson is checked once per session before it is delivered. If its command no longer resolves, or the text it quotes has left the file, PanCode withholds it. A lesson you approved keeps its approval and is named in a notice.

## See and approve lessons

Open `/memory` to see the lessons this session can reach, pending and rejected records beside approved ones, and what each one concerns. From the shell:

```sh
pancode memory list
pancode memory approve <memoryId>
pancode memory reject <memoryId>
pancode memory consolidate
```

`memory consolidate` merges records of the same claim, demotes lessons that no longer hold and drops automatic notes with no evidence. It makes no model call and never touches a record you approved or rejected. `memory list --approved-by operator` or `--approved-by guardian` lists approved records by who approved them.

`/memory` also shows the current tier, the live bank, and the last twenty memory steps with their trigger, decision, and latency. That history is the only place a skipped step or a timeout appears. In `/memory`, press `p` on a selected row to propose it for review at repository scope, or `g` for global scope.

A lesson reaches the agent in the `# Memory` section of the prompt and, by default, as a reminder at a decision point: a failed command, a missing check, a touched file or the task of the turn.

Idle Look back (`context.memory.surfaces.history`, `off` by default) reviews future opted-in closed sessions for new lessons when set to `on`. Older sessions without lookback metadata are ineligible, and zero transcript bytes are read for ineligible, unclosed, headless, or flow-restricted sessions.

## Turn it off or route it elsewhere

Set `context.memory.enabled: false`, or use `/settings` → **Context and memory** → **Proactive memory**. Off means off: the `# Memory` section leaves main and worker prompts, and history review reads nothing from a session that ran with memory off. To run memory on its own route, set `routes.memory` with `/routes` or `pancode routes set memory <target>`.

## Settings

All keys live under `context.memory` in `settings.yaml`, and `/settings` → **Context and memory** has rows for them.

| Key | Default | Effect |
| --- | --- | --- |
| `enabled` | `true` | Turns memory on or off. |
| `surfaces.lessons` | `side` | Who writes notes: `off`, `rules`, `agent` or `side`. |
| `surfaces.delivery` | `decision` | How lessons reach the agent: `off`, `section`, `decision` or `broadcast`. |
| `surfaces.correct`, `surfaces.bank` | `model` | `rules` keeps corrections or bank upkeep rule-only; `model` uses the memory route. |
| `surfaces.history` | `off` | `on` reviews future opted-in closed sessions for lessons while idle; ineligible, unclosed, headless, and flow-restricted sessions are never read. |
| `sideShare` | `0.15` | Caps automatic memory calls at a share of the session's main output; `0` removes the cap. |
| `cadenceToolCalls` | `10` | Completed tools between model steps under `surfaces.bank: model`. |
| `trajectorySteps` | `8` | Recent tool steps a background step reads. |
| `maxOutputTokens` | `2000` | Bounds the bank context and the reminder. |
| `timeoutMs` | `60000` | Time limit for one background step. |

## Home map and background compaction

The opt-in per-machine Home map (`context.homeMap.enabled`, `false` by default, with `ignore` and `extraRoots`) saves a bounded folder index in `home-map.json` (mode `0600`). When enabled, it supplies orientation context, start-screen project suggestions, and folder completions for `/cwd`.

Automatic compaction (`context.compaction.auto`, `true` by default) starts summarization asynchronously on a frozen prefix snapshot while foreground turns continue, applies at clean turn or tool boundaries, and rebases newer turns. See [Save and resume work](/docs/guide/context-continuity.html) for manual compaction and handoff recovery.

## Choose a cheap or local background model

Memory reads a short trajectory and writes a bounded result, so a small model usually suffices. Set `routes.memory` (or `routes.side`) with an optional `:thinking` suffix; without one, memory asks for thinking off.

```yaml
routes:
  memory: memory-dedicated/memory-profile/qwen3.5-4b
```

These IDs are examples; check yours with `pancode connections --probe`, or run `pancode routes set memory <connection>/<model>`. Locally, both models and their caches must fit in memory.

## Cost and budget

A step is checked against its route's cost before any request leaves, so a skipped step costs nothing. Metered routes stop at `safety.limits.sessionCostUsd`, subscription routes wait out a near-full quota window, and free routes need an open request slot.

After a session's first three automatic memory calls, `sideShare` also holds memory output to 15% of main output. Steps appear as `memory steps` in `/usage`.

Memory gives reminders; it does not replace reading the code or running the checks. See the full guide for how reminders are selected and when a lesson is promoted.
