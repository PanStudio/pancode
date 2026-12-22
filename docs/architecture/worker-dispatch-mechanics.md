# Worker Dispatch Mechanics

The [fleet dispatch guide](../guide/fleet-dispatch.md) explains how operators start and monitor these workers.

This document describes the design and lifecycle of PanCode dispatched workers, focusing on the spawning sequence, execution isolation, the standard input/output NDJSON communication loop, and permission escalation routing.

Source of truth:
- Subprocess entry: [src/worker/entry.ts](../../src/worker/entry.ts)
- Wire protocol, lane bounds, and frame parsers: [src/lib/worker-wire/protocol.ts](../../src/lib/worker-wire/protocol.ts)
- Input demultiplexing: [src/worker/stdin-demux.ts](../../src/worker/stdin-demux.ts)
- Heartbeat loop: [src/worker/heartbeat.ts](../../src/worker/heartbeat.ts)
- Spec contracts and exit codes: [src/lib/worker-wire/spec-contract.ts](../../src/lib/worker-wire/spec-contract.ts)
- Single-host SSH recovery v1 codecs, home state, receipts, status, work landing, and boot-clock expiry: [src/lib/worker-wire/delivery-codec.ts](../../src/lib/worker-wire/delivery-codec.ts), [src/domains/dispatch/delivery-state.ts](../../src/domains/dispatch/delivery-state.ts), [src/domains/dispatch/delivery-receipt.ts](../../src/domains/dispatch/delivery-receipt.ts), [src/domains/dispatch/delivery-status.ts](../../src/domains/dispatch/delivery-status.ts), [src/domains/dispatch/delivery-return.ts](../../src/domains/dispatch/delivery-return.ts), and [src/worker/detach-expiry.ts](../../src/worker/detach-expiry.ts)
- Cross-host agent mail and task watching relay v2: [src/lib/mailbox/registered.ts](../../src/lib/mailbox/registered.ts), [src/lib/mailbox/relay.ts](../../src/lib/mailbox/relay.ts), [src/lib/mailbox/control.ts](../../src/lib/mailbox/control.ts), [src/lib/mailbox/watch.ts](../../src/lib/mailbox/watch.ts), [src/lib/mailbox/store.ts](../../src/lib/mailbox/store.ts), and [src/domains/agentives/mail-reach.ts](../../src/domains/agentives/mail-reach.ts)
- Smart worker routing, measured ordering, parallel architect plan selection, and writer sets: [src/domains/dispatch/route-smart-order.ts](../../src/domains/dispatch/route-smart-order.ts), [src/domains/dispatch/route-order.ts](../../src/domains/dispatch/route-order.ts), [src/domains/dispatch/bundle-route.ts](../../src/domains/dispatch/bundle-route.ts), [src/domains/dispatch/intent-compatibility.ts](../../src/domains/dispatch/intent-compatibility.ts), and [src/domains/dispatch/writer-set.ts](../../src/domains/dispatch/writer-set.ts)
- Orchestrator-side spawn, attestation admission, and the bounded queue: [src/domains/dispatch/worker-spawn.ts](../../src/domains/dispatch/worker-spawn.ts), [src/domains/dispatch/worker-protocol.ts](../../src/domains/dispatch/worker-protocol.ts)
- Dispatch orchestrator: [src/domains/dispatch/index.ts](../../src/domains/dispatch/index.ts)
- Run event journal writer, reader and bus bridge: [src/domains/dispatch/run-event-journal.ts](../../src/domains/dispatch/run-event-journal.ts), [src/domains/dispatch/run-event-journal-bridge.ts](../../src/domains/dispatch/run-event-journal-bridge.ts), and the display feed: [src/domains/dispatch/run-feed.ts](../../src/domains/dispatch/run-feed.ts)
- Engine worker runtime: [src/engine/worker-runtime.ts](../../src/engine/worker-runtime.ts)

---

## 1. Spawning Sequence & Environment Isolation

When the orchestrator dispatches a task to a fleet agent (such as via the `dispatch` tool or `pancode run --agent`), it spins up a child process running the compiled worker entry.

1. **Child Process Creation:**
   The parent process spawns a Node.js subprocess pointing to `dist/worker/entry.js`.
2. **Environment and Process Group:**
   The child inherits the orchestrator's environment plus `AI_AGENT=pancode`, which marks the process as agent-driven for developer tools. It is spawned detached with piped `stdin`, `stdout`, and `stderr`, and leads its own process group so abort escalation reaches the descendants a runtime spawned. Workers are non-interactive: they never mount TUI elements.
