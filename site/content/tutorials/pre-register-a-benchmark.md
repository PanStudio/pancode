::: needs
- A repository with the code to measure and input data you can checksum.
- A chat route, in the terminal or a headless run.
- An environment you can pin: compiler, flags, package versions, and node class.
:::

::: steps Agree on what counts as a pass
### Draft a pre-registration contract

::: prompt Example
Write a version-1 .pancode/validation.yaml contract to compare the new solver against the current one on data/mesh-256.h5 for step time and accuracy. Pin tolerances, environment details and input checksums, then stop so I can review it.
:::

The contract goes in `.pancode/validation.yaml`, or `VALIDATION.md` at the repository root. A YAML contract that parses raises the repository's rigor to high, so a claim that the work is done must carry validation evidence or state a limitation. `VALIDATION.md` is read as advice and does not raise rigor.

### Review the contract

Before committing `.pancode/validation.yaml`, check each field:

- **Outcome**: one sentence, with a number.
- **Thresholds**: a minimum below which the result is refuted, a target, and a stretch.
- **Tolerances**: absolute or relative, stated per metric. A bare `1e-6` is not a tolerance.
- **Environment pin**: compiler and flags, versions, node class, and scheduler context.
- **Input identity**: paths with checksums.
- **Verdict conditions**: what makes the result confirmed, refuted, or inconclusive.

Commit it before measuring anything, so the history shows it came first. In a headless run nobody can answer questions, so ask Panos to record unstated details as explicit assumptions. Read those assumptions closely.

::: capture tui-experiment-contract
:::

### Turn the thresholds into checks

The contract does not execute commands. Declare matching checks in `.pancode/verifiers.yaml`. For example, give an `accuracy` check of kind `numeric-compare` the tolerance you registered. Commit both files before the first run.
:::

## Measure one change

Capture a baseline in the pinned environment. Change one variable per run and record job IDs and node lists if you use a scheduler. Compare results with the committed thresholds. Report the outcome as confirmed, refuted or inconclusive and record any deviations.

If the benchmark prints a metric you want to improve, use `/climb` with a correctness check. Review the winning change before accepting it.

::: limits
- Watch for a threshold or tolerance edited after results appeared; `git log` on `.pancode/validation.yaml` shows when thresholds changed.
- A single run on a shared machine does not establish a claim. Size repetitions to the noise.
- Findings outside the registered outcome are exploratory and need their own pre-registration.
- The contract checks process. Whether the tolerance is scientifically right is a judgment for someone who knows the field.
:::
