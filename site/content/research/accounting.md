## The design

- The host classifies calls as checks, inspections or writes. A later write retires earlier passes. Missing outputs, failed checks or unvalidated writes can lower declared done to partly done.
- A worker claim matches a command the host saw succeed. Track integrity, grounding, independent review, provenance and completion separately.
- Write the settlement and assessment before sealing. Verify the journal chain, object sizes and hashes, and reject trailing lines.
- Distinguish measured, estimated, unknown and absent usage or cost. Keep known subtotals and unknown counts; `--max-cost-usd` meters priced spend and warns on unpriced routes, while `--require-priced` refuses unpriced routes up front.
- Compare numbers with relative, absolute or ULP tolerances, repeat seeded runs or hash-pin inputs. Claims name commit, command and tolerance. Opposite verdicts under identical conditions are contradictions.
- Interventions settle once as acted on, ignored, recovered or exhausted. A lesson is delivered only when its text reaches the model; later evidence determines whether it held.

## Source map

::: compare
| Mechanism | Source | Default / control |
| --- | --- | --- |
| Check freshness | [Effects](https://github.com/PanStudio/pancode/blob/main/src/domains/safety/run-effects.ts), [classifier](https://github.com/PanStudio/pancode/blob/main/src/domains/safety/check-classifier.ts) | On; no switch |
| Completion | [Contract](https://github.com/PanStudio/pancode/blob/main/src/domains/safety/finish-contract.ts), [finish](https://github.com/PanStudio/pancode/blob/main/src/tools/finish.ts) | Advisory; `PANCODE_RIGOR`, `--exit-code` |
| Grounding | [Grounding](https://github.com/PanStudio/pancode/blob/main/src/domains/dispatch/validation-grounding.ts), [trust](https://github.com/PanStudio/pancode/blob/main/src/domains/evidence/trust-status.ts) | On |
| Seal and facts | [Seal](https://github.com/PanStudio/pancode/blob/main/src/domains/telemetry/seal.ts), [facts](https://github.com/PanStudio/pancode/blob/main/src/core/telemetry/fact.ts) | On |
| Scientific checks | [Numeric](https://github.com/PanStudio/pancode/blob/main/src/tools/verify/numeric.ts), [reproduce](https://github.com/PanStudio/pancode/blob/main/src/tools/verify/reproduce-run.ts), [claims](https://github.com/PanStudio/pancode/tree/main/src/domains/claims) | Declared in check catalog |
| Interventions | [Ledger](https://github.com/PanStudio/pancode/blob/main/src/domains/middleware/fired-record.ts) | On; instrumentation |
:::

## The question

How often does the host catch unsupported completion, and how often does it lower a correct claim?

## What is known so far

The host assesses its own work, only lowering declared done. High rigor asks again. An unrecognized writer can leave an earlier pass standing. An unsigned, unkeyed seal proves integrity, not authorship; matching reruns show agreement, not correctness.

## Use PanCode on it today

```sh
pancode run --exit-code --verify "npm test" --fail-on-verify --output-format json "<task>"
pancode evidence inspect <run-id>
pancode claims
pancode telemetry verify --run <run-id>
```

Exit `1` reports incomplete work or a failed check; verification can run on another machine using the record alone. [Try a repository check](/tutorials/check-a-change-against-your-repository.html).

## Planned evaluation

Planned, not yet run.

We plan to run controlled task suites covering late breaking edits, missing checks, numerical drift, and impossible requests at normal and high rigor, measuring how often host-side check freshness catches false completion claims and how often it over-flags valid work.

## Open questions

[Sealed records](/research/sealed-run-records.html), [scientific checks](/research/scientific-and-hpc-workflows.html) and [memory effects](/research/proactive-memory.html).

## Build on it

Use PanCode's check classifiers, completion contracts, and sealed run journals as building blocks for your own verification pipelines or evaluation harnesses, or discuss the planned study in a [GitHub issue](https://github.com/PanStudio/pancode/issues). See [Contributing](../../../CONTRIBUTING.md).
