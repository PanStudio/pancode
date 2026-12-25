// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { splitRouteReason } from "../../core/routes.js";
import { requirePricedRefusal } from "../../core/run-overrides.js";
import { factKnownValue } from "../../core/telemetry/known.js";
import type { WorkerGrantBinding } from "../../lib/worker-wire/spec-contract.js";
import { isHoareResultContract } from "../agents/result-contract-types.js";
import { persistWorkerContextSeed } from "../context/worker/store.js";
import { mainGrantsUnavailable, withoutExecuteAutonomy } from "../safety/worker-permit.js";
import { MeteredConnectionApprovalError, type MeteredTarget, resolveMeteredRouteFacts } from "../scheduling/index.js";
import { withAcpDelegationRoute } from "./acp-delegation-lifecycle.js";
import {
	EXTERNAL_READ_APPROVAL_REQUIRED,
	externalReadShapeAdmissible,
	remoteStoreGrantRefusal,
	sharedStoreGrantFor,
} from "./admission-scope.js";
import { recordEnvelopeStop } from "./attempt-ledger.js";
import type { NativeAttemptState, OpenedAttempt } from "./attempt-state.js";
import type { DispatchRuntime } from "./bundle-runtime.js";
import {
	admissionMaxOutputTokens,
	attemptEventIdentity,
	conservativeRouteAdmissionEstimateUsd,
	fleetBoardFields,
	UNKNOWN_PRICING_ADMISSION_ESTIMATE_USD,
} from "./bundle-support.js";
import type { ProbeClaim } from "./bundle-types.js";
import type { DispatchAdmissionObserver, DispatchPreparationOptions, DispatchRequest } from "./contract.js";
import { type EffectiveSettings, judgeRoutedPermit, operatorAdmissionAutonomy } from "./envelope-stage.js";
import { dispatchResultContract } from "./execution-role.js";
import type { FleetChangeReturn } from "./fleet-change-return.js";
import { assertFleetProjectAuthority, verifyFleetProject } from "./fleet-project-verification.js";
import type { BatchVerificationGate } from "./host-verification.js";
import { routeAroundCoolingConnection } from "./retry-route-plan.js";
import { parseRouteOriginString, type RouteResolutionSummary, routeResolutionSummary } from "./route-decision.js";
import { assertPlannedHostIdentity, assertResponseSchemaEnforceable } from "./runtime-enforceability.js";
import { newRunId } from "./state.js";
import type { RunPhaseMarks, SafetyBlockedAttempt } from "./types.js";
import { type JobSpec, validateJobSpec } from "./validation.js";
import type { RunTokenMeter } from "./worker-event-fold.js";
import { protectedArtifactStateForRequest } from "./worker-spec.js";

/**
 * Strip host-owned fields before validating a dispatch request as a model-authored `JobSpec`, then restore them onto
 * the validated spec. Kept beside its callers in admission and preview.
 */
