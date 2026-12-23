## What the reviewer sees

Set `review: true` on a [dispatch](/docs/guide/fleet-dispatch.html) to give the coder a read-only reviewer. In PanCode 0.9.14, [evidence-packet.ts](../../../src/domains/dispatch/evidence-packet.ts) collects the coder's reply, the diff and check results. The reviewer cites evidence for its verdict. [gate-decisions.ts](../../../src/domains/dispatch/gate-decisions.ts) limits how often the coder can revise the patch.

A reviewer can agree with the coder for the wrong reason. If both rely on a test that skips empty input, neither may notice a parser that crashes on an empty file.

## Review an existing patch

To try the reviewer without starting another build, ask it about a specific failure:

```text
/run reviewer Does the parser still accept an empty file?
```

Run `pancode evidence inspect <run-id>` with the reviewer's run ID. Compare the verdict with the evidence it cites. The built-in reviewer has no shell, so run the regression test yourself.

## Planned evaluation

**Planned, not yet run.** We'll compare a lone coder, a coder that checks and repairs its own patch, and a coder with a reviewer. We'll use public bugs and independent tests, then compare elapsed time and token use per accepted patch.

[Suggest a bug](https://github.com/panmorphic/pancode/issues) with a regression test or [contribute a case](../../../CONTRIBUTING.md) for the [review workflow](/tutorials/run-a-playbook-and-land-it.html).
