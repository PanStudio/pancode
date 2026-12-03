// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { requirePricedRefusal } from "../../core/run-overrides.js";
import { factKnownValue } from "../../core/telemetry/known.js";
import type { WorkerGrantBinding } from "../../lib/worker-wire/spec-contract.js";
import { isHoareResultContract } from "../agents/result-contract-types.js";
import { normalizeAgentSpec } from "../agents/spec.js";
import { persistWorkerContextSeed } from "../context/worker/store.js";
import { mainGrantsUnavailable, withoutExecuteAutonomy } from "../safety/worker-permit.js";
import { withAcpDelegationRoute } from "./acp-delegation-lifecycle.js";
import {
	approvedRouteObservation,
	consumeActiveRouteApproval,
	routeValidationProjection,
} from "./active-route-planner.js";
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
import { judgeRoutedPermit, operatorAdmissionAutonomy } from "./envelope-stage.js";
import { dispatchResultContract, withAttemptRole } from "./execution-role.js";
import type { FleetChangeReturn } from "./fleet-change-return.js";
import { assertFleetProjectAuthority, verifyFleetProject } from "./fleet-project-verification.js";
import type { BatchVerificationGate } from "./host-verification.js";
import { deriveEnvelopePhaseDurations } from "./phase-timing.js";
import { routeAroundCoolingConnection } from "./retry-route-plan.js";
import { type RouteRoleInput, toRouteCandidate } from "./route-decision.js";
import type { RouteObservationHandle } from "./route-observer.js";
import { reduceRouteQuality, routeQualityRun } from "./route-quality.js";
import { assertPlannedNodeIdentity, assertResponseSchemaEnforceable } from "./runtime-enforceability.js";
import { newRunId } from "./state.js";
import type { RunPhaseMarks, RunResult, SafetyBlockedAttempt } from "./types.js";
import { validateJobSpec } from "./validation.js";
import type { RunTokenMeter } from "./worker-event-fold.js";
import { protectedArtifactStateForRequest } from "./worker-spec.js";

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
	const { agents, getEffectiveSettings, getProtectedArtifactState, now, routeObserver } = rt.core;

	const hostRun = preparation?.hostRun;
	const requestedAt = new Date(now()).toISOString();
	const timing: RunPhaseMarks = { requestedAt };
	const settings = getEffectiveSettings();
	req = withAcpDelegationRoute(req, settings);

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
	let activeRouteObservation: RouteObservationHandle | null = null;
	if (req.delegationAgentId === undefined) {
		const recipe = agents.get(req.agentId);
		const activation = consumeActiveRouteApproval({
			request: req,
			settings: settings?.fleet.adaptiveRouting,
			capabilityClass: recipe === null ? null : normalizeAgentSpec(recipe).capabilityClass,
			failover: rt.retry.failoverModeFor(req),
			requestedAt,
			observe: (request, decision) => routeObserver.observe(rt.route.routeObservationInput(request, decision)),
		});
		if (activation !== null) {
			req = activation.request;
			activeRouteObservation = activation.observation;
		}
	}
	const protectedArtifactState = protectedArtifactStateForRequest(getProtectedArtifactState(), req);

	const attachRouteObservation = <T extends { finalPromise: Promise<RunResult> }>(handle: T): T => {
		const observation = attempt.routeObservation;
		handle.finalPromise
			.then((receipt) => {
				const envelope = rt.runs.ledger?.get(receipt.runId);
				const phases = envelope ? deriveEnvelopePhaseDurations(envelope) : undefined;
				if (envelope === null || envelope === undefined) return;
				const outcome = receipt.outcome ?? (receipt.exitCode === 0 ? "succeeded" : "failed");
				const run = routeQualityRun(receipt);
				const quality = reduceRouteQuality({ subject: run, runs: [run] });
				routeObserver.recordOutcome(observation.id, {
					route: observation.decision.executedRoute,
					outcome,
					qualityLabel: quality.label,
					firstPass: outcome === "succeeded" && (receipt.lineage?.attempt ?? 0) === 0,
					attempt: receipt.lineage?.attempt ?? 0,
					costUsd: factKnownValue(receipt.spendSums.usd),
					endToEndMs: phases?.totalEndToEndMs ?? 0,
					receipt,
					quality,
					phaseTiming: phases,
				});
			})
			.catch(() => {});
		return handle;
	};
	if (req.continueRunId !== undefined && !req.delegationAgentId)
		throw new Error(
			`dispatch: continue_run continues an ACP delegation's peer session; '${req.agentId}' is not an ACP agent`,
		);
	attempt.req = req;
	attempt.probeClaims = probeClaims;
	attempt.observer = observer;
	attempt.preparation = preparation;
	attempt.settlement = settlement;
	attempt.activeRouteObservation = activeRouteObservation;
	return { hostRun, requestedAt, timing, settings, protectedArtifactState, attachRouteObservation };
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