export function routeValidationProjection(
	request: DispatchRequest,
	allowUnenvelopedApproval = false,
): { jobSpec: JobSpec; restore(validated: JobSpec): DispatchRequest } {
	const {
		externalReadRoot,
		extraReadRoots,
		externalReadApproval,
		extraReadRootApprovals,
		record,
		// Generated-context sampling and its synthesis deadline are host-owned, outside model-authored job arguments.
		sampling,
		synthesisAt,
		// The batch's answer budget is fixed by the dispatch tool, never by model arguments (M3).
		answerBudgetBytes,
		turnConstraints,
		contextSeed,
		systemPrompt,
		reservation,
		agentSelection,
		routeResolution,
		assignmentDeadlineAt,
		assignmentHardDeadlineAt,
		// The run's wall clock is stamped by dispatch beside its deadline (M8), never model-authored.
		runWallMs,
		// Orchestrator-minted, never model-authored: the ledger reference, the
		// host-side seat and a retry's held attempt are stripped before
		// validation like the reservation.
		ledger,
		seat,
		heldAttempt,
		// Presentation-only parentage stamped by the calling tool, on the same
		// terms: a model must not be able to author it.
		parentToolCallId,
		// Sealed from the parent decision board by the dispatch tool; a model
		// must not be able to author which decisions a receipt claims.
		decisionRefs,
		// Stamped by the dispatch domain from the process owner; a model must
		// not be able to file a run under another session.
		ownerSessionId,
		ownerSessionCwdHash,
		ownerThreadRoots,
		resolvedVerification,
		submissionSelect,
		resultContractOverride,
		expect,
		resultSummary,
		rootsInPlace,
		taskWorktree,
		taskWorktreeBase,
		taskWorktreeLandBase,
		candidateWorktree,
		withoutSkill,
		fleetWorktree,
		runIdHint,
		taskWorktreeDestination,
		// Host-owned permit narrowing and a retry's inherited cap; a model
		// must not be able to author either.
		permitNarrowing,
		inheritedPermitAllowance,
		// Stamped by the dispatch tool from its own topology (Phase D); a model
		// must not be able to claim its caller can yield for a live grant.
		mainGrantRoute,
		// Set by an approved write-root request.
		writeRootsWidened,
		// Set by the argument parser from the caller's own pins; a model must
		// not be able to free a sealed route.
		routeFree,
		// Written by the retry path from the attempts that ran.
		routeTried,
		...raw
	} = request;
	// A host-owned field missing above does not compile: validation would refuse every request that carries it.
	raw satisfies { [Key in Exclude<keyof typeof raw, keyof JobSpec | "executionRole">]?: never };
	const awaitingEnvelope =
		allowUnenvelopedApproval && raw.failover === "approved" && raw.allowedCandidates === undefined;
	return {
		jobSpec: awaitingEnvelope ? { ...raw, failover: "none" } : raw,
		restore: (validated) => ({
			...request,
			...validated,
			...(externalReadRoot !== undefined ? { externalReadRoot } : {}),
			...(extraReadRoots !== undefined ? { extraReadRoots } : {}),
			...(externalReadApproval !== undefined ? { externalReadApproval } : {}),
			...(extraReadRootApprovals !== undefined ? { extraReadRootApprovals } : {}),
			...(record !== undefined ? { record } : {}),
			...(sampling !== undefined ? { sampling } : {}),
			...(synthesisAt !== undefined ? { synthesisAt } : {}),
			...(answerBudgetBytes !== undefined ? { answerBudgetBytes } : {}),
			...(turnConstraints !== undefined ? { turnConstraints } : {}),
			...(contextSeed !== undefined ? { contextSeed } : {}),
			...(systemPrompt !== undefined ? { systemPrompt } : {}),
			...(reservation !== undefined ? { reservation } : {}),
			...(agentSelection !== undefined ? { agentSelection } : {}),
			...(routeResolution !== undefined ? { routeResolution } : {}),
			...(assignmentDeadlineAt !== undefined ? { assignmentDeadlineAt } : {}),
			...(assignmentHardDeadlineAt !== undefined ? { assignmentHardDeadlineAt } : {}),
			...(runWallMs !== undefined ? { runWallMs } : {}),
			...(ledger !== undefined ? { ledger } : {}),
			...(seat !== undefined ? { seat } : {}),
			...(heldAttempt !== undefined ? { heldAttempt } : {}),
			...(parentToolCallId !== undefined ? { parentToolCallId } : {}),
			...(decisionRefs !== undefined ? { decisionRefs } : {}),
			...(ownerSessionId !== undefined ? { ownerSessionId } : {}),
			...(ownerSessionCwdHash !== undefined ? { ownerSessionCwdHash } : {}),
			...(ownerThreadRoots !== undefined ? { ownerThreadRoots: [...ownerThreadRoots] } : {}),
			...(resolvedVerification !== undefined
				? { resolvedVerification: resolvedVerification.map((check) => ({ ...check, argv: [...check.argv] })) }
				: {}),
			...(submissionSelect !== undefined
				? {
						submissionSelect: {
							...submissionSelect,
							resolved: {
								...submissionSelect.resolved,
								command: [...submissionSelect.resolved.command],
								tags: [...submissionSelect.resolved.tags],
								source: { ...submissionSelect.resolved.source },
							},
						},
					}
				: {}),
			...(resultContractOverride !== undefined ? { resultContractOverride } : {}),
			...(expect !== undefined ? { expect } : {}),
			...(resultSummary !== undefined ? { resultSummary: { ...resultSummary } } : {}),
			...(rootsInPlace !== undefined ? { rootsInPlace } : {}),
			...(taskWorktree !== undefined ? { taskWorktree } : {}),
			...(taskWorktreeBase !== undefined ? { taskWorktreeBase } : {}),
			...(taskWorktreeLandBase !== undefined ? { taskWorktreeLandBase } : {}),
			...(candidateWorktree !== undefined ? { candidateWorktree: { ...candidateWorktree } } : {}),
			...(withoutSkill !== undefined ? { withoutSkill } : {}),
			...(fleetWorktree !== undefined ? { fleetWorktree: { ...fleetWorktree } } : {}),
			...(runIdHint !== undefined ? { runIdHint } : {}),
			...(taskWorktreeDestination !== undefined ? { taskWorktreeDestination } : {}),
			...(permitNarrowing !== undefined ? { permitNarrowing: { ...permitNarrowing } } : {}),
			...(inheritedPermitAllowance !== undefined ? { inheritedPermitAllowance: { ...inheritedPermitAllowance } } : {}),
			...(mainGrantRoute !== undefined ? { mainGrantRoute: { ...mainGrantRoute } } : {}),
			...(writeRootsWidened !== undefined ? { writeRootsWidened } : {}),
			...(routeFree !== undefined ? { routeFree } : {}),
			...(routeTried !== undefined ? { routeTried } : {}),
			...(awaitingEnvelope ? { failover: "approved" as const } : {}),
		}),
	};
}

