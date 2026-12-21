## The question

Which constraints, decisions, paths and test results survive a summary? When is eviction, summarization or retention cheaper across requests? Does semantic search beat `grep` or the code map?

## What is known so far

In PanCode 0.9.13, reduction starts at `context.compaction.threshold` (0.8 by default) of the effective window or the `context.compaction.maxTokens` ceiling (400,000 by default). `structural-v2` eviction runs first, pricing head evictions from each route's cache multipliers ([cache-price.ts](https://github.com/PanStudio/pancode/blob/main/src/domains/context/working-set/policies/cache-price.ts)) before a checkpoint summary of goals, constraints, preferences, progress, decisions, next steps, and critical context.

With `context.compaction.auto` on (default `true`), soft pre-compaction can summarize a frozen prefix snapshot asynchronously in the background while foreground turns continue, rebasing the suffix onto the checkpoint at clean boundaries ([auto.ts](https://github.com/PanStudio/pancode/blob/main/src/domains/session/compaction/auto.ts), [auto-compact.ts](https://github.com/PanStudio/pancode/blob/main/src/session-control/turn-context/auto-compact.ts), [flow.ts](https://github.com/PanStudio/pancode/blob/main/src/domains/memory/compaction/flow.ts)). A nonshrinking summary is discarded, billed, and not re-requested automatically for identical input.

Journals separate cached and fresh input, yet neither size nor cost measures fidelity. The semantic index defaults off, keeps its index locally, and embeds code maps, wiki pages, approved memory, evidence, and registered folders (`--qualify` checks route and vector shape, not quality). An opt-in Home map (`context.homeMap.enabled`, default `false`; [home-map.ts](https://github.com/PanStudio/pancode/blob/main/src/domains/context/home-map.ts)) adds bounded orientation and `/cwd` completions.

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

## Build on it

Use PanCode's compaction hooks, `/context board`, and semantic index as a foundation for custom summarization or retrieval experiments, or share ideas in a [GitHub issue](https://github.com/PanStudio/pancode/issues). See [Contributing](../../../CONTRIBUTING.md).

::: next
- [Keep a long task on track](/tutorials/keep-long-coding-tasks-on-track.html)
- [Context continuity](/docs/guide/context-continuity.html)
- [Semantic search and recordings](/tutorials/semantic-context-and-recordings.html)
:::
