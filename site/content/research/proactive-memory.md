PanCode keeps bounded knowledge, attempts and diagnoses for a task, separate from approved lessons that survive sessions. Do those lessons stop repeated mistakes?

::: note PanCode 0.9.0
Memory ships on by default. Effects unmeasured. First experiment: proposed, not yet run.
:::

## The question

Does a relevant lesson prevent a failure, at what cost, and when should it arrive? How often does the automatic approval gate accept a bad lesson?

## What is known so far

The [memory guide](/docs/guide/proactive-memory.html) maps PanCode's adaptation of Wu et al. (2026). The rules tier makes no model calls. In 0.9.0 the default model tier used the memory route or chat. Eligible approved records can reach a prompt; a person can approve any record. A background model never writes into the system prompt. Memory does not train the model.

A repository lesson can auto-approve after two distinct non-author sessions demonstrate it, without contradiction or regression. It needs a command that could fail. A file quote, a trivial command or evidence shared with an approved or rejected lesson requires manual review.

`delivered` means a reminder was submitted; `held` means its exact command later succeeded. That is evidence for the gate, not evidence that the lesson caused success.

## Directions to work on

Pair sessions with and without lessons. Have a person grade auto-approvals, keeping old wider-gate records separate. Vary reminder timing at tool batches, turn end or next prompt. Compare local and chat memory routes on quality and cost.

## Use PanCode on it today

Open `/memory` for Lessons, This task, Review and Diagnostics. In Review, `a` approves and `x` rejects after confirmation. The shell's `pancode memory` lists, approves, rejects and prunes.

In `/settings`, choose the memory connection and model under Context and memory. Toggle proactive memory there or set `context.memory.enabled: false` for one arm. Read `/usage` or `pancode usage report`.

To record redacted content, use `telemetry.mode: research`, `telemetry.research.content` and workspace consent:

```sh
pancode telemetry consent --project <dir>
```

## First experiment

Seed a repository where the obvious test fails and a documented command works. Commit the baseline. Teach it once, approve the proposed lesson if any, and report if none appears.

Run five clean sessions per arm on a fixed model and version: lesson available versus memory disabled. Compare repeated failures, calls and `pancode telemetry cost <session-id> --json`. Use isolated `PANCODE_HOME`; a local route avoids API spend.

## How to join

Share methods, the lesson and the small sample via [GitHub Issues](https://github.com/PanStudio/pancode/issues). See [Contributing](../../../CONTRIBUTING.md).

::: next
- [Keep a long task on track](/tutorials/keep-long-coding-tasks-on-track.html)
- [Proactive memory and its design mapping](/docs/guide/proactive-memory.html)
- [Sealed run records](/research/sealed-run-records.html)
:::