/** Attempts in a collective that reached spawn; any `noRun` failed before spawn and does not consume a run. */
export function collectiveRunsUsed(
	attempts: ReadonlyArray<{ id: string; end?: { noRun?: string } }>,
	beforeAttemptId?: string,
): number {
	let used = 0;
	for (const entry of attempts) {
		if (entry.id === beforeAttemptId) break;
		if (entry.end?.noRun !== undefined) continue;
		used += 1;
	}
	return used;
}

export function openAttemptAdmission(
	rt: DispatchRuntime,
	attempt: NativeAttemptState,
	req: DispatchRequest,
	probeClaims: ProbeClaim[],
	observer?: DispatchAdmissionObserver,
	preparation?: DispatchPreparationOptions,
	settlement?: BatchVerificationGate,
) {
	const { agents, getEffectiveSettings, getProtectedArtifactState, now, providers } = rt.core;

	const hostRun = preparation?.hostRun;
	const requestedAt = new Date(now()).toISOString();
	const timing: RunPhaseMarks = { requestedAt };
	const settings = getEffectiveSettings();
	req = withAcpDelegationRoute(req, settings, providers, agents.get(req.agentId)?.latencyClass, {
		hostId: req.host ?? "local",
		samplesFor: rt.core.routeObserver.snapshot().samplesFor,
	});

	const validation = routeValidationProjection(req);
	const validated = validateJobSpec(validation.jobSpec);
	if (!validated.ok) {
		throw new Error(`dispatch: invalid spec: ${validated.errors.join("; ")}`);
	}
	req = validation.restore(validated.spec);
	if (req.externalReadRoot !== undefined) {
		const approval = req.externalReadApproval;
		if (
			!externalReadShapeAdmissible(req, agents.getSpec(req.agentId)) ||
			approval === undefined ||
			approval.root !== req.externalReadRoot ||
			approval.runId !== req.runIdHint
		)
			throw new Error(EXTERNAL_READ_APPROVAL_REQUIRED);
	}
	if (req.extraReadRoots !== undefined && req.extraReadRoots.length > 0) {
		const approvals = req.extraReadRootApprovals ?? [];
		const approvedRoots = new Set(approvals.filter((entry) => entry.runId === req.runIdHint).map((entry) => entry.root));
		if (req.runIdHint === undefined || !req.extraReadRoots.every((root) => approvedRoots.has(root))) {
			throw new Error(EXTERNAL_READ_APPROVAL_REQUIRED);
		}
	}
	// Admission never awaits a decision model. Routing classifies the task
	// with the rules, always: a dispatch is the main agent's call, and a
	// decision model that could delay it by up to 3s, or change its route,
	// would be deciding on the agent's behalf.
	// Every attempt needs its identity before spawning so worker telemetry
	// uses the same run id as the eventual ledger row (#434). Top-level runs wait for
	// capacity. The board can then render the assignment as queued and the
	// same id becomes the ledger row once its slot opens.
	if (req.runIdHint === undefined) req = { ...req, runIdHint: newRunId() };
	const protectedArtifactState = protectedArtifactStateForRequest(getProtectedArtifactState(), req);

	if (req.continueRunId !== undefined && !req.delegationAgentId)
		throw new Error(
			`dispatch: continue_run continues an ACP delegation's peer session; '${req.agentId}' is not an ACP agent`,
		);
	attempt.req = req;
	attempt.probeClaims = probeClaims;
	attempt.observer = observer;
	attempt.preparation = preparation;
	attempt.settlement = settlement;
	return { hostRun, requestedAt, timing, settings, protectedArtifactState };
}

