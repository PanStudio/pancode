## The design

Read from the PanCode 0.9.13 source tree.

- Evict stale output, superseded reads, resolved failures, and used listings first. Age is last; recent turns, unresolved failures, and refusals stay.
- Evict near the prefix only when savings over the next ten requests outweigh cache rewrite costs. Head pricing derives the rewrite-to-read ratio from each route's cache multipliers (capped at 20), skips head pricing when prompt caching is off or reduction is forced, and falls back to 11.5 when route rates are omitted or unpriced.
- Keep the ledger intact. Mark removed output with tool, path, size, preview, and recall command. Pin it after two recalls.
- Remove replaced results only on uncached routes; use step checkpoints on small or uncached routes. Cap the output reserve at half below 52,428 tokens.
- Soft pre-compaction can summarize a frozen prefix snapshot asynchronously in the background while foreground turns continue, rebasing the suffix onto the checkpoint at clean boundaries. Warm prefixes can host summaries when byte-identical extension costs less; checkpoints keep file hashes, line counts, latest numeric results, and the exact request, and the edit guard requires rereading listed files before editing.
- Opt-in idle Look back reviews only future opted-in, closed, unrestricted operator sessions, gating on `meta.json` before reading any transcript bytes. An opt-in per-machine Home map scans home and extra roots under depth, entry, and time budgets for prompt orientation and `/cwd` completions.

## Source map

::: compare
| Mechanism | Source | Default / control |
| --- | --- | --- |
| Eviction | [Policies](https://github.com/PanStudio/pancode/tree/main/src/domains/context/working-set/policies) | On; `context.workingSet.policy` |
| Cache price | [Contract](https://github.com/PanStudio/pancode/blob/main/src/domains/context/working-set/contract.ts), [policy](https://github.com/PanStudio/pancode/blob/main/src/domains/context/working-set/policies/cache-price.ts) | On; route-aware, no switch |
| Rearm | [Pressure](https://github.com/PanStudio/pancode/blob/main/src/domains/context/fold/pressure.ts) | On; `context.workingSet.rearmFraction` |
| Recall | [Marker](https://github.com/PanStudio/pancode/blob/main/src/domains/context/working-set/marker.ts), [recall](https://github.com/PanStudio/pancode/blob/main/src/domains/context/working-set/recall.ts) | On; no switch |
| Route rules | [Fold contract](https://github.com/PanStudio/pancode/blob/main/src/domains/context/fold/contract.ts) | On; `cache.retention` |
| Summary & background compaction | [Summary request](https://github.com/PanStudio/pancode/blob/main/src/engine/in-prefix-summary.ts), [auto](https://github.com/PanStudio/pancode/blob/main/src/domains/session/compaction/auto.ts), [turn context](https://github.com/PanStudio/pancode/blob/main/src/session-control/turn-context/auto-compact.ts), [flow](https://github.com/PanStudio/pancode/blob/main/src/domains/memory/compaction/flow.ts) | On; `context.compaction.auto`, `routes.compaction` |
| Exact facts | [Facts](https://github.com/PanStudio/pancode/blob/main/src/domains/session/compaction/exact-facts.ts), [edit guard](https://github.com/PanStudio/pancode/blob/main/src/domains/memory/compaction/stale-edit-guard.ts) | On; no switch |
| Idle Look back | [Look back](https://github.com/PanStudio/pancode/blob/main/src/domains/session/lookback.ts), [history review](https://github.com/PanStudio/pancode/blob/main/src/domains/memory/history-review.ts) | Off; `context.memory.surfaces.history` |
| Home map | [Home map](https://github.com/PanStudio/pancode/blob/main/src/domains/context/home-map.ts) | Off; `context.homeMap.enabled` |
:::

## The question

Does cache-priced eviction beat age alone on paid input while the task still passes?

## What is known so far

Unpriced local prefix caches fall back to the default rewrite ratio, and tool-batch guards protect small windows where the tool-output floor exceeds 32K tokens. Background pre-compaction applies only above the minimum window and token floors. Semantic search, idle Look back, and Home map default off. Summary fidelity remains unmeasured.

## Use PanCode on it today

Open `/context`, then compare default `structural-v2` with age-only eviction:

```sh
pancode config set context.workingSet.policy age-horizon
pancode telemetry tokens --session <id> --by-source --json
```

[Keep a long task on track](/tutorials/keep-long-coding-tasks-on-track.html).

## Planned evaluation

Planned, not yet run.

We plan to compare two working-set eviction rules on multi-turn tasks long enough to trigger repeated reductions, tracking fresh input, cache rewrites, summary size, and task pass rates.

## Open questions

[Context fidelity](/research/context-and-retrieval.html) and [memory effects](/research/proactive-memory.html).

## Build on it

Use the working-set and compaction modules as a skeleton to implement custom eviction policies or summary formats, or join the discussion in a [GitHub issue](https://github.com/PanStudio/pancode/issues). See [Contributing](../../../CONTRIBUTING.md).
