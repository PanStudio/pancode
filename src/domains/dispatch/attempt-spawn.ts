// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { sha256Hex } from "../../core/hash.js";
import type { SkillActivation } from "../../core/skill-activation.js";
import type { EventPayload } from "../../core/telemetry/events.js";
import { pancodeStateDir } from "../../core/xdg.js";
import { WORKER_PERMISSION_HOLD_VERSION, type WorkerPermissionHoldFrame } from "../../lib/worker-wire/protocol.js";
import { overlayTaskWorktree } from "../../tools/task-worktree-overlay.js";
import type { WorkerDecisionBinding } from "../../worker/stdin-demux.js";
import { INTERNAL_HELPER_RESULT_KINDS, validateStructuredHelperResult } from "../agents/result-contract.js";
import { nodeResultContractFilesystem } from "../agents/result-contract-filesystem.js";
import { mergeFlowRestrictions } from "../safety/information-flow.js";
import { createRunEffectsRecorder, gitRunsConfiguredHelpersAsync } from "../safety/run-effects.js";
import { telemetryRunDirectory } from "../telemetry/index.js";
import { workerHasNetworkPosture } from "./admission-scope.js";
import type { PreparedAttempt } from "./attempt-state.js";
import type { DispatchRuntime } from "./bundle-runtime.js";
import { LOCAL_RUN_HOST } from "./bundle-support.js";
import type { DispatchPrefixGroup } from "./contract.js";
import { reportDispatchDiagnostic } from "./dispatch-diagnostic.js";
import { createWorkerOutputCapture, workerOutputCaptureBytes } from "./event-pump.js";
import { dispatchResultContract } from "./execution-role.js";
import { prepareFleetChangeReturn } from "./fleet-change-return.js";
import { readFleetPreflightRecords } from "./fleet-preflight.js";
import { workerIsolationSpawn } from "./model-route-binding.js";
import {
	claimSharedPrefix,
	claimWorkerCacheLane,
	startAfterPrefixHold,
	waitForPrefixLeader,
} from "./prefix-stagger.js";
import { openRunTelemetry } from "./run-telemetry.js";
import type { InFlightCall, ToolFinishPayload } from "./tool-stats.js";
import type {
	RunHostIdentity,
	RunOutcomeCode,
	RunResultUpstreamResponse,
	RunSteeringProvenance,
	ToolCallStat,
} from "./types.js";
import { runKindSupportsLiveSteering } from "./types.js";
import { sharedPrefixSignature } from "./worker-dynamic-prompt.js";
import type { VerifyCallLog } from "./worker-event-fold.js";
import type { SpawnedWorker, SshDeliverySpawnContext } from "./worker-spawn.js";
import { buildWorkReturnPolicy } from "./worker-spec.js";

/**
 * Mirrors `CACHE_PRESERVING_FORK_APIS` in `src/engine/worker-run/spec.ts` so dispatch stagger and
 * cache-lane keys agree 100% with `resolveCachePreservingForkPrefix` (excluding `copilot-sdk` and session-routed OpenAI APIs).
 * `openai-responses` and `openai-codex-responses` partition prompt caches by `prompt_cache_key` (`pancode-m-*` vs `pancode-w-*`), so replaying the larger parent prompt on a separate worker key misses Turn 1 cold (-11.2pp measured on S2) while sharing the parent key causes concurrent-worker RPM/WS collisions.
 */
const CACHE_PRESERVING_FORK_APIS: ReadonlySet<string> = new Set([
	"anthropic-messages",
	"openai-completions",
	"google-generative-ai",
	"google-vertex",
]);

interface CapturedRefusedPackageCheck {
	command: string;
	eligible: { argv: string[]; targetPath: string; rawCwd?: string } | null;
	ineligibleReason?: string;
	overflowCount?: number;
}

/** Merge the worker's attested host (display only) and machine-id mismatch against preflight onto `host`. */
function resolveAttestedHost(
	host: RunHostIdentity,
	attestation: { host: string; machine?: string },
	recordedMachine: (hostId: string) => string | null,
): RunHostIdentity {
	if (host.kind !== "ssh") return host;
	const cleaned = attestation.host.trim();
	if (cleaned.length === 0) return host;
	const expected = recordedMachine(host.id);
	const hostMismatch = expected !== null && attestation.machine !== undefined && attestation.machine !== expected;
	return {
		...host,
		attestedHost: cleaned,
		...(hostMismatch ? { hostMismatch: true } : {}),
	};
}