/** Equal fixed token share per collective member and tokens already spent by `member`'s prior attempts. */
export function collectiveMemberTokenBudget(
	rt: Pick<DispatchRuntime, "runs">,
	collectiveView: ReturnType<NonNullable<OpenedAttempt["ledgerSeat"]>["ledger"]["collective"]>,
	member: string,
	excludeRunId?: string,
): { tokenLimit: number; tokenShare: number; priorSpent: number } | null {
	const limits = collectiveView?.policy.limits;
	if (collectiveView === undefined || limits?.tokens === undefined) return null;
	const tokenLimit = limits.tokens;
	const tokenShare = Math.max(1, Math.floor(tokenLimit / Math.max(1, limits.workers)));
	let priorSpent = 0;
	for (const entry of collectiveView.attempts) {
		if (entry.member !== member || entry.run === undefined || entry.run === excludeRunId) continue;
		const usage = rt.runs.ledger?.get(entry.run)?.spendSums.usage;
		if (usage !== undefined) priorSpent += factKnownValue(usage.input) + factKnownValue(usage.output);
	}
	return { tokenLimit, tokenShare, priorSpent };
}

/**
 * A worker in the operator's own checkout writes over their files as the main agent does, and takes no snapshot itself,
 * so /rewind needs one from before it starts. A task worktree gets its own when it lands.
 */
async function snapshotSharedCheckout(rt: DispatchRuntime, req: DispatchRequest): Promise<void> {
	if (req.taskWorktree === undefined) await rt.options?.checkoutSnapshot?.().catch(() => undefined);
}

export async function delegateToAcpPeer(rt: DispatchRuntime, attempt: OpenedAttempt) {
	const { hostRun, observer, preparation, probeClaims, protectedArtifactState, req, settings, settlement, timing } =
		attempt;

	if (req.delegationAgentId) {
		rt.preview.assertAcpDelegationAdmissible(req, req.delegationAgentId, protectedArtifactState, settings);
		await rt.capacity.rebindReservationSlot(req, "local", null, UNKNOWN_PRICING_ADMISSION_ESTIMATE_USD, settings);
		const routeResolution: RouteResolutionSummary = req.routeResolution ?? {
			role: req.agentId,
			target: {
				connection: `delegation:${req.delegationAgentId}`,
				model: req.model ?? req.delegationAgentId,
				thinkingLevel: req.thinkingLevel ?? null,
				host: "local",
			},
			origin: parseRouteOriginString(req.routeFrom),
			position: 0,
			order: "listed",
			reasons: [],
		};
		attempt.routeResolution = routeResolution;
		rt.route.recordRouteResolution(req, routeResolution);
		if (req.readOnly !== true) await snapshotSharedCheckout(rt, req);
		const delegated = await rt.acp.dispatchAcpDelegation(
			req,
			settings,
			timing,
			routeResolution,
			probeClaims,
			observer,
			hostRun,
			preparation?.signal,
			attempt.admissionTicket,
		);
		// An ACP member never runs host verification, so it can only ever leave
		// the barrier. It still edits the checkout, so the barrier has to wait
		// for it; dispatch() releases it when its finalPromise settles.
		settlement?.live(delegated.runId);
		return { ...delegated, effectiveRequest: req };
	}
}

