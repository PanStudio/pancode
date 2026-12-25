// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { FlowRestrictionSet } from "../../core/flow-restrictions.js";
import type { EventPayload } from "../../core/telemetry/events.js";
/**
 * Orchestrator-side subprocess spawner for the native worker.
 *
 * Spawns a worker process with its WorkerSpec written to stdin, consumes the
 * two protocol lanes, and exposes bulk events as an async iterator so the
 * dispatch domain can drive the orchestrator-side state machine.
 *
 * Two lanes, never one queue:
 *
 *   - stdout is the bulk lane. Frames are length-checked before parsing and
 *     land in a bounded queue that drops display-only frames under pressure
 *     and never drops a receipt-bearing frame. When evidence alone fills the
 *     queue's soft bound the lane pauses, so the backlog waits in the pipe
 *     and the worker instead of in this process.
 *   - stderr carries the structured control lane behind a marker prefix
 *     (announce, heartbeat, and cancellation acknowledgements) plus
 *     free-form diagnostics, which are tailed. A bulk flood cannot delay a
 *     heartbeat, because the lanes are separate pipes.
 *
 * Stdin carries the spec and, once the announce verifies, the `admit` frame
 * the worker waits for before its first model call.
 *
 * The channel machinery is transport-neutral: `spawnWorkerProcess` takes an
 * argv and works for both the local fork and an `ssh <host> -- pancode worker`
 * remote launch (see transport.ts). The wire protocol is identical on every
 * transport.
 *
 * A worker leads its own process group so abort escalation reaches the
 * descendants a runtime spawned, not only the immediate child.
 */

import { type ChildProcess, spawn } from "node:child_process";
import type { Server } from "node:net";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { withPancodeAgentEnvironment } from "../../core/agent-environment.js";
import { runningBuildId } from "../../core/build-id.js";
import {
	enablePancodeCompileCache,
	publishPancodeCompileCache,
	workerCompileCacheEnvironment,
} from "../../core/compile-cache.js";
import { prepareManagedGitAttribution } from "../../core/git-commit-attribution.js";
import { resolvePackageRoot } from "../../core/package-root.js";
import type { ProcessGroupCleanupStatus } from "../../core/safe-exec.js";
import {
	createProcessGroupCleanup,
	SAFE_EXEC_GROUP_TEARDOWN_BOUND_MS,
	SAFE_EXEC_PIPE_DRAIN_BOUND_MS,
} from "../../core/safe-exec.js";
import { signalSandboxPayload } from "../../core/sandbox/signal.js";
import type { WorkerSandboxSpec } from "../../core/sandbox/types.js";
import {
	isolatedChildPolicy,
	planIsolatedWorkerLaunch,
	serveIsolatedWorker,
} from "../../core/sandbox/worker-isolation.js";
import { killWin32ProcessTree, win32TreeAlive } from "../../core/win32-taskkill.js";
import { pancodeStateDir } from "../../core/xdg.js";
import type { LedgerProposal, LedgerRefusalCode } from "../../lib/worker-wire/agentives.js";
import {
	type DeliveryRecordWireFrame,
	type FinalSpoolMeta,
	parseDeliveryRecordWireFrame,
	parseFinalSpoolMeta,
	parseStrictJsonObject,
} from "../../lib/worker-wire/delivery-codec.js";
import type { WorkManifest, WorkReturnPolicy } from "../../lib/worker-wire/delivery-work.js";
import {
	CONTROL_FRAME_PREFIX,
	isControlLine,
	isReceiptBearingFrame,
	parseBulkFrame,
	parseWorkerHookRequest,
	WORKER_BULK_FRAME_MAX_BYTES,
	WORKER_CONTROL_FRAME_MAX_BYTES,
	WORKER_CONTROL_WIRE_FRAME_MAX_BYTES,
	WORKER_DELIVERY_WIRE_FRAME_MAX_BYTES,
	WORKER_DETACH_EXITED_MARKER,
	WORKER_DETACH_RECORD_MARKER,
	WORKER_HOOK_REQUEST_EVENT,
	WORKER_STDIN_FRAME_MAX_BYTES,
	WORKER_STDOUT_FAILURE_MARKER,
	WORKER_STDOUT_INCOMPLETE_MARKER,
	type WorkerAttestation,
	type WorkerGrantRequestFrame,
	type WorkerHookRequest,
	type WorkerModelLoad,
	withinFrameBudget,
} from "../../lib/worker-wire/protocol.js";
import type { WorkerSpec } from "../../lib/worker-wire/spec-contract.js";
import type { DeliverSignedHomeReceiptResult } from "./delivery-receipt.js";
import type { DeliveryClaimHandle, HomeDeliveryHostSnapshot, HomeDeliveryProjectSnapshot } from "./delivery-state.js";
import type { HeartbeatStamp } from "./heartbeat.js";
import type { RunLimits } from "./run-limits.js";
import { createAttestationGate } from "./worker-channel/attestation.js";
import { createBulkLane } from "./worker-channel/bulk-lane.js";
import { createControlLane } from "./worker-channel/control-lane.js";
import { createLedgerPager, type WorkerLedgerLink } from "./worker-channel/ledger-pager.js";
import { createLineReader } from "./worker-channel/line-reader.js";
import type { WorkerChannelScope } from "./worker-channel/scope.js";
import { createStdinLane } from "./worker-channel/stdin-lane.js";
import {
	approvedIdentityForSpec,
	WORKER_QUARANTINE_MAX_BYTES,
	WORKER_QUARANTINE_MAX_FRAMES,
	type WorkerChannelFailure,
} from "./worker-protocol.js";

export type { WorkerSpec } from "../../lib/worker-wire/spec-contract.js";

/**
 * A worker that cannot import a chunk usually started from a dist/ a later
 * build pruned; name the parent's build so the operator knows which one.
 */
export function missingChunkNotice(stderr: string, buildId: string | null): string | null {
	if (!/ERR_MODULE_NOT_FOUND|Cannot find module/u.test(stderr)) return null;
	return `[worker] A module of the parent's build ${buildId ?? "(source run)"} is missing from dist/; a later build may have pruned it. Restart PanCode to load the current build.\n`;
}

export interface WorkerProcessCleanup extends ProcessGroupCleanupStatus {
	pipeDrainIncomplete: boolean;
}

