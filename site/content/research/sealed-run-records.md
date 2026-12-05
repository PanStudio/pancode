A finished PanCode run seals its settlement, result and assessment. Can someone else use that record to check a claim?

::: note PanCode 0.9.0
Run records have shipped. No reproducibility study yet. First experiment: proposed, not yet run.
:::

## The question

How far apart are repeated runs? Which facts explain the difference, which claims can a reader verify without rerunning, and can sealed records support a controlled study?

## What is known so far

The SHA-256 chain covers the journal plus segment and object sizes and hashes. Offline verification detects damage and partial edits. An unkeyed, unsigned seal proves neither authorship, correctness nor repeatability; someone with the files can reseal them.

Missing counts stay unknown, refused or dropped entries leave gaps, and separate trust readings include grounding in observed commands.

::: compare
| Profile | Scope |
| --- | --- |
| `content-free` | Default, no captured content |
| `structural` | Prompt and tool-schema manifests |
| `report` | Structural with anonymized connection IDs |
| `research` | Captured content under consent |
:::

Sharing reapplies best-effort redaction; below `research`, fields are allowlisted and identities anonymized.

## Why it matters

Later studies need a baseline for variance, an intact record and a way to see missing data. Compare signed or published digests for provenance, test what a reader can infer from each profile, or build a paired analysis from JSON. PanCode has no comparison tool.

## Use PanCode on it today

```sh
pancode run --agent <agent-id> --output-format stream-json "<task>"
pancode telemetry inspect --run <run-id> --json
pancode telemetry cost --run <run-id> --json
pancode telemetry verify --run <run-id>
pancode fleet verify <run-id> --json
```

`pancode agents` lists agents. Supported local and OpenAI-compatible routes take `--temperature`. The stream ends in a result frame. `fleet verify` also reads the settlement and names mismatches.

```sh
pancode telemetry share --run <run-id> --profile content-free --dry-run
pancode telemetry share --run <run-id> --profile content-free --out run.tar.gz
pancode telemetry verify run.tar.gz
```

Nothing uploads. Read the dry run; `pancode telemetry import run.tar.gz` verifies and places the archive. For more content, enable `telemetry.mode: research`, choose `telemetry.research` flags and run `pancode telemetry consent --project <dir>`. The 256 MiB session cap leaves a gap on refusal.

## First experiment

Fix a testable task, baseline commit, model, route and PanCode version. Run ten clean checkouts; set `--temperature 0` where supported and optionally repeat without it. Report median and range for calls, tokens, cost, duration and test results, with stop reasons.

Give a colleague two `content-free` archives and the table. Record what verifies and what needs trust. A local route avoids API spend; a second machine tests the archive.

## How to join

Share methods and the small sample in a [GitHub issue](https://github.com/PanStudio/pancode/issues). Read [Contributing](../../../CONTRIBUTING.md). Never attach someone else's content without agreement.

::: next
- [Inspect a run](/tutorials/see-what-a-session-cost-and-what-a-run-did.html)
- [Decision models](/research/system-one-decisions.html)
- [Research index](/research.html)
:::
