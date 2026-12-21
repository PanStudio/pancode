## The question

When do compete and council beat one agent on acceptance, time and cost? Which tasks can a workstation model finish? Does mixing strong planners and small workers help, and do diffusion models hold up on long work?

## What is known so far

In PanCode 0.9.13, compete runs two to four candidates in scratch worktrees with a read-only judge, and a review gate adds a read-only reviewer with bounded revision. Read-only councils have two to five named members with their own model, connection, and thinking level; `/poll` is a one-round vote for two to five participants.

`arena run --check <id>` judges each worktree using the project's check file and named uncommitted inputs. Sealed records give route, usage, cost, and assessment, not a counterfactual. Parallel architect runs write plans under `.pancode/artifacts/` with writer-set checks ([writer-set.ts](https://github.com/PanStudio/pancode/blob/main/src/domains/dispatch/writer-set.ts), [worker-tools.ts](https://github.com/PanStudio/pancode/blob/main/src/engine/worker-tools.ts)).

Smart worker routing orders multi-target routes after measured history by live occupancy, credential-matched quota state, and known cost headroom under deterministic cross-process reservations ([route-smart-order.ts](https://github.com/PanStudio/pancode/blob/main/src/domains/dispatch/route-smart-order.ts), [reservation-store.ts](https://github.com/PanStudio/pancode/blob/main/src/domains/dispatch/reservation-store.ts), [capacity-lease.ts](https://github.com/PanStudio/pancode/blob/main/src/domains/dispatch/capacity-lease.ts)). Fleet preflight checks non-swapping local `modelResident` state without loading models ([fleet-preflight.ts](https://github.com/PanStudio/pancode/blob/main/src/domains/dispatch/fleet-preflight.ts)).

Sessions in one trusted workspace share non-isolated worker ledger findings while isolating control and blinded compete slots ([audience.ts](https://github.com/PanStudio/pancode/blob/main/src/domains/agentives/audience.ts), [workspace.ts](https://github.com/PanStudio/pancode/blob/main/src/domains/agentives/workspace.ts)). Cross-host mail and task watching use SSH relay protocol v2 with user-settings host pinning, mutual HMAC-SHA256 proofs, and metadata-only active tool sidecars ([relay.ts](https://github.com/PanStudio/pancode/blob/main/src/lib/mailbox/relay.ts), [mail-relay.ts](https://github.com/PanStudio/pancode/blob/main/src/domains/agentives/mail-relay.ts)).

On fleet hosts, launch-authenticated direct children allow one-hop task control and urgent creator-to-child command interrupts ([agents.ts](https://github.com/PanStudio/pancode/blob/main/src/tools/agents.ts), [mail-host.ts](https://github.com/PanStudio/pancode/blob/main/src/domains/agentives/mail-host.ts)). Remote same-workspace peers allow `message`, `reply`, and `withdraw` of their own unread messages or replies only, refusing non-child task control and peer interrupts, while relays block operator rail mail ([mail-host-ops.ts](https://github.com/PanStudio/pancode/blob/main/src/domains/agentives/mail-host-ops.ts), [relay.ts](https://github.com/PanStudio/pancode/blob/main/src/lib/mailbox/relay.ts)).

Single-host SSH recovery v1 protects detached remote runs with HKDF-SHA256 and AES-256-GCM encrypted spools, a monotonic 8-hour expiry, Ed25519 post-seal deletion receipts, and derived `safeToStop` state ([delivery-recovery.ts](https://github.com/PanStudio/pancode/blob/main/src/domains/dispatch/delivery-recovery.ts), [detach-spool.ts](https://github.com/PanStudio/pancode/blob/main/src/worker/detach-spool.ts)). LM Studio, Ollama, and llama.cpp report serving windows where available; Mercury diffusion is less tested on long work, and cloud routes still send input to providers.

## Use PanCode on it today

First launch offers known local servers, such as LM Studio on port 1234 or Ollama on port 11434. For a different address, choose a model server in `pancode configure`. Use a tool-calling model.

```sh
pancode run --agent <agent-id> --route <agent-id>=<connection-id> --output-format stream-json "<task>"
pancode telemetry cost --run <run-id> --json
pancode fleet status --json
pancode doctor
```

`--route`, `--routes` and `--model` override one run. Name rosters in settings, then try `/council --synthesis judge <task>` or `/poll --models workstation,lab --options yes|no --rationale 4 Is this patch safe to merge?`.

## Directions to work on

Compare checked tasks across one agent, compete, and council. Map failures in tool use, context, and multi-file edits. Experiment with worker routing via `routes` and `routeSets` and concurrency caps via `fleet.concurrency`, or compare similarly priced diffusion and autoregressive models.

## Build on it

Use PanCode's dispatch, arena, and fleet layers as a skeleton for multi-agent scheduling or local-model orchestration research, and share ideas in [GitHub Issues](https://github.com/PanStudio/pancode/issues). See [Contributing](../../../CONTRIBUTING.md).

::: next
- [Connect a local model](/tutorials/run-on-a-local-model.html)
- [Run an arena](/tutorials/run-a-research-campaign-and-a-blind-arena.html)
- [Fleet guide](/docs/guide/fleet-dispatch.html)
- [Diffusion models](/tutorials/diffusion-models.html)
:::
