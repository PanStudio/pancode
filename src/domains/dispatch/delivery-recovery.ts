// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Startup crash/restart recovery engine for Single-Host SSH Recovery v1 (#41).
 *
 * Walks `<stateDir>/runs/*` for durable `delivery.json` records BEFORE legacy
 * orphan cleanup so recoverable SSH deliveries are reserved and never closed
 * as stalled or handed to `reapRemoteOrphan`.
 *
 * Resumes each delivery strictly from its strongest verified durable evidence:
 *   1. Confirmed receipt on disk -> verify ledger sync, release claim.
 *   2. Locally verified seal on disk -> reissue/send signed Ed25519 receipt.
 *   3. `run.settled` in journal without complete seal -> verify binding, repair
 *      seal (`repairRunJournalSeal`), verify from disk, sync ledger, send receipt.
 *   4. Verified final metadata staged (`stage/meta.json` or freshly collected) ->
 *      reconstruct stage, idempotently replay unjournaled telemetry, import/reconcile
 *      work, settle ONCE binding `deliveryId` + `rootDigest`, seal, verify, send receipt.
 *   5. Live / admitting / reconnecting / unfinished -> honor cancel & deadline, dial
 *      pinned `--attach` with exponential backoff, stage records, rehydrate pending
 *      controls, handle exit 78 (`expired`) / conflict / unavailable honestly, and
 *      proceed into Tier 4 once `@pancode-detach-exited/3` verifies.
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { sha256Hex } from "../../core/hash.js";
import { readPancodeVersion } from "../../core/package-root.js";
import { type RunOwnerTelemetryContext, workerAgent } from "../../core/telemetry/context.js";
import { readWorkerTelemetryRecord } from "../../core/telemetry/forwarder.js";
import { spendSumsOf, unobservedRunUsageFacts } from "../../core/telemetry/pricing.js";
import { pancodeStateDir } from "../../core/xdg.js";
import {
	type AttachHandshakeRequest,
	canonicalDeliveryJson,
	type DeliveryKeys,
	type DeliveryRecordWireFrame,
	type DeliveryStatusResponse,
	deriveDeliveryKeys,
	type FinalSpoolMeta,
	maskDeliveryDiagnostics,
	parseDeliveryRecordWireFrame,
	parseFinalSpoolMeta,
	parseStrictJsonObject,
	type ReceiptConfirmedResponse,
} from "../../lib/worker-wire/delivery-codec.js";
import type { WorkManifest } from "../../lib/worker-wire/delivery-work.js";
import {
	parseBulkFrame,
	WORKER_CONTROL_WIRE_FRAME_MAX_BYTES,
	WORKER_DELIVERY_WIRE_FRAME_MAX_BYTES,
	WORKER_DETACH_EXITED_MARKER,
	WORKER_DETACH_RECORD_MARKER,
	withinFrameBudget,
} from "../../lib/worker-wire/protocol.js";
import { readRunJournalRecords, readSettledRun, telemetryRunDirectory } from "../telemetry/index.js";
import { markDeliveryControlConsumed, readPendingDeliveryControls } from "./delivery-controls.js";
import { deliverSignedHomeReceipt, verifyLocalSealedDelivery } from "./delivery-receipt.js";
import {
	applyOrReconcileStagedWork,
	assembleStagedWorkArtifacts,
	type DeliveryGitRunner,
	importStagedWorkBundle,
} from "./delivery-return.js";
import {
	type ReconstructedStage,
	reconstructContiguousCursors,
	type StageDeliveryRecordResult,
	stageAndVerifyFinalMeta,
	stageDeliveryRecord,
} from "./delivery-stage.js";
import {
	acquireDeliveryClaim,
	type DeliveryClaimHandle,
	type DeliveryFaultHook,
	type HomeDeliveryClock,
	type HomeDeliveryHostSnapshot,
	type HomeDeliveryIo,
	type HomeDeliveryOptions,
	type HomeDeliveryRecord,
	type HomeRecoverySeed,
	type HomeWorkReturnSidecar,
	homeDeliveryPaths,
	listHomeDeliveries,
	readHomeDeliveryRecord,
	readHomeReceiptPrivateKeyPem,
	readHomeRecoverySeed,
	readHomeWorkReturnSidecar,
	readOwnedRegularFileSync,
	releaseDeliveryClaim,
	unwrapHomeToken,
	updateHomeDeliveryRecord,
	verifyDeliveryClaim,
} from "./delivery-state.js";
import { syncDeliveryStatusSnapshot } from "./delivery-status.js";
import { type ExecutionRole, isExecutionRole } from "./execution-role.js";
import { sealRowFromSettledRun } from "./orphan-recovery.js";
import type { ResolvedTerminalReason } from "./outcome.js";
import { defaultRoutingIntent } from "./routing-intent.js";
import { runUsageFromJournal } from "./run-call-usage.js";
import { type RunSettlement, settleFinishedRun } from "./run-settlement.js";
import { openRunTelemetry, repairRunJournalSeal } from "./run-telemetry.js";
import type { RunRegistry } from "./state.js";
import { buildSshArgs, querySshDeliveryStatus, type SshHostEndpoint, sendSshDeliveryReceipt } from "./transport.js";
import type { RunOutcome, RunResultDraft } from "./types.js";

const ATTACH_EXIT_REFUSED = 2;
const ATTACH_EXIT_CONFLICT = 3;
const ATTACH_EXIT_SPOOL_GONE = 76;
const ATTACH_EXIT_EXPIRED = 78;

const DEFAULT_MAX_ATTACH_ATTEMPTS = 4;
const DEFAULT_RETRY_INITIAL_DELAY_MS = 1_000;
const DEFAULT_RETRY_MAX_DELAY_MS = 30_000;
const DEFAULT_STARTUP_GRACE_ATTEMPTS = 2;
const DEFAULT_ATTACH_STALL_TIMEOUT_MS = 20_000;
const STDERR_TAIL_MAX_CHARS = 4_096;

export interface DialAttachSessionInput {
	host: SshHostEndpoint;
	sshBinary: string;
	runId: string;
	deliveryId: string;
	token: string;
	fromSeq: number;
	fromControlSeq: number;
	pendingControlAnswers: ReadonlyArray<Record<string, unknown>>;
	cancelRequested: boolean;
	onDeliveryRecord: (frame: DeliveryRecordWireFrame) => StageDeliveryRecordResult;
	onDetachFinalMeta: (meta: FinalSpoolMeta) => void;
}

export interface DialAttachSessionResult {
	exitCode: number | null;
	finalMeta: FinalSpoolMeta | null;
	stderrTail?: string;
}

export interface SettleRecoveredDeliveryInput {
	stateDir: string;
	runId: string;
	delivery: HomeDeliveryRecord;
	seed: HomeRecoverySeed;
	meta: FinalSpoolMeta;
	rootDigest: string;
	workManifest: WorkManifest | null;
	reconstructed: ReconstructedStage;
	workApplyPhase: "none" | "applied" | "held";
	workApplyReason?: string;
	ledger: RunRegistry;
}

export interface DeliveryRecoveryDeps {
	stateDir?: string;
	hosts?: ReadonlyArray<SshHostEndpoint>;
	sshBinary?: string;
	clock?: HomeDeliveryClock;
	io?: Partial<HomeDeliveryIo>;
	fault?: DeliveryFaultHook;
	runGit?: DeliveryGitRunner;
	dialAttach?: (input: DialAttachSessionInput) => Promise<DialAttachSessionResult>;
	sendReceipt?: (
		host: SshHostEndpoint,
		frame: Extract<AttachHandshakeRequest, { type: "receipt" }>,
	) => Promise<ReceiptConfirmedResponse | unknown>;
	queryStatus?: (
		host: SshHostEndpoint,
		frame: Extract<AttachHandshakeRequest, { type: "status" }>,
	) => Promise<DeliveryStatusResponse>;
	settleRecovered?: (input: SettleRecoveredDeliveryInput) => Promise<RunSettlement>;
	maxAttachAttempts?: number;
	retryInitialDelayMs?: number;
	retryMaxDelayMs?: number;
	startupGraceAttempts?: number;
}