function preflightMachineForHost(hostId: string): string | null {
	try {
		return readFleetPreflightRecords().find((item) => item.hostId === hostId && item.ok)?.machine ?? null;
	} catch {
		// Unreadable preflight store skips mismatch detection rather than blocking a live worker.
		return null;
	}
}

function buildSshDeliveryContext(
	rt: DispatchRuntime,
	attempt: PreparedAttempt,
	checkoutBaseline: PreparedAttempt["checkoutBaseline"],
): SshDeliverySpawnContext | undefined {
	if (attempt.host.kind !== "ssh") return undefined;
	const { lifecycle, remoteReturn, req } = attempt;
	const protectedPaths = rt.core.getProtectedArtifactState().artifacts.map((artifact) => artifact.path);
	const workReturn =
		remoteReturn !== undefined && req.taskWorktree !== undefined && attempt.spec.envelope.write.mode !== "none"
			? buildWorkReturnPolicy({
					taskWorktree: req.taskWorktree,
					writeRoots: attempt.spec.envelope.write.roots,
					protectedPaths,
					...(req.intent?.expectedOutputs !== undefined && req.intent.expectedOutputs.length > 0
						? { expectedOutputs: req.intent.expectedOutputs }
						: {}),
				})
			: undefined;
	return {
		sessionId: req.ownerSessionId ?? null,
		project: {
			id: req.taskWorktree?.runId ?? req.runIdHint ?? "workspace",
			root: req.taskWorktree?.root ?? lifecycle.cwd,
			kind: req.taskWorktree !== undefined ? "git-worktree" : "workspace",
			baseline: req.taskWorktree?.base ?? checkoutBaseline?.cleanHead ?? null,
		},
		attempt: req.lineage?.attempt ?? 0,
		...(workReturn !== undefined ? { workReturn } : {}),
		...(req.taskWorktree !== undefined
			? {
					taskWorktree: {
						root: req.taskWorktree.root,
						runId: req.taskWorktree.runId,
						path: req.taskWorktree.path,
						branch: req.taskWorktree.branch,
						base: req.taskWorktree.base,
						ownerToken: req.taskWorktree.ownerToken,
					},
				}
			: {}),
		agentId: req.agentId,
		executionRole: req.executionRole ?? lifecycle.runRole,
		origin: lifecycle.requestOrigin ?? null,
		limits: attempt.spec.limits,
		protectedPaths,
		pinnedMachineFingerprint: preflightMachineForHost(attempt.host.id),
	};
}

function handleSshAnnounce(
	rt: DispatchRuntime,
	attempt: PreparedAttempt,
	attestation: { host: string; machine?: string; pid: number; processGroupId: number | null },
): void {
	if (attempt.host.kind !== "ssh") return;
	const merged = resolveAttestedHost(attempt.host, attestation, preflightMachineForHost);
	attempt.host = merged;
	const runId = attempt.envelope?.id;
	if (runId === undefined) return;
	const active = rt.runs.active.get(runId);
	if (active) active.host = merged;
	const ledger = rt.runs.ledger;
	if (ledger) {
		ledger.update(runId, {
			host: merged,
			remotePid: attestation.pid,
			remoteProcessGroupId: attestation.processGroupId,
		});
		// Persist remote pid/pgid immediately so startup recovery can reap an abandoned SSH worker after a crash.
		void rt.runs.persistLedgerInBackground(ledger, runId);
	}
}