export interface SpawnedWorkerResult {
	exitCode: number | null;
	signal: NodeJS.Signals | null;
	stderrTail?: string;
	malformedStdoutLines?: number;
	/** Display-only frames the bounded queue dropped under backpressure. */
	droppedDisplayFrames?: number;
	/**
	 * Why the bulk lane could not deliver every frame the worker wrote: a
	 * retention bound was reached, a frame could not be classified, the final
	 * frame was truncated, the worker reported its own output gap or died by
	 * signal before finishing it, or the consumer detached. Present only then;
	 * a clean exit code is reported as 1.
	 */
	evidenceIncomplete?: string;
	/**
	 * The control operation whose write could not reach the worker. Present only
	 * when the channel failed, so failure classification attributes it to the
	 * host rather than to the connection or the model.
	 */
	channelFailure?: WorkerChannelFailure["operation"];
	/** Local process ownership outcome; an SSH child cannot attest remote cleanup. */
	processCleanup?: WorkerProcessCleanup;
	/**
	 * The signals this host delivered to the worker's process group after its abort started, in order: SIGTERM, then
	 * SIGKILL when the grace ran out. Windows has no SIGTERM, so SIGKILL is the only one there. `signal` is the child's
	 * own exit, which names none when the worker traps SIGTERM and exits 1. Absent when the host never signalled.
	 */
	hostSignals?: NodeJS.Signals[];
	/** What became of a worker on another host that this side stopped or lost, in the run detail's words. */
	remoteEnd?: string;
	/** True when the worker's host was reached and answered that it died: not a lost link, but still that host's failure. */
	foundDead?: boolean;
	/** True when nothing proved that worker's end, so it may still be running. */
	remoteCleanupIncomplete?: boolean;
}

export interface VerifiedDeliverySnapshot {
	meta: FinalSpoolMeta;
	rootDigest: string;
	workManifest: WorkManifest | null;
}

/** Precomputed v1 SSH delivery metadata passed from `attempt-spawn.ts` into `transport.ts` (#41). */
export interface SshDeliverySpawnContext {
	sessionId: string | null;
	project: HomeDeliveryProjectSnapshot;
	attempt: number;
	workReturn?: WorkReturnPolicy;
	taskWorktree?: {
		root: string;
		runId: string;
		path: string;
		branch: string;
		base: string;
		ownerToken: string;
	};
	agentId: string;
	executionRole: string | null;
	origin: string | null;
	limits: RunLimits;
	protectedPaths: ReadonlyArray<string>;
	pinnedMachineFingerprint?: string | null;
}

/**
 * Durable SSH delivery handle exposed on `SpawnedWorker` for v1 SSH recovery (#41)
 * so grading, settlement, sealing, and signed home receipt delivery run in strict
 * custody order without bypassing local disk verification.
 */
export interface SpawnedWorkerDeliveryHandle {
	readonly runId: string;
	readonly deliveryId: string;
	readonly stateDir: string;
	readonly host: HomeDeliveryHostSnapshot;
	readonly claim: DeliveryClaimHandle;
	readonly sshBinary: string;
	getVerifiedMeta(): VerifiedDeliverySnapshot | null;
	sendSignedReceipt(opts?: {
		otherActiveJobsOnHost?: ReadonlyArray<string> | null;
	}): Promise<DeliverSignedHomeReceiptResult>;
	releaseClaim(): void;
}

export type BeforeAdmitVerdict =
	| boolean
	| { ok: true; deliveryId?: string; attempt?: number }
	| { ok: false; reason: string };

export type DeliveryRecordStageOutcome =
	| { ok: true; plaintextLine: string; duplicate?: boolean }
	| { ok: false; reason: string; conflict?: boolean };

export interface SpawnedWorker {
	pid: number | null;
	/** Exact spawned argv encoded as JSON; trace consumers must not shell-parse it. */
	processCommand?: string;
	promise: Promise<SpawnedWorkerResult>;
	events: AsyncIterableIterator<unknown>;
	abort(): void;
	heartbeatAt: HeartbeatStamp;
	/**
	 * Write one JSON line to the worker's open stdin (the same line protocol
	 * that carried the spec). Returns false when the worker has exited, its
	 * stdin is no longer writable, or the bounded stdin queue is full; callers
	 * treat that as "run not steerable" and read `lastChannelFailure` for the
	 * typed reason. Optional so test fakes and non-stdin run handles stay valid.
	 */
	send?(value: unknown): boolean;
	/** The most recent typed control-channel failure, if any. */
	lastChannelFailure?(): WorkerChannelFailure | null;
	/** Route and host identity the worker attested, once it has announced. */
	attestation?(): WorkerAttestation | null;
	/** Current and peak bulk-lane retention, for capacity diagnostics. */
	bulkLaneStats?(): WorkerBulkLaneStats;
	/** The ledger channel; null when the spec names no ledger or the worker does not exist yet. */
	ledger?(): WorkerLedgerLink | null;
	/** True while a detachable remote worker's link is down and the transport is reattaching. */
	isDetached?(): boolean;
	/** Present on v1 detachable SSH deliveries for custody verification and post-seal receipt delivery (#41). */
	delivery?: SpawnedWorkerDeliveryHandle;
}

export interface WorkerBulkLaneStats {
	retainedFrames: number;
	retainedBytes: number;
	peakFrames: number;
	peakBytes: number;
	/** Bytes already read from the pipe but not yet split into frames. */
	heldBytes: number;
	/** Unattested frames held before the announce verdict. */
	quarantinedFrames: number;
	quarantinedBytes: number;
	/** Times the lane paused for a full evidence backlog. */
	pauses: number;
	paused: boolean;
}

/**
 * What a caller may hand `spawnNativeWorker`. It extends the process options
 * rather than restating a subset of them, because a subset is how the callbacks
 * went missing: this interface once listed only cwd, env, workerEntryPath, and
 * shutdownGraceMs, `spawnNativeWorker` forwarded exactly those three, and every
 * local worker's ledger post callback was dropped on the floor. The call site spreads
 * its option literal, which suppresses excess-property checking, so nothing
 * complained.
 */
export interface SpawnOptions extends WorkerProcessOptions {
	workerEntryPath?: string;
	/**
	 * `safety.workerIsolation: process` (D14): run the worker itself under bwrap with no network, reaching its
	 * provider through `serveModelRoute` and everything else through the host's proxy under the run's child grants.
	 */
	isolation?: WorkerIsolationOptions;
	/** The process {@link prelaunchNativeWorker} started for this run; one that no longer lives is replaced here. */
	prelaunched?: PrelaunchedWorker;
}

/** A worker process that is loading its modules and waits on stdin for the spec of the run it was launched for. */
export interface PrelaunchedWorker {
	/** The live child, handed over once; null when it died or was discarded. */
	take(): ChildProcess | null;
	/** Kill it unless it was taken. */
	discard(): void;
}

export interface WorkerIsolationOptions {
	policy: WorkerSandboxSpec;
	serveModelRoute(listener: Server): void;
	taskWorktree?: { path: string; branch: string };
	credentialEnv?: ReadonlyArray<string>;
}