export type RecoverOneDeliveryStatus =
	| "confirmed"
	| "receipt-pending"
	| "busy"
	| "reconnecting"
	| "expired"
	| "incomplete"
	| "conflict"
	| "missing";

export interface RecoverOneDeliveryResult {
	runId: string;
	deliveryId: string | null;
	status: RecoverOneDeliveryStatus;
	reason?: string;
}

export interface RecoverPendingDeliveriesSummary {
	total: number;
	confirmed: number;
	receiptPending: number;
	busy: number;
	reconnecting: number;
	expired: number;
	incomplete: number;
	conflict: number;
	results: RecoverOneDeliveryResult[];
}

interface RecoveryRuntime {
	readonly stateDir: string;
	readonly runId: string;
	readonly sshBinary: string;
	readonly deps: DeliveryRecoveryDeps;
	readonly deliveryOpts: HomeDeliveryOptions;
	readonly ledger: RunRegistry;
	readonly claim: DeliveryClaimHandle;
	readonly privateKeyPem: string;
	readonly token: string;
	readonly keys: DeliveryKeys;
	readonly seed: HomeRecoverySeed;
	readonly pinnedHost: SshHostEndpoint;
	readonly secretsToMask: ReadonlyArray<string>;
}

/**
 * Enumerate EVERY run ID under `<stateDir>/runs/*` that carries durable home
 * delivery markers (`delivery.json`, valid or corrupt/busy) so legacy
 * `recoverAbandonedRuns` reserves them and never closes or reaps them.
 */
export function discoverRecoverableDeliveryRunIds(stateDir: string = pancodeStateDir()): Set<string> {
	const reserved = new Set<string>();
	for (const entry of listHomeDeliveries(stateDir)) {
		reserved.add(entry.runId);
	}
	return reserved;
}

function resolvePinnedSshEndpoint(
	snapshot: HomeDeliveryHostSnapshot,
	configuredHosts: ReadonlyArray<SshHostEndpoint> | undefined,
): SshHostEndpoint {
	const matched = configuredHosts?.find(
		(candidate) =>
			candidate.id === snapshot.id &&
			candidate.host === snapshot.address &&
			(snapshot.port === null || (candidate.port ?? null) === snapshot.port),
	);
	if (matched !== undefined) {
		return {
			...matched,
			pancodeEntry: snapshot.pancodeEntry,
		};
	}
	return {
		id: snapshot.id,
		host: snapshot.address,
		...(snapshot.port !== null ? { port: snapshot.port } : {}),
		...(snapshot.user !== null ? { user: snapshot.user } : {}),
		...(snapshot.identityFile !== null ? { identityFile: snapshot.identityFile } : {}),
		pancodeEntry: snapshot.pancodeEntry,
	};
}

function safeUpdateDelivery(
	rt: RecoveryRuntime,
	updater: (current: HomeDeliveryRecord) => HomeDeliveryRecord,
	faultPrefix = "delivery.sync",
): HomeDeliveryRecord | null {
	if (!verifyDeliveryClaim(rt.claim)) return null;
	try {
		return updateHomeDeliveryRecord(rt.stateDir, rt.runId, updater, rt.deliveryOpts, faultPrefix);
	} catch {
		return null;
	}
}

function totalMetaBytes(meta: FinalSpoolMeta): number {
	const workBytes = meta.lanes.work === null ? 0 : meta.lanes.work.bundle.bytes + meta.lanes.work.files.bytes;
	return meta.lanes.bulk.bytes + meta.lanes.stderr.bytes + meta.lanes.inbox.bytes + workBytes;
}

async function syncLedgerBestEffort(ledger: RunRegistry, runId: string, stateDir: string): Promise<void> {
	try {
		if (sealRowFromSettledRun(ledger, runId, stateDir)) {
			await ledger.persist();
		}
	} catch {
		// Ledger sync failure does not invalidate a verified sealed telemetry run.
	}
}

function inferExecutionRole(seedRole: string | null): ExecutionRole {
	if (isExecutionRole(seedRole)) return seedRole;
	if (seedRole === "verifier") return "checker";
	return "builder";
}

function extractFoldedAssistantText(reconstructed: ReconstructedStage): string | null {
	let accumulatedDelta = "";
	let latestResultText: string | null = null;
	for (const rec of reconstructed.bulkRecords) {
		const parsed = parseBulkFrame(rec.plaintext.toString("utf8").trim());
		if (!parsed.ok || typeof parsed.value !== "object" || parsed.value === null) continue;
		const frame = parsed.value as Record<string, unknown>;
		if (frame.type === "text_delta" && typeof frame.delta === "string") {
			accumulatedDelta += frame.delta;
		} else if (frame.type === "text" && typeof frame.text === "string") {
			latestResultText = frame.text;
		} else if (frame.type === "result" && typeof frame.text === "string") {
			latestResultText = frame.text;
		}
	}
	if (latestResultText !== null) return latestResultText;
	return accumulatedDelta.length > 0 ? accumulatedDelta : null;
}

/**
 * Pure observation replay of unjournaled worker telemetry frames from verified
 * staged `bulk/*.rec` records into the run journal, deduplicating strictly against
 * records already present on disk (0 duplicate calls, 0 duplicate usage, never
 * re-executing tools, commands, hooks, or grants).
 */
async function replayUnjournaledTelemetry(
	rt: RecoveryRuntime,
	reconstructed: ReconstructedStage,
): Promise<{
	runContext: RunOwnerTelemetryContext;
	runJournal: Awaited<ReturnType<typeof openRunTelemetry>>;
}> {
	const telemetryDir = telemetryRunDirectory(rt.stateDir, rt.runId);
	const existingRecords = readRunJournalRecords(rt.stateDir, rt.runId);
	const seenRecordIds = new Set<string>();
	const seenCallStarted = new Set<string>();
	const seenCallSettled = new Set<string>();

	for (const rec of existingRecords) {
		seenRecordIds.add(rec.id);
		if (rec.k === "call.started") seenCallStarted.add(rec.data.callId);
		else if (rec.k === "call.settled") seenCallSettled.add(rec.data.callId);
	}

	const runContext: RunOwnerTelemetryContext =
		rt.seed.sessionId === null
			? {
					sessionId: null,
					runId: rt.runId,
					agent: workerAgent(rt.runId),
					...(rt.seed.parentRunId !== null ? { parentRunId: rt.seed.parentRunId } : {}),
				}
			: {
					sessionId: rt.seed.sessionId,
					runId: rt.runId,
					agent: workerAgent(rt.runId),
					...(rt.seed.parentRunId !== null ? { parentRunId: rt.seed.parentRunId } : {}),
				};

	const runJournal = await openRunTelemetry(runContext, telemetryDir);
	for (const rec of reconstructed.bulkRecords) {
		const trimmed = rec.plaintext.toString("utf8").trim();
		if (trimmed.length === 0) continue;
		const parsed = parseBulkFrame(trimmed);
		if (!parsed.ok) continue;
		const telemetryRec = readWorkerTelemetryRecord(parsed.value, runContext);
		if (telemetryRec === null) continue;
		if (seenRecordIds.has(telemetryRec.id)) continue;
		if (telemetryRec.k === "call.started" && seenCallStarted.has(telemetryRec.data.callId)) continue;
		if (telemetryRec.k === "call.settled" && seenCallSettled.has(telemetryRec.data.callId)) continue;
		rt.deps.fault?.("journal.append", { runId: rt.runId, recordId: telemetryRec.id, kind: telemetryRec.k });
		if (runJournal.worker(parsed.value)) {
			seenRecordIds.add(telemetryRec.id);
			if (telemetryRec.k === "call.started") seenCallStarted.add(telemetryRec.data.callId);
			else if (telemetryRec.k === "call.settled") seenCallSettled.add(telemetryRec.data.callId);
		}
	}
	await runJournal.flush();
	rt.deps.fault?.("journal.checkpoint", { runId: rt.runId });
	return { runContext, runJournal };
}

