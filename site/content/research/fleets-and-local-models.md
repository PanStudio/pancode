Use one agent, compete with isolated candidates, or ask a council. Which arrangement earns its cost?

::: note PanCode 0.9.0
Fleet controls have shipped; no comparison yet. First experiment: proposed, not yet run.
:::

## The question

When do compete and council beat one agent on acceptance, time and cost? Which tasks can a workstation model finish? Does mixing strong planners and small workers help, and do diffusion models hold up on long work?

## What is known so far

Compete runs two to four candidates in scratch worktrees with a read-only judge. A review gate adds a read-only reviewer and bounded revision. Read-only councils have two to five named members with their own model, connection and thinking level; vote or synthesize with a judge. `/poll` is a one-round vote for two to five participants; `--models` spreads questions across models.

`arena run --check <id>` judges each worktree using the project's check file and its named uncommitted inputs. Sealed records give route, usage, cost and assessment, not a counterfactual. Routes can be pinned per worker or call, local or over SSH.

LM Studio, Ollama and llama.cpp report the serving window where available. Mercury diffusion works for chat and workers; long tasks are less tested. A cloud route sends input to its provider, even from a remote host.

## Use PanCode on it today

First launch offers known local servers, such as LM Studio on port 1234 or Ollama on port 11434. For a different address, choose a model server in `pancode configure`. Use a tool-calling model.

```sh
pancode run --agent <agent-id> --connection <connection-id> --output-format stream-json "<task>"
pancode telemetry cost --run <run-id> --json
pancode fleet status --json
pancode doctor
```

`--connection` and `--model` override one run. Name rosters in settings, then try `/council --synthesis judge <task>` or `/poll --models workstation,lab --options yes|no --rationale 4 Is this patch safe to merge?`.

## First experiment

Commit one seeded bug in a repository with tests. On one local model and version, run five clean trials each for a single agent and two competing candidates. Grade unchanged tests; report tokens, elapsed time, hardware and small sample. No GPU, keys or extra host are required if your local model supports tools.

## Directions to work on

Compare checked tasks across one agent, compete and council. Map failures in tool use, context and multi-file edits. Change worker pins via profiles and `fleet.concurrency`; slots are not scheduler allocations. Compare similarly priced or timed diffusion and autoregressive models.

## How to join

Post scope, methods and outcomes via [GitHub Issues](https://github.com/PanStudio/pancode/issues). See [Contributing](../../../CONTRIBUTING.md).

::: next
- [Connect a local model](/tutorials/run-on-a-local-model.html)
- [Run an arena](/tutorials/run-a-research-campaign-and-a-blind-arena.html)
- [Fleet guide](/docs/guide/fleet-dispatch.html)
- [Diffusion models](/tutorials/diffusion-models.html)
:::