export interface WorkerProcessOptions {
	cwd?: string;
	env?: NodeJS.ProcessEnv;
	shutdownGraceMs?: number;
	/**
	 * Every channel failure, the ones after exit that no longer change the outcome included, with the frame type
	 * actually being written and its error code, for the run's worker.channel_failed records (#425).
	 */
	onChannelFailure?: (fact: EventPayload<"worker.channel_failed">) => void;
	/**
	 * Told when the worker's first frame left out the spec's scoped rules to fit its byte budget, so the run's context
	 * record can say the worker never had them.
	 */
	onScopedRulesDropped?: () => void;
	/**
	 * Consume the worker's attestation. Remote transports use the announced
	 * remote pid and process-group id for their kill fallback. Attestation is
	 * unconditional on the wire; this callback only observes it.
	 */
	onAnnounce?: (attestation: WorkerAttestation) => void;
	/**
	 * Invoked when abort escalates from SIGTERM to SIGKILL after the grace
	 * window. This observes local escalation; remote cancellation owns its
	 * cleanup independently of whether that escalation was needed.
	 */
	onForcedKill?: () => void;
	/**
	 * Control-lane frames other than the announce. Heartbeats and cancellation
	 * acknowledgements remain observable even when the bulk lane is saturated.
	 */
	onControl?: (frame: { kind: "heartbeat" | "cancel_ack" }) => void;
	/**
	 * One agent-ledger proposal from the worker, within its attempt budget and
	 * already checked against the kernel's proposal shape and entry bound. The
	 * worker supplies the proposal and its flow set and nothing else; the host
	 * stamps every other entry field from its own admission record. The result
	 * is the worker's ack; a refusal's reason reaches the model.
	 */
	onLedgerPropose?: (
		proposal: LedgerProposal,
		flowRestrictions?: FlowRestrictionSet,
	) => Promise<{ id: string } | { refusal: LedgerRefusalCode; reason: string }>;
	/**
	 * One model the worker's request loaded and pinned. The orchestrator owns the
	 * release of worker loads, so dispatch adopts each report into its own
	 * residency registries. Delivered only after the announce is accepted, so a
	 * report always belongs to an admitted identity.
	 */
	onModelLoaded?: (load: WorkerModelLoad) => void;
	/**
	 * One worker ask routed to the main agent's grant broker (Phase D).
	 * Delivered only after the announce is accepted, so a request always
	 * belongs to an admitted identity.
	 */
	onGrantRequest?: (request: WorkerGrantRequestFrame) => void;
	/**
	 * One extension hook request from the worker's tool loop. It is taken off
	 * the event stream here, so its arguments reach only the session's hook
	 * runner, never a display or a journal. Delivered only after the announce
	 * is accepted, so a request always belongs to an admitted identity.
	 */
	onHookRequest?: (request: WorkerHookRequest) => void;
	/** How long bulk output may precede the announce before the peer is refused. */
	attestationGraceMs?: number;
	/**
	 * How long after the spec is written the peer may go without an attestation
	 * verdict before it is refused. Defaults to WORKER_ANNOUNCE_DEADLINE_MS.
	 */
	announceDeadlineMs?: number;
	/**
	 * Wall clock behind the heartbeat anchor, defaulting to `Date.now`. The
	 * anchor stays a wall-clock instant because the ledger and evidence record
	 * serialize the derived heartbeat as ISO-8601 for an operator to read. This
	 * clock is read once; later heartbeat instants add a monotonic span to it.
	 */
	now?: () => number;
	/** Monotonic clock used for heartbeat spans, defaulting to `performance.now`. */
	monotonicNow?: () => number;
	/**
	 * Optional fail-closed barrier awaited strictly BEFORE sending `admit` once
	 * attestation verifies (#41). Absent on local workers, keeping local admission
	 * synchronous and unchanged.
	 */
	onBeforeAdmit?: (attestation: WorkerAttestation) => BeforeAdmitVerdict | Promise<BeforeAdmitVerdict>;
	/**
	 * Authenticate and durably stage one encrypted `delivery_record` wrapper
	 * before its decrypted inner frame is parsed or emitted (#41).
	 */
	onDeliveryRecord?: (frame: DeliveryRecordWireFrame) => DeliveryRecordStageOutcome;
	/**
	 * Receive parsed v3 `@pancode-detach-exited/3 <FinalSpoolMeta>` metadata
	 * emitted on live or attach stderr (#41).
	 */
	onDetachFinalMeta?: (meta: FinalSpoolMeta) => void;
	/**
	 * Internal reattach handshake (SSH detach recovery): sends `initialFrame` on stdin instead of `spec`,
	 * adopts `attestation` as already admitted, and bounds the wait for the first frame/heartbeat by `announceDeadlineMs`.
	 */
	attachHandshake?: { initialFrame: unknown; attestation: WorkerAttestation };
	/** SSH replay advances only on accepted frames. An interior gap cannot be repaired by replaying a suffix. */
	onFrame?: (frame: "bulk" | "control" | "heartbeat" | "gap" | { exitCode: number; seq: number }) => void;
	/** SSH transport only: parent clock stamped on the verified `admit` frame so remote workers project parent time. */
	admitClock?: () => number;
	/** SSH transport only: precomputed delivery context for durable home state initialization (#41). */
	deliveryContext?: SshDeliverySpawnContext;
}

/**
 * SIGTERM→SIGKILL window on worker abort. Kept tight so TUI exit with an
 * in-flight worker still returns the shell prompt in well under a second.
 * A cooperative child exits on SIGTERM within this window; a stuck one
 * gets SIGKILL. Callers that need a longer graceful window (e.g. user-
 * initiated cancel with output flush) pass `shutdownGraceMs` explicitly.
 */
const DEFAULT_SHUTDOWN_GRACE_MS = 500;
/** Existing escalation and pipe bounds, conservatively allowed in sequence. */
export const WORKER_PROCESS_CLEANUP_BOUND_MS =
	DEFAULT_SHUTDOWN_GRACE_MS + SAFE_EXEC_GROUP_TEARDOWN_BOUND_MS + SAFE_EXEC_PIPE_DRAIN_BOUND_MS;
const STDERR_TAIL_BYTES = 4096;
/** Evidence-incomplete reason wording that failure classification reads (#425). */
export const ORCHESTRATOR_STDOUT_UNREAD_REASON = "orchestrator did not read worker stdout within";
export const WORKER_REPORTED_EVIDENCE_PREFIX = "the worker reported ";

/**
 * Bytes the bulk reader may hold unsplit: one partial frame at the lane
 * ceiling plus the rest of the chunk that arrived as the lane paused. Only a
 * source that keeps delivering after the pause can pass it.
 */
const BULK_HELD_MAX_BYTES = 2 * WORKER_BULK_FRAME_MAX_BYTES;

/** Start the worker process itself. The spec, and with it the approved identity, comes later. */
function launchWorkerChild(
	command: string,
	args: ReadonlyArray<string>,
	opts?: Pick<WorkerProcessOptions, "cwd" | "env">,
	ipc = false,
): ChildProcess {
	return spawn(command, [...args], {
		// An isolated launch's setup hands its loopback listeners over fd 3 before it execs the worker.
		stdio: ipc ? ["pipe", "pipe", "pipe", "ipc"] : ["pipe", "pipe", "pipe"],
		cwd: opts?.cwd,
		env: ipc ? (opts?.env ?? {}) : withPancodeAgentEnvironment(opts?.env ?? process.env),
		// The worker leads its own process group so abort escalation covers the
		// descendants a runtime spawned, not only the immediate child.
		detached: true,
	});
}

