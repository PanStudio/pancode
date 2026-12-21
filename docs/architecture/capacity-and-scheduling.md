# Capacity Leases & Fleet Scheduling

The [fleet dispatch guide](../guide/fleet-dispatch.md) explains host setup and capacity controls.

This document specifies the multi-process capacity leasing protocols, host
scheduling models, cross-process transaction locks, and failure recovery
mechanics in the current source tree.

Source implementations: `src/domains/scheduling/`, [capacity-lease.ts](../../src/domains/dispatch/capacity-lease.ts), [admission.ts](../../src/domains/dispatch/admission.ts), [admission-queue.ts](../../src/domains/dispatch/admission-queue.ts), [reservation-store.ts](../../src/domains/dispatch/reservation-store.ts), [route-smart-order.ts](../../src/domains/dispatch/route-smart-order.ts), [route-order.ts](../../src/domains/dispatch/route-order.ts), [route-policy.ts](../../src/domains/dispatch/route-policy.ts), [bundle-route.ts](../../src/domains/dispatch/bundle-route.ts), [retry-route-plan.ts](../../src/domains/dispatch/retry-route-plan.ts), [fleet-preflight.ts](../../src/domains/dispatch/fleet-preflight.ts), [route-facts.ts](../../src/domains/dispatch/route-facts.ts), and [endpoint-capacity.ts](../../src/domains/providers/endpoint-capacity.ts).

---

## 1. Capacity Model & Admission Invariants

Fleet dispatch manages compute resources across local and remote execution hosts as a unified capacity pool. Dispatched workers must acquire a durable capacity lease before they are spawned. Admission checks global, host, and inference-endpoint limits independently.

```mermaid
graph TD
    req[Dispatch Request] --> lock[Acquire Cross-Process Lock: dispatch-admission.json.lock]
    lock --> reap[Reap Expired Leases & Dead PIDs]
    reap --> check[Check Capacity Limits: global, per-host, and per-endpoint]
    check -->|Within Limits| grant[Grant Capacity Lease & Write State]
    check -->|Limits Exceeded| queue[Queue / Reject Request]
    grant --> unlock[Release Lock]
    unlock --> spawn[Spawn Worker Process]
```