export async function delegateToAcpPeer(rt: DispatchRuntime, attempt: OpenedAttempt) {
	const {
		attachRouteObservation,
		hostRun,
		observer,
		preparation,
		probeClaims,
		protectedArtifactState,
		req,
		settings,
		settlement,
		timing,
	} = attempt;

	if (req.delegationAgentId) {
		const seat = attempt.ledgerSeat;
		const limits = seat?.ledger.collective(seat.ref.collective)?.policy.limits;
		if (
			limits !== undefined &&
			(limits.deadlineAt !== undefined || limits.tokens !== undefined || limits.runs !== undefined)
		) {
			throw new Error(
				"dispatch: ACP delegation cannot join a collective with envelope limits (deadline_ms, tokens, or runs); use native workers",
			);
		}
		rt.preview.assertAcpDelegationAdmissible(req, req.delegationAgentId, protectedArtifactState);
		await rt.capacity.rebindReservationSlot(req, "local", null, UNKNOWN_PRICING_ADMISSION_ESTIMATE_USD, settings);
		attempt.routeObservation = rt.route.observeShadowRoute(req, undefined, settings);
		const delegated = await rt.acp.dispatchAcpDelegation(
			req,
			settings,
			timing,
			attempt.routeObservation.decision,
			probeClaims,
			observer,
			hostRun,
			preparation?.signal,
		);
		// An ACP member never runs host verification, so it can only ever leave
		// the barrier. It still edits the checkout, so the barrier has to wait
		// for it; dispatch() releases it when its finalPromise settles.
		settlement?.live(delegated.runId);
		return attachRouteObservation({ ...delegated, effectiveRequest: req });
	}
}

