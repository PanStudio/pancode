## The question

When would a scientist accept a change? Can staged modernization pass independent checks at acceptable cost, and can an agent use a shared scheduler without wasting allocations?

## What is known so far

A version-1 `.pancode/validation.yaml` contract pins thresholds, tolerances, environment and verdicts before a study, sweep or comparison. PanHub lists `plugin:hpc` for Lmod, Spack, MPI-IO and Darshan analysis, `plugin:science-data` for dataset catalogs, and `skill:arxiv-literature` alongside `plugin:literature` and `plugin:pancite` for scholarly references.

PanCode installs without root on a login node. Agents can call Slurm, PBS, LSF or Flux clients outside the sandbox. At default autonomy the judge reviews those calls and asks if undecided. PanCode does not schedule its own workers through them.

The project store tags results outside the tree, hashes blobs up to 64 MiB on `put` (larger blobs are hashed explicitly with `store verify --hash-large`), and records provenance once. A `run_script` result names its script and inputs. There is no version history; the store was exercised only on Linux.

Campaigns can optimize one sweep point or gate candidates on every point. `research resume` continues a stopped or expired campaign within the original budget. Headless runs and workers seal their records; integrity is not scientific validity.

The [recorded temperature example](/tutorials/temperature-calibration.html) shows a small checked change, not expert acceptance or results on real solvers.

## Use PanCode on it today

```sh
pancode hub install plugin:hpc --project --dry-run
pancode hub install plugin:hpc --project
pancode store put results run-042.csv --note "baseline, 64 ranks"
pancode store verify results
```

Commit a version-1 `.pancode/validation.yaml` contract to pin tolerances before comparing against reference output. Store verification exits `1` for changed or missing files.

## Planned evaluation

Planned, not yet run.

We plan to evaluate staged ports and refactors on numerical kernels with pre-registered reference outputs and tolerances, measuring verdict accuracy, subtle numerical regression detection, and token cost across local and cluster environments.

## Directions to work on

Compare evidence with and without independent reference checks. Track stage costs, failures, and domain maintainers' judgments. On shared clusters, measure submission overhead and useful allocation.

## Build on it

Build domain-specific verification skills, tolerance checkers, or PanStore provenance workflows on top of PanCode, and share methods or proposals in a [GitHub issue](https://github.com/PanStudio/pancode/issues). See [Contributing](../../../CONTRIBUTING.md). Do not publish material you cannot share.

::: next
- [Pre-register a check](/tutorials/pre-register-a-benchmark.html)
- [Run a campaign and arena](/tutorials/run-a-research-campaign-and-a-blind-arena.html)
- [Keep results in the project store](/tutorials/keep-results-in-the-project-store.html)
- [Install on a cluster](/docs/guide/hpc-clusters.html)
- [What a seal proves](/research/sealed-run-records.html)
:::