function buildRecoveredSettlement(input: {
	rt: RecoveryRuntime;
	delivery: HomeDeliveryRecord;
	meta: FinalSpoolMeta;
	rootDigest: string;
	workManifest: WorkManifest | null;
	workSidecar: HomeWorkReturnSidecar | null;
	reconstructed: ReconstructedStage;
	workApplyPhase: "none" | "applied" | "held";
	workApplyReason?: string;
}): RunSettlement {
	const { rt, delivery, meta, rootDigest, workManifest, workSidecar, reconstructed, workApplyPhase, workApplyReason } =
		input;
	const existingRow = rt.ledger.get(rt.runId);
	const nowMs = Math.max(0, Math.floor(rt.deps.clock?.wallNowMs() ?? Date.now()));
	const endedAt = new Date(nowMs).toISOString();

	const journalRecords = readRunJournalRecords(rt.stateDir, rt.runId);
	const usage = runUsageFromJournal(journalRecords);
	const spend = usage?.facts ?? unobservedRunUsageFacts();
	const spendSums = usage?.sums ?? spendSumsOf(spend);

	const deadlineExceeded = delivery.deadlineMs !== null && nowMs >= delivery.deadlineMs && meta.exitCode !== 0;
	let outcome: RunOutcome;
	let terminal: ResolvedTerminalReason;
	let exitCode: number;
	let outcomeDetail: string;

	if (delivery.cancelRequested) {
		outcome = "canceled";
		terminal = { terminalReason: "cancelled_by_operator" };
		exitCode = meta.exitCode !== 0 ? meta.exitCode : 1;
		outcomeDetail = "recovered SSH delivery canceled as requested; remote result preserved";
	} else if (deadlineExceeded) {
		outcome = "timed_out";
		terminal = { terminalReason: "bound_reached", boundKind: "time" };
		exitCode = meta.exitCode !== 0 ? meta.exitCode : 1;
		outcomeDetail = `recovered SSH delivery exceeded run deadline (exit ${meta.exitCode})`;
	} else if (meta.exitCode !== 0) {
		outcome = "failed";
		terminal = { terminalReason: "worker_failed" };
		exitCode = meta.exitCode;
		outcomeDetail = `recovered SSH worker exited with code ${meta.exitCode}`;
	} else {
		outcome = "succeeded";
		terminal = { terminalReason: "completed" };
		exitCode = 0;
		outcomeDetail =
			workApplyPhase === "held" && workApplyReason !== undefined
				? `recovered SSH delivery received; work held (${workApplyReason})`
				: "recovered SSH delivery verified and received";
	}

	const foldedText = extractFoldedAssistantText(reconstructed);
	const draft: RunResultDraft = {
		cwd: existingRow?.cwd ?? rt.seed.cwd,
		runId: rt.runId,
		agentId: existingRow?.agentId ?? rt.seed.agentId,
		...(existingRow?.agent !== undefined ? { agent: existingRow.agent } : {}),
		executionRole: existingRow?.executionRole ?? inferExecutionRole(rt.seed.role),
		task: existingRow?.task ?? "",
		connectionId: existingRow?.connectionId ?? rt.seed.connectionId,
		wireModelId: existingRow?.wireModelId ?? rt.seed.wireModelId,
		runtimeId: existingRow?.runtimeId ?? rt.seed.runtimeId,
		runtimeKind: existingRow?.runtimeKind ?? "http",
		startedAt: existingRow?.startedAt ?? rt.seed.startedAt,
		endedAt,
		outcome,
		outcomeDetail,
		outcomeCode: null,
		exitCode,
		...(outcome !== "succeeded" ? { failureMessage: outcomeDetail } : {}),
		spend,
		spendSums,
		...(foldedText !== null
			? {
					output: {
						state: "final" as const,
						text: foldedText,
						bytes: Buffer.byteLength(foldedText, "utf8"),
						truncated: false,
					},
				}
			: {}),
		...(usage !== undefined ? { callIds: [...usage.callIds] } : {}),
		compiledPromptHash: null,
		staticCompositionHash: null,
		pancodeVersion: readPancodeVersion(),
		piMonoVersion: "unknown",
		platform: process.platform,
		nodeVersion: process.version,
		toolCalls: 0,
		toolStats: [],
		verification: {
			state: "unknown",
			basis: "result-unavailable",
			detail: "recovered after restart; host checks not re-executed",
		},
		routingIntent: defaultRoutingIntent(),
		quality: {
			version: 1,
			typedValidations: [],
			responseSchema: {
				sourceId: null,
				schemaDigest: null,
				runtimeEnforceable: false,
				enforcementPassed: null,
			},
			resultContract: null,
		},
		sessionId: delivery.sessionId,
		host: {
			id: delivery.host.id,
			kind: "ssh",
			host: delivery.host.address,
			...(delivery.attestation !== null ? { attestedHost: delivery.attestation.hostname } : {}),
		},
		lineage: existingRow?.lineage ?? {
			rootRunId: rt.seed.parentRunId ?? rt.runId,
			parentRunId: rt.seed.parentRunId,
			attempt: delivery.attempt,
			depth: 1,
		},
		...(workSidecar !== null && workManifest !== null
			? {
					worktree: {
						path: workSidecar.taskWorktree.path,
						branch: workSidecar.taskWorktree.branch,
						root: workSidecar.taskWorktree.root,
						base: workSidecar.taskWorktree.base,
						diffHash: null,
						...(workManifest.tip !== null ? { commit: workManifest.tip } : {}),
						apply: "preserve" as const,
						applied: false,
						...(workApplyPhase === "held" && workApplyReason !== undefined
							? { reason: "apply_held", detail: workApplyReason }
							: {}),
						...(workManifest.unreturned.length > 0
							? {
									leftUncommitted: {
										count: workManifest.unreturned.length,
										paths: workManifest.unreturned.slice(0, 20).map((item) => item.pathId),
									},
								}
							: {}),
					},
				}
			: {}),
	};

	return settleFinishedRun(draft, {
		terminal,
		processExitCode: meta.exitCode,
		frameType: null,
		usage: usage?.facts,
		delivery: { deliveryId: delivery.deliveryId, rootDigest },
	});
}

async function sendReceiptForSealedDelivery(
	rt: RecoveryRuntime,
	deliveryId: string,
): Promise<RecoverOneDeliveryResult> {
	const sendReceiptFn =
		rt.deps.sendReceipt ??
		((host: SshHostEndpoint, frame: Extract<AttachHandshakeRequest, { type: "receipt" }>) =>
			sendSshDeliveryReceipt(host, frame, rt.sshBinary));

	const receiptRes = await deliverSignedHomeReceipt({
		stateDir: rt.stateDir,
		runId: rt.runId,
		claim: rt.claim,
		sendReceipt: (frame) => sendReceiptFn(rt.pinnedHost, frame),
		opts: rt.deliveryOpts,
	});
	if (receiptRes.ok) {
		return { runId: rt.runId, deliveryId, status: "confirmed" };
	}
	return {
		runId: rt.runId,
		deliveryId,
		status: receiptRes.phase === "conflict" ? "conflict" : "receipt-pending",
		reason: maskDeliveryDiagnostics(receiptRes.reason, rt.secretsToMask),
	};
}

