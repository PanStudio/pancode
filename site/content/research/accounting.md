## When a pass goes stale

Suppose Panos runs the tests, then edits the parser. In PanCode 0.9.14, [run-effects.ts](../../../src/domains/safety/run-effects.ts) sets aside the earlier pass when it records the write. If the change goes unchecked, [finish-contract.ts](../../../src/domains/safety/finish-contract.ts) can mark the task `partly_done` even when Panos claims `done`.

## Check the final files

In a project you trust, ask PanCode to [run the check](/tutorials/check-a-change-against-your-repository.html) after the turn. The command you give `--verify` runs on the host, outside the sandbox.

```sh
pancode run "Fix the failing parser test" \
  --verify "npm test" --fail-on-verify --exit-code \
  --output-format json
```

In `verify.checks`, `ranAfterLastEdit` tells you whether Panos itself ran the check after the last edit. Read `status` for the result of the separate host check.

Compare `completion.claimed` with `completion.assessed`. `--fail-on-verify` makes failures and timeouts fail the job. `--exit-code` also catches `partly_done` and `not_done`.

## Planned evaluation

**Planned, not yet run.** We'll try late edits, missing tests, [numerical drift](/research/scientific-and-hpc-workflows.html) and impossible requests with `PANCODE_RIGOR` set to `normal` and `high`. We'll count both unsupported claims that PanCode accepts and valid claims it rejects.

[Report a missed edit](https://github.com/panmorphic/pancode/issues) with the order of writes and checks, or [contribute a regression test](../../../CONTRIBUTING.md).