export async function admitAttemptRoute(rt: DispatchRuntime, attempt: OpenedAttempt) {
	const {
		agents,
		assertConnectionNotCoolingDown,
		cooldownKey,
		getEffectiveSettings,
		now,
		previewNode,
		providers,
		resolveNode,
		connectionBreaker,
		connectionCooldownReason,
		withLiveAutonomy,
	} = rt.core;
	const { options } = rt;
	let req = attempt.req;
	const { activeRouteObservation, checkoutRoot, preparation, probeClaims, requestedAt, settings, timing } = attempt;

	const seat = attempt.ledgerSeat;
	const collectiveView = seat?.ledger.collective(seat.ref.collective);
	const collectiveLimits = collectiveView?.policy.limits;
	if (seat !== null && collectiveLimits !== undefined) {
		if (collectiveLimits.runs !== undefined) {
			const used = collectiveRunsUsed(collectiveView?.attempts ?? [], seat.attempt);
			if (used >= collectiveLimits.runs) {
				const reason = `dispatch: admission denied: collective envelope run limit reached (${used}/${collectiveLimits.runs})`;
				recordEnvelopeStop(seat, "runs", reason);
				throw new Error(reason);
			}
		}
		const tokenBudget = collectiveMemberTokenBudget(rt, collectiveView, seat.member);
		if (tokenBudget !== null && tokenBudget.priorSpent >= tokenBudget.tokenShare) {
			const reason = `dispatch: admission denied: collective envelope token share already exhausted (${tokenBudget.priorSpent}/${tokenBudget.tokenShare} tokens; collective limit ${tokenBudget.tokenLimit})`;
			recordEnvelopeStop(seat, "tokens", reason);
			throw new Error(reason);
		}
		if (collectiveLimits.deadlineAt !== undefined) {
			if (collectiveLimits.deadlineAt <= now()) {
				const reason = "dispatch: admission denied: collective envelope deadline already reached";
				recordEnvelopeStop(seat, "deadline", reason);
				throw new Error(reason);
			}
			const startedAt = Date.parse(requestedAt);
			const clampedDeadline = Math.min(req.assignmentDeadlineAt ?? Number.POSITIVE_INFINITY, collectiveLimits.deadlineAt);
			const clampedWallMs = Math.max(1, Math.min(req.runWallMs ?? Number.POSITIVE_INFINITY, clampedDeadline - startedAt));
			req = { ...req, assignmentDeadlineAt: clampedDeadline, runWallMs: clampedWallMs };
		}
	}

	req =
		routeAroundCoolingConnection(
			{
				agents,
				cooldownKey,
				failoverModeFor: rt.retry.failoverModeFor,
				providers,
				routeCandidates: rt.route.routeCandidates,
				connectionBreaker,
				connectionCooldownReason,
			},
			req,
			settings,
		) ?? req;
	const metadataDeadlineAt =
		req.assignmentDeadlineAt ?? Date.parse(requestedAt) + (req.routingIntent?.deadlineMs ?? 60_000);
	const admittedPlacement = previewNode(req);
	const lifecycle = await rt.lifecycle.resolveLifecycle(
		req,
		settings,
		admittedPlacement,
		metadataDeadlineAt,
		preparation?.signal,
		checkoutRoot,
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
	await rt.budget.assertBudgetAdmitsRoute(
		req,
		lifecycle.connection.effectivePricing,
		settings,
		lifecycle,
		preparation?.signal,
	);

	const placement = resolveNode(req) ?? null;
	const actualNode = placement?.node ?? { id: "local", kind: "local" };
	assertPlannedNodeIdentity(req, actualNode);
	if (
		!isDeepStrictEqual(actualNode, admittedPlacement.node) ||
		(actualNode.kind === "ssh" &&
			lifecycle.runtimeKind === "http" &&
			(settings?.safety.sandbox !== "off" || isHoareResultContract(dispatchResultContract(req, lifecycle.recipe))) &&
			!isDeepStrictEqual(placement?.sandbox ?? null, admittedPlacement.sandbox ?? null))
	)
		throw new Error(
			`dispatch: node or sandbox changed after admission for '${admittedPlacement.node.id}'; request a fresh dispatch`,
		);
	const remoteStoreGrant = remoteStoreGrantRefusal(req, placement?.node ?? null);
	if (remoteStoreGrant !== null) throw new Error(remoteStoreGrant);
	const sharedStoreGrant = await sharedStoreGrantFor(req, placement?.node ?? null, lifecycle.readOnly);
	let remoteReturn: FleetChangeReturn | undefined;

	if (placement?.node.kind === "ssh") {
		const node = settings?.fleet.nodes.find((item) => item.id === placement.node.id);
		if (!node) throw new Error("dispatch: node configuration disappeared before project verification");
		const project = await verifyFleetProject(
			node,
			req.taskWorktree?.root ?? req.cwd ?? process.cwd(),
			true,
			lifecycle.readOnly,
		);
		assertFleetProjectAuthority(project, lifecycle.readOnly, req.taskWorktree !== undefined);
		if (project.kind === "independent" && req.taskWorktree) remoteReturn = { node, worktree: req.taskWorktree };
	}
	const effectiveRoute = {
		agentId: req.agentId,
		connection: lifecycle.connection.connection.id,
		model: lifecycle.connection.wireModelId,
		node: placement?.node?.id ?? "local",
	};
	const endpoint = rt.capacity.endpointCapacityForConnection(lifecycle.connection.connection.id);
	rt.retryRun.assertRouteWithinApprovedEnvelope(req, effectiveRoute);
	await rt.capacity.rebindReservationSlot(
		req,
		effectiveRoute.node,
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
	const placed = placement?.node ?? { id: "local", kind: "local" };
	attempt.routeObservation = approvedRouteObservation({
		request: req,
		active: activeRouteObservation,
		actual: () => {
			const role: RouteRoleInput = { executionRole: withAttemptRole(req.executionRole, req.lineage?.attempt ?? 0) };
			if (req.systemPrompt !== undefined) role.personaPrompt = req.systemPrompt;
			return toRouteCandidate({ ...rt.preview.previewFixed(req, settings, checkoutRoot), nodeId: placed.id }, role);
		},
		shadow: () => rt.route.observeShadowRoute(req, placed, settings, checkoutRoot),
	});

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
		placement?.node ?? null,
		timing,
		endpoint,
		preparation?.signal,
	);
	const runRegistryRef = launch.ledger;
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
		(placement === null || (placement.node.kind === "local" && placement.spawn === undefined));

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