/**
 * Tier 3: Existing `run.settled` in journal without a complete verified seal.
 * Verifies delivery binding (`deliveryId` + `rootDigest`), repairs seal once
 * via `repairRunJournalSeal`, verifies from disk, syncs ledger, then sends receipt.
 */
async function recoverFromExistingSettlement(
	rt: RecoveryRuntime,
	delivery: HomeDeliveryRecord,
): Promise<RecoverOneDeliveryResult | null> {
	const records = readRunJournalRecords(rt.stateDir, rt.runId);
	const settledRecords = records.filter((rec) => rec.k === "run.settled");
	if (settledRecords.length === 0) return null;
	if (settledRecords.length > 1) {
		safeUpdateDelivery(rt, (current) => {
			const next: HomeDeliveryRecord = { ...current, phase: "conflict" };
			const { snapshot } = syncDeliveryStatusSnapshot(next, { reasonCode: "duplicate_settlement" });
			return { ...next, status: snapshot };
		});
		return {
			runId: rt.runId,
			deliveryId: delivery.deliveryId,
			status: "conflict",
			reason: `journal holds ${settledRecords.length} run.settled records`,
		};
	}

	const existingSettled = readSettledRun(rt.stateDir, rt.runId);
	if (existingSettled === null || existingSettled.result?.state !== "resolved") {
		safeUpdateDelivery(rt, (current) => {
			const next: HomeDeliveryRecord = { ...current, phase: "conflict" };
			const { snapshot } = syncDeliveryStatusSnapshot(next, { reasonCode: "settlement_object_missing" });
			return { ...next, status: snapshot };
		});
		return {
			runId: rt.runId,
			deliveryId: delivery.deliveryId,
			status: "conflict",
			reason: "existing run.settled is missing its resolved run-result object",
		};
	}

	let expectedRoot = delivery.rootDigest;
	const paths = homeDeliveryPaths(rt.stateDir, rt.runId);
	if (expectedRoot === null && existsSync(paths.finalMetaPath)) {
		try {
			const rawMeta = parseStrictJsonObject(
				readOwnedRegularFileSync(paths.finalMetaPath).toString("utf8").trim(),
				"stage/meta.json",
			);
			const parsedMeta = parseFinalSpoolMeta(rawMeta, "stage/meta.json");
			if (parsedMeta.deliveryId === delivery.deliveryId && parsedMeta.runId === rt.runId) {
				expectedRoot = parsedMeta.rootDigest;
			}
		} catch {
			expectedRoot = null;
		}
	}

	const deliveryHashes = existingSettled.settled.hashes.filter((entry) => entry.subject === "ssh-delivery");
	const settledRoot = deliveryHashes.length === 1 ? deliveryHashes[0]?.hash : undefined;
	if (
		existingSettled.settled.deliveryId !== delivery.deliveryId ||
		settledRoot === undefined ||
		(expectedRoot !== null && settledRoot !== expectedRoot)
	) {
		safeUpdateDelivery(rt, (current) => {
			const next: HomeDeliveryRecord = { ...current, phase: "conflict" };
			const { snapshot } = syncDeliveryStatusSnapshot(next, { reasonCode: "settlement_conflict" });
			return { ...next, status: snapshot };
		});
		return {
			runId: rt.runId,
			deliveryId: delivery.deliveryId,
			status: "conflict",
			reason: "existing run.settled deliveryId or rootDigest disagrees with delivery record",
		};
	}

	const telemetryDir = telemetryRunDirectory(rt.stateDir, rt.runId);
	const repair = await repairRunJournalSeal(telemetryDir, false);
	if (repair.status === "conflict") {
		safeUpdateDelivery(rt, (current) => {
			const next: HomeDeliveryRecord = { ...current, phase: "conflict" };
			const { snapshot } = syncDeliveryStatusSnapshot(next, { reasonCode: "seal_conflict" });
			return { ...next, status: snapshot };
		});
		return {
			runId: rt.runId,
			deliveryId: delivery.deliveryId,
			status: "conflict",
			reason: repair.reason,
		};
	}

	const verifiedSeal = verifyLocalSealedDelivery(rt.stateDir, rt.runId, delivery.deliveryId, settledRoot);
	if (!verifiedSeal.ok) {
		safeUpdateDelivery(rt, (current) => {
			const next: HomeDeliveryRecord = { ...current, phase: "incomplete" };
			const { snapshot } = syncDeliveryStatusSnapshot(next, { reasonCode: "seal_unverified" });
			return { ...next, status: snapshot };
		});
		return {
			runId: rt.runId,
			deliveryId: delivery.deliveryId,
			status: "incomplete",
			reason: verifiedSeal.reason,
		};
	}

	safeUpdateDelivery(rt, (current) => {
		const next: HomeDeliveryRecord = {
			...current,
			phase: "sealed",
			rootDigest: settledRoot,
			settlementDigest: verifiedSeal.settlementDigest,
			sealDigest: verifiedSeal.sealDigest,
		};
		const { snapshot } = syncDeliveryStatusSnapshot(next);
		return { ...next, status: snapshot };
	});
	await syncLedgerBestEffort(rt.ledger, rt.runId, rt.stateDir);
	return sendReceiptForSealedDelivery(rt, delivery.deliveryId);
}

/**
 * Tier 4: Complete verification, idempotent journal replay, work import/apply,
 * single settlement, seal verification, ledger sync, and receipt delivery from
 * verified final metadata.
 */
