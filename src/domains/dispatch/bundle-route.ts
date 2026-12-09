// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { type TelemetryContext, workerAgent } from "../../core/telemetry/context.js";
import { endpointIdentityHash } from "../../lib/worker-wire/protocol.js";
import { type CheckoutRootLookup, checkoutRootLookup } from "../../tools/task-worktree.js";
import { isHoareResultContract } from "../agents/result-contract-types.js";
import { normalizeAgentSpec } from "../agents/spec.js";
import { computeSettingsFingerprint } from "../config/index.js";
import { workspaceStoreTags } from "../store/index.js";
import { planActiveRoute } from "./active-route-planner.js";
import {
	EXTERNAL_READ_APPROVAL_REQUIRED,
	externalReadShapeAdmissible,
	missingStoreTagRefusal,
	remoteStoreGrantRefusal,
	storeGrantScopeRefusal,
} from "./admission-scope.js";
import { agentRouteCandidates } from "./agent-candidates.js";
import { materializeAgentPlanSelection } from "./agent-plan-adapter.js";
import type { DispatchRuntime } from "./bundle-runtime.js";
import { budgetExemptRoute, PREVIEW_FORECAST_LIMIT } from "./bundle-support.js";
import { capabilityInfoForModel } from "./connection-resolution.js";
import type { DispatchContract, DispatchPlanTaskResolution, DispatchRequest } from "./contract.js";
import type { EffectiveSettings } from "./envelope-stage.js";
import { dispatchResultContract, routeCorrelationFactsForRun, withAttemptRole } from "./execution-role.js";
import { routeFactVerdict } from "./fleet-preflight.js";
import { adaptJointRouteInput } from "./joint-route-adapter.js";
import {
	configuredJointConnections,
	configuredJointHosts,
	type JointRouteResolverInput,
	resolveJointRoute,
} from "./joint-route-resolver.js";
import { requestedWriteNone } from "./obligation.js";
import * as recovery from "./recovery-candidates.js";
import { ROUTE_CANDIDATE_LIMIT, routeBoundaryRejections } from "./route-candidates.js";
import {
	fixedRouteDecision,
	type RouteDecisionV1,
	type RouteIdentityInput,
	type RouteRoleInput,
	routeCandidateKey,
	toRouteCandidate,
} from "./route-decision.js";
import type { RouteObservationHandle, RouteReadinessEvidenceWindow } from "./route-observer.js";
import { defaultRoutingIntent } from "./routing-intent.js";
import { fleetRootTelemetryContext } from "./run-telemetry.js";
import type { RunHostIdentity } from "./types.js";
import type { DispatchFailoverCandidate } from "./validation.js";

/**
 * What one request's admission reads once and every stage of it shares: the checkout lookup, and the route history
 * window its preview, forecasts, failover candidates and shadow observation rank on, so they agree with each other.
 */
export interface RouteReads {
	checkoutRoot: CheckoutRootLookup;
	readiness: RouteReadinessEvidenceWindow;
}