export async function spawnAttemptWorker(rt: DispatchRuntime, attempt: PreparedAttempt) {
	const { context } = rt;
	const { monotonicNow, now, spawnWorker } = rt.core;
	let checkoutBaseline = attempt.checkoutBaseline;
	let worker: SpawnedWorker;
	let heldFollower = attempt.heldFollower;
	let prefixLeader: DispatchPrefixGroup | undefined;
	const {
		agentLedgerId,
		buildSpec,
		checkoutBaselineTaken,
		closeRunJournal,
		endpoint,
		grantAttempt,
		launch,
		lifecycle,
		narrowPermitToLiveLevel,
		onGrantRequest,
		onHookRequest,
		onLedgerPropose,
		onModelLoaded,
		placement,
		preparation,
		remoteReturn,
		req,
		restorePeerOverlay,
		timing,
	} = attempt;
	// Asked now, so it overlaps the waits below, and settled before the spawn: an await between the spawn and the run
	// record leaves a live worker that no cancel or monitor can find. It never rejects.
	const gitHelpersAnswer = gitRunsConfiguredHelpersAsync(lifecycle.cwd);
	let gitHelpers: boolean;

	try {
		if (attempt.spec.telemetryContext) {
			try {
				attempt.runJournal = await openRunTelemetry(
					attempt.spec.telemetryContext,
					telemetryRunDirectory(pancodeStateDir(), attempt.spec.telemetryContext.runId),
				);
				if (req.ownerSessionId && req.ownerSessionCwdHash) {
					attempt.parentJournal = await context
						.getContract("telemetry")
						?.acquireTelemetrySession?.(
							{ id: req.ownerSessionId, cwdHash: req.ownerSessionCwdHash },
							attempt.spec.telemetryContext.agent,
						);
					if (attempt.parentJournal) attempt.runJournal.linkSession(attempt.parentJournal.context);
				}
			} catch (error) {
				reportDispatchDiagnostic("open run telemetry journal", error);
			}
		}
		if (checkoutBaselineTaken !== null) checkoutBaseline = await checkoutBaselineTaken;
		preparation?.signal?.throwIfAborted();
		attempt.host = placement?.host ?? LOCAL_RUN_HOST;
		const sshDeliveryContext = buildSshDeliveryContext(rt, attempt, checkoutBaseline);
		const spawnOptions = {
			cwd: lifecycle.cwd,
			now,
			monotonicNow,
			onModelLoaded,
			...(sshDeliveryContext !== undefined ? { deliveryContext: sshDeliveryContext } : {}),
			onAnnounce: (attestation: { host: string; machine?: string; pid: number; processGroupId: number | null }) =>
				handleSshAnnounce(rt, attempt, attestation),
			onChannelFailure: (fact: EventPayload<"worker.channel_failed">) => attempt.runJournal?.channel(fact),
			onScopedRulesDropped: () => {
				const context = lifecycle.projectContext;
				if (context.scopedRules !== undefined)
					lifecycle.projectContext = { ...context, scopedRules: { ...context.scopedRules, dropped: true } };
			},
			...(agentLedgerId !== null ? { onLedgerPropose } : {}),
			...(grantAttempt !== undefined ? { onGrantRequest } : {}),
			...(attempt.spec.extensionHooks !== undefined ? { onHookRequest } : {}),
			...(attempt.prelaunched !== undefined ? { prelaunched: attempt.prelaunched } : {}),
			...(attempt.modelRoute !== null
				? { isolation: workerIsolationSpawn(attempt.modelRoute, attempt.spec, lifecycle.connection) }
				: {}),
		};
		const workerModelApi = lifecycle.connection.runtimeResolution.apiFamily;
		const workerSupportsTools =
			lifecycle.connection.runtimeResolution.capabilities.tools !== undefined
				? lifecycle.connection.runtimeResolution.capabilities.tools === true
				: typeof lifecycle.connection.modelCapabilities?.tools === "boolean"
					? lifecycle.connection.modelCapabilities.tools
					: lifecycle.connection.runtime.defaultCapabilities.tools === true;
		const candidateForkPrefix = req.contextSeed?.provenance.mode === "fork" ? req.contextSeed.parentPrefix : undefined;
		const forkParentPrefix =
			candidateForkPrefix !== undefined &&
			CACHE_PRESERVING_FORK_APIS.has(workerModelApi) &&
			workerSupportsTools &&
			candidateForkPrefix.systemPrompt.length > 0 &&
			candidateForkPrefix.tools.length > 0 &&
			candidateForkPrefix.modelApi === workerModelApi &&
			candidateForkPrefix.wireModelId === lifecycle.connection.wireModelId &&
			(candidateForkPrefix.connectionId === undefined ||
				candidateForkPrefix.connectionId === lifecycle.connection.connection.id)
				? candidateForkPrefix
				: undefined;
		const effectiveSystemPrompt = forkParentPrefix?.systemPrompt ?? lifecycle.systemPrompt;
		const effectiveToolSignature =
			forkParentPrefix !== undefined ? sha256Hex(JSON.stringify(forkParentPrefix.tools)) : lifecycle.toolSignature;
		const sharedPrefix = sharedPrefixSignature(effectiveSystemPrompt, lifecycle.dynamicPromptMessages, req);
		// Codex keeps its prior stagger behavior at admission (first text does not warm it reliably, P9),
		// so equal-seed Codex forks with distinct dynamic messages stay outside one stagger group.
		const codexForkDiscriminator =
			lifecycle.connection.runtime.id === "openai-codex" && req.contextSeed?.provenance.mode === "fork"
				? lifecycle.dynamicPromptMessages
						.filter((message) => message.id !== "dispatch-agent-ledger")
						.map((message) => message.body)
				: null;
		const prefixClaim = claimSharedPrefix(
			preparation?.prefixGroups,
			lifecycle.runtimeKind === "http" && sharedPrefix !== null && req.runIdHint !== undefined
				? sha256Hex(
						JSON.stringify([
							lifecycle.connection.connection.id,
							lifecycle.connection.runtime.id,
							endpoint?.key ?? null,
							lifecycle.connection.wireModelId,
							effectiveToolSignature,
							sharedPrefix,
							...(codexForkDiscriminator !== null ? [codexForkDiscriminator] : []),
						]),
					)
				: null,
			req.runIdHint ?? "",
		);
		if (prefixClaim?.role === "leader") prefixLeader = prefixClaim.group;
		if (remoteReturn) await prepareFleetChangeReturn(remoteReturn.host, remoteReturn.worktree);
		gitHelpers = await gitHelpersAnswer;
		preparation?.signal?.throwIfAborted();
		// Each live worker of one head takes its own provider session id on its capacity lease, so every process on this
		// state dir sees it; the lane frees with the lease (FL-17, M-11).
		// The head is the system prompt and tool surface alone: the prompt signature also covers each run's task.
		const claimLane = (): Promise<{ lane: number; release: () => void } | null> =>
			lifecycle.runtimeKind === "http" && effectiveSystemPrompt.length > 0
				? claimWorkerCacheLane(
						launch.lease.leaseId,
						sha256Hex(
							JSON.stringify([
								lifecycle.connection.connection.id,
								lifecycle.connection.wireModelId,
								effectiveToolSignature,
								effectiveSystemPrompt,
							]),
						),
					)
				: Promise.resolve(null);
		const control = rt.control.cancellationFor(launch.lease.assignmentId).signal;
		const signal = preparation?.signal ? AbortSignal.any([control, preparation.signal]) : control;
		// Once a detached follower returns its handle, it belongs to its batch rather than the dispatching turn.
		const followerSignal = preparation?.detached === true ? control : signal;
		const spawnNow = (lane: { lane: number; release: () => void } | null): SpawnedWorker => {
			// Nothing waits between here and spawn: the worker launches at the dispatcher's level now.
			if (narrowPermitToLiveLevel()) attempt.spec = buildSpec();
			if (lifecycle.peerOverlay !== undefined && lifecycle.peerCoexist !== undefined && req.taskWorktree !== undefined) {
				try {
					if (placement !== null && placement.host.kind !== "local") throw new Error("the worktree is on another host");
					attempt.peerOverlay = overlayTaskWorktree(req.taskWorktree, lifecycle.peerOverlay);
				} catch (error) {
					// The harness reads its own files after all, so the rules go in the message and the record says coexist.
					Object.assign(lifecycle, lifecycle.peerCoexist);
					attempt.spec = buildSpec();
					reportDispatchDiagnostic(`write peer instructions in task worktree ${req.taskWorktree.runId}`, error);
				}
			}
			if (lane === null) return (placement?.spawn ?? spawnWorker)(attempt.spec, spawnOptions);
			try {
				const started = (placement?.spawn ?? spawnWorker)({ ...attempt.spec, cacheLane: lane.lane }, spawnOptions);
				void started.promise.then(lane.release, lane.release);
				return started;
			} catch (error) {
				lane.release();
				throw error;
			}
		};
		if (prefixClaim?.role === "follower") {
			signal.throwIfAborted();
			// The handle returns now; only the worker's start waits for the leader, so a slow leader holds no caller.
			const group = prefixClaim.group;
			heldFollower = true;
			let followerLane: { lane: number; release: () => void } | null = null;
			const takeLane = (): { lane: number; release: () => void } | null => {
				const lane = followerLane;
				followerLane = null;
				return lane;
			};
			const turnSignal = preparation?.detached === true ? undefined : preparation?.signal;
			const onTurnAbort = (): void => {
				if (attempt.followerWorker !== null) return;
				const runId = attempt.envelope?.id;
				if (runId !== undefined && rt.runs.active.has(runId)) rt.contract.contract.abort(runId);
				else
					rt.control.recordCancellation(runId !== undefined ? rt.control.controlRootOf(runId) : launch.lease.assignmentId);
			};
			turnSignal?.addEventListener("abort", onTurnAbort, { once: true });
			worker = startAfterPrefixHold(
				async (local) => {
					const waitSignal = AbortSignal.any([followerSignal, local]);
					const hold = await waitForPrefixLeader(group, { signal: waitSignal });
					if (hold?.role === "follower") {
						timing.prefixHoldMs = hold.heldMs;
						timing.prefixLeaderRunId = hold.leaderRunId;
					}
					if (waitSignal.aborted) return;
					followerLane = await claimLane();
					if (waitSignal.aborted) takeLane()?.release();
				},
				() => {
					const lane = takeLane();
					if (followerSignal.aborted) {
						lane?.release();
						return null;
					}
					const started = spawnNow(lane);
					timing.workerSpawnedAt = new Date(now()).toISOString();
					return started;
				},
				{ now, monotonicNow },
				// Until the worker exists this process vouches for the run, as it does behind a merge card, so another
				// PanCode on this state directory does not recover a held follower as abandoned.
				process.pid,
				(started) => {
					turnSignal?.removeEventListener("abort", onTurnAbort);
					attempt.followerWorker = started;
					attempt.onFollowerStarted?.(started);
				},
				placement?.host.kind === "ssh" ? { forwardDetached: true } : undefined,
			);
			const releaseFollowerHold = (): void => {
				turnSignal?.removeEventListener("abort", onTurnAbort);
				takeLane()?.release();
				// A follower stopped before its leader answered never took its process.
				attempt.prelaunched?.discard();
			};
			void worker.promise.then(releaseFollowerHold, releaseFollowerHold);
		} else {
			const lane = await claimLane();
			if (signal.aborted) {
				lane?.release();
				signal.throwIfAborted();
			}
			worker = spawnNow(lane);
		}
	} catch (error) {
		attempt.modelRoute?.close();
		restorePeerOverlay();
		prefixLeader?.release();
		await closeRunJournal();
		launch.fail();
		throw error;
	}
	if (!heldFollower) timing.workerSpawnedAt = new Date(now()).toISOString();
	const { modelRoute } = attempt;
	if (modelRoute !== null) {
		const closeRoute = (): void => modelRoute.close();
		void worker.promise.then(closeRoute, closeRoute);
	}
	// The wall clock and a call's timeout_ms can both stop a run; its worker is stopped once (fleet M8).
	let workerAborted = false;
	const abort = (): void => {
		if (workerAborted) return;
		workerAborted = true;
		worker.abort();
	};
	const sendToWorker = worker.send?.bind(worker);
	attempt.sendToWorker = sendToWorker;
	attempt.answerHook = sendToWorker;
	const steeringProvenance: RunSteeringProvenance[] = [];
	let nextSteerSequence = 0;
	let steeringProvenanceClosed = false;
	const steer =
		sendToWorker && runKindSupportsLiveSteering(lifecycle.runtimeKind)
			? (text: string): boolean => {
					if (steeringProvenanceClosed) return false;
					const canonicalText = text.trim();
					if (canonicalText.length === 0) return false;
					nextSteerSequence += 1;
					const sequence = nextSteerSequence;
					attempt.directives?.record(sequence, canonicalText);
					if (!sendToWorker({ type: "steer", text: canonicalText, sequence })) {
						attempt.directives?.rejected(sequence, "the steer frame could not be written to the worker");
						return false;
					}
					steeringProvenance.push({
						sequence,
						bytes: Buffer.byteLength(canonicalText, "utf8"),
						contentHash: sha256Hex(canonicalText),
						sentAt: new Date().toISOString(),
						acknowledged: false,
					});
					return true;
				}
			: undefined;
	const acknowledgeSteer = (sequence: unknown): void => {
		if (steeringProvenanceClosed) return;
		if (!Number.isSafeInteger(sequence) || Number(sequence) <= 0) return;
		const pending = steeringProvenance.find((entry) => entry.sequence === sequence && !entry.acknowledged);
		if (pending === undefined) return;
		pending.acknowledged = true;
		pending.acknowledgedAt = new Date().toISOString();
	};
	const snapshotSteeringProvenance = (): ReadonlyArray<RunSteeringProvenance> => {
		steeringProvenanceClosed = true;
		return steeringProvenance.map((entry) => ({ ...entry }));
	};
	const resolvePermission = sendToWorker
		? (requestId: string, decision: "approve" | "deny", binding?: WorkerDecisionBinding, cause?: "timeout") =>
				sendToWorker({
					type: "permission_decision",
					requestId,
					decision,
					...(binding !== undefined ? { binding } : {}),
					...(cause !== undefined ? { cause } : {}),
				})
		: undefined;
	// Only send a hold once the worker's announce has attested the frame version.
	const holdPermission = sendToWorker
		? (requestId: string, holdMs: number): boolean => {
				if (worker.attestation?.()?.permissionHold !== WORKER_PERMISSION_HOLD_VERSION) return false;
				const frame: WorkerPermissionHoldFrame = {
					type: "permission_hold",
					version: WORKER_PERMISSION_HOLD_VERSION,
					requestId,
					holdMs: Math.ceil(holdMs),
				};
				return sendToWorker(frame);
			}
		: undefined;
	const heartbeatAt = worker.heartbeatAt;
	const workerEvents = worker.events;
	// Put the harness's files back before anything reads the worktree's change. A held follower writes its overlay
	// only when it starts, after this line, so the restore is always chained; without an overlay it does nothing.
	const workerDone = worker.promise.finally(restorePeerOverlay);
	if (prefixLeader) {
		const release = prefixLeader.release;
		workerDone.then(release, release);
	}

	const toolStats = new Map<string, ToolCallStat>();
	const inFlightTools = new Map<string, number>();
	// The calls in flight by id, and the ones the host saw running when its abort started: the abort finishes them
	// before the seal, so the stop detail reads this snapshot (M-37).
	const inFlightCalls = new Map<string, InFlightCall>();
	attempt.callsAtAbort = null;
	attempt.toolTelemetryIngestionErrors = 0;
	const upstreamResponses: RunResultUpstreamResponse[] = [];
	const skillActivations: SkillActivation[] = [];
	const finishContractEntries: unknown[] = [];
	const verifyCalls: VerifyCallLog = { pending: new Map(), calls: [] };
	const pendingCapabilities = new Map<string, string>();
	const pendingBashCalls = new Map<string, { tool: "bash" | "verify"; args: Record<string, unknown> }>();
	const refusedPackageChecks: CapturedRefusedPackageCheck[] = [];
	const refusedPackageCheckKeys = new Set<string>();
	// The calls that reached a PanCode tool. A native call the engine refused before that, such as one whose arguments
	// failed the tool's schema, ends in error without a PanCode start or finish, and still counts as an errored call.
	const reachedTool = new Set<string>();
	// A producer without call ids cannot tie a start to its end, so such a stream counts only its PanCode finishes.
	attempt.startsCarryIds = true;
	// The calls of a reply the output token limit cut off. The engine fails each without running it, so they are
	// neither refused nor errored and toolStats leaves them out.
	const outputLimitCalls = new Set<string>();
	// A gateway wrapper's finish waits for its result: a chain's settled steps count as the calls they are, so the
	// wrapper counts only when none settled. Counting both made an N-step chain N + 1 calls (bt-14).
	const gatewayFinishes = new Map<string, ToolFinishPayload>();
	attempt.runIdForPermissionAudit = null;
	// The worker's own tool calls, folded into what this run changed and what
	// it validated. The sealed mutation-report contract is measured against
	// this, so a reported path the run never touched cannot seal as fact.
	const runEffects = createRunEffectsRecorder(lifecycle.cwd, {
		gitHelpers,
		scratchRoots: lifecycle.settings?.safety.scratchRoots ?? [],
		onWriteRecordDowngraded(downgrade) {
			const runId = attempt.runIdForPermissionAudit;
			if (runId === null) return;
			context.bus.emit("run.progressed", {
				runId,
				agentId: req.agentId,
				event: { type: "pancode_write_record_partial", payload: downgrade },
			});
		},
	});
	attempt.finishContractAssistantText = "";
	attempt.finishContractAssistantTurnId = null;

	attempt.permissionDenialDetail = null;
	// The worker hit its execute refusal limit, then whether its one report reply arrived.
	attempt.refusalLimit = null;
	attempt.providerErrorMessage = null;

	attempt.outcomeCode = null;
	const trustedOutcomeCodes = new Set<RunOutcomeCode>();
	// The native worker's own repair-round count; it stays unreported for every other runtime (C-28).

	const trustedOutcomeDetails = new Map<RunOutcomeCode, string>();
	// What the run's context carries: the inherited set, grown by the worker's
	// own restricted reads as it reports them. Only a mediated runtime's
	// report is believed; the inherited part is the host's own fact.
	attempt.trustedFlow = mergeFlowRestrictions(
		attempt.spec.flowRestrictions,
		// External runtimes cannot report each restricted read. Their final
		// output conservatively carries every source rule admitted for them.
		lifecycle.runtimeKind === "http" || attempt.spec.flowPolicy === undefined
			? null
			: {
					version: 1,
					restrictions: attempt.spec.flowPolicy.rules.map((rule) => ({
						ruleId: rule.id,
						policyHash: rule.policyHash,
						sourceRef: `runtime:${lifecycle.connection.runtime.id}`,
						recipients: rule.recipients,
					})),
				},
	);
	attempt.reportedUntrustedOutcome = false;
	const acceptsOutcomeCodeEvents =
		lifecycle.runtimeKind === "http" ||
		(lifecycle.runtimeKind === "sdk" && lifecycle.connection.runtime.id === "claude-sdk");
	attempt.workerPolicyPermissionCounter = 0;
	// The bound the receipt can seal follows the contract this run will be
	// validated against; a conforming result never arrives clipped.
	const helperContract = dispatchResultContract(req, lifecycle.recipe);
	const outputCapture = createWorkerOutputCapture({
		maxBytes: workerOutputCaptureBytes(helperContract),
		...(attempt.spec.helperResult === true &&
		acceptsOutcomeCodeEvents &&
		(helperContract?.kind === "mutation-report" ||
			lifecycle.agentAudience === "shadow" ||
			lifecycle.agentAudience === "internal") &&
		helperContract &&
		(INTERNAL_HELPER_RESULT_KINDS as readonly string[]).includes(helperContract.kind)
			? {
					helperResult: {
						contract: helperContract,
						validate: (data: unknown) =>
							validateStructuredHelperResult({
								contract: helperContract,
								data,
								cwd: lifecycle.cwd,
								networkAllowed: workerHasNetworkPosture(lifecycle.admission),
								observedRunEffects: runEffects.snapshot(),
								filesystem: nodeResultContractFilesystem(),
							}).structured,
					},
				}
			: {}),
	});
	attempt.checkoutBaseline = checkoutBaseline;
	attempt.worker = worker;
	attempt.heldFollower = heldFollower;
	attempt.prefixLeader = prefixLeader;
	return {
		abort,
		steer,
		acknowledgeSteer,
		snapshotSteeringProvenance,
		resolvePermission,
		holdPermission,
		heartbeatAt,
		workerEvents,
		workerDone,
		toolStats,
		inFlightTools,
		inFlightCalls,
		upstreamResponses,
		skillActivations,
		finishContractEntries,
		verifyCalls,
		pendingCapabilities,
		pendingBashCalls,
		refusedPackageChecks,
		refusedPackageCheckKeys,
		reachedTool,
		outputLimitCalls,
		gatewayFinishes,
		runEffects,
		trustedOutcomeCodes,
		trustedOutcomeDetails,
		acceptsOutcomeCodeEvents,
		outputCapture,
	};
}
