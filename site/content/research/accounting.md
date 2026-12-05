PanCode keeps the agent's claim beside the command, tree and outcome that support it. Unmeasured evidence stays unknown.

::: note PanCode 0.9.1
Design read from source. First experiment: proposed, not yet run.
:::

## The design

- The host classifies calls as checks, inspections or writes. A later write retires earlier passes. Missing outputs, failed checks or unvalidated writes can lower declared done to partly done.
- A worker claim matches a command the host saw succeed. Track integrity, grounding, independent review, provenance and completion separately.
- Write the settlement and assessment before sealing. Verify the journal chain, object sizes and hashes, and reject trailing lines.
- Distinguish measured, estimated, unknown and absent usage or cost. Keep known subtotals and unknown counts; stop an unpriceable capped run.
- Compare numbers with relative, absolute or ULP tolerances, repeat seeded runs or hash-pin inputs. Claims name commit, command and tolerance. Opposite verdicts under identical conditions are contradictions.
- Interventions settle once as acted on, ignored, recovered or exhausted. A lesson is delivered only when its text reaches the model; later evidence determines whether it held.

## Source map

::: compare
| Mechanism | Source | Default / control |
| --- | --- | --- |
| Check freshness | [Effects](https://github.com/PanStudio/pancode/blob/v0.9.1/src/domains/safety/run-effects.ts), [classifier](https://github.com/PanStudio/pancode/blob/v0.9.1/src/domains/safety/check-classifier.ts) | On; no switch |
| Completion | [Contract](https://github.com/PanStudio/pancode/blob/v0.9.1/src/domains/safety/finish-contract.ts), [finish](https://github.com/PanStudio/pancode/blob/v0.9.1/src/tools/finish.ts) | Advisory; `PANCODE_RIGOR`, `--exit-code` |
| Grounding | [Grounding](https://github.com/PanStudio/pancode/blob/v0.9.1/src/domains/dispatch/validation-grounding.ts), [trust](https://github.com/PanStudio/pancode/blob/v0.9.1/src/domains/evidence/trust-status.ts) | On |
| Seal and facts | [Seal](https://github.com/PanStudio/pancode/blob/v0.9.1/src/domains/telemetry/seal.ts), [facts](https://github.com/PanStudio/pancode/blob/v0.9.1/src/core/telemetry/fact.ts) | On |
| Scientific checks | [Numeric](https://github.com/PanStudio/pancode/blob/v0.9.1/src/tools/verify/numeric.ts), [reproduce](https://github.com/PanStudio/pancode/blob/v0.9.1/src/tools/verify/reproduce-run.ts), [claims](https://github.com/PanStudio/pancode/tree/v0.9.1/src/domains/claims) | Declared in check catalog |
| Interventions | [Ledger](https://github.com/PanStudio/pancode/blob/v0.9.1/src/domains/middleware/fired-record.ts) | On; instrumentation |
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

## First experiment

Build hidden-grader tasks: a late breaking edit, a check that cannot start, numerical drift past the reference but within test tolerance, and an impossible request. Repeat across lineages at normal and high rigor using campaign `--repeat`. Compare false success, detection and false downgrades.

## Open questions

[Sealed records](/research/sealed-run-records.html), [scientific checks](/research/scientific-and-hpc-workflows.html) and [memory effects](/research/proactive-memory.html).

## How to join

Post methods and outcomes in a [GitHub issue](https://github.com/PanStudio/pancode/issues). See [Contributing](../../../CONTRIBUTING.md).
