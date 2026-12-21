# Built-in and custom agents

See the agents you can dispatch and add your own.

## See the agents

List the agents available in this project, then pick one for the job. Its Markdown recipe declares the tools it may use, its budget and what it must return.

```sh
pancode agents
pancode agents validate
pancode run --agent coder "<task>"
```

`pancode agents` lists the agents you can run, including `architect`, `coder`, `debugger`, `documenter`, `git-master`, `reviewer`, `tester`, and `verifier`. `/run` dispatches one from a session. Add `--read-only` to keep one dispatch from changing anything; work it delegates is read-only too.

Helper agents such as Scout are dispatched by the main agent, and `pancode agents --all` lists them. You cannot start them directly.

## Shipped agents

| Agent | Use it to | Edits files |
| --- | --- | --- |
| `architect` | Design a change or cut a plan into a sprint | Plan file only |
| `coder` | Make a bounded change, repair, or refactor | Yes |
| `debugger` | Diagnose failing code, tests, or runs | No |
| `documenter` | Write docs and examples from source | Yes |
| `git-master` | Commits, worktrees, merges, pull requests | Yes |
| `reviewer` | Judge one diff or change against its acceptance criteria | No |
| `tester` | Add deterministic regression tests | Yes |
| `verifier` | Run test, lint, build, and review gates | No |
| `wiki-writer` | Plan a wiki or write one page | Yes |
| `wiki-repair` | Fix one wiki draft's diagnostics | Yes |

When the main agent dispatches without naming an agent, the job picks one: inspecting goes to `scout`, reviewing a diff to `reviewer`, running checks to `verifier`, diagnosing a failure to `debugger`, adding tests to `tester`, implementing to `coder`, and documentation to `documenter`.

## Coordinate parallel agents

Parallel `architect` dispatches resolve separate plan paths strictly under `.pancode/artifacts/` from `intent.expected_outputs` or `intent.write_roots`, preventing false writer conflicts across concurrent design plans.

Workers and sessions in the same trusted Git workspace share findings, claims, releases, reviews, messages, previews, and submissions through workspace ledgers. Coordinator-only entries, claim ownership, blinded compete slots, and one-hop task control stay isolated.

Urgent mail from a direct creator or the operator aborts foreground `bash` and `run_script` calls, returning partial output (`abortCause: "urgent-mail"`) without cancelling the turn. Sessions publish metadata-only `active-tool.json` snapshots so `agents list` and `agents status` report elapsed time, output bytes, silence age, and a progress check cue after 120 seconds of silence.

## Add your own

Put a recipe at `.pancode/agents/<id>.md` for one project, or in the `agents` folder of your PanCode config directory for yourself. The file name is the agent's id, and when a user recipe and a project recipe share an id, the project one wins. Run `pancode agents validate` after an edit.

A recipe must declare every required key, and `audience` must be `custom`:

```md
---
version: 1
name: My Agent
description: Focused local review helper.
tools:
  required: [read, artifact]
  optional: [grep, find, ls, git]
skills: []
audience: custom
category: quality
capabilityClass: artifact-write
latencyClass: balanced
projectContextTier: bounded
budget: {toolCalls: 20, readReserve: 4, synthesis: true}
resultContract: {kind: artifact-report}
tags: [review]
---

You are My Agent. Inspect only the requested area. Never edit files.
```

The body is the agent's instructions. Model and connection are chosen at dispatch, not in the recipe. Start it with `pancode run --agent my-agent "Review the parser change."`. A user recipe may replace a shipped agent such as `coder`; a project recipe cannot.

## What validation rejects

`pancode agents validate` checks project and user recipes and skills, and the fleet bindings in `.pancode/settings.local.yaml`. It prints each problem as a `file: field: message` line and exits 1 when there is any.

Validation rejects an unknown or missing key, an audience other than `custom`, a `budget` whose `readReserve` is not below `toolCalls`, an unresolved skill, and tools that break `capabilityClass`, such as a `verification` agent that uses `bash`. A rejected recipe is not loaded.
