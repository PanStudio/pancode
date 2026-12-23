## What leaves the prompt

When Panos reads a file again after an edit, the first copy may be useless. Removing it can still cost more than keeping it if the provider must process everything after it again.

PanCode 0.9.14 uses `structural-v2` by default. It looks for superseded reads and resolved failures before it considers age. On cached routes, [cache-price.ts](../../../src/domains/context/working-set/policies/cache-price.ts) weighs the cost of rewriting the cache against future reads. Forced reductions skip that calculation.

## Recover a result

Open `/context` during a [long task](/tutorials/keep-long-coding-tasks-on-track.html). When PanCode replaces a tool result with a marker, use `/context recall <ref>` with the marker's reference. [recall.ts](../../../src/domains/context/working-set/recall.ts) reads the saved result, even if the file has since changed.

## Planned evaluation

**Planned, not yet run.** We'll repeat tasks that fill the context window, changing `context.workingSet.policy` in `settings.yaml` from `structural-v2` to `age-horizon`. We'll compare fresh input, cache rewrites and summary size, and check whether the final patches pass the same tests.

[Suggest a task](https://github.com/panmorphic/pancode/issues) where an old result matters later, or [contribute a case](../../../CONTRIBUTING.md) that tests what [survives a summary](/research/context-and-retrieval.html).