3. **Spec Injection & Attestation Handshake:**
   The orchestrator serializes a `WorkerSpec` JSON document and writes it as the very first line of `stdin` to the child worker. The worker reads `WORKER_SPEC_VERSION = 13` (which carries the immutable permit, sealed capability envelope, run limits, flow rules, grant bindings, optional extension hooks, and v1 encrypted SSH delivery/work-return `detach` policy); any other version is refused with exit `2`. A version mismatch classifies as `host-version`, which can retry another host under the admitted failover policy. Before reaching a model, every worker announces its attestation on the structured stderr control lane (`@pancode-control/1 ` prefix): protocol version (`WORKER_PROTOCOL_VERSION = 5`; the worker holds the model run until the orchestrator's `admit` verdict, carries the agent ledger as acknowledged proposals and credit-paged deltas, binds SSH delivery identity and attempt on `admit`, wraps detached lane records in authenticated AEAD envelopes, and seals completion behind `@pancode-detach-exited/3 ` canonical final metadata, so any other protocol version is refused), spec version, process ID, process group ID (or null), host, settings fingerprint, worker-computed spec digest (`specDigest`), runtime ID, connection ID, endpoint identity hash (`endpointIdentityHash`), wire model ID, effective tool signature (`toolSignature`), tool schema signature (`toolSchemaSignature`), and bounded host resource facts (labels, CPU count, total memory, free memory, GPU count, VRAM, and resident models). `verifyWorkerAttestation` ([worker-protocol.ts](../../src/domains/dispatch/worker-protocol.ts)) compares the protocol version and the nine approved identity fields (`specVersion`, `settingsFingerprint`, `specDigest`, `runtimeId`, `connectionId`, `endpointIdentityHash`, `wireModelId`, `toolSignature`, and `toolSchemaSignature`) against the approved plan, rather than PID, process group ID, hostname, or host resource readings, and terminates a drifting peer with `SIGKILL` to its process group instead of running it. For SSH workers, the pre-admission barrier in [transport.ts](../../src/domains/dispatch/transport.ts) separately verifies `attestation.machine` against the pinned host's `machineFingerprint` when both are available. Bulk NDJSON on `stdout` is accepted only once that attestation verifies. Stdout and stderr are separate pipes with no ordering guarantee, so bulk frames that arrive first are held. If no announce arrives within 2 seconds of the first held frame, its process group is killed. A peer that times out or exits without announcing is treated as unattested and its held frames are discarded.

```mermaid
sequenceDiagram
    participant Orchestrator
    participant WorkerSubprocess as Worker (entry.ts)
    participant Engine as Engine (worker-runtime.ts)

    Orchestrator->>WorkerSubprocess: Spawn (node entry.js)
    Orchestrator->>WorkerSubprocess: Send WorkerSpec (NDJSON on stdin)
    Note over WorkerSubprocess: Starts heartbeat on stderr control lane
    WorkerSubprocess->>Orchestrator: announce control frame (stderr @pancode-control/1)
    WorkerSubprocess->>Engine: startWorkerRun(input)
    loop Execution Loop
        Engine->>WorkerSubprocess: Emit event
        WorkerSubprocess->>Orchestrator: NDJSON event (stdout bulk lane)
    end
```

---

## 2. Standard Input/Output NDJSON Protocol

Dispatched workers are non-interactive. Coordination between the orchestrator and the worker occurs across two dedicated communication lanes plus standard input:

### 2.1 Worker Output Lanes

PanCode divides worker output into two isolated streams to protect control signals from bulk data starvation:

1. **Bulk Lane (`stdout`)**:
   Streams turn execution events as single-line NDJSON objects, capped by `WORKER_BULK_FRAME_MAX_BYTES` (4 MiB). The lane carries two families of frames. The first is the agent loop's own events: `agent_start`, `turn_start`, `message_start`, `message_update`, `message_end`, `tool_execution_start`, `tool_execution_update`, `tool_execution_end`, `turn_end`, and `agent_end`. Before emission, `projectWorkerEventForStdout` ([event-projection.ts](../../src/worker/event-projection.ts)) slims four of them so content already sent does not cross again:

   * `message_update` drops its top-level cumulative `message` and the nested `assistantMessageEvent.partial`, keeping the incremental `delta` and the block discriminants, so a streamed reply grows the lane linearly instead of quadratically.
   * `message_start` keeps its message's metadata (role, stop reason and every other field) but reduces its `content` to the thinking blocks, as `type` and `thinking` text without the signature.
   * `turn_end` drops only `toolResults`; its reply `message`, which `run --agent` takes as the answer, stays whole.
   * `agent_end` reduces each message in `messages` the same way as `message_start`.

   Every other event, `message_end` included, passes through unchanged. The kept fields are the ones host readers take from these frames: the `--agent --json` URL scrub reads a message's role and stop reason, and the dispatch `--json` segment account counts the `agent_end` messages, sums their usage, and estimates reasoning from the thinking text when a provider reports no reasoning count. The PanCode events below ride beside the agent loop's events ([worker-events.ts](../../src/engine/worker-events.ts)):

   | Event | Payload |
   | --- | --- |
   | `pancode_tool_start`, `pancode_tool_finish` | The PanCode telemetry for one call. A start carries the tool, the call id, and a wall-clock anchor. A finish carries the tool, the call id, `durationMs`, the `outcome`, the safety `decision` (`allowed`, `blocked`, `permission_requested`), and the action class, rule, and reason behind a block. Run settlement folds them into the run's per-tool counts and blocked attempts. |
   | `pancode_permission_escalated` | A parked call under the `escalate` posture: `requestId`, `tool`, `summary`, a sanitized `target` preview, optional `consequence` lines, the asking `axis`, the safety `decision` (`actionClass`, `reasons`, `reasonCode`, `ruleId`, `policySource`), `timeoutMs`, and for main-routed asks `authority` and `argDigest`. |
   | `pancode_permission_resolved` | How a permission-requiring call resolved: `tool`, `actionClass`, `mode` (`deny`, `fail`, `escalate`), `reason`, and optional `source` (`operator`, `timeout`, `policy`, `remembered`, `main`, `binding`), `requestId`, `decision` (`approved` or `denied`), and `authority`. |
   | `pancode_permission_grant_execution` | Whether a call a live grant released ran: `requestId`, `tool`, `phase` (`start`, `end`, `not_executed`), and `outcome` or `detail`. A worker that dies between `start` and `end` leaves the outcome unknown. |
   | `pancode_steer_received` | Acceptance of a steer line: `chars` and the parent-assigned `sequence`. |
   | `pancode_steer_rejected` | A steer line the worker could not hand to its runtime, because the runtime takes no live guidance or refused it: the parent-assigned `sequence` and a bounded `reason`. The host records the directive for that sequence as rejected. |
   | `pancode_run_outcome` | A machine-readable terminal classification: `outcomeCode` and an optional bounded `detail`. |
   | `pancode_flow_restrictions` | The run's information-flow restriction set after a read added to it. The parent absorbs it before any output is shown. |
   | `pancode_tool_observation` | A call an external runtime such as the Claude SDK ran itself, in the finish shape. PanCode observed it and did not enforce it. |
   | `pancode_model_call` | One model call an external runtime made: `callIndex`, normalized `usage`, `model`, and optional `responseModel` and `responseId`. |
   | `pancode_telemetry` | A forwarded worker telemetry record of an allowed kind (`call.started`, `call.settled`, `run.usage_reported`, `journal.gap`, `process.started`, `process.exited`, `tool.settled`, `tool.decided`, `sandbox.launched`, `sandbox.uncontained`, `middleware.fired`, `surface.settled`, `auth.refreshed`, `context.fold`). The parent accepts it only when its run, session, batch and turn identity match the run it dispatched ([forwarder.ts](../../src/core/telemetry/forwarder.ts)). |
   | `pancode_repair_rounds_started` | The worker's count of result-contract repair rounds started: `0` when the run begins, then each round as its request goes out. `run.settled` records the last count reported. |
   | `pancode_helper_result` | The internal helper's terminal object, emitted only after the host validates it. |
   | `pancode_helper_result_rejected` | A terminal object the host refused: `reason` and the bounded `submitted` payload. |
   | `pancode_repository_instructions` | A delegated agent harness was started with its own repository instruction files: `reason` (`switch-unsupported`, its installed version lacks the switch that skips them) and a `detail`. The run record then says the rules were read beside those files. |
   | `pancode_peer_question` | A fixed-choice question an ACP peer asked (not a tool approval): `questionId`, `question`, `choices`, an optional `securityWarning`, and the `answer` (`selected` with the picked label, or `cancelled` when no operator can choose). |
   | `pancode_peer_steer_failed` | A steer sent into a running ACP turn failed after the turn answered: `reason`. The run keeps its own outcome. |

   The orchestrator adds one frame of its own, `spawn_error`, when the process cannot start.

   The orchestrator reads the bulk lane through a bounded queue of 4096 frames ([worker-protocol.ts](../../src/domains/dispatch/worker-protocol.ts)). At the bound it drops the oldest display-only frame, such as a `message_update`. It never drops an evidence-bearing frame: `message_end`, the tool frames (`tool_execution_start`, `tool_execution_end`, `pancode_tool_start`, `pancode_tool_finish`, `pancode_tool_observation`), `pancode_model_call`, `pancode_telemetry`, `pancode_run_outcome`, `pancode_helper_result`, `pancode_repair_rounds_started`, `pancode_flow_restrictions`, the permission escalation, resolution, and grant execution frames, `pancode_steer_received`, `pancode_steer_rejected`, `pancode_repository_instructions`, and `spawn_error`. The set is `RECEIPT_BEARING_BULK_TYPES` in [protocol.ts](../../src/lib/worker-wire/protocol.ts). When the queue holds only evidence, it accepts one more receipt-bearing frame past the bound and refuses the new display frame instead. A bulk line over `WORKER_BULK_FRAME_MAX_BYTES` is discarded before parsing and counted as malformed.

   A trail with a gap cannot seal as a complete run. Two stderr lines name the gap:

   * **`[worker] bulk output incomplete: <reason>`** is written by the worker (`WORKER_STDOUT_INCOMPLETE_MARKER`, [ndjson.ts](../../src/lib/worker-wire/ndjson.ts)) when its own stdout cannot carry a frame: an event that cannot be serialized, a frame over `WORKER_BULK_FRAME_MAX_BYTES`, an unwritten backlog that would pass 16 MiB (`WORKER_STDOUT_BACKLOG_MAX_BYTES`), a write error such as `EPIPE`, or stdout that did not drain within 2 seconds at exit. The worker reports the first such failure only, aborts the run, writes nothing further and cannot exit 0.
   * **`[worker] bulk evidence incomplete: <reason>`** is written by the orchestrator ([worker-spawn.ts](../../src/domains/dispatch/worker-spawn.ts)) when it knows the trail it received has a gap, for the first reason only. The reasons are an unparsable bulk frame, a frame over the lane limit, the queue reaching its hard bound of 8192 frames or 16 MiB (`WORKER_EVENT_QUEUE_HARD_FRAMES` and `WORKER_EVENT_QUEUE_HARD_BYTES`), the event consumer detaching before the lane ended, a truncated final frame, a worker killed by a signal before it finished its output, the orchestrator not reading worker stdout to its end within `SAFE_EXEC_PIPE_DRAIN_BOUND_MS` (1 second) after a clean exit, and a relayed `bulk output incomplete` line from the worker. A queue overflow also stops the worker through its process owner and drains the rest of the pipe unretained.

   Either line turns an exit code of 0 into 1, so a gap is never a clean success. The run's `RunResult` counts it as a tool-telemetry ingestion error, which reports `safety.toolTelemetry` coverage as `partial`.

2. **Control Lane (`stderr`)**:
   Emits out-of-band control frames prefixed by `@pancode-control/1 `, capped at `WORKER_CONTROL_FRAME_MAX_BYTES` (16 KiB). Because control frames travel over `stderr`, they bypass backpressured bulk stdout streams and reach orchestrator watchdogs immediately. Control frame kinds include:
   * **Announce:** `{"kind": "announce", "attestation": ...}` sent immediately upon startup.
   * **Heartbeat:** `{"kind": "heartbeat"}` emitted every 1000 milliseconds. The frame carries no timestamp; the orchestrator stamps arrival on its own clock.
   * **Cancel acknowledgment:** `{"kind": "cancel_ack", "at": <ms>}` confirms the worker saw a cancel request.
   * **Ledger proposal:** `{"kind": "ledger_propose", "p": <n>, "proposal": ..., "flow": ...}` proposes one entry for the agent ledger: a `claim`, `release`, `message`, `finding`, `review`, or `graph.propose` body with its collective, task, addressees and references, plus the run's flow restrictions when it has any. `p` is the worker's positive proposal number. Every other field of the entry is stamped by the host. The orchestrator answers every proposal with an ack on the next `ledger_delta` page: the admitted entry id, or a kernel refusal code (`invalid`, `budget`, `closed`, `full`, `unavailable`; `LEDGER_REFUSAL_CODES` in [agentives.ts](../../src/lib/worker-wire/agentives.ts)) with a bounded reason. The orchestrator itself refuses a malformed proposal or one over `LEDGER_ENTRY_MAX_BYTES` as `invalid`, the proposal past `LEDGER_POSTS_PER_ATTEMPT` in one attempt as `budget`, and a proposal from an attempt with no ledger as `closed` ([control-lane.ts](../../src/domains/dispatch/worker-channel/control-lane.ts)); the host's admission decides the rest. A worker whose channel closes with a proposal pending reports `outcome-unknown` to its ledger tool.
   * **Ledger cursor:** `{"kind": "ledger_cursor", "cursor": <seq>}` confirms the ledger pages the worker has applied and returns their bytes to the credit window. The orchestrator drops a `ledger_propose` or `ledger_cursor` frame that arrives before the announce is accepted or on an attempt with no ledger channel.
   * **Model loaded:** `{"kind": "model_loaded", "load": ...}` reports a model load the worker observed. Only connection and model ids cross the lane; the orchestrator resolves the endpoint itself and releases the load when the worker exits.
   * **Grant request:** `{"kind": "grant_request", "request": ...}` carries the effect descriptor of a worker ask routed to the main authority: the main agent under `fleet.permissions.mode: main`, or the main session's safety judge under `judge`. It stays off the bulk lane because that lane is journaled and displayed. A descriptor too large for the frame crosses as its digest alone, and the host then refuses a main grant.

   Every parsed control frame, whatever its kind, counts as worker liveness. Stderr lines without the `@pancode-control/1 ` prefix are free-form diagnostics. The worker's first statement installs a guard on its own stderr (`guardControlLane` in [control-lane.ts](../../src/worker/control-lane.ts)): any other write whose line starts with the prefix, or with a piece of it a later write could complete, is indented by one space, so a fatal message or echoed model text cannot pass as a control frame. The orchestrator keeps the last 4096 bytes of them as `stderrTail`, which failure classification reads.

   Steer receipt is not a control frame. It is the bulk-lane `pancode_steer_received` event, or `pancode_steer_rejected` when the runtime could not take the steer.

### 2.2 Worker Input (`stdin`)
The worker entry mounts a custom stdin demultiplexer (`createWorkerStdinDemux`) that parses lines arriving after the initial `WorkerSpec`. Each line is capped at `WORKER_STDIN_FRAME_MAX_BYTES` (1 MiB), checked before parsing. The orchestrator side caps what it has queued toward a worker at `WORKER_STDIN_QUEUE_MAX_BYTES` (4 MiB). A write past either bound, or to a worker that has exited, fails as a typed channel failure, which classification routes to the host (`host-channel`), except a lost `hook_result` answer, which the hook's own failure policy handles without reclassifying the whole run as a channel failure. The worker stdin demultiplexer processes six types of JSON messages:
1. **Steering Commands:**
   `{"type": "steer", "text": "guidance message", "sequence": 1}`
   The parent assigns `sequence`, a positive integer; a steer without one, or with blank text, is dropped. It instructs a live-input HTTP or SDK worker to alter course. Its runtime emits
   the receipt-bearing `pancode_steer_received` event, echoing the sequence, only after accepting the
   message for the next turn boundary. A runtime that takes no live guidance, or refuses the steer, yields the
   receipt-bearing `pancode_steer_rejected` event for that sequence instead. Single-shot subprocess runtimes
   are not offered steering by the dispatch contract or TUI.
2. **Permission Decisions:**
   `{"type": "permission_decision", "requestId": "req-xxx", "decision": "approve"|"deny"}`
   Resolves a parked tool call that was escalated to the operator or, under `fleet.permissions.mode: main` or `judge`, to the main agent or the safety judge. A grant-bound decision also carries a `binding` (attempt token, attempt number, argument digest, issuer). A decision whose binding is missing, malformed, or names another attempt or different arguments denies the parked call.
3. **Ledger Deltas:**
   `{"type": "ledger_delta", "view": "all", "cursor": <seq>, "entries": [...], "flows": {...}, "acks": [...], "deliver": [...]}`
   One page of the worker's view of the agent ledger, so a ledger read answers from the worker's local mirror without a round trip. The orchestrator's pager ([ledger-pager.ts](../../src/domains/dispatch/worker-channel/ledger-pager.ts)) pulls pages from the view's `LedgerPageSource`, starting from the beginning of the view on subscription, and the worker buffers pages that arrive before its runtime wires a handler. `cursor` is the kernel `seq` the page reaches; `entries` are `LedgerWireEntry` records (a stored entry without its chain link) in `seq` order; `flows` carries, once per page and keyed by digest, each restriction set an entry cites; `acks` answer the worker's proposals. A page is at most `LEDGER_PAGE_MAX_BYTES` on the encoded line, at most `LEDGER_PAGES_IN_FLIGHT_MAX_BYTES` of pages wait for the worker's `ledger_cursor`, and a page is written only while the stdin queue is otherwise empty, so a cancel, permission or steer frame never waits behind pages. Nothing is resent; the cursor only moves forward. The worker drops a flow set whose digest does not match and any entry citing a set the page did not carry intact. `deliver` carries the messages addressed to this attempt ([peer-data.ts](../../src/lib/worker-wire/peer-data.ts)), each selected at most once. The worker holds them in an inbox and takes them only at the next turn boundary of its running turn, as one labelled `<peer-data>` block of data from peers, never as an operator message and never starting a turn. One boundary renders at most `PEER_DATA_BOUNDARY_MAX_BYTES` of messages and names the rest by count with a pointer to the board.

4. **Extension hook answers:**
   `{"type":"hook_result","requestId":"hook-xxx","effects":[]}` resolves a held extension tool hook. The worker emits `pancode_hook_request` on stdout; the parent removes it from display/journal consumers, runs the session hook, and returns bounded effects. The worker starts no extension runtime. The contracts are in [protocol.ts](../../src/lib/worker-wire/protocol.ts) and [worker-extension-hooks.ts](../../src/engine/worker-extension-hooks.ts).

5. **Permission hold:**
   `{"type":"permission_hold","version":1,"requestId":"req-xxx","holdMs":N}` renews a held ask: the parent that owns the ask's window answers within `holdMs`, so the worker moves its backstop just past that, never past `WORKER_PERMISSION_HOLD_LIMIT_MS` counted from when the ask opened. The parent sends it only to a worker whose attestation announced this frame version.

6. **Admission verdict:**
   `{"type":"admit","specDigest":"<sha256>"}` names the spec digest the orchestrator approved after accepting the worker announcement. Before starting the run, the worker checks it against the digest it attested. Only the first admission verdict counts; a missing, malformed or mismatched digest refuses admission.

Any line that is not valid JSON matching these schemas is counted as dropped and does not crash the worker. At exit the worker reports the count on stderr. If stdin closes after the spec arrives, the dispatcher is gone (orchestrator exit, SSH channel drop): the worker emits `cancel_ack`, aborts the run, and force-exits with code `1` after a 5-second grace.

---

## 3. Heartbeats and the Watchdog

Even when a model is processing a long thinking phase or generating a heavy output, the worker must prove it is alive to prevent the parent orchestrator's watchdog from reclaiming it.

* **Emission:** The heartbeat loop (`startWorkerHeartbeat` in [heartbeat.ts](../../src/worker/heartbeat.ts)) writes a heartbeat control frame (`{"kind": "heartbeat"}`) to the `stderr` control lane every 1000 milliseconds.
* **Stream Isolation:** Because heartbeats ride the control lane rather than `stdout`, a large bulk output or queued tool result cannot starve or delay the watchdog check.
* **Non-Blocking Timer:** The heartbeat timer interval is explicitly `.unref()`'d, ensuring the Node.js runtime is not kept alive past the natural lifetime of the worker run.
* **Termination:** Once `startWorkerRun` resolves, the timer is cleared before returning the worker's exit code.
* **Initial beat:** The first beat fires immediately at startup, so a short run still registers once before it exits.

The orchestrator side is a reconciler that ticks every 1000 ms and runs independently of admission gates, so a budget breach cannot stop it from reaping a dead worker. Liveness is the arrival time of the latest frame of any kind on either lane, read from the orchestrator's monotonic clock. Worker timestamps are never compared. `DEFAULT_HEARTBEAT_SPEC` in [heartbeat.ts](../../src/domains/dispatch/heartbeat.ts) classifies the age of the last frame:

| Age of last frame | Status | Action |
| --- | --- | --- |
| 5 s or less | `alive` | None. |
| Over 5 s, up to 15 s | `stale` | One operator-visible warning per transition. |
| Over 15 s | `dead` | The reconciler kills the worker: `SIGTERM` to its process group, then `SIGKILL` after a 500 ms grace. The run finalizes with outcome `stalled`, which is retryable and classifies as `host-channel`. |

ACP delegations send no periodic heartbeat. They are bounded by an event-inactivity stall window instead, `stallTimeoutMs` on an `integrations.externalAgents.entries[]` entry, defaulting to 300000 ms. A parked escalation does not stall a worker, because the heartbeat timer runs independently of the parked call and the orchestrator keeps the ledger row fresh while it waits for an operator.


### 3.1 Model stream stalls

A heartbeat proves the worker process is alive, not that its model call is making progress. Native worker rounds, side calls and other model calls that no turn watchdog owns opt into a mid-stream silence bound ([stream-idle.ts](../../src/engine/stream-idle.ts)). Its window is `chat.retry.streamStallMs`, the same setting the main turn's watchdog reads (180000 ms by default; `0` waits forever). The bound arms at the call's first generation delta, and every later stream event pushes the deadline out. When it passes, the call is aborted and settles with the watchdog's stall wording, which the retry ladder reads as a transient timeout. Main turns and compaction summaries keep their own watchdogs, so each call runs one timer.

A tool call whose arguments keep streaming more than 4 KiB past one complete JSON value is stopped through the same guard that bounds repeated and oversized arguments, and no tool from that response runs ([tool-argument-stream.ts](../../src/engine/tool-argument-stream.ts)).

---

## 4. Permission Escalation and Parking

When a tool requires explicit confirmation (for example running an unrecognized bash command in `default` mode), the worker evaluates `onPermission`. The spec carries `deny`, `fail`, or `escalate`. The setting `fleet.permissions.mode` (default `judge`) selects the posture. `main` and `judge` travel as `escalate` with a permit that routes ordinary asks to the main authority: under `main` the main agent decides them, and under `judge` the main session's safety judge decides them in the orchestrator and the grant broker delivers its verdict like a main grant. Dispatch resolves `judge` to `deny` where no judge can answer ([grant-authority.ts](../../src/domains/dispatch/grant-authority.ts)).

```mermaid
stateDiagram-v2
    [*] --> CheckPermission
    CheckPermission --> DenyPosture : onPermission = "deny"
    CheckPermission --> FailPosture : onPermission = "fail"
    CheckPermission --> EscalatePosture : onPermission = "escalate"

    DenyPosture --> ToolDenied : Return structured denial to model
    FailPosture --> AbortRun : Exit process with code 3 (WORKER_EXIT_PERMISSION_REQUIRED)

    state EscalatePosture {
        [*] --> ParkCall
        ParkCall --> EmitEscalatedEvent : stdout <- pancode_permission_escalated
        EmitEscalatedEvent --> WaitForInput
        WaitForInput --> ResolveApprove : stdin -> permission_decision (approve)
        WaitForInput --> ResolveDeny : stdin -> permission_decision (deny)
        WaitForInput --> TimeoutFallback : timeoutMs reached
    }

    ResolveApprove --> RunTool : Execute tool
    ResolveDeny --> ToolDenied : Return structured denial to model
    TimeoutFallback --> ApplyFallback : Apply fallback posture (deny | fail)
```

1. **Deny:** Immediately returns a structured denial to the model, allowing the run to continue without making the call. The denial text is specified in [Worker denial format](#worker-denial-format). The third refused execute call in one run ends it with exit code `3`, as specified in [Worker refusal limit](#worker-refusal-limit).
2. **Fail:** Terminate the run at the first refusal, exiting the worker subprocess with exit code `3` (`WORKER_EXIT_PERMISSION_REQUIRED`).
3. **Escalate (Parking Loop):**
   - The worker parks the tool execution thread.
   - It generates a unique `requestId` and emits a `pancode_permission_escalated` event to `stdout`.
   - The parent process intercepts this event, displays the approval prompt in the interactive TUI, and waits for the operator.
   - If the operator selects approve or deny, the parent writes `{"type":"permission_decision", "requestId":"...", "decision":"..."}` to the worker's `stdin`.
   - The demuxer resolves the parked promise, resuming tool execution.
   - **Timeout Safety:** If no decision arrives within `escalation.timeoutMs` (default `120000` ms), the worker resumes and applies the `escalation.fallback` posture (default `deny`). If running headlessly (no operator attached) or on runtimes that cannot support park loops, the posture collapses to the fallback immediately.

### 4.1 Denied-escalation memory

To prevent a worker process from repeatedly re-prompting the operator for a call that was already denied, [worker-runtime.ts](../../src/engine/worker-runtime.ts) keeps an in-memory map of denied escalations, keyed by `workerPermissionCacheKey` in [worker-escalation.ts](../../src/engine/worker-escalation.ts). A key combines the exact call (`tool` name and arguments) with the permission conditions (asking axis, action class, and safety-net policy provenance). When a worker re-issues an identical call under the same conditions after a denial from the operator, the main agent, or the timeout fallback, the denial is returned immediately with a reason naming the earlier request, and no escalation event is emitted. Approvals are never remembered. Each approval executes at most one call, and an identical later call needs its own decision. Any change in arguments or policy rails requires a new card.

Refusals by the operator or the timeout fallback do not count toward the [refusal limit](#worker-refusal-limit). Refusals under the `deny` posture count, and so does a main-authority denial of an execute call under `main` or `judge`, including a remembered one returned for an identical retry.

---

## 5. Assignment-aware retry and failover

A worker process produces one immutable **attempt**. Dispatch groups attempts
under a logical **assignment** whose id is the first attempt's
`lineage.rootRunId`. Attached and batch `finalPromise` handles resolve to the
terminal attempt's `RunResult`, not to an earlier failure that happened to
trigger a retry. Each attempt keeps its own sealed run record; assignment state
lives in the agent ledger: the attempt's seat entries (`attempt.end`) and the
collective's close carry the attempt ids, terminal run id, and status.

Detached `monitor collect` resolves the assignment's terminal run and returns
its complete `attemptRunIds` history. `status`, `wait`, `steer`, permission
resolution, and cancellation also accept the assignment id and address the
current attempt. Cancellation prevents queued or future attempts. Pipelines
therefore receive terminal fallback output as their next-stage input.

The assignment also owns the event stream. `dispatch()` returns a single
stream carrying every attempt's frames in order, separated by a synthetic
`attempt_start` frame (`attempt`, `runId`, `previousRunId`, `reason`). The
stream ends when the assignment settles, not when one attempt's worker exits,
so a consumer that drains it has seen exactly the run the terminal
`RunResult` describes. A canceled assignment ends its stream immediately.

Retry timing is governed by `fleet.retry.maxRetries`, exponential backoff, and
the minimum delay a failure class carries. Connection cooldowns gate *new*
dispatches to a known-bad connection and are not applied to retries of an in-flight
assignment, whose retry budget already bounds it. A retry refused at admission
settles the assignment failed and records the denial reason in the assignment's
`outcomeDetail`. The classes, delays, and per-mode route changes are specified in
[Failure classification and retries](#51-failure-classification-and-retries).

Retry also requires evidence that reusing the same checkout is safe. Each
attempt's `RunResult` carries `safety.toolTelemetry`: coverage is `complete`, `partial`, or
`unavailable`, with ingestion errors and unmatched tool starts preserved.
Dispatch suppresses automatic retry after an executed state-changing call,
after an unfinished state-changing call, or when an opaque mutation-capable
runtime cannot prove that the failed attempt left the workspace unchanged.
External CLI peers run with their default writable permission mode unless the
dispatch carries `readOnly: true`. Among external subprocess runtimes, a read-only dispatch is admitted only on
`codex-cli`, which runs under `--sandbox read-only`; `claude-code`, `pi-cli`, and
`opencode-cli` are refused it, because their read-only modes are a tool list or a mode
the peer honors rather than an OS boundary (see
[Read-only runs](safety-model.md#read-only-runs)). Among ACP delegations, an `antigravity` (`agy acp`) connection under `pancode-policy` or `deny-all` governance is admitted for read-only work (including read-only shadow recipes), where PanCode denies every write and command `agy` asks about and force-terminates the peer if it leaves `default` mode; every other ACP peer is refused read-only work. The `codex-cli`, `pi-cli` and `opencode-cli`
runtimes declare a one-shot external agent loop and never retry automatically,
even when read-only. Every other subprocess run and every ACP delegation run
fails closed on retry, because PanCode cannot prove the failed attempt left the
workspace unchanged and no isolated retry workspaces exist.

Failover modes are:

- `none`: exact pins remain fail-closed; retries can only repeat the same tuple.
- `approved`: candidates must be exact members of the operator-approved
  agent/connection/model/host envelope.
- `automatic`: typed failures may replace only implicated route parts. Host
  channel failure or build-version mismatch excludes the host; connection rate limiting excludes the connection.

A request with an explicit `connection` or `host` pin defaults to `none`. An
unpinned request defaults to `automatic`. The model-facing `routing.failover`
field accepts only `none` and `approved`; `automatic` is internal retry policy.
Operator cancellation, policy rejection, permission refusal, and deterministic
task failures do not retry. The first three are neutral to connection/host
infrastructure breakers.

### 5.1 Failure classification and retries

`classifyFailure` in [failure-classification.ts](../../src/domains/dispatch/failure-classification.ts) maps a finished attempt to one of 15 failure classes. `decideRetry` then turns the class into a retry decision: whether to retry, which route parts to exclude, and a minimum delay. The classifier tests evidence in the order of the table below, and the first match wins.

| Order | Class | Evidence | Retry | Route parts excluded | Minimum delay |
| --- | --- | --- | --- | --- | --- |
| 1 | `operator-cancel` | Operator abort or outcome `canceled`. | No | None | None |
| 2 | `policy` | Admission, budget, scope or cooldown rejection, or outcome `denied_by_policy`. | No | None | None |
| 3 | `permission` | Permission failure or worker exit code `3`. | No | None | None |
| 4 | `deterministic-task` | A typed outcome code that retrying unchanged cannot heal: `vram_capacity_fit_failure`, `worker_tool_call_cap_exhausted`, `worker_context_exhausted`, `worker_turn_timeout`, `worker_run_timeout`, `worker_output_cap_exhausted`, `loop_guard_tools_disabled_exhausted`, `exploration_stalled`, `result_contract_exhausted`, `host_verification_rejected`, `obligation_unmet`, `worker_not_done`, `worker_partial_work`, `worker_mutation_blocked`, `merge_withheld`, `worker_removed_tests`, `assurance_compromised`, `information_flow_blocked`, `acp_model_unavailable`, `acp_thinking_unavailable`. Order 11 also assigns this class from diagnostic text. An attempt that left its [evidence obligation](../guide/fleet-dispatch.md#evidence-obligations-and-the-one-retry) unmet is classed `model-quality` before this row is tested, even under one of these codes. | No | None | None |
| 5 | `model-quality` | The coordinator's quality or verification gate rejected an otherwise successful completion, or its result validator found the final result nonconforming (outcome code `result_contract_invalid`, see below). | Yes | `agent`, `model`; the decision also carries typed authority to change agent | None |
| 6 | `host-version` | WorkerSpec version-skew diagnostic, including the wording an older build's worker prints. The request is valid but this host runs an incompatible build. | Yes | `host` | None |
| 7 | `host-channel` | A typed control-channel failure, a reconciler stall kill, outcome `stalled` or `spawn_failed`, or process exit code `255` (SSH). | Yes | `host` | None |
| 8 | `internal` | Bulk evidence incomplete because this host read the worker's stdout too slowly: the orchestrator did not read it to its end within 1 second of a clean exit, or the worker reported that its stdout did not drain within 2 seconds. The route that ran the worker is not at fault. | Yes | None | None |
| 9 | `policy` | Diagnostic names `GitHub Copilot refused the request`, the prefix the `copilot-sdk` adapter writes for a policy, quota, rate-limit or authorization refusal. It is the seat's answer, never retried on this or another account or connection (`isCopilotRefusal` in `src/core/copilot-refusal.ts`). | No | None | None |
| 10 | `provider-refusal` | Outcome `failed` and the provider's content filter answered. The endpoint is healthy. | Yes | None | None |
| 11 | `deterministic-task` | Diagnostic text (see below): a rejected response schema, a malformed WorkerSpec other than version skew, a missing optional runtime SDK component (`copilot-sdk` or `claude-sdk`), a Copilot worker that is not signed in, an ACP model admission or HTTP 400 or 404 prompt verdict, a context overflow, or a provider 4xx. | No | None | None |
| 12 | `connection-auth` | Typed status `401` or `403`, or the provider message matches `401`, `403`, `unauthorized`, `forbidden`, `invalid api key`, or `authentication`. | Yes | `connection` | None |
| 13 | `connection-rate-limit` | Typed status `429`, or the provider message matches `429`, `rate limit`, `too many requests`, or `antigravity quota exhausted`. | Yes | `connection` | 1 second |
| 14 | `host-resource` | The provider message matches `vram`, `gpu`, `cuda`, `oom`, or `out of memory`. | Yes | `host` | None |
| 15 | `capacity` | The provider message matches `capacity`, `overloaded`, or `queue full`. Anthropic's `overloaded_error` is the provider's own load and classifies as `connection-transient` instead. | Yes | `host` | None |
| 16 | `connection-transient` | Typed status `408` or 5xx, a run timeout or outcome `timed_out`, or the provider message matches `timeout`, `timed out`, `temporar`, `unavailable`, `500`, `502`, `503`, `504`, `internal server error`, `econnrefused`, `econnreset`, `fetch failed`, or `connection error`. | Yes | `connection` | None |
| 17 | `worker-runtime` | Outcome `failed` that no earlier test matched. | Yes | `runtime` | None |
| 18 | `internal` | No more specific termination evidence. | Yes | None | None |

The diagnostic text for orders 6 through 11 is the lower-cased join of the worker's `stderrTail` (last 4096 bytes) and the worker's last provider error message. An ACP delegation passes the provider message in place of stderr, and so does a structured-handoff run, which writes nothing to stderr. The text patterns of orders 12 through 16 read only the provider message: the last provider error and the stderr lines that quote one (`[worker] agent ended with stopReason=error: `, `[worker] provider error: `, or a line starting `acp `). A tail with no `[worker] ` line counts whole, because it came from a peer that writes the provider's answer as is. A port number, test name or file error elsewhere in the tail therefore cannot read as a provider status. A typed status from the [provider HTTP status marker](#provider-http-status-marker) decides before any text pattern.

#### Unrepaired result contracts

A worker whose recipe carries a result contract repairs a nonconforming terminal result in its own loop. When it spends its two repair rounds, the worker attests that and the run seals `result_contract_exhausted`, a deterministic failure. When the worker exits successfully but the coordinator's own validator finds the final result nonconforming, no worker attested exhaustion, so the host seals `outcomeCode: "result_contract_invalid"` with the detail `result contract failed: <reason>` (`src/domains/dispatch/grading.ts`). A worker cannot assert that code itself: the dispatch listener in `src/domains/dispatch/attempt-fold.ts` drops it from a worker-authored outcome event, as it drops `host_verification_rejected` and `merge_withheld`.

`classifyFailure` maps `result_contract_invalid` to `model-quality` at order 5, ahead of the evidence tests below it, so the failure is retryable and the retry excludes the agent and the model. The class says nothing about the endpoint, so it neither penalizes the connection breaker nor excludes a host or connection. A retry still waits behind the rules that suppress it for any class, such as a failed attempt that ran a state-changing call.

#### Provider 4xx is not retried

Two rules sit beside the table. A run that left its evidence obligation unmet classifies as `model-quality` before the `deterministic-task` test, even under a deterministic code such as `obligation_unmet`, and is retried once on another model; a pinned route settles failed. The obligation comes from the run's role (explorer, builder, checker, reviewer, judge or council seat), resolved in [obligation.ts](../../src/domains/dispatch/obligation.ts) and described in [Evidence obligations and the one retry](../guide/fleet-dispatch.md#evidence-obligations-and-the-one-retry). Among ACP delegation outcome codes, `acp_auth_required` and `acp_account_verification_required` classify as `connection-auth` and retry on another connection, while `acp_model_unavailable` and `acp_thinking_unavailable` are deterministic and never retried.

A provider message that reports terminal quota or credit exhaustion, such as OpenRouter's `free-models-per-day`, a free-tier daily quota, `insufficient_quota`, exhausted credits or a monthly usage limit, classifies as `policy` right after the context-overflow test of order 11: no retry, no failover and no breaker penalty, because the limit belongs to the account and another attempt spends nothing but time ([quota-exhaustion.ts](../../src/core/quota-exhaustion.ts)). A `quota exceeded` message without per-day, daily or monthly wording, such as a per-minute quota, stays a rate limit. The main session's turn retry skips the same failures.

When the native worker's stderr carries the [provider HTTP status marker](#provider-http-status-marker), a status from 400 through 499 classifies as `deterministic-task` and is never retried, because resending the identical request earns the identical answer. Four statuses are exempt. `401` and `403` retry as `connection-auth`, excluding the connection. `429` retries as `connection-rate-limit`, excluding the connection, after at least 1 second. `408` retries as `connection-transient`, excluding the connection. A 5xx status is never deterministic: every 5xx retries as `connection-transient`. The status comes only from the native worker runtime. ACP delegations and the Claude SDK runtime rely on the text patterns above, with the explicit ACP verdict patterns `acp peer reported http 400|404` and `session/prompt|session/set_model failed: 400|404` ending as `deterministic-task`, and `acp peer reported http 408` as `connection-transient`.

#### Retry decision and delay

- Only outcomes `failed`, `timed_out`, `stalled`, and `spawn_failed` are eligible. `succeeded`, `canceled`, and `denied_by_policy` never retry.
- `attempt` is the zero-based attempt number. A class that retries stops retrying once `attempt >= maxRetries`, and `maxRetries <= 0` disables retry. `maxRetries` is `fleet.retry.maxRetries` (default `2`, so at most three attempts), or one less than `maxAttempts` when an operator-approved route sets it.
- The delay before attempt `n` is the larger of the exponential backoff `500 ms * 2^(n-1)`, capped at 60 seconds, and the class minimum delay.
- `affectsConnectionBreaker` classes (`connection-auth`, `connection-rate-limit`, `connection-transient`, `worker-runtime`) count as failures against the route cooldown, keyed by connection, runtime, and wire model. `fleet.retry.routeCooldownMs` (default `15000`) sets the base cooldown (`<= 0` disables tripping) and `fleet.retry.breakerThreshold` (default `1`) the consecutive failures that open it. A failed half-open probe sets the next cooldown to `min(previous * 2, max(300000, base))` ms (300 seconds, or the base cooldown when larger). Of the host classes, only `host-channel` counts toward an SSH host's channel health; `host-resource` and `capacity` exclude the host from the retry only. The remaining classes are neutral.
- Automatic retry is suppressed, and the assignment settles with the reason in its outcome detail, when the failed attempt executed or left unfinished a state-changing call, when a granted call may have run with an unknown outcome, when tool telemetry cannot rule out a workspace mutation, when the runtime is a one-shot external agent loop, or when the dispatch domain is shutting down.

#### What "another connection" means under each failover mode

| Failover mode | Effect of the excluded route parts |
| --- | --- |
| `none` | The decision's exclusions are cleared. The retry repeats the exact first-attempt agent, connection, model, and host after backoff. A context-overflow retry is refused. |
| `automatic` | Walks the agent's resolved `routes` chain (`nextChainTarget` in [retry-route-plan.ts](../../src/domains/dispatch/retry-route-plan.ts)), re-applying `order: "measured"` on retry and skipping every `(connection, model)` pair already tried (`routeTried`) plus cooling targets and excluded parts. When at least two eligible targets remain on an unpinned request, `liveRetryOrderFor` ([bundle-route.ts](../../src/domains/dispatch/bundle-route.ts)) runs `reorderTargetsByLiveFacts` over that eligible subsequence using `readEndpointAdvisoryUsage`, quota facts, and cost bounds so retries avoid saturated or over-budget backups. `host`: the failed host is recorded as a reroute hop and placement picks again. `connection`: selects the next healthy chain target (even when it is the sole remaining usable target) that differs from the failed connection and is not cooling down; if no alternate chain target qualifies, placement falls back to another eligible connection. `model`: skips targets with the failed model. `runtime`: drops the worker runtime pin. `agent` exclusion changes nothing. |
| `approved` | The next candidate must be an exact member of the approved `agent`/`connection`/`model`/`host` envelope that differs from the current route in at least one excluded part and keeps the same agent. Only a `model-quality` decision under an active route approval may change the agent. A runtime-only exclusion repeats the current route. With no eligible member the retry is denied and the assignment settles failed with `retry attempt N rejected`. |

A provider context overflow or `worker_context_exhausted` is `deterministic-task`, but it earns one reversible escape. Unless the mode is `none`, the retry budget is spent, or the failed attempt was already an overflow retry, dispatch retries once on a route whose context window is strictly larger than the failed route's, inside the approved envelope for `approved`. The retry reason is `context-overflow: <old window> -> <new window> on <connection>/<model>`.

#### Attempt and run-id rules

- Every attempt is a new worker process with its own run id, run scope, and ledger row. The assignment id is the first attempt's `lineage.rootRunId`.
- A retry's lineage is `{parentRunId: previous run id, rootRunId: unchanged, attempt: previous + 1, depth: unchanged}`. A caller-supplied run id hint applies only to the first attempt and is dropped for retries.
- A retry starts with no grants, runs with request origin `internal`, and inherits no wider permit than the failed attempt's. It re-passes admission, so a policy or budget denial ends the chain. Every attempt after the first has execution role `recovery`, so a retry never trains ordinary builder statistics in route history.
- Consumers see one stream per assignment. A synthetic `attempt_start` frame (`attempt`, `runId`, `previousRunId`, `reason`) separates attempts, and `finalPromise` resolves to the terminal attempt's `RunResult`.

### 5.2 Run Record Integrity

A finished run's record is its run journal at `<stateDir>/telemetry/runs/<runId>/`. Settlement appends `run.settled`, version 3, carrying the run's structural facts (outcome and `outcomeCode`, route and `routeResolution` summary, execution role, routing intent, usage and pricing as facts, tool counts, blocked attempts, escalations, validation grounding, quality, host verification, context provenance and the labelled `hashes` the run committed to) and naming the redacted `run-result` object that holds its output, failure text, worktree and check commands. The run's identity is the SHA-256 of the `run.settled` payload as canonical JSON (`runSettledDigest` in [run-digest.ts](../../src/domains/telemetry/run-digest.ts)). Then the evidence assessment is journaled as `evidence.assessed`, and closing the scope appends `run.sealed` over the journal's hash chain head and writes `bundle.json`, so the seal covers the settled facts, the assessment and every object. The sealed directory verifies with only its own files; see [seals and bundles](telemetry.md#seals-and-bundles) and [verify](telemetry.md#verify).

- **Object Key Sorting**: Keys are sorted recursively before serialization; arrays keep their order.
- **Strict Primitive Handling**: `undefined` object properties are omitted; non-finite numbers (`NaN`, `Infinity`) or `bigint` throw an explicit serialization error.

Native worker runs and ACP delegations settle through one finalizer. `settleRunResult` in [run-settlement.ts](../../src/domains/dispatch/run-settlement.ts) builds the receipt and the settlement together with `finishRunResult`, makes `run.settled` durable, and only then lets the ledger row read terminal, so no reader sees a finished row whose record is not on disk and both paths write the same receipt, ledger and event shapes.

A worker process run in the current checkout, with no task worktree, keeps its measured checkout delta on the receipt (`checkoutChanges`, attribution `observed-delta`). Both snapshots run off the event loop ([checkout-changes.ts](../../src/domains/dispatch/checkout-changes.ts)). The baseline is taken before the worker gets its task, although a local worker's process may already be loading, and runs spawned against the same directory while it is being taken share it, since edits between concurrent peers are not attributable anyway. The settle snapshot re-reads only files whose status and stat tuple (mode, size, mtime, ctime, inode) moved since the baseline, plus files whose newer timestamp lay within the 2 s tick window before the baseline, which it compares by content up to a per-snapshot cap and past it counts as changed. A file up to 1 MiB is identified by its content, so a rewrite that leaves the bytes unchanged is no change, and a larger file by its stat tuple. One settle snapshot serves the receipt, the removed-test check of a subprocess runtime, and the report of untracked files a refused run left behind.

Startup orphan recovery ([orphan-recovery.ts](../../src/domains/dispatch/orphan-recovery.ts)) first reaps live local orphan workers in this host and PID namespace whose recorded parent orchestrator is confirmed gone, verifying each worker PID against its kernel-backed birth token before signaling (`findLocalOrphans` and `reapLocalOrphan`, sending `SIGTERM` then escalating to `SIGKILL` while leaving unproven PIDs alone). It then settles a ledger row whose worker is gone from its run's `run.settled` when the journal holds one, and closes it as stalled when it does not, because a run with no settled record did not finish. A terminal row whose journal holds `run.settled` but no seal is sealed, and the row follows that record. A terminal row whose `run.settled` never landed gets the correcting record its row states before the seal. See [Cold-start work](architecture.md#cold-start-work).

Integrity is only the artifact-integrity axis of the canonical trust status.
The other axes are validation grounding, independent review, context
provenance and completion evidence. A verified seal proves that
the run's journal and objects are intact; it does not verify correctness,
establish context authorship, turn a correlated review into an independent
one, or prove completion. Every non-absent canonical fact retains a named
source and authority plus bounded references to detailed artifacts. The full
state vocabulary and compatibility map are documented in
[`evidence-and-memory.md`](evidence-and-memory.md#canonical-trust-status).

### 5.3 Helper Acceptance and Capture Ceilings

Structured helper results ([result-contract.ts](../../src/domains/agents/result-contract.ts)) enforce an aligned acceptance and capture ceiling of 32 KiB (`STRUCTURED_HELPER_RESULT_MAX_BYTES = 32_768` in [result-contract-allowance.ts](../../src/domains/agents/result-contract-allowance.ts)). A worker rejects outputs exceeding 32 KiB during validation, guaranteeing that a worker cannot accept a helper result that exceeds what the orchestrator captures in the run's `run-result` object.

### 5.4 Dispatch and collect result forms

A dispatch result is compact by default (`formatDispatchOutput` in [dispatch-output.ts](../../src/tools/dispatch-output.ts)). Each run keeps its key facts, its trust or verdict line and its evidence notices, and its answer is shown whole up to `floor(1.5 * sealed)` (`ANSWER_SHOWN_OVER_TOLD = 1.5`, falling back to 12,000 bytes when no budget was sealed): the run's sealed `answerBudgetBytes` is `max(2000, floor(12000 / max(1, floor(runs))))` across the batch the dispatch call admitted, fixed at dispatch and told to the worker ([handback.ts](../../src/domains/dispatch/handback.ts); `runAnswerBudgetBytes` and `compactAnswer` in [worker-evidence.ts](../../src/tools/worker-evidence.ts)). A cut answer ends at a line boundary when one falls in its second half and is followed by `[answer excerpt: <kept> of <total> bytes; the whole answer is in monitor(mode="answer", run_id="<runId>")]`, and a cut helper result reports `showing N of M findings`. Detached `monitor collect` and the run record show the same 1.5x sealed allowance ([monitor-collect.ts](../../src/tools/monitor-collect.ts)).

The batch result budget (headings, labels and pointers included) defaults to 24,000 bytes (`BATCH_RESULT_BYTES`) and is overridable on `dispatch` through `max_output_bytes` (`maxOutputBytesArg` in [dispatch-arguments.ts](../../src/tools/dispatch-arguments.ts)); `monitor(mode="collect")` keeps its own separate batch cap. Setting `max_output_bytes` selects the full form: each run returns its whole answer within its share of that budget (the budget divided by the number of runs, at least 1,024 bytes). When a batch's runs together pass the batch budget, every run keeps its heading line, and a run the budget cuts ends with a `monitor(mode="answer", run_id="<runId>")` pointer. `monitor(mode="record")` leads with the run's answer as plain text when the run's seal verifies, cut at `shownAnswerBytes` (`floor(1.5 * sealed)`) with the same pointer, and the record JSON follows with a stand-in for the answer. `monitor(mode="answer")` returns the sealed answer text alone ([monitor.ts](../../src/tools/monitor.ts)).

## 6. Worker Exit Codes

The child process exits with specific status codes to signal run outcomes to the orchestrator:
* **`0`**: The worker process completed without a runtime error; dispatch still requires a nonempty final answer in the settled run result before classifying the run as successful (outcome code `worker_final_output_missing` otherwise).
* **`1`**: The run ended on a provider error (the [provider HTTP status marker](#provider-http-status-marker) precedes the error line), an agent exception, a run bound (`worker_tool_call_cap_exhausted`, `result_contract_exhausted`, and the other typed bounds), or a helper run that never delivered its structured result. A closed control channel also force-exits `1` after the 5-second grace.
* **`2`**: Worker initialization failed: the spec was rejected (invalid, wrong `specVersion`, or stdin closed before the spec arrived), the spec's runtime is not registered, or the rehydrated runtime does not match the spec.
* **`3` (`WORKER_EXIT_PERMISSION_REQUIRED`)**: The run aborted because a tool required permission and `onPermission` was set to `fail` (or timed out to a `fail` fallback), or because the deny posture refused three execute calls in one run. The orchestrator resolves it to outcome `failed` with detail `permission_required`.
* **`255`**: The exit code `ssh` itself returns for a failed connection or channel on a remote host. Classification treats it as `host-channel`.
* **No exit code**: A worker that never reached a live session resolves as outcome `spawn_failed`.

## Worker refusal limit

In the `deny` posture, a refused execute call does not end the run. The refusal returns to the worker model as a tool result, so the model can take another route. The third refused execute call in one run ends it. The worker emits the final `pancode_permission_resolved` event, writes the reason to stderr, aborts, and exits `3`. The orchestrator resolves outcome `failed` with detail `permission_required; <reason>`, and the reason names every refused command:

```text
permission refusal limit reached: the worker ended after 3 refused commands with no approval route: 1) bash `echo $(date)` refused by rule bash-command-substitution; 2) bash `echo $(whoami)` refused by rule bash-command-substitution; 3) bash `echo $(hostname)` refused by rule bash-command-substitution
```

The limit is `WORKER_REFUSAL_LIMIT = 3` in [spec-contract.ts](../../src/lib/worker-wire/spec-contract.ts), and [worker-refusals.ts](../../src/engine/worker-refusals.ts) renders the reason. The counting rules live in [worker-escalation.ts](../../src/engine/worker-escalation.ts) (`countHostRefusal`).

| Situation | Behavior |
| --- | --- |
| `deny` posture, execute-class refusal | Returned to the model. Counts toward the limit. The third ends the run with exit `3`. |
| `deny` posture, other action class | Returned to the model with a denial that names the tool and action class but not the command. Never counts and never ends the run. |
| `fail` posture (`onPermission: "fail"`) | The first refusal ends the run with exit `3`. The reason reads `permission required for <tool> (<class>); fleet.permissions.mode=fail ends this run`. |
| `escalate`, `main` or `judge` posture with a responder | Denials by the operator or the timeout fallback are returned to the model and never count. A main-authority denial of an execute call, by the main agent under `main` or the safety judge under `judge`, is returned to the model and counts toward the limit, because a granting host that keeps refusing is no route either. A timeout whose fallback is `fail` ends the run at once. |
| `escalate` or `main` posture with no responder (headless run, ACP, fleet CLI), or a `judge` ask the judge cannot reach (a remote placement) | The posture collapses to its configured fallback immediately. Fallback `deny` behaves as the `deny` row, and fallback `fail` as the `fail` row. |
| Claude SDK worker runtime (`claude-sdk`) | Follows the `deny` and `fail` rows: a `deny` execute refusal returns to the model through the SDK permission callback and counts, and the third ends the run with exit `3` and the limit reason (`emitClaudeToolPermissionDecision` in [tool-safety.ts](../../src/engine/claude/tool-safety.ts), `endsPermissionRun` in [sdk-runtime.ts](../../src/engine/claude/sdk-runtime.ts)). Known limit: these Claude SDK paths are tested only against a fake SDK, never a live Claude subscription. |

Exit `3` is the `permission` failure class, which never retries. The main agent's `dispatch` tool also blocks an identical dispatch for the rest of the user turn after an attested `permission_required` failure, with the reason `dispatch duplicate blocked: this exact dispatch already failed with permission_required in this user turn`. The remedy is to change the authorized scope or route, because changing the command cannot create an approval route that does not exist.

## Worker denial format

A worker denial names what was refused instead of the policy outcome alone. `formatWorkerRefusal` in [worker-refusals.ts](../../src/engine/worker-refusals.ts) renders it as the tool, the command, and the rule:

```text
<tool> `<command>` refused by rule <rule>
```

For example, ``bash `echo $(date)` refused by rule bash-command-substitution``.

- **Tool**: the canonical tool name of the refused call.
- **Command**: the command the policy evaluated. For `bash` and `verify` that is the command string or the resolved argv. Other execute tools fall back to the call's allowlisted target preview. The text is trimmed and secrets are redacted with `redactSecretString`. A command longer than 200 characters keeps its first 200 characters followed by `…`. An empty command reads `(no command)`.
- **Rule**: the first present of the confirmation rule id (for an ask decision), the policy `ruleId`, the policy `reasonCode`, and the literal `autonomy`.

Only execute-class refusals carry the command and rule. The `permission_resolved` reason and the tool result the model reads lead with them, because the model-facing rejection text caps each line at 300 characters and would otherwise cut them off:

```text
permission denied by policy: <tool> `<command>` refused by rule <rule>; dispatched workers run non-interactively (fleet.permissions.mode=deny); <tool> requires execute confirmation. <up to three policy reasons>
```

The policy reasons name the remedy when one exists, such as running one command per bash call or using the typed git tool, so the model does not retry respelled variants. When the run ends at the refusal limit, the run's settled `outcomeDetail` and `failureMessage` carry the limit reason shown in [Worker refusal limit](#worker-refusal-limit) instead.

## Provider HTTP status marker

The native HTTP worker runtime remembers the HTTP status of the last provider response. It reads the status at the fetch boundary that every provider adapter shares, because `pi-ai`'s adapters report a response hook only for 2xx answers. When the run ends on a provider error and that last status is 400 or higher, the worker writes one plain stderr line before the error text:

```text
[worker] provider answered http 400
```

The prefix is `WORKER_PROVIDER_HTTP_STATUS_MARKER` in [spec-contract.ts](../../src/lib/worker-wire/spec-contract.ts). The line is not a control frame and carries no `@pancode-control/1 ` prefix. The orchestrator finds the last occurrence in the worker's stderr tail and parses the three-digit status that follows. Dispatch reads it only in `classifyFailure`, where it separates a request the server rejected from a transient failure; see [Provider 4xx is not retried](#provider-4xx-is-not-retried). The ACP, Claude SDK, and external CLI runtimes do not write it.

## Run event journal

Live dispatch events exist only in the orchestrator's memory. A second process can follow a run in flight only through a file, so every dispatched run writes each display row twice: the full row to its display feed, `<stateDir>/runs/<runId>/feed.jsonl` ([run-feed.ts](../../src/domains/dispatch/run-feed.ts)), and its structural projection to its telemetry journal at `<stateDir>/telemetry/runs/<runId>/journal.jsonl` as a `run.feed_appended` record ([run-event-journal.ts](../../src/domains/dispatch/run-event-journal.ts)). `pancode fleet view`, `fleet view --follow`, and the Agents panel's live stream takeover read the feed. None of them shares memory with the orchestrator, so `fleet view` also works from a second terminal or over SSH. The journal's framing, rotation and seal are described in [journals](telemetry.md#journals).

The feed is run state, like the session ledger, not telemetry. It sits in the run's state directory next to its recordings, is never shared, folded or sealed, and is removed with the run's row when the run leaves the ledger ring. The journal projection is what a sealed run scope keeps and a share can carry.

Writing a feed row never touches the disk on the emitter's stack. The row's `seq`, redaction and held text are settled at once; the line joins a per-file queue that one `setImmediate` flush writes with an async append, one write in flight per file ([deferred-writes.ts](../../src/domains/dispatch/deferred-writes.ts)). The run's owner record and its grant asks in `<stateDir>/runs/<runId>/` take the same queue, keeping only the newest contents of each file; an operator's answer to a grant is written at once. A run's settlement flushes its feed, closing rows included, before it publishes the run's terminal event, the dispatch domain's drain and stop flush everything queued, and queued lines still unwritten when the process exits are written synchronously at exit. A second process therefore sees a row a tick after it is fed, not on the same stack.

### Writer ownership

[run-event-journal-bridge.ts](../../src/domains/dispatch/run-event-journal-bridge.ts) subscribes to the dispatch domain's `run.progressed` live event and its terminal pair. The dispatch domain publishes `run.progressed` for every consumer-visible event of every run, so the feed covers attached, detached, batched and retry runs whether or not a caller iterates the run handle. The bridge attaches only when a composition root passes `journalRunEvents: true` to the dispatch domain. The orchestrator entry (`src/entry/orchestrator.ts`, which serves interactive, headless and ACP sessions), `pancode run` and `pancode fleet run` do. In the same process the model-facing dispatch tool builds its event registry with `journal: null`, so exactly one producer feeds each run. The projection goes to the run's telemetry writer, the same writer that journals the run's calls and its `run.settled`; a run with no open telemetry owner gets no projection but still gets its feed. `fleet.history.journal` (default `true`) turns both off for runs dispatched afterwards. A run dispatched with it off still has its ledger row and its settled, sealed run record.

### Record format

Each feed line is one JSON object, newest last: `v` (`1`), `seq` (per run, starting at 1, increasing by one per line), `at`, `kind` and the row's fields. Rows carry the worker's prose, a tool call's start and finish with its redacted descriptor, outcome and duration, the tokens each model call processed, a reasoning block opening (never its content), approvals and refusals, and each terminal result the host refused (`pancode_helper_result_rejected`), with the reason as `reason` and the submitted payload as `detail`, cut to 4 KiB (`REJECTED_RESULT_MAX_BYTES`). Prose deltas are coalesced into one row per 250 ms (`TEXT_COALESCE_MS`). Every string is secret-redacted with the redaction the journals use before it is written, and a prose row holds back its last two words until the next line, so a credential split across two rows is still redacted.

Each `run.feed_appended` journal record carries `seq` and a `body` with only the structural fields: kinds, tools, call ids, outcomes and durations, never prose, arguments, results or reasoning.

| `kind` | Fields | Notes |
| --- | --- | --- |
| `open` | `runId`, `agentId` | Written once per run on its first fed event or at its settlement. A run reopened after a resume appends another `open`. |
| `event` | `type`, optional `tool`, `callId`, `outcome`, `durationMs`, and in the feed the display fields | One feed entry. The only kind that can be dropped. |
| `journal_truncated` | `reason`, `droppedFromSeq` | Written once, the moment dropping begins. `reason` is `per-run size cap`. |
| `result` | `outcome`, `exitCode`, optional `attemptRunId` | Written when the run settles. `attemptRunId` is present when the terminal attempt is not the logical run. |
| `terminal` | `outcome` | Always the last record. Later events for the run are discarded. |

In the journal, `type` is one of `agent_start`, `agent_end`, `attempt_start`, `message_end`, `thinking`, `route_warning`, `pancode_tool_start`, `pancode_tool_finish`, `pancode_tool_observation`, `pancode_permission_escalated`, `pancode_permission_resolved`, `pancode_run_outcome`, `pancode_steer_received`, or `unknown` for any other display type. `callId` pairs a tool start with its finish, and `outcome` is `ok`, `error` or `blocked`.

### Bounds

The feed and the journal projection are each capped at 2 MiB per run (`RUN_FEED_CAP_BYTES`, `RUN_EVENT_JOURNAL_CAP_BYTES`). Past the cap `event` rows are dropped behind one `journal_truncated` row, while `open`, `result` and `terminal` are always written, so a capped feed still says what the run was and how it ended. A writer failure never reaches the dispatch. The run's telemetry scope outlives its row in the ledger ring and expires under telemetry [retention](telemetry.md#retention); its feed does not.

### Readers

`readRunFeed` reads at most the last 256 KiB (`RUN_FEED_READ_TAIL_BYTES`) of the run's feed and discards a leading partial line. It reports `truncated` when the head was skipped, the writer dropped rows, or the caller's line limit cut the result. `fleet view` keeps the newest 400 transcript lines. The Agents panel's takeover ([run-feed-fold.ts](../../src/domains/dispatch/run-feed-fold.ts)) folds each feed incrementally: it remembers the byte offset it consumed, reads at most 512 KiB per 250 ms poll, restarts a fold when a file shrinks, and keeps 600 stream rows.

### Why the Agents takeover depends on it

The ledger gives a run its identity, route, budget and lifecycle, and the read model's run DTO over the run's sealed scope gives a finished run its verdict. Every row of a takeover's chronological stream comes from the feed. With `fleet.history.journal` off a run still lists, and the takeover says no display feed exists for the run. See [Agents panel live stream and takeover](../guide/fleet-dispatch.md#agents-panel-live-stream-and-takeover) for the operator view.

## Route history and measured ordering

Route history is a fold over this host's settled runs, not a separate database. [route-history.ts](../../src/domains/telemetry/route-history.ts) reads the newest 2,000 run scopes under `<stateDir>/telemetry/runs/` from the last 30 days, by directory time, and turns every `run.settled` that carries a `routeResolution` summary into one `RouteResolutionHistoryEntry`. A sealed run outside that bound leaves the fold and is not checked again while the process runs. It re-reads a run only when its bundle, journal segments or objects change. Each sealed run's entry is also kept in `route-history.json` in the cache root under the stat of every file its seal covers, so a new process reads and verifies only the journals that changed since some process last folded them; deleting the file only makes the next process read every journal. The route observer ([route-observer.ts](../../src/domains/dispatch/route-observer.ts)) journals each admitted `route.decided` summary and serves snapshot-consistent observations for measured ordering and plan-card forecasts.

An entry has this shape:

| Field | Meaning |
| --- | --- |
| `runId`, `digest` | The run and its identity, the SHA-256 of its `run.settled` payload. |
| `sealVerified` | Whether the run's seal verifies. Only a verified run contributes quality, cost or timing. |
| `key` | The history key `{role, connection, model, thinkingLevel, host}` matched by measured ordering and forecasts. |
| `resolution` | The settled `RouteResolutionSummary` (`role`, `target`, `origin`, `position`, `order`, `reasons`) from `run.settled.routeResolution`. |
| `settled` | The label below, from `routeSettledLabel`. |
| `reliability` | `success`, `failure`, or `neutral`. Cancellation, policy denial, and permission refusal are neutral. |
| `firstPass` | The run succeeded on the assignment's first attempt. |
| `pricedCostUsd`, `cacheRead`, `phaseTiming`, `reportedNanoAiu?` | The run's priced spend as a fact (unknown when any part went unpriced, never free), whether it read cache tokens as measured, its queue wait and end-to-end time, and optional runtime-reported seat debits when every call reported one. |
| `settledAt` | The run's end time. |

`settled` takes one of these values:

| Label | Meaning |
| --- | --- |
| `success` | The run's outcome is `succeeded`. |
| A typed outcome code, such as `worker_tool_call_cap_exhausted`, `result_contract_exhausted`, `obligation_unmet`, or `merge_withheld` | The run settled with that `outcomeCode`. The deterministic codes are listed in the `deterministic-task` row of [Failure classification and retries](#51-failure-classification-and-retries); `result_contract_invalid` is the one code that does not suppress retry. |
| `permission_required` | A failed run with no outcome code whose outcome detail begins `permission_required`. |
| `failure` | A failed run with neither an outcome code nor a permission detail. |
| `timed_out`, `stalled`, `canceled`, `denied_by_policy`, `spawn_failed` | Any other outcome keeps its own name. |

Because the label is computed from `run.settled` on every read, every entry has one.

Measured route ordering (`order: "measured"` on a route entry, `orderTargets` in [route-order.ts](../../src/domains/dispatch/route-order.ts)) preserves every listed target without dropping any or starving unmeasured ones. Targets with fewer than six quality-labeled outcomes (`MINIMUM_QUALITY_LABELED_OUTCOMES`) keep their listed index so new targets run and accrue history. Targets with at least six labeled outcomes fill the remaining positions: those clearing both the quality (`0.6`) and reliability (`0.6`) floors rank first by balanced score (`scoreRoute` in [route-policy.ts](../../src/domains/dispatch/route-policy.ts)), followed by below-floor measured targets in listed order, with ties broken stably by listed index. The observer projects each verified entry to a quality label (`pass`, `fail`, or `unmeasured`, reserved for independent evidence), `reliability`, `firstPass`, completed cost, and completed timing rather than reading `settled` directly.

Smart worker routing (`reorderTargetsByLiveFacts` in [route-smart-order.ts](../../src/domains/dispatch/route-smart-order.ts), integrated through `applyLiveRouteOrder` in [route-order.ts](../../src/domains/dispatch/route-order.ts) and [bundle-route.ts](../../src/domains/dispatch/bundle-route.ts)) runs as a pure pass on top of the listed or measured chain for unpinned multi-target worker routes. When the head target is full (`occupied >= limit` from cross-process `dispatch-admission.json` occupancy plus virtual wave placements), in quota `"warning"` or `"denied"` state, or estimated above an applicable call or remaining session cost bound, live ordering stably promotes at most one eligible unconstrained alternative to index `0` without inventing models or dropping targets. For unpinned single-target routes, it keeps the target unchanged and emits an advisory `singleModelHint` (`workerRouteHints`) when saturation or quota pressure applies. `pancode routes --why` prints both the measured and live ordering reasons (`createMeasuredRouteOrderer`, `createLiveRouteOrderer`). See [Smart Worker Routing & Measured Ordering](capacity-and-scheduling.md#8-smart-worker-routing--measured-ordering) for the live-fact predicates and cross-process lease mechanics, and [fleet-dispatch.md](../guide/fleet-dispatch.md) for the operator-facing view.

## Worker prompt compilation

Workers compile their system prompt as the third tier, after the attended and headless main-agent tiers, through `compileWorker` in [compiler.ts](../../src/domains/prompts/compiler.ts). The tiers and the shared fragment table are specified in [prompt-compilation.md](prompt-compilation.md). A worker prompt is built from these fragments, in this order:

1. `identity.pancode-worker`
2. `operating.contract` (or `operating.work` under `prompts.profile: v2`), optional `operating.decisions`, and `operating.worker`, rendered as one operating contract section
3. `operating.steering`, only when live steering is available
4. `safety.yolo-worker` when the permit inherited the operator's yolo, else `safety.worker` for a worker holding `bash`, `run_script` or `verify` and `safety.worker-no-shell` for one holding none, rendered with the worker's permit
5. `dispatch.read-only`, only for a read-only dispatch
6. The persona, which is the recipe body or a caller `persona` override, followed by the block for any bound skills

The compiler also places a tool-contract block after the steering section, and appends the rule fragments scoped to the run. The turn-scope guidance is not compiled: dispatch sends it as a separate `dispatch-turn-scope` task message. Per-run context never enters the stable prompt. It travels as dynamic prompt messages, listed in [built-in-agents.md](../guide/built-in-agents.md#worker-context-injection), so the stable prompt stays fixed for a recipe and tool surface, apart from the path-scoped rule fragments.

The path-scoped project rules and handbook units the dynamic messages leave out travel in the worker spec instead. On a read, edit or write of a matching path, the worker's reminder offers the matching rules it has not offered yet, a bounded few at a time, and names how many more apply; those come on a later match. The run record's `projectContext.scopedRules` counts the rules handed to the worker and hashes them as packed; it does not record which ones the model was shown. The packed rules are not an input to `compiledPromptHash` or `promptSignature`, which hash the system prompt, the dynamic messages and any context seed. `run.settled` keeps the hash as a `project-context` commitment, so the context-provenance axis cites it. `dropped: true` records that the worker's first frame left them out to fit its byte budget, so the worker never had them.

`liveSteering === false` drops `operating.steering`. The dispatch extension passes it when its host reports `workerSteering: false`, which means no steer channel reaches the worker. `src/cli/fleet.ts` always sets it. `src/cli/run.ts` sets it unless `--steer-channel` was given. `src/entry/orchestrator.ts` sets it for a headless session. The same flag drops the steering fragment from a headless main prompt when that run has no steer channel.

The install rule in `operating/contract.md` applies to every tier, workers included. A check that cannot run because its declared dependencies were never installed is setup, so install and rerun. A failure confined to files the change does not touch is reported instead of repaired, and no install is run for it. The unattended finishing rule is not part of the worker tier. See [Reporting workers and the finishing rule](#reporting-workers-and-the-finishing-rule).

## Reporting workers and the finishing rule

A reporting worker is a native worker whose recipe sets `synthesis: true` and whose admitted tools include no delivery tool. Delivery tools are `write` and `edit`, plus `code_nav` for a recipe with `product: orientation`. When a reporting worker reaches its lifetime tool-call cap, the runtime locks tool use and gives the model one text-only synthesis round. The sealed synthesis is the product, and the run is not failed with `worker_tool_call_cap_exhausted`. A worker with a delivery tool, or a recipe with `synthesis: false`, keeps the exhausted outcome. A model that keeps emitting tool calls after the lock ends with `loop_guard_tools_disabled_exhausted`.

The unattended finishing rule is separate. It tells a run to restate the task as clauses, map each clause to evidence in the diff or a check it ran, and name any clause without evidence as not done. It allows a new reproduction test only for a clause no existing test covers, only when the task and project instructions allow tests, and expects the test to follow neighboring tests and fail on untouched code first. It lives in the `operating.contract-headless` fragment, which only a headless main agent renders, and in the persona of the `coder` recipe ([coder.md](../../src/domains/agents/builtins/coder.md)). No other worker persona carries it, and attended sessions do not. See [built-in-agents.md](../guide/built-in-agents.md#unattended-finishing-rule).

Verify entry resolution for Python projects and the changed-test runners a fleet check step recognizes are specified in [tool-usage.md](../guide/tool-usage.md).

## Role handback

A native worker with a role stops reading before its context fills. Before each request the worker compares the request's input with its role's share of the usable window, 70 percent for an explorer, checker, reviewer, judge or council seat and 85 percent for a builder, and at that share tools lock and the next round reports ([handback.ts](../../src/domains/dispatch/handback.ts)). [Handback and answer budgets](../guide/fleet-dispatch.md#handback-and-answer-budgets) gives the operator-facing detail.

---

## Parallel architect plans and writer-set enforcement

When multiple writable workers run in one parallel dispatch call without isolated task worktrees, admission enforces disjoint destinations before spawning any process ([intent-compatibility.ts](../../src/domains/dispatch/intent-compatibility.ts), [writer-set.ts](../../src/domains/dispatch/writer-set.ts)).

### Selectable architect plan paths

`isSelectableArchitectPlan` marks a request eligible to select its plan path from typed dispatch intent when all four conditions hold: the request is writable (`readOnly !== true`), its gate role is not one of the non-selectable roles (`reviewer`, `judge`, `synthesis`, `member`), no coordinator `resultContractOverride` is set, and the agent recipe's `resultContract` is `kind: "architect-plan"` using the default `artifactDefaultPath("plan")`.

`resolveArchitectPlanContract` resolves the contract path deterministically:

- **Fixed contracts (`selectable === false`)**: The contract path never moves. Any `intent.expected_outputs` entry that contradicts the fixed path is refused.
- **Selectable contracts with `intent.expected_outputs`**: Requires exactly one normalized file path strictly under `.pancode/artifacts/`; multiple destinations or paths outside `.pancode/artifacts/` are refused.
- **Selectable contracts with `intent.write_roots` only**: Inspects write roots at or below `.pancode/artifacts/`. A directory root maps to `<root>/PLAN.md`, a `.md` file path maps to itself, and `.pancode/artifacts` alone maps to `artifactDefaultPath("plan")`. When multiple distinct candidate paths result, or a candidate is invalid, admission refuses and asks for an explicit `intent.expected_outputs` file.
- **Boundary and symlink containment**: `architectPlanOutsideWriteRoots` refuses any request whose declared `intent.write_roots` do not cover the resolved contract path, and (when `cwd` is supplied) refuses paths whose canonical target redirects via symlink outside canonical `cwd` or `.pancode/artifacts/`.

### `writer_set_conflict` and checkout writer sets

`writerSetConflict` inspects every non-isolated writer in a parallel dispatch call (excluding `worktree: true`, `readOnly: true`, `read-only` recipes, and read-only review recipes with no write roots):

1. **Contract-path collision**: Computes each writer's canonical required contract path (`architect-plan` or `artifact-report`) via `dispatchResultContract`. Any pair resolving to the same canonical contract path is refused with `writer_set_conflict:`. For selectable architect plans, the refusal advises declaring disjoint `intent.write_roots` under `.pancode/artifacts/` (such as `.pancode/artifacts/a` and `.pancode/artifacts/b`) and updating `intent.expected_outputs` to match; for fixed contracts, it advises serializing with `writers: 1` or using `worktree: true` where supported.
2. **Overlapping or undeclared write roots**: Any remaining pair with missing `intent.write_roots` or overlapping canonical write roots (one containing or equal to the other, ignoring atomic write-once store directories confined by `confineGrantOnlyWriters`) is refused with `writer_set_conflict:`.

Across separate dispatch calls and processes, `joinWriterSet` serializes conflicting writers on one checkout behind a version-2 lease file under `<stateDir>/checkout-writer-leases/<sha256>.json`, validated by host, `pid`, `processBirthToken`, and heartbeat expiry.

---

## Single-host SSH recovery v1

Remote SSH worker runs survive dropped SSH links and local restarts through an encrypted remote spool, durable home-side state, write-ahead work landing, Ed25519 post-seal deletion receipts, and boot-clock spool expiry ([delivery-codec.ts](../../src/lib/worker-wire/delivery-codec.ts), [delivery-state.ts](../../src/domains/dispatch/delivery-state.ts), [delivery-receipt.ts](../../src/domains/dispatch/delivery-receipt.ts), [delivery-status.ts](../../src/domains/dispatch/delivery-status.ts), [delivery-return.ts](../../src/domains/dispatch/delivery-return.ts), [detach-expiry.ts](../../src/worker/detach-expiry.ts)).

### Encrypted 4-lane spool

`deriveDeliveryKeys` derives five distinct 32-byte keys from the 64-hex delivery token and 32-hex `deliveryId` via HKDF-SHA256 using domain info `pancode/ssh-delivery/v1/<lane>`: four data lanes (`bulk`, `stderr`, `inbox`, `work`) plus `meta-mac` (`pancode/ssh-delivery/v1/meta-mac`) for metadata and wire-response HMAC-SHA256 tags.

Every record written to the remote spool files (`bulk.ndjson` on `bulk`, `stderr.log` on `stderr`, `inbox.ndjson` on `inbox`, and `work.bundle.enc` plus `work-files.enc` on `work`) is wrapped by `encryptDeliveryRecord` with AES-256-GCM (12-byte random IV, 16-byte authentication tag) using canonical JSON AAD `[deliveryId, lane, seq]`. `decryptDeliveryRecord` and `parseEncryptedRecordEnvelopeLine` require canonical encoding, exact sequence continuity, and valid AEAD tags with no plaintext fallback. At worker exit, `FinalSpoolMeta` binds `lanes`, `work`, `exitCode`, `finalBulkSeq`, `finalControlSeq`, and `specDigest` into `rootDigest` (`computeRootDigest`) and authenticates the final metadata with `metaMac`.

### Home-side state layout and write-ahead work landing

All home-side recovery files live under `<stateDir>/runs/<runId>/` inside `0700` owner-checked directories, written atomically at mode `0600` with `O_NOFOLLOW`, file `fsync`, and parent-directory `fsync`:

| Path | Purpose |
| --- | --- |
| `delivery.json` | Closed version-1 `HomeDeliveryRecord` tracking phase (`prepared` through `confirmed`, `expired`, `incomplete`, or `conflict`), lane cursors, `rootDigest`, `settlementDigest`, `sealDigest`, receipt state, and status snapshot. |
| `receipt-key.pem` | Exclusive Ed25519 PKCS#8 private key (`O_CREAT \| O_EXCL`) used to sign deletion receipts and derive purpose-separated HKDF keys for home-only sidecars. |
| `token.enc` | AES-256-GCM wrapped 64-hex delivery token (`pancode/ssh-home-token/v1`). |
| `recovery.claim` | Exclusive process-owner lock (`O_CREAT \| O_EXCL`) holding host, PID, boot ID, PID namespace, birth token, and nonce; reclaimed only when the recorded owner is proven dead and its nonce matches on re-read, never by TTL or mtime. |
| `stage/seed.enc` | Encrypted whitelisted non-secret recovery seed (`pancode/ssh-home-seed/v1`); never stores a full `WorkerSpec`, credentials, or prompt text. |
| `stage/return.enc` | Encrypted immutable work-return policy and task-worktree identity (`pancode/ssh-home-return/v1`). |
| `apply-intent.json` | Write-ahead apply and crash-reconcile transaction record for landing returned work locally ([delivery-return.ts](../../src/domains/dispatch/delivery-return.ts)). |

`applyOrReconcileStagedWork` lands returned work idempotently through `apply-intent.json`: if the local worktree already matches the exact post-image (`HEAD === tip`, tree matches `targetTree`, and separate files match `afterHash`), it marks `phase: "applied"` without running `git merge` again. From an exact clean pre-image (`HEAD === base`, tree matches `expectedTree`, files match `beforeHash`), it persists `apply-intent.json` (`phase: "planned"`) with `fsync` before mutating, executes guarded `git merge --ff-only --no-edit <tip>`, atomically writes permitted non-git files, verifies the post-image, and transitions to `phase: "applied"`. If a crash interrupts a `planned` transaction after the Git fast-forward succeeds (`HEAD === tip`, tree matches `targetTree`) and every separate file matches either its pre-image or post-image, recovery resumes the planned transaction, publishes the remaining files, verifies the post-image, and transitions to `phase: "applied"` (or `phase: "held"` if post-image verification fails). Any other mixed, dirty, drifted, conflicting, or withheld state transitions to `phase: "held"` without resetting, stashing, or overwriting either copy.

### Ed25519 post-seal deletion receipt

Remote spool deletion authority never relies on an in-memory flag or stream EOF. Before `buildSignedHomeReceipt` ([delivery-receipt.ts](../../src/domains/dispatch/delivery-receipt.ts)) signs canonical `J({ kind: "home", deliveryId, root })` with `receipt-key.pem`, `verifyLocalSealedDelivery` reads and verifies the sealed run directly from disk:

1. `readVerifiedRun` verifies the full run telemetry journal hash chain, segments, objects, and seal, and confirms a resolved `run-result` object exists on disk.
2. `journal.jsonl`, `sealed.json`, and `bundle.json` exist as regular files and agree on scope, `recordId`, and `head`.
3. The journal contains exactly one `run.settled` record and one matching `run.sealed` record, `run.settled.deliveryId` matches `expectedDeliveryId`, and the sole `ssh-delivery` R7 commitment hash (`delivery.rootDigest`, `sha256`, `json-sorted-v1`) equals `expectedRootDigest`.

The signed receipt is sent via `AttachHandshakeRequest` (`type: "receipt"`). After verifying the Ed25519 signature against the pinned `receiptPublicKey`, the remote host durably writes the `ReceiptTombstone` outside the spool before removing the spool directory and syncing its parent directory ([detach-store.ts](../../src/worker/detach-store.ts)), and confirms the receipt afterward with an HMAC-authenticated `receipt_confirmed` response ([detach-spool.ts](../../src/worker/detach-spool.ts)).

### 8-hour suspend-inclusive boot-clock expiry

Finalized remote spools carry a fixed retention horizon of `DELIVERY_TTL_MS` (8 hours). `systemSpoolClock` and `sampleSpoolClock` ([detach-expiry.ts](../../src/worker/detach-expiry.ts)) measure elapsed time using suspend-inclusive boot clocks and OS boot identity (`/proc/sys/kernel/random/boot_id` and `/proc/uptime` on Linux; `kern.bootsessionuuid` or `kern.boottime` and `os.uptime()` on macOS), reading `bootId` strictly before and after `bootElapsedMs` and never using wall-clock time to compute spool age or extend retention.

`evaluateSpoolExpiry` treats a lease as `active` only when the boot identity matches and `0 <= age < expiresAfterMs`; equality expires (`ttl_elapsed`), and a boot change, missing clock, rollback, or invalid lease fails closed as `unknown_age`. `sweepExpiredRemoteSpools` and the detached tokenless sweeper (`scheduleDetachedExpirySweep` spawning `entry.js --sweep-spools` under `.sweeper.lock`) purge expired or prior-boot finalized spools (`runs/remote-*`) and receipt tombstones under per-run locks without passing tokens or secrets in argv or environment variables, leaving active workers and user checkouts untouched.

### `safeToStop` gating

`projectDeliveryStatus` ([delivery-status.ts](../../src/domains/dispatch/delivery-status.ts)) computes `safeToStop` purely from verified durable fields on `HomeDeliveryRecord`, never from a cached boolean. It sets `safeToStop: true` and emits `SAFE_TO_STOP_NOTICE` (`"This job no longer needs the rented host"`) alongside a continuing disk-charges caveat only when every condition holds:

- `phase === "confirmed"` and `receipt.state === "confirmed"`
- `settlementDigest` and `sealDigest` are non-null
- `rootDigest` is non-null and equals `receipt.root`
- `work.state !== "awaiting"`, `work.unaccountedWork !== true`, and `(work.unreturnedCount ?? 0) === 0`
- When `work.policyRef !== null` (a writable job with a frozen work-return policy), `work.unaccountedWork === false` and `work.unreturnedCount === 0` are positively proven

---

## Cross-host agent mail and task watching relay v2

Sessions exchange agent mail and direct-creator task watch streams with sessions on remote SSH hosts over an authenticated v2 relay ([registered.ts](../../src/lib/mailbox/registered.ts), [relay.ts](../../src/lib/mailbox/relay.ts), [control.ts](../../src/lib/mailbox/control.ts), [watch.ts](../../src/lib/mailbox/watch.ts), [store.ts](../../src/lib/mailbox/store.ts), [mail-reach.ts](../../src/domains/agentives/mail-reach.ts)).

### Registered-host pinning

Every outbound dial, launch staging, discovery lookup, route creation, watch subscription, and boot resume resolves remote hosts exclusively from the user's own `settings.yaml` (`validateSettingsFile().settings.fleet.hosts` in `registeredEndpoint` and `listRegisteredHostIds`), never from project settings, labels, wire frames, or caller-supplied endpoints. `"local"` is reserved and rejected as a remote host ID.

Each registered host is pinned by a deterministic `HostPin` (`{ hostId, endpointHash }`), where `endpointHash` is the SHA-256 digest of normalized `{ v: 1, id, host, user, port, identityFile, pancodeEntry }` (`port` defaulting to `22` and `pancodeEntry` to `DEFAULT_PANCODE_ENTRY = "pancode worker"`). Editing or deleting a host in user settings changes or invalidates its pin and immediately fences existing relays and routes. Raw SSH parameters never appear in error reasons or model-facing strings.

### Relay v2 framing and owner-fenced control bridge

The lead opens one outbound OpenSSH pipe to `pancode worker --mail` (`runMailRelayHost` in [relay.ts](../../src/lib/mailbox/relay.ts), kept inside pure `src/lib/**` with no domain imports). The wire speaks `RELAY_PROTOCOL = 2` as strict NDJSON frames capped at `RELAY_LINE_MAX_BYTES` (`256 KiB`), parsed by `parseRelayFrame` across the closed frame set: `hello`, `list`, `listed`, `open`, `opened`, `confirm`, `denied`, `launch`, `staged`, `claim`, `claimed`, `mail`, `receipt`, `watch`, `snapshot`, `unwatch`, `end`, and `error`.

On the remote host, `worker --mail` never inspects session memory or reads remote ledgers directly. For discovery (`list`), pair opening (`open`), and watching (`watch`), it communicates with live local sessions through owner-fenced control directories (`mailbox/<sessionId>/control/{req,res}` in [control.ts](../../src/lib/mailbox/control.ts)) using `sendControlRequest`, `takeControlRequests`, and `writeControlReply`, with every control request bound to the target mailbox's live `owner.json` token and bounded in size (`16 KiB` request, `256 KiB` reply), queue depth (`64`), and lifetime. Ordinary relayed mail does not use control requests: `deliverRelayed` ([relay.ts](../../src/lib/mailbox/relay.ts)) posts envelopes directly into the target mailbox's `incoming/` directory via `postRelayedEnvelope` ([store.ts](../../src/lib/mailbox/store.ts)) and settles admission through durable receipts (`readReceipt` and `awaitReceipt`).

### Mutual HMAC-SHA256 proofs

OpenSSH authenticates the OS account and remote host key on the transport pipe; above it, both ends exchange random 32-byte hex nonces (`leadNonce` and `challenge`) in `hello` and never trust wire-claimed host, workspace, `cwd`, `createdBy`, or kin fields. All proofs are domain-separated HMAC-SHA256 hex digests checked in constant time (`verifyProofHex` in [control.ts](../../src/lib/mailbox/control.ts)):

- **Discovery (`list`)**: `computePeerListProof` (`pancode-mail-v2:peer-list:<leadNonce>:<challenge>:<lead>`) keyed by each side's locally derived `crossHostWorkspaceKeyOf(cwd)`, and `computeChildListProof` (`pancode-mail-v2:child-list:<leadNonce>:<challenge>:<lead>:<child>`) keyed by each known direct child's ledger-recorded 128-bit launch token.
- **Pair opening (`open` / `opened` / `confirm`)**: `computeOpenProof` (`pancode-mail-v2:open:<kind>:<direction>:<leadNonce>:<challenge>:<lead>:<to>`) uses explicit `"lead->host"` and `"host->lead"` direction tags over either the launch token (`kind: "launch"`) or workspace key (`kind: "peer"`) so proof reflection fails. The remote host holds a provisional open for at most `PROVISIONAL_OPEN_TTL_MS` (`30` seconds) and activates the pair only upon receiving `confirm`.
- **Direct-child watching (`watch`)**: `computeWatchProof` (`pancode-mail-v2:watch:<leadNonce>:<challenge>:<lead>:<to>:<q>`) requires the direct creator's launch token bound to the nonces, session pair, and correlation UUID `q`.

### Two-sided mail-reach parity and side-isolated routes and outboxes

Both halves enforce the same reachability predicate (`reachRefusal` in [mail-reach.ts](../../src/domains/agentives/mail-reach.ts)) against their own ledgers: the sender before queuing an envelope and the receiver at admission. Direct creator (`boss`) and direct child (`team`) share one-hop task control (`message`, `reply`, `assign`, `receipt`, `close`, with receipts restricted to the assigner and no child assigning or closing its boss); same-workspace `peer` sessions may exchange `message` and `reply` only; `unrelated` sessions are refused on every operation.

Routes and outboxes on disk ([store.ts](../../src/lib/mailbox/store.ts)) isolate outbound `"lead"` traffic from inbound `"return"` traffic:

- **Version-2 routes**: Stored at `.routes/<peer>/<local>.<side>.json`, where `side` is `"lead"` (pinned to registered `hostId` and `endpointHash`) or `"return"` (riding an active inbound SSH pipe with `RETURN_ROUTE_HOST_ID = "_return"` and derived `returnHash`).
- **Isolated outboxes and receipt-first replay**: Queued mail lives per `(peer, local, side)` at `.outbox/<peer>/<local>/<side>/<id>.json`. `createRelayPump` pumps each active authenticated `(localId, peerId, hostId, endpointHash)` pair FIFO, durably marking `attempted: true` before sending so unacknowledged expiry reports unconfirmed delivery honestly. On receipt, `deliverRelayed` rejects operator envelopes, validates peer and route pin, and checks durable `readReceipt` before posting (and again if posting fails) so retransmission replays an already-admitted receipt instead of issuing a false refusal after target exit.

### Chunked discovery and task watching

Cross-host `list` discovery returns `listed` frames carrying validated `RemoteSessionCard` rows (address, optional name, `state`, optional `surface`, and `"child"` or `"peer"` `relation`, never local paths or secrets, capped at `WATCH_MAX_LIST_CARDS = 256`).

Direct-creator `watch` subscriptions (`0` to `60` seconds, up to `WATCH_MAX_CONCURRENT = 16` concurrent watches per relay) sample the child's owner-fenced control handler every `WATCH_SAMPLE_MS` (`1000` ms) and emit `snapshot` frames only when `sessionViewSignature` changes. Each `SessionView` carries session state, surface, an optional allow-listed `ActiveToolSnapshot` (`bash`, `run_script`, `verify`, `monitor`, `dispatch`, `gateway`, or `tool` with start time, last output time, byte count, and concurrent-call count, never raw arguments or snippets), and up to `WATCH_MAX_TASKS = 256` `TaskView` rows. Both `listed` cards and `snapshot` task arrays are split on row boundaries by `chunkRowsByBytes` within `WATCH_CHUNK_MAX_BYTES` (`192 KiB`, staying under the `256 KiB` relay line cap), numbered with `part` and terminated by `last: true`; watch streams close with `end` (`done`, `unwatched`, `unavailable`, or `closed`).