/**
 * Serialize the initial stdin frame (`WorkerSpec` or attach handshake) once and enforce
 * `WORKER_STDIN_FRAME_MAX_BYTES` on the final bytes written to the worker, after `cacheLane`,
 * `detach`, and `isolatedSandbox` have been added. Drops optional `scopedRules` first if trimming
 * them brings a `WorkerSpec` back within budget.
 */
function serializeInitialStdinFrame(
	spec: WorkerSpec,
	attach: WorkerProcessOptions["attachHandshake"],
	onScopedRulesDropped?: () => void,
): string {
	if (attach !== undefined) {
		const line = `${JSON.stringify(attach.initialFrame)}\n`;
		if (Buffer.byteLength(line, "utf8") > WORKER_STDIN_FRAME_MAX_BYTES) {
			throw new Error(`worker attach frame exceeds the ${WORKER_STDIN_FRAME_MAX_BYTES} byte stdin frame budget`);
		}
		return line;
	}
	let line = `${JSON.stringify(spec)}\n`;
	if (Buffer.byteLength(line, "utf8") <= WORKER_STDIN_FRAME_MAX_BYTES) return line;
	if (spec.scopedRules !== undefined) {
		const { scopedRules: _dropped, ...withoutScopedRules } = spec;
		line = `${JSON.stringify(withoutScopedRules)}\n`;
		if (Buffer.byteLength(line, "utf8") <= WORKER_STDIN_FRAME_MAX_BYTES) {
			onScopedRulesDropped?.();
			return line;
		}
	}
	throw new Error("worker context: complete WorkerSpec exceeds the stdin frame budget; use a smaller splice");
}

export function spawnWorkerProcess(
	command: string,
	args: ReadonlyArray<string>,
	spec: WorkerSpec,
	opts?: WorkerProcessOptions,
	prelaunched?: PrelaunchedWorker,
): SpawnedWorker {
	const initialLine = serializeInitialStdinFrame(spec, opts?.attachHandshake, opts?.onScopedRulesDropped);
	const child = prelaunched?.take() ?? launchWorkerChild(command, args, opts);
	return attachWorkerChannel(child, command, args, spec, initialLine, opts);
}

/**
 * Signals a worker's process group. An isolated worker sits in its own session inside bwrap, out of the launcher's
 * group: TERM goes to it alone so its handler runs and the launcher exits after it; KILL reaches both.
 */
function signalWorkerGroups(
	pid: number,
	signal: NodeJS.Signals,
	sandboxed: boolean,
): "delivered" | "gone" | "unreachable" {
	const payloadSignalled = sandboxed && signalSandboxPayload(pid, signal);
	if (payloadSignalled && signal !== "SIGKILL") return "delivered";
	try {
		process.kill(-pid, signal);
		return "delivered";
	} catch (error) {
		if (payloadSignalled) return "delivered";
		return (error as NodeJS.ErrnoException).code === "ESRCH" ? "gone" : "unreachable";
	}
}

type DeliveryBulkUnwrapResult =
	| { kind: "passthrough" }
	| { kind: "consumed" }
	| { kind: "inner"; text: string }
	| { kind: "error"; reason: string };

