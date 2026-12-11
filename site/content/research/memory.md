## The design

- Evict stale output, superseded reads, resolved failures and used listings first. Age is last; recent turns, unresolved failures and refusals stay.
- Evict near the prefix only if savings over the next ten requests outweigh cache rewrite costs. One provider's 11.5 ratio applies to all routes.
- Keep the ledger intact. Mark removed output with tool, path, size, preview and recall command. Pin it after two recalls.
- Remove replaced results only on uncached routes; use step checkpoints on small or uncached routes. Cap the output reserve at half below 52,428 tokens.
- Use a warm prefix for summaries if byte-identical extension costs less. Checkpoints retain file hashes, line counts, latest numeric results and the exact request. Reread listed files before editing.

## Source map

::: compare
| Mechanism | Source | Default / control |
| --- | --- | --- |
| Eviction | [Policies](https://github.com/PanStudio/pancode/tree/main/src/domains/context/working-set/policies) | On; `context.workingSet.policy` |
| Cache price | [Policy](https://github.com/PanStudio/pancode/blob/main/src/domains/context/working-set/policies/cache-price.ts) | On; no switch |
| Rearm | [Pressure](https://github.com/PanStudio/pancode/blob/main/src/domains/context/fold/pressure.ts) | On; `context.workingSet.rearmFraction` |
| Recall | [Marker](https://github.com/PanStudio/pancode/blob/main/src/domains/context/working-set/marker.ts), [recall](https://github.com/PanStudio/pancode/blob/main/src/domains/context/working-set/recall.ts) | On; no switch |
| Route rules | [Fold contract](https://github.com/PanStudio/pancode/blob/main/src/domains/context/fold/contract.ts) | On; `cache.retention` |
| Summary | [Summary request](https://github.com/PanStudio/pancode/blob/main/src/engine/in-prefix-summary.ts) | On; `routes.compaction` |
| Exact facts | [Facts](https://github.com/PanStudio/pancode/blob/main/src/domains/session/compaction/exact-facts.ts), [edit guard](https://github.com/PanStudio/pancode/blob/main/src/domains/memory/compaction/stale-edit-guard.ts) | On; no switch |
:::

## The question

Does cache-priced eviction beat age alone on paid input while the task still passes?

## What is known so far

Caching is assumed even for local servers. The tool-output floor exceeds a 32K window, so tool-batch guards protect small windows. Semantic search defaults off. Fidelity is unmeasured.

## Use PanCode on it today

Open `/context`, then compare default `structural-v2` with age-only eviction:

```sh
pancode config set context.workingSet.policy age-horizon
pancode telemetry tokens --session <id> --by-source --json
```

[Keep a long task on track](/tutorials/keep-long-coding-tasks-on-track.html).

## Planned evaluation

Planned, not yet run.

We plan to compare structural eviction, age-only eviction, and no working-set eviction on multi-turn tasks long enough to trigger repeated reductions, tracking fresh input, cache rewrites, summary size, and task pass rates. Adding a toggle for cache-price weighting is part of making this layer easier to plug into and evolve.

## Open questions

[Context fidelity](/research/context-and-retrieval.html) and [memory effects](/research/proactive-memory.html).

## Build on it

Use the working-set and compaction modules as a skeleton to implement custom eviction policies or summary formats, or join the discussion in a [GitHub issue](https://github.com/PanStudio/pancode/issues). See [Contributing](../../../CONTRIBUTING.md).