function reverifyQueuedMeteredLaunch(input: {
	target: MeteredTarget;
	signal?: AbortSignal | undefined;
	postSettings: EffectiveSettings;
	preQueueConnectionConfigured: boolean;
	preQueueOwner: string | null;
	preQueueIdentity: string | null;
	reqOwnerSessionId: string | null | undefined;
	liveOwner: string | null;
}): void {
	input.signal?.throwIfAborted();
	if (input.postSettings === undefined) return;
	if (
		input.preQueueConnectionConfigured &&
		!input.postSettings.connections.some((entry) => entry.id === input.target.connectionId)
	) {
		throw new MeteredConnectionApprovalError(input.target, "approval unavailable");
	}
	const postFacts = resolveMeteredRouteFacts(input.postSettings, input.target);
	if (!postFacts.metered) return;
	const postPolicy = input.postSettings.safety.meteredCalls;
	if (postPolicy === "deny") throw new MeteredConnectionApprovalError(input.target, "policy deny");
	if (postPolicy === "allow") return;
	if (
		(input.reqOwnerSessionId !== undefined &&
			input.reqOwnerSessionId !== null &&
			input.liveOwner !== null &&
			input.liveOwner !== input.reqOwnerSessionId) ||
		(input.preQueueOwner !== null && input.liveOwner !== input.preQueueOwner) ||
		(input.preQueueIdentity !== null && postFacts.connectionIdentity !== input.preQueueIdentity)
	) {
		throw new MeteredConnectionApprovalError(input.target, "approval unavailable");
	}
}

