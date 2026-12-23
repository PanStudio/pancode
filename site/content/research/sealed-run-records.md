## Verify a run offline

Set `RUN_ID` to a finished run's ID from `pancode evidence list`. PanCode 0.9.14 checks the journal entries in order and compares file sizes and hashes with the [seal](../../../src/domains/telemetry/seal.ts).

```sh
pancode telemetry verify --run "$RUN_ID"
pancode telemetry share --run "$RUN_ID" --profile content-free --dry-run
```

Read the preview before you share. The `content-free` profile leaves out captured prompts and tool output, but model and connection names can remain. To write and check a local archive without uploading it, run:

```sh
pancode telemetry share --run "$RUN_ID" --profile content-free --out run.tar.gz
pancode telemetry verify run.tar.gz
```

PanCode seals the filtered copy separately. `verified` means its files agree with that seal. The seal has no signature. Someone who can replace the files can replace the seal too.

## Planned evaluation

**Planned, not yet run.** We'll repeat the same task in clean checkouts with the commit, PanCode build, model and route fixed. We'll compare calls, token use, cost, duration and test outcomes, then check which differences another reader can explain from the archives alone.

[Report a gap](https://github.com/panmorphic/pancode/issues) in what you could verify or [contribute an archive test](../../../CONTRIBUTING.md). Keep private run data out of the report.