async function completeFromFinalMeta(
	rt: RecoveryRuntime,
	delivery: HomeDeliveryRecord,
	rawMeta: unknown,
): Promise<RecoverOneDeliveryResult | null> {
	const verified = stageAndVerifyFinalMeta({
		stateDir: rt.stateDir,
		runId: rt.runId,
		delivery,
		keys: rt.keys,
		meta: rawMeta,
		...(rt.deps.io !== undefined ? { io: rt.deps.io } : {}),
		...(rt.deps.fault !== undefined ? { fault: rt.deps.fault } : {}),
	});
	if (!verified.ok) {
		if (verified.conflict) {
			safeUpdateDelivery(rt, (current) => {
				const next: HomeDeliveryRecord = { ...current, phase: "conflict" };
				const { snapshot } = syncDeliveryStatusSnapshot(next, { reasonCode: "conflict" });
				return { ...next, status: snapshot };
			});
			return {
				runId: rt.runId,
				deliveryId: delivery.deliveryId,
				status: "conflict",
				reason: verified.reason,
			};
		}
		return null;
	}

	const expectedBytes = totalMetaBytes(verified.meta);
	const verifiedDelivery =
		safeUpdateDelivery(rt, (current) => {
			const next: HomeDeliveryRecord = {
				...current,
				phase: "verified",
				bulkSeq: verified.reconstructed.bulkSeq,
				controlSeq: verified.reconstructed.controlSeq,
				inboxSeq: verified.reconstructed.inboxSeq,
				workSeq: verified.reconstructed.workSeq,
				finalMetaRef: "stage/meta.json",
				rootDigest: verified.rootDigest,
				work: {
					...current.work,
					state: verified.workManifest !== null ? "staged" : "none",
					unaccountedWork: verified.workManifest?.unaccountedWork ?? (current.work.policyRef === null ? false : null),
					unreturnedCount: verified.workManifest?.unreturned.length ?? (current.work.policyRef === null ? 0 : null),
				},
			};
			const { snapshot } = syncDeliveryStatusSnapshot(next, {
				receivedBytes: verified.reconstructed.totalStagedBytes,
				expectedBytes,
				checks: "not-run",
			});
			return { ...next, status: snapshot };
		}) ?? delivery;

	// Check if a settlement already landed before replaying/settling.
	const existingCheck = await recoverFromExistingSettlement(rt, verifiedDelivery);
	if (existingCheck !== null) return existingCheck;

	// Replay any unjournaled worker telemetry frames idempotently before computing usage or settling.
	const { runJournal } = await replayUnjournaledTelemetry(rt, verified.reconstructed);

	// Import & reconcile work artifacts locally when work delivery + return sidecar exist.
	let workApplyPhase: "none" | "applied" | "held" = "none";
	let workApplyReason: string | undefined;
	const workSidecar = readHomeWorkReturnSidecar(rt.stateDir, rt.runId, delivery.deliveryId, rt.privateKeyPem);

	if (verified.workManifest !== null && workSidecar !== null) {
		try {
			const assembled = assembleStagedWorkArtifacts({
				stateDir: rt.stateDir,
				runId: rt.runId,
				deliveryId: delivery.deliveryId,
				keys: rt.keys,
				expectedManifest: verified.workManifest,
			});
			const imported = await importStagedWorkBundle({
				stateDir: rt.stateDir,
				runId: rt.runId,
				deliveryId: delivery.deliveryId,
				worktree: workSidecar.taskWorktree,
				policy: workSidecar.policy,
				manifest: assembled.manifest,
				bundleBytes: assembled.bundleBytes,
				filePayloads: assembled.filePayloads,
				writeRoots: [],
				protectedPaths: [],
				...(rt.deps.runGit !== undefined ? { runGit: rt.deps.runGit } : {}),
				...(rt.deps.io !== undefined ? { io: rt.deps.io } : {}),
				...(rt.deps.fault !== undefined ? { fault: rt.deps.fault } : {}),
			});
			const allowMutate =
				verified.meta.exitCode === 0 &&
				!verifiedDelivery.cancelRequested &&
				!assembled.manifest.unaccountedWork &&
				assembled.manifest.complete;
			const holdReason = verifiedDelivery.cancelRequested
				? "run was canceled; automatic worktree apply withheld"
				: verified.meta.exitCode !== 0
					? `worker exited with code ${verified.meta.exitCode}; automatic worktree apply withheld`
					: undefined;
			const policyDigest = sha256Hex(canonicalDeliveryJson(workSidecar.policy));
			const reconciled = await applyOrReconcileStagedWork({
				stateDir: rt.stateDir,
				runId: rt.runId,
				deliveryId: delivery.deliveryId,
				rootDigest: verified.rootDigest,
				worktree: workSidecar.taskWorktree,
				tip: imported.tip,
				ref: imported.ref,
				manifest: assembled.manifest,
				filePayloads: assembled.filePayloads,
				policyDigest,
				allowMutate,
				...(holdReason !== undefined ? { holdReason } : {}),
				...(rt.deps.runGit !== undefined ? { runGit: rt.deps.runGit } : {}),
				...(rt.deps.io !== undefined ? { io: rt.deps.io } : {}),
				...(rt.deps.fault !== undefined ? { fault: rt.deps.fault } : {}),
			});
			workApplyPhase = reconciled.phase;
			workApplyReason = reconciled.reason;
			safeUpdateDelivery(rt, (current) => {
				const next: HomeDeliveryRecord = {
					...current,
					work: {
						...current.work,
						intentRef: "apply-intent.json",
						state: reconciled.phase,
						unaccountedWork: imported.unaccountedWork,
						unreturnedCount: imported.unreturned.length,
					},
				};
				const { snapshot } = syncDeliveryStatusSnapshot(next);
				return { ...next, status: snapshot };
			});
		} catch (error) {
			await runJournal.close().catch(() => undefined);
			const masked = maskDeliveryDiagnostics(error instanceof Error ? error.message : String(error), rt.secretsToMask);
			safeUpdateDelivery(rt, (current) => {
				const next: HomeDeliveryRecord = {
					...current,
					phase: "conflict",
					work: { ...current.work, state: "held" },
				};
				const { snapshot } = syncDeliveryStatusSnapshot(next, { reasonCode: "work_verification_failed" });
				return { ...next, status: snapshot };
			});
			return {
				runId: rt.runId,
				deliveryId: delivery.deliveryId,
				status: "conflict",
				reason: masked,
			};
		}
	}

	const settlement =
		rt.deps.settleRecovered !== undefined
			? await rt.deps.settleRecovered({
					stateDir: rt.stateDir,
					runId: rt.runId,
					delivery: verifiedDelivery,
					seed: rt.seed,
					meta: verified.meta,
					rootDigest: verified.rootDigest,
					workManifest: verified.workManifest,
					reconstructed: verified.reconstructed,
					workApplyPhase,
					...(workApplyReason !== undefined ? { workApplyReason } : {}),
					ledger: rt.ledger,
				})
			: buildRecoveredSettlement({
					rt,
					delivery: verifiedDelivery,
					meta: verified.meta,
					rootDigest: verified.rootDigest,
					workManifest: verified.workManifest,
					workSidecar,
					reconstructed: verified.reconstructed,
					workApplyPhase,
					...(workApplyReason !== undefined ? { workApplyReason } : {}),
				});

	const telemetryDir = telemetryRunDirectory(rt.stateDir, rt.runId);
	try {
		rt.deps.fault?.("settled.append", { runId: rt.runId, deliveryId: delivery.deliveryId });
		await runJournal.settle(settlement);
		rt.deps.fault?.("settled.sync", { runId: rt.runId, deliveryId: delivery.deliveryId });
		await runJournal.close();
	} catch (error) {
		await runJournal.close().catch(() => undefined);
		throw error;
	}

	let verifiedSeal = verifyLocalSealedDelivery(rt.stateDir, rt.runId, delivery.deliveryId, verified.rootDigest);
	if (!verifiedSeal.ok) {
		await repairRunJournalSeal(telemetryDir, false);
		verifiedSeal = verifyLocalSealedDelivery(rt.stateDir, rt.runId, delivery.deliveryId, verified.rootDigest);
	}
	if (!verifiedSeal.ok) {
		safeUpdateDelivery(rt, (current) => {
			const next: HomeDeliveryRecord = { ...current, phase: "incomplete" };
			const { snapshot } = syncDeliveryStatusSnapshot(next, { reasonCode: "seal_unverified" });
			return { ...next, status: snapshot };
		});
		return {
			runId: rt.runId,
			deliveryId: delivery.deliveryId,
			status: "incomplete",
			reason: verifiedSeal.reason,
		};
	}

	safeUpdateDelivery(rt, (current) => {
		const next: HomeDeliveryRecord = {
			...current,
			phase: "sealed",
			settlementDigest: verifiedSeal.settlementDigest,
			sealDigest: verifiedSeal.sealDigest,
		};
		const { snapshot } = syncDeliveryStatusSnapshot(next);
		return { ...next, status: snapshot };
	});
	await syncLedgerBestEffort(rt.ledger, rt.runId, rt.stateDir);
	return sendReceiptForSealedDelivery(rt, delivery.deliveryId);
}

