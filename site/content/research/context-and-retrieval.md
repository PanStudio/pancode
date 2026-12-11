## The question

Which constraints, decisions, paths and test results survive a summary? When is eviction, summarization or retention cheaper across requests? Does semantic search beat `grep` or the code map?

## What is known so far

Reduction starts at 80% of the effective window or the `context.compaction.maxTokens` ceiling (400,000 by default). `structural-v2` eviction runs before a checkpoint summary of goals, constraints, preferences, progress, decisions, next steps and critical context.

A nonshrinking summary is discarded, still billed, and not requested again automatically for identical input. Journals separate cached and fresh input. Neither size nor cost measures fidelity.

Compaction defaults on. The separate semantic index is off by default; it keeps its index locally and sends embedding requests to the configured embedding connection (local or remote) for code maps, wiki pages, approved memory, evidence and registered folders. `--qualify` checks route and vector shape, not retrieval quality.

## Why it matters

A lost constraint can look like model error, and a smaller request can cost more if it breaks the cache. Compare compaction routes set by `routes.compaction`, explicit retention instructions, thresholds and eviction policies. Test retrieval against labeled questions, tool counts and the existing search tools.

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

## Planned evaluation

Planned, not yet run.

We plan to test long sessions with planted constraints, decisions, file paths, and test results before and after forked compaction (with default versus explicit retention instructions), measuring recall accuracy by fact type alongside prompt size and cache reuse.

## Build on it

Use PanCode's compaction hooks, `/context board`, and semantic index as a foundation for custom summarization or retrieval experiments, or discuss the study in a [GitHub issue](https://github.com/PanStudio/pancode/issues). See [Contributing](../../../CONTRIBUTING.md).

::: next
- [Keep a long task on track](/tutorials/keep-long-coding-tasks-on-track.html)
- [Context continuity](/docs/guide/context-continuity.html)
- [Semantic search and recordings](/tutorials/semantic-context-and-recordings.html)
:::