| Dimension | Identity | Limit resolution |
| :--- | :--- | :--- |
| Global | All dispatches using the state directory. | `fleet.concurrency: auto` resolves to `AUTO_MAX_WORKERS` (16); a numeric setting sets the exact limit. It is not host-sized, so a small orchestrator host never shrinks remote execution. |
| Host | The local host or one configured fleet host. | For the local host, `auto` takes the smallest of three bounds: the cap of 16, the usable CPUs (which respects affinity masks such as a Slurm cpuset, and a cgroup v2 `cpu.max` quota in this process's cgroup or a parent, rounded up), and the memory bound, which is available memory minus a 2 GiB reserve divided by a 1 GiB estimate per worker. A cgroup memory limit adds a fourth bound: the headroom left by the working set (`anon` plus `shmem`, plus `kernel` where `memory.stat` reports it) minus a 512 MiB reserve, divided by the same estimate, so file pages the kernel can reclaim do not shrink it, and the host kernel, which the cgroup is not charged for, takes no reserve inside it. A local-host capacity refusal under `auto` names the binding bound and says to set `fleet.concurrency` to pin it. Memory held by PanCode's own running local workers is added back so the limit does not collapse as the fleet it admits starts. Host facts are sampled at most every 30 seconds. A numeric setting sets an exact limit. Configured remote hosts apply their own `maxWorkers` (default 2). |
| Inference endpoint | A normalized scheme, host, port, and base path. | A connection's `maxConcurrentRequests` override wins, then a probe in this process, then a fresh persisted probe from an earlier process. Without those facts, a `copilot-sdk` connection defaults to sixteen slots and other local-native connections default to one; vLLM, SGLang and other non-local-native runtimes have no fallback endpoint limit. A discovered slot count still applies before that tier fallback ([endpoint-capacity.ts](../../src/domains/providers/endpoint-capacity.ts)). When several connections share one endpoint, the strongest source wins and, among equals, the smaller limit. |

The conventional final `/v1` mount and a trailing slash normalize to the same endpoint. A `copilot-sdk` connection has no URL, so its key is `copilot-sdk://<connection id>`: the seat behind the connection is its scheduler ([endpoint-capacity.ts](../../src/domains/providers/endpoint-capacity.ts)). Host aliases are not collapsed because PanCode cannot prove they reach the same server. For example, `http://localhost:8080/` and `http://127.0.0.1:8080/v1` remain distinct, while two connections that use the same normalized URL share one endpoint limit.

llama.cpp discovery reads `total_slots` from cached probe results. A router can expose the selected worker's value from `/props?model=<id>` even when router `/props` has no slot count. The selected model's `/v1/models` argv supplies a `--parallel` fallback. LM Studio reads the loaded instance's `parallel` setting and defaults to one slot when its REST response supplies no concurrency fact. Ollama reports one because its native API exposes no slot count; use `maxConcurrentRequests` for a known daemon limit. The client's environment is not server configuration.

The endpoint set is resolved from the configured connections as well as the probed statuses, so it is the same set a second after boot as it is a minute later. An endpoint that resolves to no limit is not checked at all, and "not checked" is not a conservative answer. An endpoint still bound by the blind one-slot default has never been probed by any process, or its record expired. The dispatch domain probes each such endpoint once per process in the background, without the inference-based reasoning check, so a fresh home does not refuse two tasks on a four-slot server.

Behind a model router (`litellm` or `openrouter`), each model routes to its own backend, so `modelEndpointKey` keys a model's streams as `<url>#model=<id>`. Every stream counted under a model key also counts under the router URL, so dispatch admission and the settings endpoint rows, which read the router key, see unchanged totals. Background memory and the `title` role admit against the router key when the router carries a declared or discovered bound, and otherwise against their own model's key, so a chat turn on another model behind the same router does not mark them busy (`backgroundSlotKey`). A generic `openai-compat` endpoint keeps one key, because it is often a single server that answers any model name ([model-routed-provider.ts](../../src/domains/providers/model-routed-provider.ts) `isModelRoutedRuntime`).

### Persisted Slot Discovery

A probe learns a fact about a server, not about the process that asked, so a discovered slot count is written to disk and read back as a prior by the next process.

- **Path**: `<stateDir>/endpoint-slots.json` (`src/domains/providers/endpoint-slots-store.ts:endpointSlotsPath()`)
- **Version**: `version: 1`, one record per canonical endpoint key, at most 64 records (the most recently observed are kept)
- **Transaction lock**: `<stateDir>/endpoint-slots.json.lock` (`withStateFileLock`)
- **Staleness bound**: 24 hours, overridable per process with `PANCODE_ENDPOINT_SLOTS_TTL_MS`

```typescript
export interface DiscoveredEndpointSlots {
  endpointKey: string;   // Canonical inference endpoint identifier
  runtimeId: string;     // Runtime that observed the count
  slots: number;         // Discovered parallel slot count
  observedAt: string;    // ISO-8601 observation timestamp
}
```

Three things bound what a record may claim. A record older than the staleness bound, or stamped in the future, is ignored and pruned by the next write, so a server restarted with a smaller `--parallel` cannot keep over-admitting against yesterday's number. A fresh observation replaces the stored one even when it is lower. A record written by a different runtime for the same host and port is ignored, because a different inference server is a different scheduler. A probe in this process always wins over the record, and `maxConcurrentRequests` wins over both. A well-formed record that fails any of these checks falls back to the conservative default rather than to a guess.

### State Storage & Format

All capacity state is stored in a single durable JSON file:

- **Shared state directory**: when several hosts share one state directory, each lease records its host. The host `local` is a different machine on every host, so its slots count only on the host that took them, and so does a loopback endpoint used from `local`; a named fleet host, a loopback endpoint on a named host (the host's own server) and a non-loopback endpoint are the same machine from everywhere and count across hosts. Endpoint slots are keyed by the endpoint URL alone, so a named host's loopback lease also counts against `local`'s server at the same URL on every host, and against another named host's: such a server admits fewer workers than its limit allows while the other is busy, never more. Give each server its own port or URL to keep their limits apart. A lease from another host cannot be checked for a live owner, so it is kept until this host's clock is `LEASE_CLOCK_SKEW_MS` (60 seconds) past its expiry ([lease-clock.ts](../../src/domains/dispatch/lease-clock.ts)). A capacity denial that counts another host's leases or reservations names those hosts and the command that frees a dead one's, `pancode session terminate <id> --force` ([capacity-lease.ts](../../src/domains/dispatch/capacity-lease.ts) `countsOnThisHost`, `countsOnThisEndpoint`).
- **Path**: `<stateDir>/dispatch-admission.json` (`src/domains/dispatch/admission-store-path.ts:capacityStatePath()`)
- **Version**: `version: 2` (`CapacityStateFile`)
- **Transaction Lock**: `<stateDir>/dispatch-admission.json.lock` (`withStateFileLockSync`). The lock records its owner's host, pid, process birth token, pid namespace and boot id. A waiter steals it only from an owner that is provably gone on this host: a record from an earlier boot, or a pid that is gone or reused. An owner in another pid namespace (an Apptainer `--pid` instance, or the host seen from inside one) is looked up by its namespace and innermost `NSpid` when that namespace is visible, and is never judged by a local pid; this needs both the holder and the waiter to write and read `pidNs`, so a record whose `pidNs` is null, written where `/proc` names no namespace, is judged by its pid. A namespace counts as visible only through a member whose `NSpid` line was read, so on a kernel without `NSpid` (before 4.1) it never is. A lock whose owner cannot be read (anything but a JSON record naming a host and a pid), or whose namespace is not visible here, is stolen after 30 seconds of file age (`STALE_LOCK_MS`). `ownerState` in `src/core/process-identity.ts` adjudicates; the other owner records in the tree still use the plain pid check. Acquisition fails after `FILE_LOCK_ACQUIRE_TIMEOUT_MS` (20 seconds), which is kept under the lease TTL so a process waiting on the lock cannot watch its own lease expire.

```typescript
export interface CapacityStateFile {
  version: 2;
  draining: CapacityDrain | null;
  leases: CapacityLease[];
  reservations: unknown[];  // interpreted only by reservation-store.ts
  cacheLanes?: MainCacheLaneRecord[];
}
```

The store holds process-lifetime state, not history. An unreadable file or a file with another schema version makes admission fail closed with a message naming the path; removing the file resets local admission state. Writing more than `MAX_CAPACITY_LEASES` leases is refused as an admission failure instead of truncating.

---

## 2. Capacity Lease Schema & TTLs

Each in-flight worker holds one `CapacityLease` ([capacity-lease.ts](../../src/domains/dispatch/capacity-lease.ts)):

```typescript
export interface CapacityLease {
  leaseId: string;              // Unique lease identifier
  assignmentId: string;         // Member holding the slot: a top-level run's root ID or a fleet member's control root (field name kept for cross-version reads)
  hostId: string;               // Execution host identifier ("local" or remote ID)
  endpointKey?: string;         // Canonical inference endpoint identifier
  host: string;                 // Owner host
  ownerPid: number;             // Process ID of the orchestrator/worker owner
  processBirthToken: string;    // OS-level token preventing PID reuse collisions
  acquiredAt: string;           // ISO-8601 acquisition timestamp
  expiresAt: string;            // ISO-8601 expiration timestamp
  heartbeatAt: string;          // ISO-8601 last heartbeat timestamp
  reservationOwnerId: string | null;
  reservationMemberId: string | null;
  cacheLane?: CacheLane;
}
```

A lease is keyed by the member that holds it ([bundle-capacity.ts](../../src/domains/dispatch/bundle-capacity.ts) `capacityKey`). A top-level run uses its root run ID. A fleet step uses its control root: its first attempt's run ID, which a retry that continues the step inherits, so a step and its retries hold one lease while sibling steps each hold their own ([bundle-control.ts](../../src/domains/dispatch/bundle-control.ts) `controlRootForAttempt`). Settlement, retry, merge-card and launch-failure paths release the member's lease, never the fleet root's, and a lost lease stops only the member that held it. A release frees the local slot at once, and its durable delete from `dispatch-admission.json` can land later. Until it does, the next grant's write deletes that lease, along with any lease whose failed release waits for the heartbeat's retry, so a let-go lease never fills a slot a grant needs and a member admitted again takes a fresh lease.

The orchestrator process's own model requests are registered in memory against the same endpoint key, so each consumes one endpoint slot before a worker is admitted. The registered requests include a chat turn, the `memory` step, the `title` role (with foreground preemption), the `judge`, `compaction`, `comms` and `vision` sidecar calls, and prewarm requests. This foreground count is not written to `dispatch-admission.json`; process exit releases it. Durable leases and held reservation members carry `endpointKey`, and held members count their peak per wave for the endpoint just as they do for a host.

Execution-plan waves also honor the endpoint bound. A plan with four available worker positions targeting one two-slot server packs at most two of them into a wave, or one when the orchestrator already holds the other slot. Reservation preflight refuses a plan whose peak cannot fit because the scheduler must reserve the whole plan atomically. The refusal names the endpoint, both slot counts, why one slot is already gone, and the moves that actually free capacity:

```text
dispatch: admission denied: endpoint '127.0.0.1:8080' capacity exceeded (2/1 slots): 1 foreground stream holds the slot; reduce the same-wave worker count, set this connection's maxConcurrentRequests to the slot count the server was started with, collect in-flight runs, or point workers at a second server
```

The `2/1` example represents a generic llama.cpp server started with `--parallel 1` while the orchestrator is streaming from it.

A four-slot llama.cpp endpoint leaves three admission slots while one foreground
stream is active. This says nothing about four independent full context windows:
with unified KV, requests can share a single pool. Slot admission does not reserve
VRAM or prove that the aggregate prompts will fit or meet a latency target.

### Prompt Cache Lanes & Cross-Process Occupancy Reads

Alongside worker slots, `dispatch-admission.json` v2 coordinates deterministic prompt-cache lanes across processes sharing a state directory ([capacity-lease.ts](../../src/domains/dispatch/capacity-lease.ts)):

- **Worker lanes (`lease.cacheLane`)**: `claimLeaseCacheLane` assigns each active worker lease the lowest non-negative lane index (`lowestFreeCacheLane`) not held for the same cache key by any live worker lease or active main-session record. The lane lives on the `CapacityLease` and is freed automatically when the lease is released or reaped.
- **Main-session lanes (`cacheLanes`)**: `claimMainCacheLane` claims and renews a `MainCacheLaneRecord` carrying `key`, `lane`, `conversation`, `host`, `ownerPid`, `processBirthToken`, `acquiredAt`, and `expiresAt` (`MAIN_CACHE_LANE_TTL_MS`, one hour). `releaseMainCacheLanes` leaves a released lane hint for one hour (`MAIN_CACHE_LANE_HINT_MS`) so the same conversation prefers its prior lane when free, up to `MAX_MAIN_CACHE_LANES` (`1000`) records. Main-thread lane claims bound lock acquisition at `MAIN_CACHE_LANE_LOCK_TIMEOUT_MS` (`1000` ms) rather than the store-wide 20-second timeout so interactive turns fall back to process-local lanes instead of blocking on a stuck lock.
- **Cross-process occupancy reads**: `endpointCapacityUsage` acquires the admission lock, reaps dead leases, and sums process-local foreground streams, held reservation waves, and live durable leases per canonical `endpointKey`. For retry chain walks, `readEndpointAdvisoryUsage` computes the same snapshot while subtracting at most one proven active lease matching `assignmentId` so a retrying assignment evaluating its own endpoint does not count itself as a competing worker. Advisory routing reads cap lock waits at `LIVE_OCCUPANCY_LOCK_TIMEOUT_MS` (`200` ms, [route-order.ts](../../src/domains/dispatch/route-order.ts)).

### Admission queue

A singular dispatch acquires its lease through the capacity admission controller in [admission.ts](../../src/domains/dispatch/admission.ts), which places the request in a bounded queue ([admission-queue.ts](../../src/domains/dispatch/admission-queue.ts)).

- **Capacity reached is transient.** Direct lease acquisition reports saturation at any dimension as `capacity reached`. The controller keeps the assignment queued and retries, backing off from 10 ms up to 500 ms while nothing is admitted and retrying at once when a lease is released. A request waits until capacity opens, it is canceled, or its explicit deadline passes. The queue has no timeout of its own.
- **Fail-fast errors.** Capacity marked `unavailable` (a limit below 1), drain mode, corrupt state, a full lease store, and every other error fail immediately.
- **Foreground endpoint block.** A request is refused at once, without queuing, when its endpoint is at its limit and one of the holders is a foreground stream. The orchestrator cannot release its slot until the tool call returns, so waiting would deadlock. The error reads `dispatch: admission denied: endpoint '<host:port>' cannot open a worker slot while 1 foreground stream holds the slot (1/1 slots)`, followed by the advice to point workers at a second endpoint or raise `maxConcurrentRequests`. A dispatch the operator started reads instead `dispatch: admission denied: the main turn is using the only slot on endpoint '<host:port>'.` (or `all <n> slots`) and advises running it again when the turn finishes ([admission.ts](../../src/domains/dispatch/admission.ts)).
- **Ordering.** Higher priority first, then plan order within one plan, then first in first out. A plan slot belongs to a member (a top-level run, or one fleet step with its retries), so a retry re-enters the queue with the slot it already holds; sibling fleet members each hold their own slot and plan member. A plan never has more members admitted than its reserved peak, so a parallel wave wider than the free capacity queues its extra members.
- **Bounds.** The queue holds at most 256 requests; the 257th fails with `dispatch: admission queue full (256/256)`. A request whose deadline passed before it was queued reports that it never waited on capacity.
- **Timeout message.** A timed-out request names what it waited on: the endpoint with its holders (leases, held reservations, foreground streams), or the host and global slot counts in use.
- **Renewal runs in one transaction.** Every 10 seconds the controller renews every lease it owns in a single state-lock section with one read and one write (`renewCapacityLeasesUnsafe`). A tick that finds the previous renewal still running skips. A lease that is absent from the store is confirmed lost, because whoever removed it has already handed its slot to another worker. The controller then marks it lost, calls `onLeaseLost` with a `capacity lost` detail, and stops that run.
- **A failed renewal refuses new dispatches.** When the transaction itself fails, for example on a lock timeout or an unreadable store, ownership is unknown rather than lost. The controller keeps the fault and refuses every newly queued local request with `dispatch: admission denied: this process could not renew its capacity leases (<reason>); new work is refused until a renewal succeeds or those runs settle`. Running workers keep going, and only a lease confirmed missing stops its run. The next tick retries, and the first success clears the fault and wakes the queue. A fault also clears once the process holds no leases. A confirmed lost lease refuses new work in the same way, with `no longer in the shared admission store`, until that run settles.

### Reservations

A multi-worker plan (`parallel`, `detached`, `sequential`, `pipeline`, `review`, `compete`, or `council` topology) reserves its capacity before any worker starts. [reservation-store.ts](../../src/domains/dispatch/reservation-store.ts) keeps the reservation records inside `dispatch-admission.json`, under the same lock.

- A reservation holds the global, per-host, and per-endpoint peak of its widest wave. Its members are `held`, then `consumed` when a worker takes the slot as a lease, or `released`. Each fleet step consumes its own member, and so does a loop's repair node, which starts at a later attempt but still finds its member held. Cost upper bounds are recorded as advisory accounting and never deny work.
- Preflight sums the active leases, the foreground streams, and every other active reservation's outstanding members against each limit. An endpoint breach produces the `capacity exceeded` denial above, and a council names its two-member floor.
- A retry rebinds its member to the host and endpoint it actually resolved, atomically under the lock, and fails closed with a named reason when the new route has no room.
- The store keeps at most 500 records. A reservation expires once `DEFAULT_RESERVATION_TTL_MS` (15 minutes) has passed and its owning process is gone. A live owner keeps a long-running plan past the TTL. A host sharing the state directory cannot probe an owner on another host, so it expires that plan only once its own clock is `LEASE_CLOCK_SKEW_MS` (60 seconds) past the expiry, and the owner pushes the expiry out to 15 minutes ahead each time it consumes a member and on every admission heartbeat while it owns the plan, whether or not a member holds a lease then, so a member that runs longer than the TTL, or a next member that waits in the writer-set queue, does not lose its place. Cleanup at dispatch startup reclaims reservations whose owner is gone without waiting for the TTL and preserves those of live sibling processes.
- A denied or unexecuted plan is rolled back. A plan that has consumed a member is released when the scheduler finishes.

### What `/council` Needs on a Single-GPU Setup

A council seats two to five members and runs the whole roster in one wave, so it needs at least two endpoint slots at once, plus a third if the orchestrator's own turn is streaming to the same server. It cannot answer a capacity denial by dispatching fewer members, which is why its denial says so instead of offering that move:

```text
dispatch: admission denied: endpoint 'one-slot-local:8080' capacity exceeded (2/1 slots): no active lease, held reservation, or foreground stream currently holds a slot; a council runs its whole roster in one wave and cannot go below 2 members, so set this connection's maxConcurrentRequests to the slot count the server was started with, collect in-flight runs, or point workers at a second server
```

On a single-GPU box there are three ways to make `/council` work, in order of preference:

1. Start the server with enough slots and let discovery find them. `llama-server --parallel 4` is discovered as four slots and persisted, so every later process sees four without re-probing.
2. Set `maxConcurrentRequests` on the connection when the server's real concurrency is higher than what it advertises. It overrides every discovered value.
3. Point some roster members at a second server. Members on different endpoints do not compete for the same slots.

A server genuinely started with one slot cannot run a council, and admitting one anyway would put two workers plus the orchestrator through a scheduler with room for one. The denial is the correct outcome; the fix is on the server or in the roster.

### Constants & Operational Bounds

| Constant | Value | Description | Source Reference |
| :--- | :--- | :--- | :--- |
| `MAX_CAPACITY_LEASES` | `1000` | Hard cap on simultaneous active capacity leases across all hosts. | [capacity-lease.ts](../../src/domains/dispatch/capacity-lease.ts) |
| `LEASE_TTL_MS` | `30000` ms (30s) | Renewal and fallback expiry horizon when exact process identity is unavailable. A matching live process birth token keeps its lease valid beyond this timestamp. | [lease-clock.ts](../../src/domains/dispatch/lease-clock.ts) |
| `DEFAULT_CAPACITY_DRAIN_TTL_MS` | `3600000` ms (1h) | Automatic expiration window for operator drain mode. | [capacity-lease.ts](../../src/domains/dispatch/capacity-lease.ts) |
| `HOST_DEATH_FAILURE_THRESHOLD` | `2` consecutive failures | Channel failure count before a remote host is classified offline. | [cluster.ts](../../src/domains/scheduling/cluster.ts) |
| Lease renewal interval | `10000` ms | How often the admission controller renews every lease it holds. | [admission.ts](../../src/domains/dispatch/admission.ts) |
| `FILE_LOCK_ACQUIRE_TIMEOUT_MS` | `20000` ms | Default budget to acquire the cross-process state lock. It must stay under the lease TTL. | [state-file-lock.ts](../../src/core/state-file-lock.ts) |
| Admission queue size | `256` requests | Pending requests the queue accepts before failing with `admission queue full`. | [admission.ts](../../src/domains/dispatch/admission.ts) |
| `DEFAULT_RESERVATION_TTL_MS` | `900000` ms (15 min) | Planning horizon of a reservation; only an owner that is gone lets it expire. | [reservation-store.ts](../../src/domains/dispatch/reservation-store.ts) |
| `AUTO_MAX_WORKERS` | `16` | Upper bound for `fleet.concurrency: auto`, and the global pool under `auto`. | [local-capacity.ts](../../src/domains/scheduling/local-capacity.ts) |
| `WORKER_MEMORY_ESTIMATE_BYTES`, `OS_MEMORY_RESERVE_BYTES` and `CGROUP_MEMORY_RESERVE_BYTES` | 1 GiB, 2 GiB and 512 MiB | Per-worker memory estimate, the reserve left for the OS, the orchestrator, and local inference servers, and the smaller reserve inside a cgroup limit. | [local-capacity.ts](../../src/domains/scheduling/local-capacity.ts) |
| `HOST_SAMPLE_INTERVAL_MS` | `30000` ms | Minimum spacing between host samples for `auto`. | [local-capacity.ts](../../src/domains/scheduling/local-capacity.ts) |
| `DEFAULT_ENDPOINT_SLOTS_TTL_MS` | `86400000` ms (24 h) | Staleness bound for a persisted slot count. Override with `PANCODE_ENDPOINT_SLOTS_TTL_MS`. | [endpoint-slots-store.ts](../../src/domains/providers/endpoint-slots-store.ts) |
| `MAIN_CACHE_LANE_LOCK_TIMEOUT_MS` | `1000` ms | Lock acquisition cap for main-session prompt cache lane claims and releases. | [capacity-lease.ts](../../src/domains/dispatch/capacity-lease.ts) |
| `LIVE_OCCUPANCY_LOCK_TIMEOUT_MS` | `200` ms | Advisory lock timeout when smart worker routing reads cross-process endpoint occupancy. | [route-order.ts](../../src/domains/dispatch/route-order.ts) |
| `FLEET_PREFLIGHT_MAX_AGE_MS` | `86400000` ms (24 h) | Validity horizon for persisted per-host fleet preflight records. | [fleet-preflight.ts](../../src/domains/dispatch/fleet-preflight.ts) |
| `MINIMUM_QUALITY_LABELED_OUTCOMES` | `6` outcomes | Minimum pass/fail quality labels required before measured ordering moves a target from its listed index. | [route-policy.ts](../../src/domains/dispatch/route-policy.ts) |

---

## 3. Heartbeats & Dead-Process Recovery

To prevent leaked leases when workers or orchestrators crash:

1. **Worker Heartbeat Protocol**: Active native workers emit control-channel heartbeats every 1,000 ms ([heartbeat.ts](../../src/worker/heartbeat.ts)) for run liveness and stall detection. The watchdog thresholds are in [worker-dispatch-mechanics.md](worker-dispatch-mechanics.md#3-heartbeats-and-the-watchdog).
2. **Capacity-Lease Renewal**: Independently of worker control frames, the process-local admission controller renews every held durable lease every `LEASE_HEARTBEAT_MS` (10,000 ms). A renewal updates `heartbeatAt` and extends `expiresAt` by `LEASE_TTL_MS`.
3. **PID Liveness & Birth Tokens**: The lease reconciler inspects `ownerPid` and validates `processBirthToken` against operating system process tables for records owned by this host. If the PID has terminated or been recycled by the OS, the lease is immediately reclaimed. A record naming another host is not adjudicated with the local process table. On a platform with no birth-token source the token is synthetic and proves nothing about PID reuse, so the lease then also needs a liveness signal and its expiry decides.
4. **Lazy Reaping**: Every admission attempt purges reclaimable leases and dead process records inside the cross-process transaction lock before calculating available capacity.

---

## 4. Cluster Drain & Emergency Control

The fleet can be drained for maintenance without terminating running jobs:

- **Drain Command**: `pancode fleet admission drain [--json]` sets `draining` in `dispatch-admission.json`. `pancode fleet status` reports whether admission is open or draining and until when.
- **Drain Invariant**: When draining is active, existing runs continue to completion, but all new dispatch admissions and new reservations are refused with a drain notice that names the requesting pid and time (`dispatch: admission denied: capacity is draining (requested by pid <pid> at <time>)`).
- **Auto-Expiry**: To prevent an unmanaged lockup if a draining operator disconnects, the drain state automatically expires after `DEFAULT_CAPACITY_DRAIN_TTL_MS` (1 hour). Repeating `fleet admission drain` renews the expiry.
- **Resume Command**: `pancode fleet admission open [--json]` clears the drain state immediately.
- **Process shutdown**: A shutting-down PanCode process uses its own process-local drain flag, which cancels its queued requests. It never sets the durable drain, because that would deny admission in every sibling process.

---

## 5. Fleet Host Registry

[cluster.ts](../../src/domains/scheduling/cluster.ts) holds the host list that placement reads. Host configuration comes from `fleet.hosts` and is read fresh on every call, so a settings edit applies to the next dispatch. The implicit `local` host comes first, then configured hosts in declaration order.

- **State**: A host is `online` or `offline`. Hosts start online. Dispatch eligibility additionally needs a passing doctor preflight, which is durable and checked at placement.
- **Death classification**: `HOST_DEATH_FAILURE_THRESHOLD` (2) consecutive channel failures classify a host offline. Placement then skips it and the dispatch domain reaps its in-flight runs for reroute. A later channel success restores it. Only SSH hosts accrue channel failures.
- **Staleness**: `lastSeenAt` records the last probe or worker heartbeat for display. An idle host is never taken offline for silence.
- **Usage**: `activeWorkers` per host is derived from durable leases, never from a process-local counter. `maxWorkers` is the sized local limit, with the input that bound it (`configured`, `cpu`, `memory`, `cgroup`, or `cap`), or the SSH host's declared `maxWorkers`.

### Host Preflight & Non-Swapping Residency Facts

Remote SSH hosts gain dispatch eligibility through durable preflight records in `<stateDir>/fleet-preflight.json` (version `6`, written atomically with mode `0600` under `withStateFileLockSync` in [fleet-preflight.ts](../../src/domains/dispatch/fleet-preflight.ts)). `fleetPreflightVerdict` fails closed whenever no passing record exists for `(hostId, projectRoot)`, the connection hash or host address changed, the local PanCode version or build identity changed, or the record is older than `FLEET_PREFLIGHT_MAX_AGE_MS` (24 hours).

During `runFleetHostPreflight`, PanCode probes configured connections from the remote host over SSH (`probeConnections`) using read-only listing requests so probing never triggers inference or cold model swaps. Each connection produces a `HostConnectionFact` ([route-facts.ts](../../src/domains/dispatch/route-facts.ts)) whose properties use explicit tri-state `FactState` values (`"true"`, `"false"`, or `"unknown"`): `reachable`, `authentication`, `modelAvailable`, `runtimeCompatible`, and `modelResident`. Unknown facts are never coerced toward true or false.

Residency (`modelResident`) is checked without loading or evicting models:

- **OpenAI-compatible listings (`/v1/models`)**: Reads the matched model's string `status` or `status.value` field when available (`"loaded"` or `"sleeping"` maps to `"true"`, `"unloaded"` maps to `"false"`, and any other string stays `"unknown"`). Only when no string `status` or `status.value` is available and the matched row reports `owned_by === "llama-swap"`, the probe falls back to `GET /running` and marks `"true"` when the model's entry has `state === "ready"`, `"false"` when absent from the running list, and `"unknown"` otherwise.
- **Ollama listings (`/api/tags`)**: Queries `GET /api/ps` (normalizing implicit `:latest` tags) and records `"true"` when the requested wire model is currently resident and `"false"` when it is listed in `/api/tags` but absent from `/api/ps`.
- **Other runtimes**: Runtimes without a supported read-only residency endpoint keep `modelResident: "unknown"`.

---

## 6. Session Cost Ceiling

The scheduling domain also owns the session budget ([budget.ts](../../src/domains/scheduling/budget.ts), [extension.ts](../../src/domains/scheduling/extension.ts)). The ceiling is `safety.limits.sessionCostUsd` (default `5`) and follows settings changes. Only pay-per-token routes carry a USD spend ceiling (`routeCarriesSpendCeiling`); subscription-funded routes (`anthropic-max`, `claude-code`, `claude-sdk`, `openai-codex`, `codex-cli`, `copilot-sdk`, or routes backed by a verified OAuth or recurring-fee funding pool) and local or free routes never enter the spend gate, including compaction overrides, zero-rate connections and enqueued runs. A paid pay-per-token request, chat or dispatch, is admitted only while priced spend plus the request's additional estimate stays below the ceiling. At or over the ceiling an interactive session emits one `BudgetAlert` and waits, polling every 250 ms, until the operator raises the ceiling. A headless caller is rejected with `budget_ceiling: session priced spend $<spent> reached the $<ceiling> ceiling; raise safety.limits.sessionCostUsd`, which ends `pancode run` with exit code `4`. Unpriced routes never enter the gate. Running workers are bound by the ceiling too: every metered worker call rechecks settled plus in-flight spend, and once it reaches the ceiling each running worker on a priced pay-per-token route is stopped, in every mode, so spend passes the ceiling only by the calls already in flight. Workers on subscription, unpriced or zero-rate routes and ACP delegations keep running. A queued dispatch also emits a `BudgetAlert` when spend is at or over the ceiling on a metered route, but the verdict alone does not deny a reservation.

The setting is a finite number of at least 0. Settings validation rejects a negative value, and `createBudgetState` throws `budget: ceiling must be >= 0 (got <val>)` if one reaches it. `0` means no session ceiling. `sessionCeilingReached(spendUsd, ceilingUsd)` in `budget.ts` is true only when the ceiling is above 0 and spend has reached it, and every reader that compares spend with the configured value goes through it: `admitPaidRequest` for chat and dispatch, the fallback preflight in the turn and dispatch paths, and the System One request admission. At 0, `checkCeiling` always returns `under`. No `BudgetAlert` is emitted, no interactive session waits, and a fleet preview reports no `budget ceiling crossed` diagnostic. `SchedulingContract.ceilingUsd()` still returns 0. A dispatch plan artifact carries that 0 as its `costCeilingUsd` and renders the advisory baseline as `no ceiling`, and a Scout continuation skips its check that the reserved cost stays under the approved ceiling. The fleet preview and the `pancode fleet run` preflight skip the check that a contract's `budgetUsd` fits the remaining session budget. A positive ceiling keeps every behavior described above, including exit code `4` and `budget_ceiling`.

A headless `pancode run --max-cost-usd N` adds a run-local cap measured from that run's starting priced spend. [budget.ts](../../src/domains/scheduling/budget.ts) resolves it against any lower positive configured session ceiling; `sessionCostUsd: 0` does not disable the explicit run cap. Main-agent, compaction and dispatched-worker paid requests are admitted below that cap, and running workers are stopped when it is reached. Calls already in flight can overshoot it, and unpriced routes are not bounded by it ([run.ts](../../src/cli/run.ts)). This admission gate is separate from advisory whole-plan reservation cost estimates.

The settings contract is in [safety-model.md](safety-model.md), and pricing provenance is in [configuration-and-connections.md](../guide/configuration-and-connections.md).

---

## 7. Fail-Closed Invariants

1. **Corrupted State File**: If `dispatch-admission.json` contains invalid JSON or schema violations, the admission engine fails closed, refusing new work until repaired. The error names the file path and says that removing it resets local admission state.
2. **Lock Timeouts**: If the cross-process lock cannot be acquired within the timeout window (20 seconds by default), dispatch fails closed rather than executing uncoordinated parallel operations.
3. **Unreadable reservation records**: A reservation record that fails validation is rejected, not skipped, because skipping it would under-count capacity and admit past the cap.

---

## 8. Smart Worker Routing & Measured Ordering

Worker routing layers two pure ordering passes over the operator's configured target list without inventing models or dropping listed targets: measured historical ordering (`orderTargets` in [route-order.ts](../../src/domains/dispatch/route-order.ts)) and live-fact routing (`reorderTargetsByLiveFacts` in [route-smart-order.ts](../../src/domains/dispatch/route-smart-order.ts)).

### Measured Route Ordering

When a route sets `order: "measured"`, `orderTargets` evaluates each listed target against settled run history ([route-policy.ts](../../src/domains/dispatch/route-policy.ts)):

- **Exploration preservation**: Targets with fewer than `MINIMUM_QUALITY_LABELED_OUTCOMES` (`6`) pass/fail quality labels keep their original listed index so new or rarely used targets still run and accrue history.
- **Floors and balanced ranking**: Targets with at least six quality-labeled outcomes fill the remaining positions. Targets clearing both `ROUTE_ORDER_FLOORS` (`qualityLowerBound >= 0.6` using the Wilson lower bound, and `reliability >= 0.6`) rank first by `scoreRoute` (weighting quality `0.6`, cost `0.2`, and timing `0.2`). Measured targets below either floor follow in listed order. Ties break stably by listed index.

### Live-Fact Smart Worker Routing

On top of the listed or measured chain, `reorderTargetsByLiveFacts` ([route-smart-order.ts](../../src/domains/dispatch/route-smart-order.ts)) inspects live facts per candidate (`LiveTargetFacts`) and promotes at most one eligible unconstrained alternative stably to index `0` when the head target has a proven live constraint:

1. **Endpoint saturation**: `capacity.occupied >= capacity.limit` for a target's canonical endpoint, read across processes from `dispatch-admission.json` (`endpointCapacityUsage`, plus virtual placements from earlier tasks in the same parallel batch during wave previews in [bundle-route.ts](../../src/domains/dispatch/bundle-route.ts)).
2. **Quota pressure or denial**: `quota.state` is `"warning"` or `"denied"`, resolved from credential-matched quota caches and fresh stream or response-header observations ([bundle-quota.ts](../../src/domains/dispatch/bundle-quota.ts)).
3. **Call or session cost bounds**: The target carries a known price (`pricedBy !== "none"`) and its `estimateUsd` exceeds the call-level `routingIntent.maxCostUsd` (`costLimitUsd`) or, when the route is not `budgetExempt` (`budgetExemptRoute` in [bundle-support.ts](../../src/domains/dispatch/bundle-support.ts): absent pricing rates `rates === null` or all-zero rates), exceeds `remainingCostUsd` (or `remainingCostUsd === 0`).

A candidate marked `ineligible` (barred by an approved envelope, cooling connection breaker, or requirement mismatch) or carrying any saturation, quota, or cost flag is skipped. When the head target was flagged for cost, a promoted alternative must also demonstrate positive cost fit (`hasPositiveCostFit`), respecting `requirePriced` when applicable.

Live reordering never alters pinned requests (`pinned: true`) or single-target chains. For an unpinned single-target route, `reorderTargetsByLiveFacts` leaves the target unchanged and returns an advisory `singleModelHint` when the sole target is single-slot, full, or under quota pressure so dispatch hints advise collecting work instead of fanning out. `applyLiveRouteOrder` ([route-order.ts](../../src/domains/dispatch/route-order.ts)) merges a promoted target onto `RouteResolution` without mutating `order` and permutes measured reasons so each reason remains paired with its target, prefixed at index `0` with the live promotion clause. `createLiveRouteOrderer` applies the same cache-only live ordering for `pancode routes --why` without starting probes or network calls.

### Automatic Failover Integration

When an attempt fails with a retryable class under `automatic` failover, `nextChainTarget` ([retry-route-plan.ts](../../src/domains/dispatch/retry-route-plan.ts)) filters the agent's resolved chain by removing already-tried `(connection, model)` pairs, excluded route parts (`connection`, `model`), cooling connections, and targets failing envelope or minimum-window constraints (for context-overflow retries). When at least two eligible targets remain on an unpinned request, `liveRetryOrderFor` ([bundle-route.ts](../../src/domains/dispatch/bundle-route.ts)) runs `reorderTargetsByLiveFacts` over that eligible subsequence using `readEndpointAdvisoryUsage` (subtracting at most one proven active lease owned by the retrying assignment), fresh quota lookups, and remaining/call cost bounds so automatic failover avoids saturated, quota-warned, or over-budget backups when a clear eligible alternative is available.
