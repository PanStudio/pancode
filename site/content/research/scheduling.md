## The design

- Dispatch names read and write roots, outputs and checks, not shell commands. Role, request, runtime and host narrow permissions in order and seal what was withheld.
- Builders owe changes or a reason; checkers owe commands that ran; reviewers owe citations. A review packet names and hashes the return, diff and check results. Missing or unknown citations fail.
- The host runs declared checks and replays eligible failed command checks on an isolated task or candidate base when bubblewrap is available (other failures stay `not_compared`). A failure that reproduces on the base does not implicate the worker.
- Failures can rule out a model, connection, host or runtime. Retry once on another model when a return misses its obligation, or on a larger window after overflow. Never retry a possible write.
- Capacity comes from settings, probe or remembered value. Cross-process leases reject deadlocks. Shared-prefix calls wait up to 15 seconds for the first token. Councils run two to five read-only seats for at most three rounds, then vote or use a judge.

## Source map

::: compare
| Mechanism | Source | Default / control |
| --- | --- | --- |
| Bounds | [Intent](https://github.com/PanStudio/pancode/blob/main/src/domains/dispatch/intent.ts), [envelope](https://github.com/PanStudio/pancode/blob/main/src/domains/dispatch/envelope.ts) | On; mode and connection |
| Grading | [Obligation](https://github.com/PanStudio/pancode/blob/main/src/domains/dispatch/obligation.ts), [grade](https://github.com/PanStudio/pancode/blob/main/src/domains/dispatch/grading.ts) | On; `fleet.retry.maxRetries` |
| Review | [Packet](https://github.com/PanStudio/pancode/blob/main/src/domains/dispatch/evidence-packet.ts), [gate](https://github.com/PanStudio/pancode/blob/main/src/domains/dispatch/gate-decisions.ts) | On request; review or compete |
| Checks | [Verification](https://github.com/PanStudio/pancode/blob/main/src/domains/dispatch/host-verification.ts) | With declared checks |
| Retry | [Failure classification](https://github.com/PanStudio/pancode/blob/main/src/domains/dispatch/failure-classification.ts) | On; `fleet.retry` |
| Capacity | [Leases](https://github.com/PanStudio/pancode/blob/main/src/domains/dispatch/capacity-lease.ts) | On; `fleet.concurrency` |
| Stagger | [Prefix](https://github.com/PanStudio/pancode/blob/main/src/domains/dispatch/prefix-stagger.ts) | On; `fleet.staggerSharedPrefix` |
:::

## The question

Does a separate reviewer deliver more checked work per token than one agent that repairs its own patch?

## What is known so far

Native workers, Claude SDK and mediated ACP share policy. Other CLIs get their nearest flags; OpenCode cannot enforce read-only. Reviewer independence is recorded, not required. Compete accepts two to four candidates, with model pins or shared-model stances. Claim-to-check matching is textual. Measured route ordering (`order: measured`) defaults off. No comparative result is published.

## Use PanCode on it today

Run `/run reviewer <task>`. Use `/poll 3 <question>` or `/council` with a configured roster.

```sh
pancode evidence inspect <run-id>
pancode fleet verify <run-id> --json
pancode config set fleet.retry.maxRetries 0
```

[Run a playbook](/tutorials/run-a-playbook-and-land-it.html) or [connect existing agents](/tutorials/coordinate-your-coding-agents.html).

## Planned evaluation

Planned, not yet run.

We intend to compare a single agent, a builder with one check-and-repair pass, and a reviewed builder on public bug reports with independent tests, with one standalone coding agent as an outside reference, measuring delivered passing patches, elapsed time, and token cost per accepted patch. Results will be published here once those runs complete.

## Open questions

[When do several agents or small models pay off?](/research/fleets-and-local-models.html)

## Build on it

Use the dispatch envelope, obligation grading, and review-packet modules to prototype new routing policies, multi-agent topologies, or custom judges on PanCode, or discuss the planned study in [GitHub Issues](https://github.com/PanStudio/pancode/issues). See [Contributing](../../../CONTRIBUTING.md).