/** Default pinned SSH `--attach` dialer for crash/restart recovery without synthesizing a full WorkerSpec. */
async function defaultDialPinnedSshAttach(input: DialAttachSessionInput): Promise<DialAttachSessionResult> {
	const entry = input.host.pancodeEntry?.trim() || "pancode worker";
	const args = buildSshArgs(input.host, `exec ${entry} --attach`);
	const child = spawn(input.sshBinary, args, {
		stdio: ["pipe", "pipe", "pipe"],
		env: process.env,
	});

	let finalMeta: FinalSpoolMeta | null = null;
	let stderrTail = "";
	let stdoutBuf = "";
	let stderrBuf = "";
	let timedOut = false;

	const appendStderr = (text: string): void => {
		stderrTail = `${stderrTail}${text}`;
		if (stderrTail.length > STDERR_TAIL_MAX_CHARS) {
			stderrTail = stderrTail.slice(stderrTail.length - STDERR_TAIL_MAX_CHARS);
		}
	};

	return new Promise<DialAttachSessionResult>((resolve) => {
		let settled = false;
		const finish = (exitCode: number | null): void => {
			if (settled) return;
			settled = true;
			clearTimeout(stallTimer);
			resolve({
				exitCode: timedOut ? 255 : exitCode,
				finalMeta,
				...(stderrTail.length > 0 ? { stderrTail } : {}),
			});
		};

		let stallTimer = setTimeout(() => {
			timedOut = true;
			try {
				child.kill("SIGTERM");
			} catch {
				// Best-effort close of stalled local SSH client (never kills remote worker).
			}
		}, DEFAULT_ATTACH_STALL_TIMEOUT_MS);

		const resetStallTimer = (): void => {
			clearTimeout(stallTimer);
			stallTimer = setTimeout(() => {
				timedOut = true;
				try {
					child.kill("SIGTERM");
				} catch {
					// Best-effort close of stalled local SSH client.
				}
			}, DEFAULT_ATTACH_STALL_TIMEOUT_MS);
		};

		const processStdoutLine = (rawLine: string): void => {
			resetStallTimer();
			const trimmed = rawLine.trim();
			if (trimmed.length === 0) return;
			if (!withinFrameBudget(trimmed, WORKER_DELIVERY_WIRE_FRAME_MAX_BYTES)) return;
			try {
				const parsed = parseStrictJsonObject(trimmed, "attach.stdout");
				if (parsed.type !== "delivery_record") return;
				const frame = parseDeliveryRecordWireFrame(parsed, "attach.stdout");
				input.onDeliveryRecord(frame);
			} catch {
				// Ignore malformed non-delivery stdout lines; final coverage verification fails closed.
			}
		};

		const processStderrLine = (rawLine: string): void => {
			resetStallTimer();
			if (rawLine.startsWith(WORKER_DETACH_RECORD_MARKER)) {
				if (!withinFrameBudget(rawLine, WORKER_CONTROL_WIRE_FRAME_MAX_BYTES)) return;
				const body = rawLine.slice(WORKER_DETACH_RECORD_MARKER.length);
				try {
					const parsed = parseStrictJsonObject(body, "attach.stderr");
					const frame = parseDeliveryRecordWireFrame(parsed, "attach.stderr");
					if (frame.lane === "stderr" && frame.file === "stderr.log") {
						input.onDeliveryRecord(frame);
					}
				} catch {
					// Coverage check rejects missing/corrupt stderr records.
				}
				return;
			}
			if (rawLine.startsWith(WORKER_DETACH_EXITED_MARKER)) {
				const body = rawLine.slice(WORKER_DETACH_EXITED_MARKER.length);
				try {
					const parsed = parseStrictJsonObject(body, "attach.exited");
					const meta = parseFinalSpoolMeta(parsed, "attach.exited");
					finalMeta = meta;
					input.onDetachFinalMeta(meta);
				} catch {
					// Invalid marker is ignored; coverage stays unverified.
				}
				return;
			}
			appendStderr(`${rawLine}\n`);
		};

		child.stdout?.on("data", (chunk: Buffer) => {
			stdoutBuf += chunk.toString("utf8");
			const lines = stdoutBuf.split("\n");
			stdoutBuf = lines.pop() ?? "";
			for (const line of lines) processStdoutLine(line);
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			stderrBuf += chunk.toString("utf8");
			const lines = stderrBuf.split("\n");
			stderrBuf = lines.pop() ?? "";
			for (const line of lines) processStderrLine(line);
		});
		child.on("error", (err) => {
			appendStderr(`[recovery] ssh attach error: ${err.message}\n`);
			finish(255);
		});
		child.on("close", (code) => {
			if (stdoutBuf.trim().length > 0) processStdoutLine(stdoutBuf);
			if (stderrBuf.trim().length > 0) processStderrLine(stderrBuf);
			finish(code);
		});

		if (child.stdin) {
			child.stdin.on("error", () => undefined);
			const handshake: AttachHandshakeRequest = {
				type: "attach",
				runId: input.runId,
				deliveryId: input.deliveryId,
				token: input.token,
				fromSeq: input.fromSeq,
				fromControlSeq: input.fromControlSeq,
			};
			child.stdin.write(`${canonicalDeliveryJson(handshake)}\n`);
			for (const answer of input.pendingControlAnswers) {
				child.stdin.write(`${JSON.stringify(answer)}\n`);
			}
		}
	});
}

function classifyExpiredReason(stderrTail: string | undefined): string {
	if (stderrTail !== undefined && /rebooted|age unavailable|boot/iu.test(stderrTail)) {
		return "boot_changed";
	}
	return "ttl_elapsed";
}

/**
 * Tier 5: Reconnect to the pinned host via `--attach`, stage incoming records,
 * rehydrate pending answered controls, honor cancel/deadline, retry transient
 * failures with exponential backoff, and hand verified final metadata to Tier 4.
 */
