## The question

When would a scientist accept a change? Can staged modernization pass independent checks at acceptable cost, and can an agent use a shared scheduler without wasting allocations?

## What is known so far

In PanCode 0.9.13, a version-1 `.pancode/validation.yaml` contract pins thresholds, tolerances, environment, and verdicts before a study, sweep, or comparison. PanHub lists `plugin:hpc` for Lmod, Spack, MPI-IO, and Darshan analysis, `plugin:science-data` for dataset catalogs, and `skill:arxiv-literature` alongside `plugin:literature` and `plugin:pancite` for scholarly references.

PanCode installs without root on a login node: the Linux x64 bundle brings its own Node.js 24 on glibc 2.28 or newer, while npm installs require Node.js 24.7.0 or newer (excluding 26.0.0 through 26.15.0). Agents can call Slurm, PBS, LSF, or Flux clients outside the sandbox under safety-judge review; PanCode does not schedule workers through them.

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
