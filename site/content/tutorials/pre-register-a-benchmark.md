Before the first measurement, write down what would count as a win, a loss or no difference. A version-1 `.pancode/validation.yaml` contract turns your thresholds and tolerances into a file you can commit.

::: note Version scope
This guide describes the version-1 `.pancode/validation.yaml` contract. The contract states requirements and executes nothing; matching checks in `.pancode/verifiers.yaml` run them.
:::

::: needs
- A repository with the code to measure and input data you can checksum.
- A chat route, in the terminal or a headless run.
- An environment you can pin: compiler, flags, package versions, and node class.
:::

## Draft a pre-registration contract

::: prompt Example
Write a version-1 .pancode/validation.yaml contract to compare the new solver against the current one on data/mesh-256.h5 for step time and accuracy. Pin tolerances, environment details and input checksums, then stop so I can review it.
:::

The contract goes in `.pancode/validation.yaml`, or `VALIDATION.md` at the repository root. A YAML contract that parses raises the repository's rigor to high, so a claim that the work is done must carry validation evidence or state a limitation. `VALIDATION.md` is read as advice and does not raise rigor.

## Review the contract

This is the step that matters, and it is yours. Check that the contract has each of these:

- **Outcome**: one sentence, with a number.
- **Thresholds**: a minimum below which the result is refuted, a target, and a stretch.
- **Tolerances**: absolute or relative, stated per metric. A bare `1e-6` is not a tolerance.
- **Environment pin**: compiler and flags, versions, node class, and scheduler context.
- **Input identity**: paths with checksums.
- **Verdict conditions**: what makes the result confirmed, refuted, or inconclusive.

Commit it before measuring anything, so the history shows it came first. In a headless run nobody can answer questions, so ask Panos to record unstated details as explicit assumptions. Read those assumptions closely.

## Run it

Capture a baseline under the pinned environment, then change one independent variable per run, and record job ids and node lists where a scheduler is involved. Compare results against the registered thresholds only.

::: result What you should see
A verdict of confirmed, refuted, or inconclusive against the numbers you committed, with any deviation logged next to the result. Rejected approaches go in a dead-ends ledger. A refuted result plus a ledger entry is a successful experiment.
:::

## Turn the thresholds into checks

The contract's validators are prose until the project declares matching checks. Write them as checks in `.pancode/verifiers.yaml`, such as an `accuracy` check of kind `numeric-compare` with the registered tolerance, and commit the file before you measure.

::: limits
- Watch for a threshold or tolerance edited after results appeared; `git log` on `.pancode/validation.yaml` shows when thresholds changed.
- A single run on a shared machine does not establish a claim. Size repetitions to the noise.
- Findings outside the registered outcome are exploratory and need their own pre-registration.
- The contract checks process. Whether the tolerance is scientifically right is a judgment for someone who knows the field.
:::

::: next
- [Run workers on another machine with hosts](/tutorials/run-workers-on-another-machine.html)
- [Check a change against your repository](/tutorials/check-a-change-against-your-repository.html)
- [Quality policy guide](/docs/guide/quality-policy.html)
- [What would make a scientist trust an agent's change?](/research/scientific-and-hpc-workflows.html)
:::
