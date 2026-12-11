## The question

Does a relevant lesson prevent a failure, at what cost, and when should it arrive? How often does the automatic approval gate accept a bad lesson?

## What is known so far

Memory defaults on. Task notes stay with the session; approved lessons can reach future prompts. The rules tier makes no model calls. The model tier uses `routes.memory` (or `routes.side`) and stops rather than taking `main`'s slot when unrouted. A person can approve any record; a background model never writes into the system prompt. This is [memory](/docs/guide/proactive-memory.html), not model training.

A repository lesson can auto-approve after two distinct non-author sessions demonstrate it, without contradiction or regression. It needs a command that could fail. A file quote, a trivial command or evidence shared with an approved or rejected lesson requires manual review.

`delivered` means a reminder was submitted; `held` means a later receipt satisfied its evidence (its exact command succeeded, or a read showed its quoted source while the checkout still contained it). That is evidence for the gate, not proof that the lesson caused success.

## Directions to work on

Pair sessions with and without lessons. Have a person grade auto-approvals, keeping old wider-gate records separate. Vary reminder timing at tool batches, turn end or next prompt. Compare local and chat memory routes on quality and cost.

## Use PanCode on it today

Open `/memory` for Lessons, This task, Review and Diagnostics. In Review, `a` approves and `x` rejects after confirmation. From the shell, `pancode memory` lists, approves, rejects, consolidates (`consolidate`), forgets with a 30-day undo window (`forget`, `undo`) and logs decisions (`log`).

Choose the memory route with `routes.memory` (`pancode routes set memory <target>`). Toggle proactive memory in `/settings` under Context and memory or set `context.memory.enabled: false` for one arm. Read `/usage` or `pancode usage report`.

To record redacted content, use `telemetry.mode: research`, `telemetry.research.content` and workspace consent:

```sh
pancode telemetry consent --project <dir>
```

## Planned evaluation

Planned, not yet run.

We plan to compare paired clean sessions with approved repository lessons enabled versus memory disabled on repositories with non-obvious test and build conventions, measuring repeated failures, tool calls, and token cost as we refine the lesson extraction and promotion gates.

## Build on it

Build custom memory extractors, approval gates, or retrieval hooks on PanCode's memory store, or discuss the planned study in [GitHub Issues](https://github.com/PanStudio/pancode/issues). See [Contributing](../../../CONTRIBUTING.md).

::: next
- [Keep a long task on track](/tutorials/keep-long-coding-tasks-on-track.html)
- [Proactive memory and its design mapping](/docs/guide/proactive-memory.html)
- [Sealed run records](/research/sealed-run-records.html)
:::
