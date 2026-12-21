## The question

How far apart are repeated runs? Which facts explain the difference, which claims can a reader verify without rerunning, and can sealed records support a controlled study?

## What is known so far

In PanCode 0.9.13, the SHA-256 chain covers the journal plus segment and object sizes and hashes. Offline verification detects damage and partial edits. An unkeyed, unsigned seal proves neither authorship, correctness, nor repeatability; someone with the files can reseal them.

For detached SSH worker runs, deletion authority now relies on an Ed25519 post-seal receipt signed only after reading back and verifying the local sealed journal, `sealed.json`, `bundle.json`, and unique `run.settled` binding on disk ([delivery-receipt.ts](https://github.com/PanStudio/pancode/blob/main/src/domains/dispatch/delivery-receipt.ts)).

Prefix-cache physics telemetry extends beyond main turns to native workers, side calls, and extensions, recording per-scope cache verdicts and divergent sections ([cache-physics.ts](https://github.com/PanStudio/pancode/blob/main/src/domains/telemetry/cache-physics.ts), [call-scope.ts](https://github.com/PanStudio/pancode/blob/main/src/domains/telemetry/call-scope.ts), [read-model-cache.ts](https://github.com/PanStudio/pancode/blob/main/src/domains/telemetry/read-model-cache.ts)). Missing counts stay unknown, refused or dropped entries leave gaps, and separate trust readings track grounding in observed commands.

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

## Planned evaluation

Planned, not yet run.

We plan to run repeated clean-checkout trials on fixed testable tasks with build, model and route held fixed and publish the spread in calls, tokens, cost, duration, and pass rates alongside `content-free` share archives so independent readers can verify what the archive format establishes offline.

## Build on it

Use `pancode telemetry share` and the sealed journal format as a common artifact layer for your own evaluation scripts or analysis tools, and share feedback in a [GitHub issue](https://github.com/PanStudio/pancode/issues). Read [Contributing](../../../CONTRIBUTING.md). Never attach someone else's content without agreement.

::: next
- [Inspect a run](/tutorials/see-what-a-session-cost-and-what-a-run-did.html)
- [Decision models](/research/system-one-decisions.html)
- [Research index](/research.html)
:::
