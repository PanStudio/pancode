## The question

When do compete and council beat one agent on acceptance, time and cost? Which tasks can a workstation model finish? Does mixing strong planners and small workers help, and do diffusion models hold up on long work?

## What is known so far

Compete runs two to four candidates in scratch worktrees with a read-only judge. A review gate adds a read-only reviewer and bounded revision. Read-only councils have two to five named members with their own model, connection and thinking level; vote or synthesize with a judge. `/poll` is a one-round vote for two to five participants; `--models` spreads questions across models.

`arena run --check <id>` judges each worktree using the project's check file and its named uncommitted inputs. Sealed records give route, usage, cost and assessment, not a counterfactual. Routes can be pinned per worker or call, local or over SSH.

LM Studio, Ollama and llama.cpp report the serving window where available. Mercury diffusion works for chat and workers; long tasks are less tested. A cloud route sends input to its provider, even from a remote host.

## Use PanCode on it today

First launch offers known local servers, such as LM Studio on port 1234 or Ollama on port 11434. For a different address, choose a model server in `pancode configure`. Use a tool-calling model.

```sh
pancode run --agent <agent-id> --route <agent-id>=<connection-id> --output-format stream-json "<task>"
pancode telemetry cost --run <run-id> --json
pancode fleet status --json
pancode doctor
```

`--route`, `--routes` and `--model` override one run. Name rosters in settings, then try `/council --synthesis judge <task>` or `/poll --models workstation,lab --options yes|no --rationale 4 Is this patch safe to merge?`.

## Planned evaluation

Planned, not yet run.

We plan to run paired trials comparing a single agent, reviewed builders, and competing candidates across local and cloud models on fixed repositories with independent test suites, publishing pass rates, elapsed time, and token cost once those runs finish.

## Directions to work on

Compare checked tasks across one agent, compete, and council. Map failures in tool use, context, and multi-file edits. Experiment with worker routing via `routes` and `routeSets` and concurrency caps via `fleet.concurrency`, or compare similarly priced diffusion and autoregressive models.

## Build on it

Use PanCode's dispatch, arena, and fleet layers as a skeleton for multi-agent scheduling or local-model orchestration research, and share ideas in [GitHub Issues](https://github.com/PanStudio/pancode/issues). See [Contributing](../../../CONTRIBUTING.md).

::: next
- [Connect a local model](/tutorials/run-on-a-local-model.html)
- [Run an arena](/tutorials/run-a-research-campaign-and-a-blind-arena.html)
- [Fleet guide](/docs/guide/fleet-dispatch.html)
- [Diffusion models](/tutorials/diffusion-models.html)
:::
