PanCode reduces context with eviction and checkpoints, and optionally searches by meaning. It measures size and cost, not which facts the model loses.

::: note PanCode 0.9.0
Compaction defaults on; beta semantic context defaults off. First experiment: proposed, not yet run.
:::

## The question

Which constraints, decisions, paths and test results survive a summary? When is eviction, summarization or retention cheaper across requests? Does semantic search beat `grep` or the code map?

## What is known so far

Reduction starts at 80% of the effective window or the `context.compaction.maxTokens` ceiling (400,000 by default). `structural-v2` eviction runs before a checkpoint summary of goals, constraints, preferences, progress, decisions, next steps and critical context.

A nonshrinking summary is discarded, still billed, and not requested again automatically for identical input. Journals separate cached and fresh input. Neither size nor cost measures fidelity.

Semantic context indexes code maps, wiki pages, approved memory, evidence and registered folders with local embeddings. `--qualify` checks route and vector shape, not retrieval quality.

## Why it matters

A lost constraint can look like model error, and a smaller request can cost more if it breaks the cache. Compare `context.compaction.model`, explicit retention instructions, thresholds and eviction policies. Test retrieval against labeled questions, tool counts and the existing search tools.

## Use PanCode on it today

Open `/context` for usage, reserve, headroom and handoff, or direct a summary:

```text
/context compact Keep the objective, decisions, changed files, test results, and remaining work.
```

```sh
pancode telemetry cache <session-id> --json
pancode telemetry cost <session-id> --json
pancode telemetry timeline <session-id> --json
pancode semantic configure --help
pancode semantic refresh
pancode semantic search "Which run produced the delayed oscillation?" --limit 5
```

[Set up a local embedding route](/tutorials/semantic-context-and-recordings.html).

## First experiment

Plant twenty facts, five of each type, early in a real long session. `/fork` before reduction and compact both branches, one with explicit retention instructions. Probe all facts without files; verify tool calls. Grade correct, wrong or missing with a second reader.

Report by fact type, model and before/after size. Repeat beyond one session. Recall on request is not use in action; similarity finds candidates, not proof.

## How to join

Share methods and outcomes in a [GitHub issue](https://github.com/PanStudio/pancode/issues), leaving out session content you cannot share. See [Contributing](../../../CONTRIBUTING.md).

::: next
- [Keep a long task on track](/tutorials/keep-long-coding-tasks-on-track.html)
- [Context continuity](/docs/guide/context-continuity.html)
- [Semantic search and recordings](/tutorials/semantic-context-and-recordings.html)
:::
