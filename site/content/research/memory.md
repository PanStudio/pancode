PanCode keeps a working set, recalls removed tool output exactly and summarizes only if needed. The provider may charge more to rewrite a prefix than to keep it cached.

::: note PanCode 0.9.1
Design read from source. First experiment: proposed, not yet run.
:::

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
| Eviction | [Policies](https://github.com/PanStudio/pancode/tree/v0.9.1/src/domains/context/working-set/policies) | On; `context.workingSet.policy` |
| Cache price | [Policy](https://github.com/PanStudio/pancode/blob/v0.9.1/src/domains/context/working-set/policies/cache-price.ts) | On; no switch |
| Rearm | [Pressure](https://github.com/PanStudio/pancode/blob/v0.9.1/src/domains/context/fold/pressure.ts) | On; `context.workingSet.rearmFraction` |
| Recall | [Marker](https://github.com/PanStudio/pancode/blob/v0.9.1/src/domains/context/working-set/marker.ts), [recall](https://github.com/PanStudio/pancode/blob/v0.9.1/src/domains/context/working-set/recall.ts) | On; no switch |
| Route rules | [Fold contract](https://github.com/PanStudio/pancode/blob/v0.9.1/src/domains/context/fold/contract.ts) | On; `cache.retention` |
| Summary | [Summary request](https://github.com/PanStudio/pancode/blob/v0.9.1/src/engine/in-prefix-summary.ts) | On; `context.compaction.model` |
| Exact facts | [Facts](https://github.com/PanStudio/pancode/blob/v0.9.1/src/domains/session/compaction/exact-facts.ts), [edit guard](https://github.com/PanStudio/pancode/blob/v0.9.1/src/domains/session/compaction/stale-edit-guard.ts) | On; no switch |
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

## First experiment

Repeat one task long enough to trigger several reductions (at least forty turns), three times per arm on one model: structural, age-only and no working set. Record fresh input, cache rewrites, summaries and check results. Pricing itself still needs an on/off switch.

## Open questions

[Context fidelity](/research/context-and-retrieval.html) and [memory effects](/research/proactive-memory.html).

## How to join

Post methods and outcomes in a [GitHub issue](https://github.com/PanStudio/pancode/issues). See [Contributing](../../../CONTRIBUTING.md).
