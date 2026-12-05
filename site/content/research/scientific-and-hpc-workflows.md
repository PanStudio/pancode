PanCode can fix numerical checks before an edit. Can those checks catch plausible but wrong results?

::: note PanCode 0.9.0
Skills and integrations have shipped. No study yet. First experiment: proposed, not yet run.
:::

## The question

When would a scientist accept a change? Can staged modernization pass independent checks at acceptable cost, and can an agent use a shared scheduler without wasting allocations?

## What is known so far

`experiment-protocol` pins thresholds, tolerances, environment and verdicts before a study, sweep or comparison. `scientific-modernization` verifies each stage against an external scientific reference. PanHub also lists `scientific-debugging` and `arxiv-literature`.

PanCode installs without root on a login node. Agents can call Slurm, PBS, LSF or Flux clients outside the sandbox. At default autonomy the judge reviews those calls and asks if undecided. PanCode does not schedule its own workers through them.

The project store tags results outside the tree, hashes them and records provenance once. A `run_script` result names its script and inputs. There is no version history; the store was exercised only on Linux.

Campaigns can optimize one sweep point or gate candidates on every point. `research resume` continues a stopped or expired campaign within the original budget. Headless runs and workers seal their records; integrity is not scientific validity.

The [recorded temperature example](/tutorials/temperature-calibration.html) shows a small checked change, not expert acceptance or results on real solvers.

## Use PanCode on it today

```sh
pancode hub install skill:experiment-protocol --project --dry-run
pancode hub install skill:experiment-protocol --project
pancode store put results run-042.csv --note "baseline, 64 ranks"
pancode store verify results
```

Run `/skill experiment-protocol` to pin tolerances before comparing against reference output. Store verification exits `1` for changed or missing files.

## First experiment

Take a kernel with trusted published output. Pre-register tolerances and commit them. Ask for a port or refactor; record the verdict, cost and test edits. Separately inject a subtle numerical error and record what catches it. The comparison needs no cluster; choose checks with a domain expert.

## Directions to work on

Compare evidence with and without independent reference checks. Track stage costs, failures and maintainers' judgments. On a cluster, count submissions, resubmissions and useful allocation. Follow local access and data policies.

## How to join

Post methods, tolerances and domain review in a [GitHub issue](https://github.com/PanStudio/pancode/issues). See [Contributing](../../../CONTRIBUTING.md). Do not publish material you cannot share.

::: next
- [Pre-register a check](/tutorials/pre-register-a-benchmark.html)
- [Run a campaign and arena](/tutorials/run-a-research-campaign-and-a-blind-arena.html)
- [Keep results in the project store](/tutorials/keep-results-in-the-project-store.html)
- [Install on a cluster](/docs/guide/hpc-clusters.html)
- [What a seal proves](/research/sealed-run-records.html)
:::