export async function admitAttemptRoute(rt: DispatchRuntime, attempt: OpenedAttempt) {
	const {
		agents,
		assertConnectionNotCoolingDown,
		cooldownKey,
		getEffectiveSettings,
		now,
		previewHost,
		providers,
		resolveHost,
		connectionBreaker,
		connectionCooldownReason,
		withLiveAutonomy,
	} = rt.core;
	const { options } = rt;
	let req = attempt.req;
	const { checkoutRoot, preparation, probeClaims, requestedAt, settings, timing } = attempt;
	// Cooling reroute, measured ordering, and live selection share one snapshot.
	const reads = rt.route.routeReads(checkoutRoot, settings);

	const seat = attempt.ledgerSeat;
	const collectiveView = seat?.ledger.collective(seat.ref.collective);
	if (seat !== null && collectiveView !== undefined) {
		const collectiveLimits = collectiveView.policy.limits;
		const denyEnvelope = (limit: "deadline" | "tokens" | "runs", reason: string): never => {
			recordEnvelopeStop(seat, limit, reason);
			throw new Error(reason);
		};
		if (collectiveLimits.runs !== undefined) {
			const used = collectiveRunsUsed(collectiveView.attempts, seat.attempt);
			if (used >= collectiveLimits.runs)
				denyEnvelope(
					"runs",
					`dispatch: admission denied: collective envelope run limit reached (${used}/${collectiveLimits.runs})`,
				);
		}
		const tokenBudget = collectiveMemberTokenBudget(rt, collectiveView, seat.member);
		if (tokenBudget !== null && tokenBudget.priorSpent >= tokenBudget.tokenShare)
			denyEnvelope(
				"tokens",
				`dispatch: admission denied: collective envelope token share already exhausted (${tokenBudget.priorSpent}/${tokenBudget.tokenShare} tokens; collective limit ${tokenBudget.tokenLimit})`,
			);
		if (collectiveLimits.deadlineAt !== undefined) {
			if (collectiveLimits.deadlineAt <= now())
				denyEnvelope("deadline", "dispatch: admission denied: collective envelope deadline already reached");
			const clampedDeadline = Math.min(req.assignmentDeadlineAt ?? Number.POSITIVE_INFINITY, collectiveLimits.deadlineAt);
			const clampedWallMs = Math.max(
				1,
				Math.min(req.runWallMs ?? Number.POSITIVE_INFINITY, clampedDeadline - Date.parse(requestedAt)),
			);
			const hardDeadline = Math.min(req.assignmentHardDeadlineAt ?? Number.POSITIVE_INFINITY, collectiveLimits.deadlineAt);
			req = {
				...req,
				assignmentDeadlineAt: clampedDeadline,
				assignmentHardDeadlineAt: hardDeadline,
				runWallMs: clampedWallMs,
			};
		}
	}

	const initialPlacement = previewHost(req);
	const attemptLive = rt.route.liveContextFor(req, settings, initialPlacement.host.id, reads);
	const coolingRerouted = routeAroundCoolingConnection(
		{
			agents,
			cooldownKey,
			failoverModeFor: rt.retry.failoverModeFor,
			providers,
			connectionBreaker,
			connectionCooldownReason,
			samplesFor: reads.snapshot.samplesFor,
			live: attemptLive,
			liveRetry: rt.route.liveRetryOrderFor,
		},
		req,
		settings,
		initialPlacement.host.id,
	);
	if (coolingRerouted !== null) req = coolingRerouted;
	const metadataDeadlineAt = req.assignmentDeadlineAt ?? Date.parse(requestedAt) + (req.runWallMs ?? 60_000);
	const admittedPlacement = coolingRerouted !== null ? previewHost(req) : initialPlacement;
	const lifecycle = await rt.lifecycle.resolveLifecycle(
		req,
		settings,
		admittedPlacement,
		metadataDeadlineAt,
		preparation?.signal,
		checkoutRoot,
		reads,
		coolingRerouted !== null ? undefined : attemptLive,
	);
	preparation?.signal?.throwIfAborted();
	assertResponseSchemaEnforceable(
		lifecycle.connection.runtime,
		lifecycle.connection.modelCapabilities,
		req.responseSchema,
		lifecycle.admission.allowedTools.length,
	);
	assertConnectionNotCoolingDown(
		req,
		lifecycle.connection.connection.id,
		lifecycle.connection.runtime.id,
		lifecycle.connection.wireModelId,
		probeClaims,
	);

	// `run --require-priced` (SPEC 6.9): the resolved route, including a model named for this dispatch only.
	const routeUnpriced = requirePricedRefusal(
		lifecycle.connection.effectivePricing.pricedBy,
		`${lifecycle.connection.connection.id}/${lifecycle.connection.wireModelId}`,
	);
	if (routeUnpriced !== undefined) throw new Error(`dispatch: admission denied: ${routeUnpriced}`);
	await rt.budget.assertNoFreshQuotaDenial(
		lifecycle.connection.connection,
		lifecycle.connection.runtime,
		`${lifecycle.connection.connection.id}/${lifecycle.connection.wireModelId}`,
	);
	// Only skip metered admission for faux native workers when PANCODE_WORKER_FAUX=1 actually selects the
	// local engine faux model (engine/worker-run/spec.ts:146-166); never exempt remote, CLI, or SDK workers (#90).
	const fauxNativeWorker =
		process.env.PANCODE_WORKER_FAUX === "1" &&
		lifecycle.runtimeKind === "http" &&
		admittedPlacement.host.kind === "local";
	const attemptNumber = (req.lineage?.attempt ?? 0) + 1;
	const moveOrigin = req.routeMove ? ` (moved from ${req.routeMove.fromConnectionId}/${req.routeMove.fromModelId})` : "";
	const meteredTarget: MeteredTarget | undefined = fauxNativeWorker
		? undefined
		: {
				connectionId: lifecycle.connection.connection.id,
				runtimeId: lifecycle.connection.runtime.id,
				wireModelId: lifecycle.connection.wireModelId,
				origin: `dispatch worker ${req.agentId}, attempt ${attemptNumber}${moveOrigin}`,
				interaction: "foreground",
				sessionId: req.ownerSessionId ?? null,
				connection: lifecycle.connection.connection,
				runtime: lifecycle.connection.runtime,
				pricing: lifecycle.connection.effectivePricing,
				...(preparation?.signal ? { signal: preparation.signal } : {}),
			};
	await rt.budget.assertBudgetAdmitsRoute(
		req,
		lifecycle.connection.effectivePricing,
		settings,
		lifecycle,
		preparation?.signal,
		meteredTarget,
	);
	const meteredAdmissionEnabled =
		rt.core.scheduling.admitMeteredCall !== undefined || rt.core.scheduling.admitPaidRequest !== undefined;
	const preQueueOwner = options?.getSessionOrigin?.()?.id ?? options?.getSessionId?.() ?? null;
	const preQueueSettings = getEffectiveSettings() ?? settings;
	const preQueueConnectionConfigured =
		meteredAdmissionEnabled &&
		meteredTarget !== undefined &&
		preQueueSettings?.connections.some((entry) => entry.id === meteredTarget.connectionId) === true;
	const preQueueFacts =
		meteredAdmissionEnabled && meteredTarget !== undefined && preQueueSettings !== undefined
			? resolveMeteredRouteFacts(preQueueSettings, meteredTarget)
			: null;

	const placement = resolveHost(req) ?? null;
	const actualHost = placement?.host ?? { id: "local", kind: "local" };
	assertPlannedHostIdentity(req, actualHost);
	if (
		!isDeepStrictEqual(actualHost, admittedPlacement.host) ||
		(actualHost.kind === "ssh" &&
			lifecycle.runtimeKind === "http" &&
			(settings?.safety.sandbox !== "off" || isHoareResultContract(dispatchResultContract(req, lifecycle.recipe))) &&
			!isDeepStrictEqual(placement?.sandbox ?? null, admittedPlacement.sandbox ?? null))
	)
		throw new Error(
			`dispatch: host or sandbox changed after admission for '${admittedPlacement.host.id}'; request a fresh dispatch`,
		);
	const remoteStoreGrant = remoteStoreGrantRefusal(req, placement?.host ?? null);
	if (remoteStoreGrant !== null) throw new Error(remoteStoreGrant);
	const sharedStoreGrant = await sharedStoreGrantFor(req, placement?.host ?? null, lifecycle.readOnly);
	let remoteReturn: FleetChangeReturn | undefined;

	if (placement?.host.kind === "ssh") {
		const host = settings?.fleet.hosts.find((item) => item.id === placement.host.id);
		if (!host) throw new Error("dispatch: host configuration disappeared before project verification");
		const project = await verifyFleetProject(
			host,
			req.taskWorktree?.root ?? req.cwd ?? process.cwd(),
			true,
			lifecycle.readOnly,
		);
		assertFleetProjectAuthority(project, lifecycle.readOnly, req.taskWorktree !== undefined);
		if (project.kind === "independent" && req.taskWorktree) remoteReturn = { host, worktree: req.taskWorktree };
	}
	const effectiveRoute = {
		agentId: req.agentId,
		connection: lifecycle.connection.connection.id,
		model: lifecycle.connection.wireModelId,
		host: placement?.host?.id ?? "local",
	};
	const endpoint = rt.capacity.endpointCapacityForConnection(lifecycle.connection.connection.id);
	rt.retryRun.assertRouteWithinApprovedEnvelope(req, effectiveRoute);
	await rt.capacity.rebindReservationSlot(
		req,
		effectiveRoute.host,
		endpoint,
		conservativeRouteAdmissionEstimateUsd(
			lifecycle.connection.effectivePricing,
			admissionMaxOutputTokens(settings, lifecycle.connection.modelCapabilities),
			req,
			lifecycle,
		),
		settings,
	);
	if (placement?.reroutes !== undefined && placement.reroutes.length > 0) {
		req = { ...req, reroutes: [...placement.reroutes] };
	}
	const placed = placement?.host ?? { id: "local", kind: "local" };
	const carriedSummaryMatches =
		req.routeResolution !== undefined &&
		req.routeResolution.target.connection === lifecycle.connection.connection.id &&
		req.routeResolution.target.model === lifecycle.connection.wireModelId;
	const routeResolution: RouteResolutionSummary =
		req.routeResolution !== undefined
			? {
					...req.routeResolution,
					target: {
						...req.routeResolution.target,
						connection: lifecycle.connection.connection.id,
						model: lifecycle.connection.wireModelId,
						thinkingLevel: lifecycle.connection.thinkingLevel,
						host: placed.id,
					},
					reasons: carriedSummaryMatches
						? [...req.routeResolution.reasons]
						: req.routeResolution.reasons.flatMap((reason) => {
								const { history } = splitRouteReason(reason);
								return history !== null ? [history] : [];
							}),
				}
			: routeResolutionSummary({
					role: req.agentId,
					resolution: lifecycle.connection.resolution,
					connection: lifecycle.connection.connection.id,
					model: lifecycle.connection.wireModelId,
					thinkingLevel: lifecycle.connection.thinkingLevel,
					host: placed.id,
				});
	attempt.routeResolution = routeResolution;
	rt.route.recordRouteResolution(req, routeResolution);

	if (req.contextSeed) persistWorkerContextSeed(req.contextSeed);
	const queuedIdentity =
		req.lineage === undefined && req.runIdHint !== undefined
			? // The session follows the run id, the key order journals and the dispatch golden record.
				Object.assign(
					{ runId: req.runIdHint, sessionId: req.ownerSessionId ?? null },
					attemptEventIdentity(req.runIdHint, req, lifecycle),
					fleetBoardFields(req, lifecycle, endpoint, placement),
				)
			: null;
	const launch = await rt.capacity.acquireDispatchLaunch(
		req,
		queuedIdentity,
		placement?.host ?? null,
		timing,
		endpoint,
		preparation?.signal,
		attempt.admissionTicket,
		async () => {
			// The runs this attempt queued behind may have spent what was left under the ceiling.
			await rt.budget.assertCeilingAdmitsRoute(
				lifecycle.connection.effectivePricing,
				preparation?.signal,
				preQueueFacts === null ? {} : { route: preQueueFacts.budgetRoute },
			);
			// Recheck session ownership, policy and connection identity too, without re-asking an already-granted Allow
			// once (#90).
			if (meteredAdmissionEnabled && meteredTarget !== undefined)
				reverifyQueuedMeteredLaunch({
					target: meteredTarget,
					signal: preparation?.signal,
					postSettings: getEffectiveSettings() ?? settings,
					preQueueConnectionConfigured,
					preQueueOwner,
					preQueueIdentity: preQueueFacts?.connectionIdentity ?? null,
					reqOwnerSessionId: req.ownerSessionId,
					liveOwner: options?.getSessionOrigin?.()?.id ?? options?.getSessionId?.() ?? null,
				});
		},
	);
	const runRegistryRef = launch.ledger;
	if (!lifecycle.readOnly && placed.kind === "local") await snapshotSharedCheckout(rt, req);
	// The permit was resolved before capacity admission and launch
	// preparation, both of which may wait. A dispatcher that left yolo
	// meanwhile launches its worker without the yolo grant, and every record
	// from then on carries the narrowed permit. Checked here and again right
	// before spawn, after the last wait, against fresh settings: the live
	// level and the live confinement, since contained yolo grants no yolo.
	attempt.specAutonomySettings = withLiveAutonomy(lifecycle.settings);
	const narrowPermitToLiveLevel = (): boolean => {
		if (lifecycle.permit.allowance.executeAutonomy !== "yolo") return false;
		const live = withLiveAutonomy(getEffectiveSettings() ?? lifecycle.settings);
		if (operatorAdmissionAutonomy(live) === "yolo") return false;
		lifecycle.permit = withoutExecuteAutonomy(lifecycle.permit);
		attempt.specAutonomySettings = live;
		return true;
	};
	narrowPermitToLiveLevel();
	const tokenMeter: RunTokenMeter = {};
	const safetyDecisionCounts = { allowed: 0, blocked: 0, guardBlocked: 0, permissionRequested: 0 };
	const escalationCounts = { requested: 0, approved: 0, denied: 0, timedOut: 0 };

	const blockedAttempts: SafetyBlockedAttempt[] = [];
	const guardBlockedAttempts: SafetyBlockedAttempt[] = [];
	const permissionRequestedAttempts: SafetyBlockedAttempt[] = [];
	// Phase D: a main-authority permit binds every grant to this attempt.
	// The token is a host secret: it rides the spec and each decision frame
	// and never reaches a model or a display.
	const grantAttempt: WorkerGrantBinding | undefined = mainGrantsUnavailable(lifecycle.permit.allowance)
		? { attemptToken: randomBytes(16).toString("hex"), attempt: req.lineage?.attempt ?? 0 }
		: undefined;
	// Under fleet.permissions.mode=judge this process's safety judge decides
	// the attempt's main-authority asks. It reaches only a worker this process
	// launched itself; any other placement denies them at once.
	const judgeRouted = judgeRoutedPermit(lifecycle.permit, lifecycle.settings);
	const judgeReachable =
		judgeRouted &&
		options?.workerAskJudge !== undefined &&
		(placement === null || (placement.host.kind === "local" && placement.spawn === undefined));

	attempt.req = req;
	attempt.remoteReturn = remoteReturn;
	return {
		lifecycle,
		placement,
		sharedStoreGrant,
		endpoint,
		placed,
		launch,
		runRegistryRef,
		narrowPermitToLiveLevel,
		tokenMeter,
		safetyDecisionCounts,
		escalationCounts,
		blockedAttempts,
		guardBlockedAttempts,
		permissionRequestedAttempts,
		grantAttempt,
		judgeRouted,
		judgeReachable,
	};
}