async function recoverByPinnedAttach(
	rt: RecoveryRuntime,
	initialDelivery: HomeDeliveryRecord,
): Promise<RecoverOneDeliveryResult> {
	let delivery = initialDelivery;
	const nowMs = Math.max(0, Math.floor(rt.deps.clock?.wallNowMs() ?? Date.now()));
	if (delivery.deadlineMs !== null && nowMs >= delivery.deadlineMs && !delivery.cancelRequested) {
		delivery = safeUpdateDelivery(rt, (current) => ({ ...current, cancelRequested: true })) ?? {
			...delivery,
			cancelRequested: true,
		};
	}

	const controlCtx = {
		stateDir: rt.stateDir,
		runId: rt.runId,
		deliveryId: delivery.deliveryId,
		privateKeyPem: rt.privateKeyPem,
		opts: rt.deliveryOpts,
	};

	const maxAttempts = Math.max(1, rt.deps.maxAttachAttempts ?? DEFAULT_MAX_ATTACH_ATTEMPTS);
	const initialDelayMs = Math.max(0, rt.deps.retryInitialDelayMs ?? DEFAULT_RETRY_INITIAL_DELAY_MS);
	const maxDelayMs = Math.max(initialDelayMs, rt.deps.retryMaxDelayMs ?? DEFAULT_RETRY_MAX_DELAY_MS);
	const startupGraceAttempts = Math.max(0, rt.deps.startupGraceAttempts ?? DEFAULT_STARTUP_GRACE_ATTEMPTS);
	const dialAttachFn = rt.deps.dialAttach ?? defaultDialPinnedSshAttach;
	const queryStatusFn =
		rt.deps.queryStatus ??
		((host: SshHostEndpoint, frame: Extract<AttachHandshakeRequest, { type: "status" }>) =>
			querySshDeliveryStatus(host, frame, rt.sshBinary));

	let delayMs = initialDelayMs;

	for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
		if (attempt > 0 && delayMs > 0) {
			await sleep(delayMs);
		}
		if (!verifyDeliveryClaim(rt.claim)) {
			return {
				runId: rt.runId,
				deliveryId: delivery.deliveryId,
				status: "busy",
				reason: "home delivery claim lost during recovery",
			};
		}

		const before = reconstructContiguousCursors(rt.stateDir, rt.runId, delivery.deliveryId, rt.keys);
		if (before.corrupt !== null) {
			const reason = `corrupt local stage (${before.corrupt.lane}#${before.corrupt.seq}): ${before.corrupt.reason}`;
			safeUpdateDelivery(rt, (current) => {
				const next: HomeDeliveryRecord = { ...current, phase: "conflict" };
				const { snapshot } = syncDeliveryStatusSnapshot(next, { reasonCode: "conflict" });
				return { ...next, status: snapshot };
			});
			return { runId: rt.runId, deliveryId: delivery.deliveryId, status: "conflict", reason };
		}

		let pendingControlEntries: ReturnType<typeof readPendingDeliveryControls>["answered"] = [];
		try {
			pendingControlEntries = readPendingDeliveryControls(controlCtx).answered;
		} catch {
			pendingControlEntries = [];
		}
		const pendingAnswers = pendingControlEntries
			.map((entry) => entry.decision)
			.filter((decision): decision is Record<string, unknown> => decision !== null);

		let observedFinalMeta: FinalSpoolMeta | null = null;
		let stageConflict: string | null = null;

		const attachRes = await dialAttachFn({
			host: rt.pinnedHost,
			sshBinary: rt.sshBinary,
			runId: rt.runId,
			deliveryId: delivery.deliveryId,
			token: rt.token,
			fromSeq: before.bulkSeq,
			fromControlSeq: before.controlSeq,
			pendingControlAnswers: pendingAnswers,
			cancelRequested: delivery.cancelRequested,
			onDeliveryRecord: (frame) => {
				if (frame.deliveryId !== delivery.deliveryId) {
					return { status: "conflict", seq: frame.record.seq, reason: "deliveryId mismatch" };
				}
				const staged = stageDeliveryRecord({
					stateDir: rt.stateDir,
					runId: rt.runId,
					deliveryId: delivery.deliveryId,
					keys: rt.keys,
					lane: frame.lane,
					file: frame.file,
					envelope: frame.record,
					...(rt.deps.io !== undefined ? { io: rt.deps.io } : {}),
					...(rt.deps.fault !== undefined ? { fault: rt.deps.fault } : {}),
				});
				if (staged.status === "conflict") stageConflict = staged.reason;
				return staged;
			},
			onDetachFinalMeta: (meta) => {
				observedFinalMeta = meta;
			},
		});

		for (const entry of pendingControlEntries) {
			try {
				markDeliveryControlConsumed({ ...controlCtx, kind: entry.kind, requestId: entry.requestId });
			} catch {
				// Best-effort control consumption update.
			}
		}

		if (stageConflict !== null) {
			safeUpdateDelivery(rt, (current) => {
				const next: HomeDeliveryRecord = { ...current, phase: "conflict" };
				const { snapshot } = syncDeliveryStatusSnapshot(next, { reasonCode: "conflict" });
				return { ...next, status: snapshot };
			});
			return { runId: rt.runId, deliveryId: delivery.deliveryId, status: "conflict", reason: stageConflict };
		}

		const finalMeta = attachRes.finalMeta ?? observedFinalMeta;
		if (finalMeta !== null) {
			const completed = await completeFromFinalMeta(rt, delivery, finalMeta);
			if (completed !== null) return completed;
		}

		if (attachRes.exitCode === ATTACH_EXIT_EXPIRED) {
			const reasonCode = classifyExpiredReason(attachRes.stderrTail);
			safeUpdateDelivery(rt, (current) => {
				const next: HomeDeliveryRecord = { ...current, phase: "expired" };
				const { snapshot } = syncDeliveryStatusSnapshot(next, { reasonCode });
				return { ...next, status: snapshot };
			});
			return {
				runId: rt.runId,
				deliveryId: delivery.deliveryId,
				status: "expired",
				reason:
					reasonCode === "boot_changed"
						? "Expired / incomplete — worker rebooted or age unavailable"
						: "Expired / incomplete — retention window elapsed",
			};
		}

		if (attachRes.exitCode === ATTACH_EXIT_CONFLICT) {
			safeUpdateDelivery(rt, (current) => {
				const next: HomeDeliveryRecord = { ...current, phase: "conflict" };
				const { snapshot } = syncDeliveryStatusSnapshot(next, { reasonCode: "conflict" });
				return { ...next, status: snapshot };
			});
			return {
				runId: rt.runId,
				deliveryId: delivery.deliveryId,
				status: "conflict",
				reason: "remote delivery quarantined due to conflict",
			};
		}

		if (attachRes.exitCode === ATTACH_EXIT_REFUSED || attachRes.exitCode === ATTACH_EXIT_SPOOL_GONE) {
			let remoteStatus: DeliveryStatusResponse | null = null;
			try {
				remoteStatus = await queryStatusFn(rt.pinnedHost, {
					type: "status",
					runId: rt.runId,
					deliveryId: delivery.deliveryId,
					token: rt.token,
				});
			} catch {
				remoteStatus = null;
			}
			if (remoteStatus?.state === "expired") {
				safeUpdateDelivery(rt, (current) => {
					const next: HomeDeliveryRecord = { ...current, phase: "expired" };
					const { snapshot } = syncDeliveryStatusSnapshot(next, { reasonCode: "ttl_elapsed" });
					return { ...next, status: snapshot };
				});
				return {
					runId: rt.runId,
					deliveryId: delivery.deliveryId,
					status: "expired",
					reason: "remote delivery retention expired",
				};
			}
			if (remoteStatus?.state === "conflict") {
				safeUpdateDelivery(rt, (current) => {
					const next: HomeDeliveryRecord = { ...current, phase: "conflict" };
					const { snapshot } = syncDeliveryStatusSnapshot(next, { reasonCode: "conflict" });
					return { ...next, status: snapshot };
				});
				return {
					runId: rt.runId,
					deliveryId: delivery.deliveryId,
					status: "conflict",
					reason: "remote delivery is quarantined due to conflict",
				};
			}
			if (delivery.phase === "admitting" && before.totalStagedBytes === 0 && attempt < startupGraceAttempts) {
				delayMs = Math.min(maxDelayMs, Math.max(1, delayMs * 2));
				continue;
			}
			safeUpdateDelivery(rt, (current) => {
				const next: HomeDeliveryRecord = { ...current, phase: "incomplete" };
				const { snapshot } = syncDeliveryStatusSnapshot(next, { reasonCode: "remote_spool_unavailable" });
				return { ...next, status: snapshot };
			});
			return {
				runId: rt.runId,
				deliveryId: delivery.deliveryId,
				status: "incomplete",
				reason: "remote delivery spool is unavailable or unrecoverable",
			};
		}

		const after = reconstructContiguousCursors(rt.stateDir, rt.runId, delivery.deliveryId, rt.keys);
		const madeProgress = after.totalStagedBytes > before.totalStagedBytes;
		delayMs = madeProgress ? initialDelayMs : Math.min(maxDelayMs, Math.max(1, delayMs * 2));
		delivery =
			safeUpdateDelivery(rt, (current) => {
				const next: HomeDeliveryRecord = {
					...current,
					phase: "reconnecting",
					bulkSeq: after.bulkSeq,
					controlSeq: after.controlSeq,
					inboxSeq: after.inboxSeq,
					workSeq: after.workSeq,
				};
				const { snapshot } = syncDeliveryStatusSnapshot(next, {
					receivedBytes: after.totalStagedBytes,
					nextRetryMs: delayMs,
				});
				return { ...next, status: snapshot };
			}) ?? delivery;
	}

	return {
		runId: rt.runId,
		deliveryId: delivery.deliveryId,
		status: "reconnecting",
		reason: "pinned host unreachable during startup recovery; retained for retry",
	};
}

/**
 * Recover one v1 SSH delivery strictly from its strongest verified durable evidence
 * under an exclusive `runs/<runId>/recovery.claim` lock.
 */
