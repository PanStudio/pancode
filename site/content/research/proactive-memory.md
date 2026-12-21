## The question

Does a relevant lesson prevent a failure, at what cost, and when should it arrive? How often does the automatic approval gate accept a bad lesson?

## What is known so far

In PanCode 0.9.13, proactive memory defaults on. Task notes stay with the session; approved lessons reach future prompts. The rules tier makes no model calls; the model tier uses `routes.memory` (or `routes.side`) and stops rather than taking `main`'s slot when unrouted. Background models never write system prompts; this is [memory](/docs/guide/proactive-memory.html), not training.

A repository lesson can auto-approve after two distinct non-author sessions demonstrate it, without contradiction or regression. It needs a command that could fail. A file quote, a trivial command, or evidence shared with an approved or rejected lesson requires manual review.

Idle Look back (`context.memory.surfaces.history`, default `off`) reviews only future opted-in, closed, cleanly confirmed, unrestricted operator sessions. It checks `meta.json` before reading any transcript bytes, so older sessions and flow-restricted or non-operator runs stay unread. See [lookback.ts](https://github.com/PanStudio/pancode/blob/main/src/domains/session/lookback.ts) and [history-review.ts](https://github.com/PanStudio/pancode/blob/main/src/domains/memory/history-review.ts).

`delivered` means a reminder was submitted; `held` means a later receipt satisfied its evidence (its exact command succeeded, or a read showed its quoted source while the checkout still contained it). That is evidence for the gate, not proof that the lesson caused success.

## Directions to work on

Pair sessions with and without lessons. Have a person grade auto-approvals, keeping old wider-gate records separate. Vary reminder timing at tool batches, turn end or next prompt. Compare local and chat memory routes on quality and cost.

## Use PanCode on it today

Open `/memory` for Lessons, This task, Review and Diagnostics. In Review, `a` approves and `x` rejects after confirmation. From the shell, `pancode memory` lists, approves, rejects, consolidates (`consolidate`), forgets with a 30-day undo window (`forget`, `undo`) and logs decisions (`log`).

Choose the memory route with `routes.memory` (`pancode routes set memory <target>`). Toggle proactive memory in `/settings` under Context and memory, set `context.memory.enabled: false` for one arm, or opt into closed-session Look back with `context.memory.surfaces.history: on`. Read `/usage` or `pancode usage report`.

To record redacted content, use `telemetry.mode: research`, `telemetry.research.content` and workspace consent:

```sh
pancode telemetry consent --project <dir>
```

## Build on it

Build custom memory extractors, approval gates, or retrieval hooks on PanCode's memory store, or share ideas in [GitHub Issues](https://github.com/PanStudio/pancode/issues). See [Contributing](../../../CONTRIBUTING.md).

::: next
- [Keep a long task on track](/tutorials/keep-long-coding-tasks-on-track.html)
- [Proactive memory and its design mapping](/docs/guide/proactive-memory.html)
- [Sealed run records](/research/sealed-run-records.html)
:::
