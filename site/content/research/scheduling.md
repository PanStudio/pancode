## The design

Read from the PanCode 0.9.13 source tree.

- Dispatch names read and write roots, outputs, and checks, not shell commands. Role, request, runtime, and host narrow permissions in order and seal what was withheld.
- Smart worker routing orders multi-target routes after measured history by live endpoint occupancy, credential-matched quota warnings or denials, and known cost headroom, promoting at most one unconstrained alternative. Cross-process leases and deterministic reservations reject deadlocks, and fleet preflight detects non-swapping local model residency without loading models.
- Builders owe changes or a reason; checkers owe commands that ran; reviewers owe citations. Parallel architect runs write plans to contract paths under `.pancode/artifacts/` with writer-set conflict checks. A review packet names and hashes the return, diff, and check results; missing or unknown citations fail.
- The host runs declared checks and replays eligible failed command checks on an isolated task or candidate base when bubblewrap is available (other failures stay `not_compared`). A failure that reproduces on the base does not implicate the worker.
- Failures can rule out a model, connection, host, or runtime. Retry once on another model when a return misses its obligation, or on a larger window after overflow. Never retry a possible write.
- Shared-prefix calls wait up to 15 seconds for the first token. Councils run two to five read-only seats for at most three rounds, then vote or use a judge.
- Sessions in the same trusted workspace share non-isolated worker ledger findings while isolating control and blinded compete slots. Cross-host agent mail and task watching use SSH relay protocol v2 with user-settings host pinning and mutual HMAC-SHA256 workspace proofs; urgent mail from the operator or direct creator interrupts foreground `bash` or `run_script` calls, while active child tool sidecars publish metadata only.
- Single-host SSH recovery v1 encrypts detached worker spools with HKDF-SHA256 and AES-256-GCM under a monotonic 8-hour expiry, signs Ed25519 deletion receipts only after local sealed-journal verification on disk, and derives `safeToStop` from verified durable state.

## Source map

::: compare
| Mechanism | Source | Default / control |
| --- | --- | --- |
| Bounds & writer sets | [Intent](https://github.com/PanStudio/pancode/blob/main/src/domains/dispatch/intent.ts), [envelope](https://github.com/PanStudio/pancode/blob/main/src/domains/dispatch/envelope.ts), [writer set](https://github.com/PanStudio/pancode/blob/main/src/domains/dispatch/writer-set.ts), [worker tools](https://github.com/PanStudio/pancode/blob/main/src/engine/worker-tools.ts) | On; mode and connection |
| Smart routing & preflight | [Smart order](https://github.com/PanStudio/pancode/blob/main/src/domains/dispatch/route-smart-order.ts), [preflight](https://github.com/PanStudio/pancode/blob/main/src/domains/dispatch/fleet-preflight.ts) | On for multi-target routes; no extra switch |
| Capacity & reservations | [Leases](https://github.com/PanStudio/pancode/blob/main/src/domains/dispatch/capacity-lease.ts), [reservations](https://github.com/PanStudio/pancode/blob/main/src/domains/dispatch/reservation-store.ts) | On; `fleet.concurrency` |
| Grading | [Obligation](https://github.com/PanStudio/pancode/blob/main/src/domains/dispatch/obligation.ts), [grade](https://github.com/PanStudio/pancode/blob/main/src/domains/dispatch/grading.ts) | On; `fleet.retry.maxRetries` |
| Review | [Packet](https://github.com/PanStudio/pancode/blob/main/src/domains/dispatch/evidence-packet.ts), [gate](https://github.com/PanStudio/pancode/blob/main/src/domains/dispatch/gate-decisions.ts) | On request; review or compete |
| Checks | [Verification](https://github.com/PanStudio/pancode/blob/main/src/domains/dispatch/host-verification.ts) | With declared checks |
| Retry | [Failure classification](https://github.com/PanStudio/pancode/blob/main/src/domains/dispatch/failure-classification.ts) | On; `fleet.retry` |
| Stagger | [Prefix](https://github.com/PanStudio/pancode/blob/main/src/domains/dispatch/prefix-stagger.ts) | On; `fleet.staggerSharedPrefix` |
| Sharing & mail relay | [Audience](https://github.com/PanStudio/pancode/blob/main/src/domains/agentives/audience.ts), [workspace](https://github.com/PanStudio/pancode/blob/main/src/domains/agentives/workspace.ts), [hosts](https://github.com/PanStudio/pancode/blob/main/src/lib/mailbox/registered.ts), [relay](https://github.com/PanStudio/pancode/blob/main/src/lib/mailbox/relay.ts), [lead relay](https://github.com/PanStudio/pancode/blob/main/src/domains/agentives/mail-relay.ts), [tool activity](https://github.com/PanStudio/pancode/blob/main/src/domains/agentives/mail-tool-activity.ts), [delivery](https://github.com/PanStudio/pancode/blob/main/src/session-control/mail-delivery.ts) | Same-workspace sharing on; cross-host relay on user-registered hosts |
| SSH recovery | [Recovery](https://github.com/PanStudio/pancode/blob/main/src/domains/dispatch/delivery-recovery.ts), [receipt](https://github.com/PanStudio/pancode/blob/main/src/domains/dispatch/delivery-receipt.ts), [codec](https://github.com/PanStudio/pancode/blob/main/src/lib/worker-wire/delivery-codec.ts), [spool](https://github.com/PanStudio/pancode/blob/main/src/worker/detach-spool.ts) | On for detached SSH runs |
:::

## The question

Does a separate reviewer deliver more checked work per token than one agent that repairs its own patch?

## What is known so far

Native workers, Claude SDK, and mediated ACP share policy. Other CLIs get their nearest flags; OpenCode cannot enforce read-only. Reviewer independence is recorded, not required. Compete accepts two to four candidates, with model pins or shared-model stances. Claim-to-check matching is textual.

Measured route ordering (`order: measured`) defaults off, and smart routing never invents or drops targets. Cross-host workspace proofs require a normalized network Git origin and root commits, failing closed for local remotes or shallow clones. SSH recovery covers single-host detached runs within the 8-hour spool horizon. No comparative result is published.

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