export function createRouteSelection(rt: DispatchRuntime) {
	const { options } = rt;
	const { agents, getEffectiveSettings, now, providers, routeObserver, scheduling, connectionCooldownReason } = rt.core;

	const routeReads = (checkoutRoot: CheckoutRootLookup = checkoutRootLookup()): RouteReads => ({
		checkoutRoot,
		readiness: routeObserver.readinessWindow(),
	});

	function jointRouteInput(
		req: DispatchRequest,
		placedHost?: RunHostIdentity,
		settings: EffectiveSettings = getEffectiveSettings(),
		mode: JointRouteResolverInput["mode"] = "shadow",
		agentIntent?: Parameters<typeof agentRouteCandidates>[0]["intentOverride"],
		reads: RouteReads = routeReads(),
	): { input: JointRouteResolverInput; resolution: DispatchPlanTaskResolution } {
		const { checkoutRoot } = reads;
		let resolution: DispatchPlanTaskResolution;
		try {
			resolution = rt.preview.previewFixed(req, settings, checkoutRoot);
		} catch (error) {
			if (placedHost === undefined) throw error;
			resolution = { ...rt.preview.previewFixed({ ...req, host: "local" }, settings, checkoutRoot), host: placedHost };
		}
		const role: RouteRoleInput = { executionRole: withAttemptRole(req.executionRole, req.lineage?.attempt ?? 0) };
		if (req.systemPrompt !== undefined) role.personaPrompt = req.systemPrompt;
		const identity = (value: DispatchPlanTaskResolution, hostId: string): RouteIdentityInput => ({ ...value, hostId });
		const executedRoute = toRouteCandidate(identity(resolution, placedHost?.id ?? resolution.host.id), role);
		const specs = agents.listSpecs();
		const auto = req.agentSelection?.mode === "auto";
		const agentCandidates = agentRouteCandidates({
			...(options?.getCapabilityGate ? { gate: options.getCapabilityGate() } : {}),
			specs,
			request: req,
			mode,
			activeAgentRoles: settings?.fleet.adaptiveRouting.agentRoles ?? [],
			...(agentIntent === undefined ? {} : { intentOverride: agentIntent }),
		});
		const settingsFingerprint = computeSettingsFingerprint(settings ?? null);
		const fixedDelegation = resolution.runtimeId === "acp";
		const fallbackConnection = {
			connectionId: resolution.connectionId,
			modelId: resolution.wireModelId,
			runtimeId: resolution.runtimeId,
			endpointIdentityHash: resolution.endpointIdentityHash,
		};
		// An ACP agent connection is a delegation route, never a native fallback candidate (an agy connection would take a
		// sandboxed native run outside PanCode's sandbox).
		const nativeConnections = (settings?.connections ?? []).filter(
			(connection) => providers.getRuntime(connection.runtime)?.kind !== "acp",
		);
		const connections = configuredJointConnections(
			fixedDelegation ? [] : nativeConnections,
			fallbackConnection,
			endpointIdentityHash,
		);
		const hosts = configuredJointHosts(
			(settings?.fleet?.hosts ?? []).map((host) => host.id),
			resolution.host.id,
			fixedDelegation,
		);
		const subjectRef = req.gate?.subjects?.[0];
		const subject = subjectRef === undefined ? null : rt.runs.ledger?.get(subjectRef.runId);
		const input = adaptJointRouteInput({
			mode,
			request: req,
			exact: rt.retry.failoverModeFor(req) === "none",
			executedRoute,
			agents: agentCandidates.dimensions,
			agentSelection: {
				request: auto ? "auto" : "explicit",
				baselineAgentId: req.agentSelection?.baselineAgentId ?? req.agentId,
				evaluations: agentCandidates.evaluations,
				authorityBasis: req.agentSelection?.authorityBasis ?? null,
			},
			connections,
			hosts,
			intent: req.routingIntent ?? defaultRoutingIntent(req),
			independenceSubject: subject === null || subject === undefined ? null : routeCorrelationFactsForRun(subject),
			settingsFingerprint,
			readiness: reads.readiness,
			cooldown: (connection) =>
				connectionCooldownReason(connection.connectionId, connection.runtimeId, connection.modelId),
			facts: (connection, host) =>
				routeFactVerdict(
					{
						hostId: host.hostId,
						connectionId: connection.connectionId,
						wireModelId: connection.modelId,
						endpointIdentityHash: connection.endpointIdentityHash,
						requireReachable: true,
						requireRuntimeCompatible: true,
						requireModelAvailable: true,
						requireGpuCount: null,
						requireVramBytes: null,
						mode,
					},
					undefined,
					{ now: now() },
				),
			preview: (agent, connection, host) => {
				const candidateRequest = { ...req, agentId: agent.agentId, executionRole: agent.executionRole };
				const probed = rt.preview.previewFixed(
					{ ...candidateRequest, connection: connection.connectionId, model: connection.modelId, host: host.hostId },
					settings,
					checkoutRoot,
				);
				const candidateRole: RouteRoleInput = { executionRole: agent.executionRole };
				if (candidateRequest.systemPrompt !== undefined) candidateRole.personaPrompt = candidateRequest.systemPrompt;
				const info = capabilityInfoForModel(providers, probed.connectionId, probed.wireModelId);
				return {
					candidate: toRouteCandidate(identity(probed, host.hostId), candidateRole),
					capabilities:
						info === null
							? []
							: Object.entries(info)
									.filter(([, value]) => value !== false && value !== undefined && value !== 0)
									.map(([name]) => name),
					costUpperBoundUsd: probed.costUpperBoundKnown ? probed.costUpperBoundUsd : null,
				};
			},
			envelopeRejection: (candidate) => {
				if (req.lineage === undefined || req.routeApproval === undefined) return null;
				// This verdict replaces the boundary one, so it keeps an attempt narrowed to part of the approval inside that part.
				const narrowed = routeBoundaryRejections(
					req,
					{
						agentId: candidate.agentId,
						connectionId: candidate.connectionId,
						modelId: candidate.modelId,
						hostId: candidate.hostId,
					},
					false,
				)["approved-envelope"];
				return narrowed ?? recovery.approvedEnvelopeRejection(req.routeApproval, candidate);
			},
		});
		return { input, resolution };
	}

	function preview(
		req: DispatchRequest,
		settings: EffectiveSettings = getEffectiveSettings(),
		reads: RouteReads = routeReads(),
	): DispatchPlanTaskResolution {
		const { checkoutRoot } = reads;
		const fixed = rt.preview.previewFixed(req, settings, checkoutRoot);
		const recipe = agents.get(req.agentId);
		return planActiveRoute({
			request: req,
			settings: settings?.fleet.adaptiveRouting,
			capabilityClass: recipe === null ? null : normalizeAgentSpec(recipe).capabilityClass,
			failover: rt.retry.failoverModeFor(req),
			fixed,
			maxAttempts: rt.retry.workersMaxRetries(settings) + 1,
			resolveDecision: () =>
				resolveJointRoute(jointRouteInput(req, undefined, settings, "active", undefined, reads).input).decision,
			preview: (request) => rt.preview.previewFixed(request, settings, checkoutRoot),
		});
	}

	/**
	 * The plan-card preview (FL-13): the planned route, then the run's admission checks that can run synchronously,
	 * through the same cores the run uses. Nothing is consumed or recorded. A part only the run can settle (an outside
	 * read approval, a budget hold) is named on the card as checked at run.
	 */
	function previewAdmission(
		req: DispatchRequest,
		settings: EffectiveSettings = getEffectiveSettings(),
	): DispatchPlanTaskResolution {
		const reads = routeReads();
		return withPreviewAdmission(req, preview(req, settings, reads), settings, reads);
	}

	function withPreviewAdmission(
		req: DispatchRequest,
		resolution: DispatchPlanTaskResolution,
		settings: EffectiveSettings,
		reads: RouteReads,
	): DispatchPlanTaskResolution {
		const { checkoutRoot } = reads;
		const routed: DispatchRequest = { ...req, agentId: resolution.agentId };
		const checkedAtRun: string[] = [];
		if (!externalReadShapeAdmissible(routed, agents.getSpec(routed.agentId)))
			throw new Error(EXTERNAL_READ_APPROVAL_REQUIRED);
		if (routed.externalReadRoot !== undefined)
			checkedAtRun.push(`outside read root ${routed.externalReadRoot}: approval is asked at run`);
		for (const root of routed.extraReadRoots ?? [])
			checkedAtRun.push(`outside read root ${root}: approval is asked at run`);
		const tags = routed.storeTags ?? [];
		if (tags.length > 0) {
			const recipe = agents.get(routed.agentId);
			const readOnly = requestedWriteNone({
				readOnly: routed.readOnly,
				capabilityClass: recipe === null ? null : normalizeAgentSpec(recipe).capabilityClass,
				hoareContract: recipe !== null && isHoareResultContract(dispatchResultContract(routed, recipe)),
				resultContractKind: recipe?.resultContract?.kind,
			});
			const scope = storeGrantScopeRefusal(routed, readOnly);
			if (scope !== null) throw new Error(scope);
			const remote = remoteStoreGrantRefusal(routed, resolution.host);
			if (remote !== null) throw new Error(remote);
			if (resolution.host.kind === "ssh" && !readOnly)
				checkedAtRun.push(
					`store tags ${tags.join(", ")} on host ${resolution.host.id}: each root is checked at run and by the host`,
				);
			const listed = workspaceStoreTags(routed.cwd ?? process.cwd());
			const missing = tags.find((tag) => !listed.includes(tag));
			if (missing !== undefined) throw new Error(missingStoreTagRefusal(missing));
		}
		const intent = rt.budget.intentCeilingRefusal(routed, resolution.costUpperBoundUsd);
		if (intent !== null) throw new Error(intent);
		const ceiling = rt.budget.sessionCeilingRefusal();
		if (ceiling !== null && resolution.runtimeId !== "acp") {
			const pinned = rt.preview.previewFixedStages(
				{ ...routed, connection: resolution.connectionId, model: resolution.wireModelId, host: resolution.host.id },
				settings,
				checkoutRoot,
			);
			if (pinned.pricing !== null && !budgetExemptRoute(pinned.pricing)) {
				if (scheduling.admitPaidRequest === undefined || options?.budgetWaitForRaise !== true) throw ceiling;
				checkedAtRun.push("session cost ceiling reached: the run waits for a raise");
			}
		}
		const forecasts = previewForecasts(routed, resolution, settings, reads);
		return {
			...resolution,
			...(checkedAtRun.length === 0 ? {} : { checkedAtRun }),
			...(forecasts === null ? {} : { forecasts }),
		};
	}

	/**
	 * The plan card's per-candidate forecasts (R4): the decision this task runs on, or the shadow one the router would
	 * make, each candidate read from the same readiness window the ranking reads. The route that runs comes first, then
	 * eligible candidates in rank order, then excluded ones with their reason. Reads route history only; null when the
	 * route universe cannot be enumerated, which the run itself reports.
	 */
	function previewForecasts(
		req: DispatchRequest,
		resolution: DispatchPlanTaskResolution,
		settings: EffectiveSettings,
		reads: RouteReads = routeReads(),
	): NonNullable<DispatchPlanTaskResolution["forecasts"]> | null {
		let decision: RouteDecisionV1;
		try {
			decision =
				resolution.routeApproval?.decision ??
				resolveJointRoute(jointRouteInput(req, undefined, settings, "shadow", undefined, reads).input).decision;
		} catch {
			return null;
		}
		const executed = routeCandidateKey(decision.executedRoute);
		const rank = (entry: { rejection: string | null; score: number | null }) =>
			entry.rejection === null ? -(entry.score ?? Number.NEGATIVE_INFINITY) : Number.POSITIVE_INFINITY;
		const others = decision.candidateEvaluations
			.filter((entry) => routeCandidateKey(entry.candidate) !== executed)
			.sort((left, right) => rank(left) - rank(right));
		const executedEntry = decision.candidateEvaluations.find((entry) => routeCandidateKey(entry.candidate) === executed);
		const ordered = [{ candidate: decision.executedRoute, rejection: executedEntry?.rejection ?? null }, ...others];
		return {
			candidates: ordered.slice(0, PREVIEW_FORECAST_LIMIT).map(({ candidate, rejection }) => ({
				route: `${candidate.agentId} ${candidate.connectionId}/${candidate.modelId}@${candidate.hostId}`,
				executed: routeCandidateKey(candidate) === executed,
				forecast: {
					...reads.readiness.forRoute(candidate, { costUpperBoundUsd: null, factsFresh: true }).forecast,
					exclusion: rejection,
				},
			})),
			omitted: Math.max(0, ordered.length - PREVIEW_FORECAST_LIMIT),
		};
	}

	const planAgentSelection: DispatchContract["planAgentSelection"] = (input) => {
		const settings = getEffectiveSettings();
		const reads = routeReads();
		const selection = materializeAgentPlanSelection(input, {
			resolve: (request, mode, intent) =>
				resolveJointRoute(jointRouteInput(request, undefined, settings, mode, intent, reads).input).decision,
			preview: (request) => rt.preview.previewFixed(request, settings, reads.checkoutRoot),
			getAgentSpec: (agentId) => agents.getSpec(agentId),
		});
		return {
			...selection,
			resolution: withPreviewAdmission(input.request, selection.resolution, settings, reads),
		};
	};

	function routeCandidates(
		req: DispatchRequest,
		reads: RouteReads = routeReads(),
	): ReadonlyArray<DispatchFailoverCandidate> {
		const settings = getEffectiveSettings();
		const planned = preview(req, settings, reads);
		const input = jointRouteInput(req, undefined, settings, "shadow", undefined, reads).input;
		const decision = planned.routeApproval?.decision ?? resolveJointRoute(input).decision;
		const ordered = planned.routeApproval
			? [decision.selected, ...decision.approvedFallbacks]
			: [input.executedRoute, decision.selected, ...decision.approvedFallbacks];
		const unique = new Map(ordered.map((candidate) => [routeCandidateKey(candidate), candidate]));
		const candidates = [...unique.values()].filter(
			(candidate) => planned.routeApproval !== null || candidate.agentId === req.agentId,
		);
		return candidates.slice(0, ROUTE_CANDIDATE_LIMIT).map(
			(candidate): DispatchFailoverCandidate => ({
				agentId: candidate.agentId,
				connection: candidate.connectionId,
				model: candidate.modelId,
				host: candidate.hostId,
			}),
		);
	}

	/** Build and record a joint shadow decision without feeding it into execution. */
	function observeShadowRoute(
		req: DispatchRequest,
		placedHost?: RunHostIdentity,
		settings: EffectiveSettings = getEffectiveSettings(),
		reads: RouteReads = routeReads(),
	): RouteObservationHandle {
		const { input } = jointRouteInput(req, placedHost, settings, "shadow", undefined, reads);
		let decision: RouteDecisionV1;
		try {
			const started = process.hrtime.bigint();
			decision = resolveJointRoute(input).decision;
			decision.decisionDurationMs = Number(process.hrtime.bigint() - started) / 1_000_000;
		} catch {
			decision = fixedRouteDecision(input.executedRoute);
		}
		return routeObserver.observe(routeObservationInput(req, decision));
	}

	/**
	 * A context naming the run alone. A run whose journal is not open has no sink under it, so a run-scoped record is
	 * counted unowned rather than written into whichever scope the async context names (#434).
	 */
	function sinklessRunContext(runId: string, sessionId: string | null | undefined): TelemetryContext {
		return { sessionId: sessionId ?? null, runId, agent: workerAgent(runId) };
	}

	/** A fleet step's route belongs to its fleet root; any other dispatch's to the async context that asked (#434). */
	function routeObservationInput(req: DispatchRequest, decision: RouteDecisionV1) {
		const ctx =
			fleetRootTelemetryContext(req.lineage?.rootRunId) ??
			fleetRootTelemetryContext(req.lineage?.parentRunId ?? undefined);
		return { task: req.task, decision, ...(ctx !== undefined ? { ctx } : {}) };
	}

	return {
		jointRouteInput,
		observeShadowRoute,
		planAgentSelection,
		previewAdmission,
		previewForecasts,
		routeCandidates,
		routeObservationInput,
		routeReads,
		sinklessRunContext,
	};
}