/** Unwrap and stage one stdout `delivery_record` wrapper before normal bulk parsing (#41). */
function tryUnwrapDeliveryBulkLine(
	trimmed: string,
	onDeliveryRecord: NonNullable<WorkerProcessOptions["onDeliveryRecord"]>,
	stampHeartbeat: () => void,
): DeliveryBulkUnwrapResult {
	if (!withinFrameBudget(trimmed, WORKER_DELIVERY_WIRE_FRAME_MAX_BYTES)) {
		return { kind: "error", reason: `a delivery stdout line exceeded ${WORKER_DELIVERY_WIRE_FRAME_MAX_BYTES} bytes` };
	}
	let parsedObj: Record<string, unknown> | null = null;
	try {
		parsedObj = parseStrictJsonObject(trimmed, "stdout");
	} catch {
		return { kind: "passthrough" };
	}
	if (parsedObj.type !== "delivery_record") return { kind: "passthrough" };
	let wireFrame: DeliveryRecordWireFrame;
	try {
		wireFrame = parseDeliveryRecordWireFrame(parsedObj, "stdout.delivery_record");
	} catch (error) {
		return {
			kind: "error",
			reason: `invalid delivery_record wrapper on stdout: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
	if (wireFrame.lane === "stderr") {
		return { kind: "error", reason: "delivery_record for stderr lane arrived on stdout" };
	}
	const staged = onDeliveryRecord(wireFrame);
	if (!staged.ok) {
		return {
			kind: "error",
			reason: `delivery record rejected (${wireFrame.lane}#${wireFrame.record.seq}): ${staged.reason}`,
		};
	}
	stampHeartbeat();
	if (wireFrame.lane === "inbox" || wireFrame.lane === "work" || staged.duplicate === true) {
		return { kind: "consumed" };
	}
	const innerTrimmed = staged.plaintextLine.replace(/\r?\n$/u, "").trim();
	return innerTrimmed.length === 0 ? { kind: "consumed" } : { kind: "inner", text: innerTrimmed };
}

/** Unwrap and stage one `@pancode-detach-record/1 ` stderr line before passing to the control lane (#41). */
function handleStderrDeliveryRecordLine(
	line: string,
	onDeliveryRecord: WorkerProcessOptions["onDeliveryRecord"],
	stampHeartbeat: () => void,
	markEvidenceIncomplete: (reason: string) => void,
	handleControlLine: (controlLine: string) => void,
): void {
	if (!withinFrameBudget(line, WORKER_CONTROL_WIRE_FRAME_MAX_BYTES)) {
		markEvidenceIncomplete(`stderr delivery record exceeded ${WORKER_CONTROL_WIRE_FRAME_MAX_BYTES} bytes`);
		return;
	}
	const body = line.slice(WORKER_DETACH_RECORD_MARKER.length);
	let wireFrame: DeliveryRecordWireFrame;
	try {
		const parsed = parseStrictJsonObject(body, "stderr.delivery_record");
		wireFrame = parseDeliveryRecordWireFrame(parsed, "stderr.delivery_record");
	} catch (error) {
		markEvidenceIncomplete(
			`invalid stderr delivery record wrapper: ${error instanceof Error ? error.message : String(error)}`,
		);
		return;
	}
	if (wireFrame.lane !== "stderr" || wireFrame.file !== "stderr.log") {
		markEvidenceIncomplete("stderr delivery record carried a non-stderr lane or file");
		return;
	}
	const staged = onDeliveryRecord?.(wireFrame);
	if (staged === undefined || !staged.ok) {
		markEvidenceIncomplete(
			`stderr delivery record rejected (#${wireFrame.record.seq}): ${staged?.reason ?? "no delivery handler"}`,
		);
		return;
	}
	stampHeartbeat();
	if (staged.duplicate === true) return;
	const innerLine = staged.plaintextLine.replace(/\r?\n$/u, "");
	if (!isControlLine(innerLine)) {
		markEvidenceIncomplete("decrypted stderr delivery record is missing the control lane marker");
		return;
	}
	if (!withinFrameBudget(innerLine.slice(CONTROL_FRAME_PREFIX.length), WORKER_CONTROL_FRAME_MAX_BYTES)) {
		markEvidenceIncomplete(`decrypted stderr control frame exceeds ${WORKER_CONTROL_FRAME_MAX_BYTES} bytes`);
		return;
	}
	handleControlLine(innerLine);
}

/** Parse and deliver one `@pancode-detach-exited/3 <FinalSpoolMeta>` completion line (#41). */
function handleStderrDetachExitedLine(
	line: string,
	stampHeartbeat: () => void,
	opts: WorkerProcessOptions | undefined,
	markEvidenceIncomplete: (reason: string) => void,
): void {
	stampHeartbeat();
	const body = line.slice(WORKER_DETACH_EXITED_MARKER.length);
	try {
		const parsed = parseStrictJsonObject(body, "detachExited");
		const meta = parseFinalSpoolMeta(parsed, "detachExited");
		opts?.onDetachFinalMeta?.(meta);
		opts?.onFrame?.({ exitCode: meta.exitCode, seq: meta.finalBulkSeq });
	} catch (error) {
		markEvidenceIncomplete(
			`invalid detach completion metadata: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

/**
 * Write the spec to a running worker child and wire both protocol lanes. The
 * approved identity is derived from this spec here, so a child that was
 * started before its spec existed is held to exactly the identity a cold
 * spawn of the same spec would be.
 */
function attachWorkerChannel(
	child: ChildProcess,
	command: string,
	args: ReadonlyArray<string>,
	spec: WorkerSpec,
	initialLine: string,
	opts?: WorkerProcessOptions,
	sandboxed = false,
): SpawnedWorker {
	const shutdownGraceMs = opts?.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS;
	const now = opts?.now ?? Date.now;
	const monotonicNow = opts?.monotonicNow ?? (() => performance.now());
	const approved = approvedIdentityForSpec(spec);
	const pid = child.pid ?? null;

	// One wall anchor plus a monotonic span keeps the persisted/display instant
	// readable without ever asking a later wall-clock read how much time passed.
	const heartbeatWallAnchor = now();
	const heartbeatMonotonicAnchor = monotonicNow();
	const attach = opts?.attachHandshake;
	const heartbeatAt: HeartbeatStamp = {
		current: heartbeatWallAnchor,
		monotonic: heartbeatMonotonicAnchor,
	};
	const stampHeartbeat = (): void => {
		if (attach !== undefined) clearAnnounceDeadline();
		const stamp = monotonicNow();
		heartbeatAt.monotonic = stamp;
		heartbeatAt.current = heartbeatWallAnchor + (stamp - heartbeatMonotonicAnchor);
	};

	const scope: WorkerChannelScope = {
		child,
		opts,
		approved,
		settled: false,
		abortStarted: false,
		closed: false,
		leaderExit: null,
		finishing: false,
		bulkHeld: false,
		bulkPauses: 0,
		bulkDiscarding: false,
		bulkOverflowed: false,
		announceAccepted: attach !== undefined,
		announceFailed: false,
		attestation: attach?.attestation ?? null,
		channelFailure: null,
		isAlive,
		appendStderr,
		stampHeartbeat,
		markEvidenceIncomplete,
		forceOwnedKill,
		get stdoutReader() {
			return stdoutReader;
		},
		get abort() {
			return abort;
		},
	};
	const stdinLane = createStdinLane(scope);
	const { send, failChannel, reportStdoutFailure } = stdinLane;
	const { queue, events, push, end, overflowBulkLane } = createBulkLane(scope);
	const gate = createAttestationGate(scope, push);
	const {
		preAnnounce,
		clearAnnounceDeadline,
		clearTimers,
		startAnnounceDeadline,
		failAttestation,
		startAttestationGrace,
	} = gate;
	const ledgerPager = spec.ledger === undefined ? null : createLedgerPager(scope, stdinLane, spec.ledger.view);
	if (ledgerPager !== null) stdinLane.onIdle(ledgerPager.pump);
	const { handleControlLine } = createControlLane(scope, gate, send, ledgerPager);

	let malformedStdoutLines = 0;
	let stderrTail = Buffer.alloc(0);

	function appendStderr(chunk: Buffer | string): void {
		const next = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		if (next.length === 0) return;
		const combined = Buffer.concat([stderrTail, next]);
		stderrTail = combined.length > STDERR_TAIL_BYTES ? combined.subarray(combined.length - STDERR_TAIL_BYTES) : combined;
	}

	function diagnostics(): Omit<SpawnedWorkerResult, "exitCode" | "signal"> {
		// #425: control-pipe diagnostics must never displace the worker's own stderr.
		const stderrText = stderrTail.toString("utf8").trim() || scope.channelFailure?.message || "";
		const dropped = queue.stats().droppedDisplayFrames + preAnnounce.stats().droppedDisplayFrames;
		return {
			...(stderrText.length > 0 ? { stderrTail: stderrText } : {}),
			...(malformedStdoutLines > 0 ? { malformedStdoutLines } : {}),
			...(dropped > 0 ? { droppedDisplayFrames: dropped } : {}),
			...(evidenceIncomplete !== null ? { evidenceIncomplete } : {}),
			...(scope.channelFailure !== null ? { channelFailure: scope.channelFailure.operation } : {}),
		};
	}

	let evidenceIncomplete: string | null = null;

	function markEvidenceIncomplete(reason: string, interruptedTail = false): void {
		if (evidenceIncomplete !== null) return;
		evidenceIncomplete = reason;
		if (!interruptedTail) opts?.onFrame?.("gap");
		appendStderr(`[worker] bulk evidence incomplete: ${reason}\n`);
	}

	let sawSpawnError = false;

	child.once("error", (err) => {
		sawSpawnError = true;
		const message = err instanceof Error ? err.message : String(err);
		// The receipt's diagnostics read the stderr tail, and the spawn_error
		// frame alone reached only the `run --json` stream, so the one fact that
		// says why the worker never started was missing from the sealed receipt.
		appendStderr(`[worker] spawn error: ${message}\n`);
		push({ type: "spawn_error", error: message });
		forceOwnedKill();
	});

	if (pid !== null && child.stdin) {
		// A worker that closes or never drains its stdin makes every subsequent
		// write raise EPIPE asynchronously. Without a listener that is an unhandled
		// stream error; with one it is what it actually is, a channel failure.
		child.stdin.on("error", () => {
			// #425: each write callback owns its frame type; the stream event has no frame identity.
		});
		child.stdin.write(initialLine, (error) => {
			if (error) failChannel("spec", error.message, "write-failed", error);
		});
		startAnnounceDeadline(
			attach === undefined
				? undefined
				: `reattach attempt timed out waiting for worker response (${opts?.announceDeadlineMs ?? 15_000} ms)`,
		);
	}

	const deliveryWireActive = spec.detach !== undefined || opts?.onDeliveryRecord !== undefined;
	const stdoutLineMaxBytes = deliveryWireActive ? WORKER_DELIVERY_WIRE_FRAME_MAX_BYTES : WORKER_BULK_FRAME_MAX_BYTES;
	const stderrLineMaxBytes = deliveryWireActive
		? Math.max(WORKER_BULK_FRAME_MAX_BYTES, WORKER_CONTROL_WIRE_FRAME_MAX_BYTES)
		: WORKER_BULK_FRAME_MAX_BYTES;
	const bulkHeldMaxBytes = deliveryWireActive ? 2 * stdoutLineMaxBytes : BULK_HELD_MAX_BYTES;

	function processDecodedBulkLine(trimmed: string, bytes: number): void {
		const frame = parseBulkFrame(trimmed);
		if (!frame.ok) {
			malformedStdoutLines += 1;
			// isReceiptBearingFrame treats an unclassifiable frame as evidence.
			markEvidenceIncomplete(`a bulk frame could not be parsed: ${frame.reason}`);
			return;
		}
		if (scope.announceFailed) return;
		if (attach !== undefined) stampHeartbeat();
		const bulk = frame.value as { type?: unknown; payload?: unknown } | null;
		if (typeof bulk === "object" && bulk !== null && bulk.type === WORKER_HOOK_REQUEST_EVENT) {
			const request = scope.announceAccepted ? parseWorkerHookRequest(bulk.payload) : null;
			if (request === null) appendStderr("[worker] dropped a hook request from an unadmitted or malformed frame\n");
			else opts?.onHookRequest?.(request);
			opts?.onFrame?.("bulk");
			return;
		}
		if (scope.bulkDiscarding) {
			// An overflow already failed the run; a detached consumer loses what it never read.
			if (!scope.bulkOverflowed && isReceiptBearingFrame(frame.value)) {
				markEvidenceIncomplete("the event consumer detached before the bulk lane ended");
			}
			return;
		}
		if (!scope.announceAccepted) {
			if (preAnnounce.push(frame.value, bytes) === "overflow") {
				failAttestation(
					`Unattested worker output exceeded the ${WORKER_QUARANTINE_MAX_FRAMES} frame / ${WORKER_QUARANTINE_MAX_BYTES} byte quarantine before announcing its route identity`,
				);
				return;
			}
			startAttestationGrace();
			opts?.onFrame?.("bulk");
			return;
		}
		push(frame.value, bytes);
		if (!scope.bulkDiscarding) opts?.onFrame?.("bulk");
	}

	function handleBulkLine(line: string, bytes: number): void {
		const trimmed = line.trim();
		if (trimmed.length === 0) return;
		if (deliveryWireActive && opts?.onDeliveryRecord !== undefined) {
			const unwrapped = tryUnwrapDeliveryBulkLine(trimmed, opts.onDeliveryRecord, stampHeartbeat);
			if (unwrapped.kind === "consumed") return;
			if (unwrapped.kind === "error") {
				malformedStdoutLines += 1;
				markEvidenceIncomplete(unwrapped.reason);
				return;
			}
			if (unwrapped.kind === "inner") {
				processDecodedBulkLine(unwrapped.text, Buffer.byteLength(unwrapped.text, "utf8") + 1);
				return;
			}
		}
		processDecodedBulkLine(trimmed, bytes);
	}

	const stdoutReader = createLineReader(
		stdoutLineMaxBytes,
		handleBulkLine,
		() => {
			malformedStdoutLines += 1;
			markEvidenceIncomplete(`a bulk frame over the ${stdoutLineMaxBytes} byte lane limit was dropped`);
		},
		() => scope.bulkHeld,
	);
	if (child.stdout) {
		child.stdout.on("data", (chunk: Buffer) => {
			stdoutReader.write(chunk);
			if (stdoutReader.heldBytes() > bulkHeldMaxBytes) {
				overflowBulkLane(`the bulk lane kept delivering past its ${bulkHeldMaxBytes} byte pause bound`);
			}
		});
	}

	let flushStderr = (): void => {};
	if (child.stderr) {
		const stderrReader = createLineReader(
			stderrLineMaxBytes,
			(line) => {
				if (isControlLine(line)) {
					handleControlLine(line);
					return;
				}
				if (deliveryWireActive && line.startsWith(WORKER_DETACH_RECORD_MARKER)) {
					handleStderrDeliveryRecordLine(
						line,
						opts?.onDeliveryRecord,
						stampHeartbeat,
						markEvidenceIncomplete,
						handleControlLine,
					);
					return;
				}
				if (line.startsWith(WORKER_DETACH_EXITED_MARKER)) {
					handleStderrDetachExitedLine(line, stampHeartbeat, opts, markEvidenceIncomplete);
					return;
				}
				if (line.startsWith(WORKER_STDOUT_FAILURE_MARKER)) {
					reportStdoutFailure(line.slice(WORKER_STDOUT_FAILURE_MARKER.length));
					return;
				}
				appendStderr(`${line}\n`);
				if (line.startsWith(WORKER_STDOUT_INCOMPLETE_MARKER)) {
					markEvidenceIncomplete(`${WORKER_REPORTED_EVIDENCE_PREFIX}${line.slice(WORKER_STDOUT_INCOMPLETE_MARKER.length)}`);
				}
			},
			() => appendStderr("[worker] dropped an oversized stderr line\n"),
		);
		child.stderr.on("data", (chunk: Buffer) => stderrReader.write(chunk));
		flushStderr = (): void => {
			const remainder = stderrReader.takeRemainder();
			// EOF completes ordinary diagnostics, never the control protocol or detach markers.
			if (
				remainder !== null &&
				!isControlLine(remainder) &&
				!remainder.startsWith(WORKER_DETACH_RECORD_MARKER) &&
				!remainder.startsWith(WORKER_DETACH_EXITED_MARKER)
			) {
				appendStderr(remainder);
			}
		};
		child.stderr.once("end", flushStderr);
	}

	const hostSignals: NodeJS.Signals[] = [];
	let cleanupStatus: ProcessGroupCleanupStatus | null = null;
	let pipeDrainIncomplete = false;
	let pipeDrainFinished = false;
	let drainTimer: ReturnType<typeof setTimeout> | null = null;
	let resolveResult!: (result: SpawnedWorkerResult) => void;
	const promise = new Promise<SpawnedWorkerResult>((resolve) => {
		resolveResult = resolve;
	});

	function isAlive(): boolean {
		return child.exitCode === null && child.signalCode === null;
	}

	function hasOwnedProcesses(): boolean {
		if (pid === null) return false;
		if (process.platform === "win32") return win32TreeAlive(child);
		try {
			process.kill(-pid, 0);
			return true;
		} catch (error) {
			return (error as NodeJS.ErrnoException).code !== "ESRCH";
		}
	}

	function signalOwnedProcesses(signal: NodeJS.Signals): boolean {
		if (pid === null) return false;
		if (process.platform === "win32") {
			// Windows has no SIGTERM: a kill ends the worker at once and leaves the commands it runs. So none is sent, and
			// the stdin that `abort` closed asks the worker to end them and exit. SIGKILL ends what is left of the tree.
			if (signal !== "SIGKILL" || !isAlive()) return hasOwnedProcesses();
			void killWin32ProcessTree(child, signal);
		} else {
			const outcome = signalWorkerGroups(pid, signal, sandboxed);
			if (outcome !== "delivered") return outcome === "unreachable";
		}
		if (scope.abortStarted && hostSignals.at(-1) !== signal) hostSignals.push(signal);
		if (signal === "SIGKILL" && scope.abortStarted) {
			try {
				opts?.onForcedKill?.();
			} catch {
				// Remote fallback remains best-effort; local cleanup proves nothing remote.
			}
		}
		return true;
	}

	function finish(): void {
		if (scope.settled || cleanupStatus === null || (!scope.closed && !pipeDrainFinished)) return;
		scope.finishing = true;
		if (scope.bulkHeld) {
			// Bytes already read are split into the queue under its hard bound
			// before the pipes close. Node resumes a paused child stdout itself
			// once the child exits, so the pause withholds nothing past that point.
			scope.bulkHeld = false;
			stdoutReader.resume();
		}
		if (stdoutReader.truncated()) {
			malformedStdoutLines += 1;
			markEvidenceIncomplete("the final bulk frame was truncated", true);
		}
		flushStderr();
		scope.settled = true;
		if (drainTimer !== null) clearTimeout(drainTimer);
		drainTimer = null;
		clearTimers();
		try {
			child.stdin?.end();
		} catch {
			// stdin may already be closed.
		}
		child.stdout?.destroy();
		child.stderr?.destroy();
		child.unref();
		end();
		const rejectedBeforeAdmit = scope.announceFailed && !scope.announceAccepted;
		if (!sawSpawnError && !scope.announceAccepted && !scope.announceFailed) {
			scope.announceFailed = true;
			appendStderr("[worker] Missing worker attestation: peer exited before announcing its route identity\n");
			const notice = missingChunkNotice(stderrTail.toString("utf8"), runningBuildId);
			if (notice !== null) appendStderr(notice);
		}
		const code = scope.leaderExit?.code ?? child.exitCode;
		const signal = scope.leaderExit?.signal ?? child.signalCode;
		// A worker killed by a signal never ran its own drain, so even a trail
		// that ends on a frame boundary cannot be known to be whole.
		if (code === null && signal !== null && !sawSpawnError) {
			const reason = `the worker was terminated by ${signal} before it finished its output`;
			if (rejectedBeforeAdmit) evidenceIncomplete ??= reason;
			else markEvidenceIncomplete(reason, true);
		}
		// The signal itself stays in `signal`; receipts admit only exit codes 0-2,
		// so a signal death reads as the generic failure code, never as 0.
		let exitCode: number | null = code ?? (signal !== null ? 1 : 0);
		if (sawSpawnError || (cleanupStatus.incomplete && scope.leaderExit === null)) exitCode = null;
		else if (scope.announceFailed) exitCode = code !== null && code !== 0 ? code : 1;
		else if (evidenceIncomplete !== null && exitCode === 0) exitCode = 1;
		resolveResult({
			exitCode,
			signal: sawSpawnError ? null : signal,
			...diagnostics(),
			processCleanup: { ...cleanupStatus, pipeDrainIncomplete },
			...(hostSignals.length > 0 ? { hostSignals: [...hostSignals] } : {}),
		});
	}

	function boundPipeDrain(): void {
		if (scope.closed || drainTimer !== null) return;
		drainTimer = setTimeout(() => {
			drainTimer = null;
			pipeDrainFinished = true;
			pipeDrainIncomplete = Boolean(
				(child.stdout && !child.stdout.readableEnded) || (child.stderr && !child.stderr.readableEnded),
			);
			// #425: the worker drained before its clean exit, so frames still unread
			// here are lost on this side and the trail cannot seal as whole.
			if (scope.leaderExit?.code === 0 && child.stdout && !child.stdout.readableEnded) {
				markEvidenceIncomplete(`${ORCHESTRATOR_STDOUT_UNREAD_REASON} ${SAFE_EXEC_PIPE_DRAIN_BOUND_MS} ms after exit`);
			}
			child.stdout?.destroy();
			child.stderr?.destroy();
			finish();
		}, SAFE_EXEC_PIPE_DRAIN_BOUND_MS);
	}

	const processOwner = createProcessGroupCleanup({
		graceMs: shutdownGraceMs,
		probe: hasOwnedProcesses,
		signal: signalOwnedProcesses,
		onDone(status) {
			cleanupStatus = status;
			boundPipeDrain();
			finish();
		},
	});
	child.once("exit", (code, signal) => {
		scope.leaderExit = { code, signal };
		boundPipeDrain();
		processOwner.leaderExited();
		finish();
	});
	child.once("close", (code, signal) => {
		scope.closed = true;
		scope.leaderExit ??= { code, signal };
		if (pid === null) {
			processOwner.dispose();
			cleanupStatus = { descendantsCleaned: false, incomplete: false };
		} else {
			processOwner.leaderExited();
		}
		finish();
	});

	function forceOwnedKill(): void {
		if (processOwner.done) return;
		if (hasOwnedProcesses() && signalOwnedProcesses("SIGKILL") && !scope.abortStarted) {
			try {
				opts?.onForcedKill?.();
			} catch {
				// Remote fallback remains best-effort; local cleanup proves nothing remote.
			}
		}
		processOwner.kill();
	}

	const abort = (): void => {
		if (scope.settled || scope.abortStarted || processOwner.done) return;
		scope.abortStarted = true;
		try {
			child.stdin?.end();
		} catch {
			// The control lane may already be closing.
		}
		processOwner.kill();
	};

	return {
		pid,
		processCommand: JSON.stringify([command, ...args]),
		promise,
		events,
		abort,
		heartbeatAt,
		send,
		lastChannelFailure: () => scope.channelFailure,
		attestation: () => scope.attestation,
		ledger: () => ledgerPager,
		bulkLaneStats: () => {
			const stats = queue.stats();
			return {
				retainedFrames: queue.size,
				retainedBytes: queue.bytes,
				peakFrames: stats.peakDepth,
				peakBytes: stats.peakBytes,
				heldBytes: stdoutReader.heldBytes(),
				quarantinedFrames: preAnnounce.size,
				quarantinedBytes: preAnnounce.bytes,
				pauses: scope.bulkPauses,
				paused: scope.bulkHeld,
			};
		},
	};
}

/** The processes {@link warmNativeWorkers} started, until admitted runs take them or `expiry` ends them. */
const warm: Array<{ cwd: string; worker: PrelaunchedWorker }> = [];
let expiry: ReturnType<typeof setTimeout> | undefined;
/** The provider API the last run streamed through: the next run's, most likely. */
let lastApi: string | undefined;

/** Longest a worker process waits for the call it was started for: a long call takes the model about a minute. */
const WARM_WORKER_MAX_MS = 60_000;
/** The most processes that wait at once: a wider batch starts its other workers as they are admitted. */
const WARM_WORKERS_MAX = 4;

/**
 * Keep `count` worker processes loading while the model still writes the dispatch call that will use them. None has a
 * task before an admitted run takes it, and those no run took end with the model's turn or when they expire.
 * Returns whether any was started.
 */
export function warmNativeWorkers(count: number, api: string): boolean {
	const wanted = Math.min(count, WARM_WORKERS_MAX);
	if (warm.length >= wanted) return false;
	const cwd = process.cwd();
	while (warm.length < wanted) warm.push({ cwd, worker: launchAhead(cwd, lastApi ?? api) });
	clearTimeout(expiry);
	expiry = setTimeout(discardWarmWorkers, WARM_WORKER_MAX_MS);
	expiry.unref();
	return true;
}

export function discardWarmWorkers(): void {
	clearTimeout(expiry);
	for (const { worker } of warm.splice(0)) worker.discard();
}

/**
 * The worker process of an admitted run, loading its modules while the parent builds the spec: a warm one if it fits.
 * A run in another directory, such as a task worktree, discards one: the call it was started for has come.
 */
export function prelaunchNativeWorker(cwd: string, api: string): PrelaunchedWorker {
	lastApi = api;
	const taken = warm.shift();
	if (taken?.cwd === cwd) return taken.worker;
	taken?.worker.discard();
	return launchAhead(cwd, api);
}

/**
 * Without a spec the process has no task and calls no model, and it exits once its stdin closes, so a parent that dies
 * leaves none behind.
 */
function launchAhead(cwd: string, api: string): PrelaunchedWorker {
	const args = [join(resolvePackageRoot(), "dist/worker/entry.js"), `--api=${api}`];
	// A launch that fails, thrown or emitted, is replaced at the spawn, which reports the failure if it repeats.
	const ignoreLaunchError = (): void => undefined;
	let child: ChildProcess | null = null;
	try {
		child = launchWorkerChild(process.execPath, args, { cwd, env: withCompileCacheEnvironment(process.env) });
		child.on("error", ignoreLaunchError);
	} catch {
		// Thrown here it would skip the release of the run's capacity lease.
	}
	const discard = (): void => {
		child?.kill("SIGKILL");
		child = null;
	};
	return {
		take() {
			const taken = child;
			child = null;
			if (taken?.pid === undefined || taken.exitCode !== null || taken.signalCode !== null) return null;
			taken.off("error", ignoreLaunchError);
			return taken;
		},
		discard,
	};
}

export function spawnNativeWorker(spec: WorkerSpec, opts?: SpawnOptions): SpawnedWorker {
	const workerEntry = opts?.workerEntryPath ?? join(resolvePackageRoot(), "dist/worker/entry.js");
	// Forward the whole option set. Enumerating it here is what silently dropped
	// every callback a caller passed, so the only field this function decides is
	// the entry path it consumed and the env default.
	const { workerEntryPath: _entryPath, isolation, prelaunched, ...processOptions } = opts ?? {};
	const env = withCompileCacheEnvironment(opts?.env ?? process.env);
	if (isolation === undefined)
		return spawnWorkerProcess(process.execPath, [workerEntry], spec, { ...processOptions, env }, prelaunched);
	const cwd = opts?.cwd ?? process.cwd();
	const compileCache = env.NODE_COMPILE_CACHE;
	const launch = planIsolatedWorkerLaunch({
		policy: isolation.policy,
		command: [process.execPath, workerEntry],
		cwd,
		env: withPancodeAgentEnvironment(env),
		// Node and the PanCode package are shown to every sandbox already.
		exposed: [
			join(pancodeStateDir(), "sandbox"),
			prepareManagedGitAttribution(),
			...(compileCache ? [compileCache] : []),
		],
		...(isolation.taskWorktree !== undefined ? { taskWorktree: isolation.taskWorktree } : {}),
		...(isolation.credentialEnv !== undefined ? { credentialEnv: isolation.credentialEnv } : {}),
	});
	if (launch.kind === "refused") throw new Error(`dispatch: ${launch.message}`);
	// The worker's children chain to the host's proxy; the operator's upstream proxy stays on the host.
	const isolated: WorkerSpec = {
		...spec,
		sandbox: isolatedChildPolicy(isolation.policy),
		isolatedSandbox: { executable: launch.executable },
	};
	const initialLine = serializeInitialStdinFrame(
		isolated,
		processOptions.attachHandshake,
		processOptions.onScopedRulesDropped,
	);
	const child = launchWorkerChild(launch.file, launch.args, { cwd, env: launch.env }, true);
	serveIsolatedWorker(child, isolation.policy, isolation.serveModelRoute);
	return attachWorkerChannel(
		child,
		launch.file,
		launch.args,
		isolated,
		initialLine,
		{ ...processOptions, cwd, env: launch.env },
		true,
	);
}

/**
 * Hand a native worker the parent's compile-cache directory. The worker's
 * whole static graph resolves before its first application statement, so an
 * in-process enableCompileCache() call there is too late; NODE_COMPILE_CACHE
 * is the only control Node reads early enough. Spawning a worker writes state
 * by definition, so the cache is established here when no boot entrypoint did
 * it earlier (a direct `fleet run` reaches this line with the cache still
 * unsettled); the enable is settle-once, root-gated, and operator-controlled
 * like everywhere else. Operator settings win, stale markers are normalized
 * away, and the worker entry consumes the injected pair from its own
 * process.env right after Node reads it, so the cache serves PanCode's own
 * entry graph and never the user's node processes.
 */
let publishedCompileCache = false;
function withCompileCacheEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const directory = enablePancodeCompileCache();
	if (!publishedCompileCache && directory !== null) {
		publishPancodeCompileCache();
		publishedCompileCache = true;
	}
	return workerCompileCacheEnvironment(env, directory);
}
