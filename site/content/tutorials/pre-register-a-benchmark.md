Before the first measurement, write down what would count as a win, a loss or no difference. A version-1 `.pancode/validation.yaml` contract turns your thresholds and tolerances into a file you can commit.

::: note Version scope
This guide describes the version-1 `.pancode/validation.yaml` contract and `extension:research`. The contract states requirements and executes nothing; matching checks in `.pancode/verifiers.yaml` run them.
:::

::: needs
- A repository with the code to measure and input data you can checksum.
- A chat route, in the terminal or a headless run.
- An environment you can pin: compiler, flags, package versions, and node class.
:::

## Install the research extension

If you plan to run automated optimization iterations under the contract, preview and install `extension:research`:

```sh
pancode hub install extension:research --project --dry-run
pancode hub install extension:research --project
```

Read the dry run first. It shows the destination, tree digest and capability envelope before writing anything.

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

## Let a research campaign search under the contract

The contract's validators are prose until the project declares matching checks. Write them as checks in `.pancode/verifiers.yaml`, here a `bench` check whose command prints `{"step_ms": ...}` and an `accuracy` check of kind `numeric-compare` with the registered tolerance, and commit the file.

A `research` campaign can then search for improvements without moving the goalposts:

```sh
pancode research start --check bench --metric step_ms --direction min \
  --gate accuracy --max-iterations 5 --scope "src/solver/**" \
  --goal "reduce step time without changing any answer beyond the registered tolerance"
```

It first measures the base against itself and stops if that alone looks like a change, unless you pass `--allow-noisy`.

A candidate is kept only when the median improves by at least 5% (the default) with a 95% interval that excludes zero, and when every `--gate` check passes. A candidate that edits the check file or any file a check names is discarded unmeasured, so the thresholds you committed stay the ones that judge it.

::: limits
- Watch for a threshold or tolerance edited after results appeared; `git log` on `.pancode/validation.yaml` shows when thresholds changed.
- A single run on a shared machine does not establish a claim. Size repetitions to the noise.
- Findings outside the registered outcome are exploratory and need their own pre-registration.
- The contract checks process. Whether the tolerance is scientifically right is a judgment for someone who knows the field.
:::

::: next
- [Run workers on another machine with hosts](/tutorials/run-workers-on-another-machine.html)
- [Run a research campaign and a blind arena](/tutorials/run-a-research-campaign-and-a-blind-arena.html)
- [Check a change against your repository](/tutorials/check-a-change-against-your-repository.html)
- [Research campaigns and arena](/docs/guide/research-and-arena.html)
- [What would make a scientist trust an agent's change?](/research/scientific-and-hpc-workflows.html)
:::