export async function recoverOneDelivery(input: {
	runId: string;
	ledger: RunRegistry;
	deps?: DeliveryRecoveryDeps;
}): Promise<RecoverOneDeliveryResult> {
	const deps = input.deps ?? {};
	const stateDir = deps.stateDir ?? pancodeStateDir();
	const sshBinary = deps.sshBinary ?? "ssh";
	const deliveryOpts: HomeDeliveryOptions = {
		...(deps.io !== undefined ? { io: deps.io } : {}),
		...(deps.fault !== undefined ? { fault: deps.fault } : {}),
		...(deps.clock !== undefined ? { clock: deps.clock } : {}),
	};

	let delivery: HomeDeliveryRecord | null;
	try {
		delivery = readHomeDeliveryRecord(stateDir, input.runId);
	} catch (error) {
		return {
			runId: input.runId,
			deliveryId: null,
			status: "conflict",
			reason: maskDeliveryDiagnostics(error instanceof Error ? error.message : String(error)),
		};
	}
	if (delivery === null) {
		return { runId: input.runId, deliveryId: null, status: "missing" };
	}

	const claimResult = acquireDeliveryClaim({
		stateDir,
		runId: input.runId,
		deliveryId: delivery.deliveryId,
		opts: deliveryOpts,
	});
	if (!claimResult.acquired) {
		return {
			runId: input.runId,
			deliveryId: delivery.deliveryId,
			status: "busy",
			reason: `delivery claim held (${claimResult.reason})`,
		};
	}
	const claim = claimResult.claim;

	try {
		// Re-read after acquiring exclusive claim to observe the freshest durable snapshot.
		delivery = readHomeDeliveryRecord(stateDir, input.runId);
		if (delivery === null) {
			return { runId: input.runId, deliveryId: null, status: "missing" };
		}

		// Terminal states that never resend receipts or relaunch.
		if (delivery.phase === "conflict") {
			return {
				runId: input.runId,
				deliveryId: delivery.deliveryId,
				status: "conflict",
				reason: delivery.status.reasonCode ?? "delivery conflict",
			};
		}
		if (delivery.phase === "expired") {
			return {
				runId: input.runId,
				deliveryId: delivery.deliveryId,
				status: "expired",
				reason: delivery.status.reasonCode ?? "retention expired",
			};
		}

		// Tier 1: Already confirmed on disk.
		if (delivery.phase === "confirmed" && delivery.receipt.state === "confirmed" && delivery.rootDigest !== null) {
			const sealCheck = verifyLocalSealedDelivery(stateDir, input.runId, delivery.deliveryId, delivery.rootDigest);
			if (sealCheck.ok) {
				await syncLedgerBestEffort(input.ledger, input.runId, stateDir);
				return { runId: input.runId, deliveryId: delivery.deliveryId, status: "confirmed" };
			}
		}

		// Load home key material, delivery token, and whitelisted recovery seed.
		let privateKeyPem: string;
		let token: string;
		let keys: DeliveryKeys;
		let seed: HomeRecoverySeed;
		try {
			const paths = homeDeliveryPaths(stateDir, input.runId);
			privateKeyPem = readHomeReceiptPrivateKeyPem(stateDir, input.runId);
			const wrappedToken = readOwnedRegularFileSync(paths.tokenPath).toString("utf8");
			token = unwrapHomeToken({
				privateKeyPem,
				runId: input.runId,
				deliveryId: delivery.deliveryId,
				wrappedText: wrappedToken,
			});
			keys = deriveDeliveryKeys(token, delivery.deliveryId);
			seed = readHomeRecoverySeed(stateDir, input.runId, delivery.deliveryId, privateKeyPem);
		} catch (error) {
			const masked = maskDeliveryDiagnostics(error instanceof Error ? error.message : String(error));
			updateHomeDeliveryRecord(
				stateDir,
				input.runId,
				(current) => {
					const next: HomeDeliveryRecord = { ...current, phase: "incomplete" };
					const { snapshot } = syncDeliveryStatusSnapshot(next, { reasonCode: "credentials_unavailable" });
					return { ...next, status: snapshot };
				},
				deliveryOpts,
			);
			return {
				runId: input.runId,
				deliveryId: delivery.deliveryId,
				status: "incomplete",
				reason: `cannot load home delivery credentials: ${masked}`,
			};
		}

		const rt: RecoveryRuntime = {
			stateDir,
			runId: input.runId,
			sshBinary,
			deps,
			deliveryOpts,
			ledger: input.ledger,
			claim,
			privateKeyPem,
			token,
			keys,
			seed,
			pinnedHost: resolvePinnedSshEndpoint(delivery.host, deps.hosts),
			secretsToMask: [token, privateKeyPem],
		};

		// Tier 2: Locally sealed & verified on disk -> sync ledger & reissue signed home receipt.
		if (delivery.rootDigest !== null) {
			const sealCheck = verifyLocalSealedDelivery(stateDir, input.runId, delivery.deliveryId, delivery.rootDigest);
			if (sealCheck.ok) {
				await syncLedgerBestEffort(input.ledger, input.runId, stateDir);
				return await sendReceiptForSealedDelivery(rt, delivery.deliveryId);
			}
		}

		// Tier 3: `run.settled` already landed in journal without complete verified seal.
		const fromSettlement = await recoverFromExistingSettlement(rt, delivery);
		if (fromSettlement !== null) return fromSettlement;

		// Tier 4: `stage/meta.json` already exists on disk -> verify coverage & finish locally.
		const paths = homeDeliveryPaths(stateDir, input.runId);
		if (existsSync(paths.finalMetaPath)) {
			let rawMeta: Record<string, unknown> | null = null;
			try {
				rawMeta = parseStrictJsonObject(
					readOwnedRegularFileSync(paths.finalMetaPath).toString("utf8").trim(),
					"stage/meta.json",
				);
			} catch {
				rawMeta = null;
			}
			if (rawMeta !== null) {
				const fromMeta = await completeFromFinalMeta(rt, delivery, rawMeta);
				if (fromMeta !== null) return fromMeta;
			}
		}

		// Tier 5: Live / admitting / reconnecting / unfinished -> dial pinned `--attach`.
		return await recoverByPinnedAttach(rt, delivery);
	} finally {
		releaseDeliveryClaim(claim, deliveryOpts);
	}
}

/**
 * Scan `<stateDir>/runs/*` for all pending home SSH deliveries and drive each
 * through `recoverOneDelivery` from strongest verified durable evidence.
 */
export async function recoverPendingDeliveries(
	ledger: RunRegistry,
	deps?: DeliveryRecoveryDeps,
): Promise<RecoverPendingDeliveriesSummary> {
	const stateDir = deps?.stateDir ?? pancodeStateDir();
	const discovered = listHomeDeliveries(stateDir);
	const results: RecoverOneDeliveryResult[] = [];
	for (const entry of discovered) {
		const res = await recoverOneDelivery({
			runId: entry.runId,
			ledger,
			...(deps !== undefined ? { deps } : {}),
		});
		results.push(res);
	}
	const summary: RecoverPendingDeliveriesSummary = {
		total: results.length,
		confirmed: 0,
		receiptPending: 0,
		busy: 0,
		reconnecting: 0,
		expired: 0,
		incomplete: 0,
		conflict: 0,
		results,
	};
	for (const item of results) {
		if (item.status === "confirmed") summary.confirmed += 1;
		else if (item.status === "receipt-pending") summary.receiptPending += 1;
		else if (item.status === "busy") summary.busy += 1;
		else if (item.status === "reconnecting") summary.reconnecting += 1;
		else if (item.status === "expired") summary.expired += 1;
		else if (item.status === "incomplete") summary.incomplete += 1;
		else if (item.status === "conflict") summary.conflict += 1;
	}
	return summary;
}
