// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { formatRouteTarget } from "../../core/routes.js";
import { requirePricedRefusal } from "../../core/run-overrides.js";
import { type TelemetryContext, workerAgent } from "../../core/telemetry/context.js";
import { type CheckoutRootLookup, checkoutRootLookup } from "../../tools/task-worktree.js";
import { dispatchJobRecipe } from "../agents/dispatch-jobs.js";
import { isHoareResultContract } from "../agents/result-contract-types.js";
import { isUserVisibleAgent, normalizeAgentSpec } from "../agents/spec.js";
import type { ConnectionDescriptor, EndpointCapacity, RuntimeDescriptor } from "../providers/index.js";
import { workspaceStoreTags } from "../store/index.js";
import {
	EXTERNAL_READ_APPROVAL_REQUIRED,
	externalReadShapeAdmissible,
	missingStoreTagRefusal,
	remoteStoreGrantRefusal,
	storeGrantScopeRefusal,
} from "./admission-scope.js";
import { classifyAgentTask } from "./agent-candidates.js";
import { createLiveQuotaLookup } from "./bundle-quota.js";
import type { DispatchRuntime } from "./bundle-runtime.js";
import {
	admissionMaxOutputTokens,
	budgetExemptRoute,
	conservativeRouteAdmissionEstimateUsd,
	PREVIEW_FORECAST_LIMIT,
} from "./bundle-support.js";
import {
	isLiveSelectionEligibleRequest,
	type LiveRouteCandidate,
	type LiveRouteContext,
	resolveDispatchRoute,
	type TargetVerdict,
} from "./connection-resolution.js";
import type {
	DispatchContract,
	DispatchPlanTaskResolution,
	DispatchPreviewWave,
	DispatchRequest,
	WorkerRouteHints,
} from "./contract.js";
import type { EffectiveSettings } from "./envelope-stage.js";
import { agentRoleFactsResolver, dispatchResultContract, requestRunRole } from "./execution-role.js";
import { requestedWriteNone } from "./obligation.js";
import type { ReservationTopology } from "./reservation-store.js";
import type { LiveRetryOrder } from "./retry-route-plan.js";
import type { RouteResolutionSummary } from "./route-decision.js";
import type { RouteHistorySnapshot } from "./route-observer.js";
import { applyLiveRouteOrder, LIVE_OCCUPANCY_LOCK_TIMEOUT_MS } from "./route-order.js";
import type { RouteCandidateForecast } from "./route-policy.js";
import {
	type LiveCostFact,
	type LiveQuotaFact,
	type LiveTargetFacts,
	reorderTargetsByLiveFacts,
} from "./route-smart-order.js";
import { fleetRootTelemetryContext } from "./run-telemetry.js";

/** Lazy, immutable per-decision live routing reads shared across preview, admission, and forecasts. */
export interface LiveRouteReads {
	readonly nowMs: number;
	readonly occupancy: () => Readonly<Record<string, number>> | null;
	readonly endpointLookup: (connectionId: string) => EndpointCapacity | null;
	readonly quotaFor: (
		connection: ConnectionDescriptor,
		runtime: RuntimeDescriptor,
		wireModelId: string,
	) => LiveQuotaFact | null;
	readonly remainingCostUsd: () => number | undefined;
	readonly memo: Map<
		string,
		{
			endpoint: EndpointCapacity | null;
			quota: LiveQuotaFact | null;
		}
	>;
}

/** Tentative subwave placements and virtual spend visible inside one wave-aware preview factory. */
export interface LiveWaveView {
	readonly batchSize: number;
	readonly placedEndpoints: ReadonlyMap<string, number>;
	readonly virtualSpendUsd: number;
}

/**
 * What one request's admission reads once and every stage of it shares: the checkout lookup, the route history
 * snapshot, and lazy immutable live reads its preview, ordering and forecasts read on, so they agree with each other.
 */
export interface RouteReads {
	checkoutRoot: CheckoutRootLookup;
	snapshot: RouteHistorySnapshot;
	live: LiveRouteReads;
}

const MAX_WORKER_HINT_LINE_CHARS = 320;
const HINT_PRIORITY_ROLES = ["scout", "coder"] as const;

function compareHintRole(left: string, right: string): number {
	const leftRank = HINT_PRIORITY_ROLES.indexOf(left as (typeof HINT_PRIORITY_ROLES)[number]);
	const rightRank = HINT_PRIORITY_ROLES.indexOf(right as (typeof HINT_PRIORITY_ROLES)[number]);
	const l = leftRank >= 0 ? leftRank : HINT_PRIORITY_ROLES.length;
	const r = rightRank >= 0 ? rightRank : HINT_PRIORITY_ROLES.length;
	return l !== r ? l - r : left.localeCompare(right);
}

function formatHintRoleList(roles: ReadonlyArray<string>, maxNamed = 4): string {
	const sorted = [...roles].sort(compareHintRole);
	if (sorted.length <= maxNamed) return sorted.join(", ");
	const kept = sorted.slice(0, maxNamed);
	return `${kept.join(", ")} +${sorted.length - kept.length} more`;
}

function ensureSentencePeriod(text: string): string {
	return text.endsWith(".") ? text : `${text}.`;
}

function buildLiveCandidateFacts(input: {
	candidates: ReadonlyArray<LiveRouteCandidate>;
	req: DispatchRequest;
	settings: EffectiveSettings;
	hostId: string;
	occupancyFor: (endpointKey: string) => number | null;
	endpointLookup: (connectionId: string) => EndpointCapacity | null;
	quotaFor: (connection: ConnectionDescriptor, runtime: RuntimeDescriptor, wireModelId: string) => LiveQuotaFact | null;
	memo?: LiveRouteReads["memo"];
	remainingCostUsd: number | undefined;
	callCostLimit: number | undefined;
	requirePriced: boolean;
	checkApprovedEnvelope: boolean;
	intentCeilingRefusal: (req: DispatchRequest, estimateUsd: number) => string | null;
	connectionCooldownReason: (connectionId: string, runtimeId: string, wireModelId: string) => string | null;
}): LiveTargetFacts[] {
	const {
		candidates,
		req,
		settings,
		hostId,
		occupancyFor,
		endpointLookup,
		quotaFor,
		memo,
		remainingCostUsd,
		callCostLimit,
		requirePriced,
		checkApprovedEnvelope,
		intentCeilingRefusal,
		connectionCooldownReason,
	} = input;
	const needCost = remainingCostUsd !== undefined || callCostLimit !== undefined;
	const approvedFailover =
		checkApprovedEnvelope && req.failover === "approved" && (req.allowedCandidates?.length ?? 0) > 0;
	return candidates.map((candidate) => {
		const memoKey = `${candidate.connection.id}\0${candidate.runtime.id}\0${candidate.wireModelId}`;
		let cached = memo?.get(memoKey);
		if (cached === undefined) {
			cached = {
				endpoint: endpointLookup(candidate.connection.id),
				quota: quotaFor(candidate.connection, candidate.runtime, candidate.wireModelId),
			};
			memo?.set(memoKey, cached);
		}
		const endpoint = cached.endpoint;
		const occupied = endpoint !== null ? occupancyFor(endpoint.key) : null;
		const capacity =
			endpoint !== null && occupied !== null ? { key: endpoint.key, limit: endpoint.limit, occupied } : null;
		let cost: LiveCostFact | null = null;
		let intentRefused = false;
		if (needCost) {
			const maxOutputTokens = admissionMaxOutputTokens(settings, candidate.modelCapabilities);
			const estimateUsd = conservativeRouteAdmissionEstimateUsd(candidate.effectivePricing, maxOutputTokens, req);
			cost = {
				pricedBy: candidate.effectivePricing.pricedBy,
				estimateUsd,
				budgetExempt: budgetExemptRoute(candidate.effectivePricing),
			};
			if (callCostLimit !== undefined && intentCeilingRefusal(req, estimateUsd) !== null) {
				intentRefused = true;
			}
		}
		const cooling =
			connectionCooldownReason(candidate.connection.id, candidate.runtime.id, candidate.wireModelId) !== null;
		const outsideApproved =
			approvedFailover &&
			!(req.allowedCandidates ?? []).some(
				(allowed) =>
					allowed.agentId === req.agentId &&
					allowed.connection === candidate.connection.id &&
					allowed.model === candidate.wireModelId &&
					allowed.host === hostId,
			);
		const unpricedRefused =
			requirePriced &&
			requirePricedRefusal(candidate.effectivePricing.pricedBy, `${candidate.connection.id}/${candidate.wireModelId}`) !==
				undefined;
		const contextIncompatible = req.contextSeed !== undefined && candidate.runtime.kind !== "http";
		const denyToolsIncompatible = (req.denyTools?.length ?? 0) > 0 && candidate.runtime.kind === "subprocess";
		return {
			capacity,
			quota: cached.quota,
			cost,
			ineligible:
				cooling || outsideApproved || unpricedRefused || intentRefused || contextIncompatible || denyToolsIncompatible,
			modelLabel: candidate.wireModelId,
		};
	});
}

function collectWorkerRouteHints(
	rt: DispatchRuntime,
	reads: RouteReads,
	settings: EffectiveSettings,
): WorkerRouteHints | null {
	const { agents, providers } = rt.core;
	const dispatchable = agents.listSpecs().filter((spec) => isUserVisibleAgent(spec) || spec.audience === "shadow");
	if (dispatchable.length === 0) return null;
	const byHint = new Map<string, string[]>();
	const affectedRoles: string[] = [];
	// Most agents share a few route targets; each is judged once.
	const verdicts = new Map<string, TargetVerdict>();

	for (const spec of dispatchable) {
		try {
			const { resolution, evaluated } = resolveDispatchRoute(
				{ agentId: spec.id },
				spec.latencyClass,
				settings,
				providers,
				{ verdicts },
			);
			if (resolution.status !== "routed" || resolution.targets.length !== 1) continue;
			const first = resolution.targets[0];
			if (first === undefined) continue;
			const evalResult = evaluated.get(formatRouteTarget(first));
			if (evalResult === undefined) continue;
			const endpoint = reads.live.endpointLookup(evalResult.connection.id);
			const occupancy = reads.live.occupancy();
			// Unknown occupancy cannot establish saturation, while a known single slot is still reported.
			const capacity =
				endpoint !== null
					? {
							key: endpoint.key,
							limit: endpoint.limit,
							occupied: occupancy !== null ? (occupancy[endpoint.key] ?? 0) : Number.NaN,
						}
					: null;
			const quota = reads.live.quotaFor(evalResult.connection, evalResult.runtime, evalResult.wireModelId);
			const result = reorderTargetsByLiveFacts({
				targets: resolution.targets,
				facts: [{ capacity, quota, modelLabel: evalResult.wireModelId }],
				batchSize: 1,
			});
			if (result.singleModelHint === null) continue;
			affectedRoles.push(spec.id);
			const group = byHint.get(result.singleModelHint) ?? [];
			group.push(spec.id);
			byHint.set(result.singleModelHint, group);
		} catch {
			// Guard read failures per role so one unresolvable recipe never breaks hints for others.
		}
	}

	if (affectedRoles.length === 0) return null;
	const groups = [...byHint.entries()]
		.map(([hint, roles]) => ({ hint, roles: [...roles].sort(compareHintRole) }))
		.sort((left, right) => compareHintRole(left.roles[0] ?? "", right.roles[0] ?? ""));

	let line: string;
	if (groups.length === 1 && groups[0] !== undefined) {
		line = `[PanCode] Worker routes (${formatHintRoleList(groups[0].roles)}): ${ensureSentencePeriod(groups[0].hint)}`;
	} else {
		const parts = groups.map((group) => `${formatHintRoleList(group.roles, 3)}: ${group.hint}`);
		line = `[PanCode] Worker routes: ${ensureSentencePeriod(parts.join("; "))}`;
	}
	if (line.length > MAX_WORKER_HINT_LINE_CHARS) {
		line = `${line.slice(0, MAX_WORKER_HINT_LINE_CHARS - 3)}...`;
	}
	return { line, roles: affectedRoles.sort(compareHintRole) };
}

function createPreviewWaveFactory(input: {
	rt: DispatchRuntime;
	topology: ReservationTopology;
	batchSize: number;
	settings: EffectiveSettings;
	baseReads: RouteReads;
	withPreviewAdmission: (
		req: DispatchRequest,
		resolution: DispatchPlanTaskResolution,
		settings: EffectiveSettings,
		reads: RouteReads,
		waveView?: LiveWaveView,
	) => DispatchPlanTaskResolution;
}): DispatchPreviewWave {
	const { rt, topology, batchSize, settings, baseReads, withPreviewAdmission } = input;
	const waveCapacity = rt.capacity.waveSplitCapacity(settings);
	const width = Math.max(1, batchSize);
	let subwaveGlobal = 0;
	let subwaveHosts = new Map<string, number>();
	let subwaveEndpoints = new Map<string, number>();
	let virtualSpendUsd = 0;
	const resolutionExempt = new WeakMap<DispatchPlanTaskResolution, boolean>();

	return {
		preview(req) {
			const counts = { global: subwaveGlobal, hosts: subwaveHosts, endpoints: subwaveEndpoints };
			let predictedHostId: string | null = null;
			try {
				predictedHostId = rt.core.previewHost(req).host.id;
			} catch {
				predictedHostId = null;
			}
			const rollsBeforeChoice =
				predictedHostId !== null &&
				rt.capacity.wouldStartNextWave(counts, { hostId: predictedHostId }, waveCapacity, topology);
			let effectiveView: LiveWaveView = rollsBeforeChoice
				? { batchSize: width, placedEndpoints: new Map(), virtualSpendUsd }
				: { batchSize: width, placedEndpoints: subwaveEndpoints, virtualSpendUsd };

			let fixed = rt.preview.previewFixedStages(req, settings, baseReads, effectiveView);
			if (!rollsBeforeChoice) {
				const endpointKey = fixed.resolution.endpoint?.key;
				const rollsOnEndpoint = rt.capacity.wouldStartNextWave(
					counts,
					{
						hostId: fixed.resolution.host.id,
						...(endpointKey !== undefined ? { endpointKey } : {}),
					},
					waveCapacity,
					topology,
				);
				if (rollsOnEndpoint) {
					effectiveView = { batchSize: width, placedEndpoints: new Map(), virtualSpendUsd };
					fixed = rt.preview.previewFixedStages(req, settings, baseReads, effectiveView);
				}
			}
			const result = withPreviewAdmission(req, fixed.resolution, settings, baseReads, effectiveView);
			resolutionExempt.set(result, fixed.pricing === null || budgetExemptRoute(fixed.pricing));
			return result;
		},
		placed(resolution) {
			const counts = { global: subwaveGlobal, hosts: subwaveHosts, endpoints: subwaveEndpoints };
			const endpointKey = resolution.endpoint?.key;
			if (
				rt.capacity.wouldStartNextWave(
					counts,
					{
						hostId: resolution.host.id,
						...(endpointKey !== undefined ? { endpointKey } : {}),
					},
					waveCapacity,
					topology,
				)
			) {
				subwaveGlobal = 0;
				subwaveHosts = new Map();
				subwaveEndpoints = new Map();
			}
			subwaveGlobal += 1;
			subwaveHosts.set(resolution.host.id, (subwaveHosts.get(resolution.host.id) ?? 0) + 1);
			if (endpointKey !== undefined) {
				subwaveEndpoints.set(endpointKey, (subwaveEndpoints.get(endpointKey) ?? 0) + 1);
			}
			if (
				resolutionExempt.get(resolution) !== true &&
				resolution.costUpperBoundKnown === true &&
				Number.isFinite(resolution.costUpperBoundUsd) &&
				resolution.costUpperBoundUsd > 0
			) {
				virtualSpendUsd += resolution.costUpperBoundUsd;
			}
		},
	};
}

export function createRouteSelection(rt: DispatchRuntime) {
	const { options } = rt;
	const { agents, getEffectiveSettings, now, providers, routeObserver, scheduling } = rt.core;

	const routeReads = (
		checkoutRoot: CheckoutRootLookup = checkoutRootLookup(),
		settings: EffectiveSettings = getEffectiveSettings(),
	): RouteReads => {
		const nowMs = now();
		let cachedOccupancy: Readonly<Record<string, number>> | null | undefined;
		let cachedEndpointLookup: ((connectionId: string) => EndpointCapacity | null) | undefined;
		let cachedQuotaLookup: ReturnType<typeof createLiveQuotaLookup> | undefined;
		let cachedRemainingCost: number | undefined;
		let remainingCostRead = false;
		return {
			checkoutRoot,
			snapshot: routeObserver.snapshot(),
			live: {
				nowMs,
				occupancy: () => {
					if (cachedOccupancy === undefined) {
						cachedOccupancy = rt.capacity.advisoryEndpointOccupancy({
							nowMs,
							timeoutMs: LIVE_OCCUPANCY_LOCK_TIMEOUT_MS,
						});
					}
					return cachedOccupancy;
				},
				endpointLookup: (connectionId) => {
					cachedEndpointLookup ??= rt.capacity.endpointCapacityLookup(settings);
					return cachedEndpointLookup(connectionId);
				},
				quotaFor: (connection, runtime, wireModelId) => {
					cachedQuotaLookup ??= createLiveQuotaLookup({
						providers,
						nowMs,
						...(options?.quotaProviders !== undefined ? { quotaProviders: options.quotaProviders } : {}),
					});
					return cachedQuotaLookup(connection, runtime, wireModelId);
				},
				remainingCostUsd: () => {
					if (!remainingCostRead) {
						remainingCostRead = true;
						cachedRemainingCost = rt.budget.remainingRouteCostUsd();
					}
					return cachedRemainingCost;
				},
				memo: new Map(),
			},
		};
	};

	/** Request-specific live route ordering context backed by one immutable `RouteReads` snapshot and optional wave view. */
	function liveContextFor(
		req: DispatchRequest,
		settings: EffectiveSettings,
		hostId: string,
		reads: RouteReads,
		waveView?: LiveWaveView,
	): LiveRouteContext {
		return {
			order({ spec, resolution, candidates }) {
				if (!isLiveSelectionEligibleRequest(spec, resolution, req) || candidates.length < 2) return resolution;
				const baseOccupancy = reads.live.occupancy();
				const baseRemaining = reads.live.remainingCostUsd();
				const remainingCostUsd =
					baseRemaining === undefined ? undefined : Math.max(0, baseRemaining - (waveView?.virtualSpendUsd ?? 0));
				const callCostLimit =
					req.routingIntent?.maxCostUsd !== undefined && req.routingIntent.maxCostUsd !== null
						? req.routingIntent.maxCostUsd
						: undefined;
				const requirePriced = requirePricedRefusal("none", "check") !== undefined;
				const facts = buildLiveCandidateFacts({
					candidates,
					req,
					settings,
					hostId,
					occupancyFor: (key) =>
						baseOccupancy === null ? null : (baseOccupancy[key] ?? 0) + (waveView?.placedEndpoints.get(key) ?? 0),
					endpointLookup: reads.live.endpointLookup,
					quotaFor: reads.live.quotaFor,
					memo: reads.live.memo,
					remainingCostUsd,
					callCostLimit,
					requirePriced,
					checkApprovedEnvelope: true,
					intentCeilingRefusal: rt.budget.intentCeilingRefusal,
					connectionCooldownReason: rt.core.connectionCooldownReason,
				});
				const ordered = reorderTargetsByLiveFacts({
					targets: resolution.targets,
					facts,
					...(remainingCostUsd !== undefined ? { remainingCostUsd } : {}),
					...(callCostLimit !== undefined ? { costLimitUsd: callCostLimit } : {}),
					batchSize: waveView?.batchSize ?? 1,
					requirePriced,
				});
				return applyLiveRouteOrder(resolution, ordered);
			},
		};
	}

	/** Fresh live ordering for authorized free retry chain walks, subtracting only a proven active assignment lease. */
	const liveRetryOrderFor: LiveRetryOrder = ({ run, req, hostId, settings, candidates }) => {
		if (candidates.length < 2) {
			return { targets: candidates.map((c) => c.target), changed: false, reasons: [] };
		}
		const nowMs = now();
		const endpointLookup = rt.capacity.endpointCapacityLookup(settings);
		const runId = run.runId;
		const ownEndpointKey = runId !== undefined ? (endpointLookup(run.connectionId)?.key ?? null) : null;
		const assignmentId =
			runId === undefined
				? undefined
				: run.lineage?.rootRunId !== undefined
					? rt.control.controlRootOf(runId, run.lineage.rootRunId)
					: runId;
		const advisory = rt.capacity.advisoryEndpointUsageForAssignment({
			nowMs,
			timeoutMs: LIVE_OCCUPANCY_LOCK_TIMEOUT_MS,
			...(assignmentId !== undefined ? { assignmentId } : {}),
		});
		const quotaLookup = createLiveQuotaLookup({
			providers,
			nowMs,
			...(options?.quotaProviders !== undefined ? { quotaProviders: options.quotaProviders } : {}),
		});
		const remainingCostUsd = rt.budget.remainingRouteCostUsd();
		const callCostLimit =
			req.routingIntent?.maxCostUsd !== undefined && req.routingIntent.maxCostUsd !== null
				? req.routingIntent.maxCostUsd
				: undefined;
		const requirePriced = requirePricedRefusal("none", "check") !== undefined;
		const facts = buildLiveCandidateFacts({
			candidates,
			req,
			settings,
			hostId,
			occupancyFor: (key) => {
				if (advisory === null) return null;
				// If reusing the assignment's own endpoint without a proven matching active lease, treat occupancy as unknown.
				if (ownEndpointKey !== null && key === ownEndpointKey && advisory.ownedEndpointKey !== ownEndpointKey) {
					return null;
				}
				return advisory.usage[key] ?? 0;
			},
			endpointLookup,
			quotaFor: quotaLookup,
			remainingCostUsd,
			callCostLimit,
			requirePriced,
			checkApprovedEnvelope: false,
			intentCeilingRefusal: rt.budget.intentCeilingRefusal,
			connectionCooldownReason: rt.core.connectionCooldownReason,
		});
		return reorderTargetsByLiveFacts({
			targets: candidates.map((c) => c.target),
			facts,
			...(remainingCostUsd !== undefined ? { remainingCostUsd } : {}),
			...(callCostLimit !== undefined ? { costLimitUsd: callCostLimit } : {}),
			batchSize: 1,
			requirePriced,
		});
	};

	function beginPreviewWave(topology: ReservationTopology, batchSize: number): DispatchPreviewWave {
		const settings = getEffectiveSettings();
		return createPreviewWaveFactory({
			rt,
			topology,
			batchSize,
			settings,
			baseReads: routeReads(checkoutRootLookup(), settings),
			withPreviewAdmission,
		});
	}

	function workerRouteHints(): WorkerRouteHints | null {
		const settings = getEffectiveSettings();
		return collectWorkerRouteHints(rt, routeReads(checkoutRootLookup(), settings), settings);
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
		const reads = routeReads(checkoutRootLookup(), settings);
		return withPreviewAdmission(req, rt.preview.previewFixed(req, settings, reads), settings, reads);
	}

	function withPreviewAdmission(
		req: DispatchRequest,
		resolution: DispatchPlanTaskResolution,
		settings: EffectiveSettings,
		reads: RouteReads,
		waveView?: LiveWaveView,
	): DispatchPlanTaskResolution {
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
				reads,
			);
			if (pinned.pricing !== null && !budgetExemptRoute(pinned.pricing)) {
				if (scheduling.admitPaidRequest === undefined || options?.budgetWaitForRaise !== true) throw ceiling;
				checkedAtRun.push("session cost ceiling reached: the run waits for a raise");
			}
		}
		const forecasts = previewForecasts(routed, resolution, settings, reads, waveView);
		return {
			...resolution,
			...(checkedAtRun.length === 0 ? {} : { checkedAtRun }),
			...(forecasts === null ? {} : { forecasts }),
		};
	}

	/**
	 * The plan card's per-candidate forecasts (R4): every target in the agent's resolved route chain, fed by the same
	 * route-history snapshot measured ordering reads.
	 */
	function previewForecasts(
		req: DispatchRequest,
		resolution: DispatchPlanTaskResolution,
		settings: EffectiveSettings,
		reads: RouteReads = routeReads(checkoutRootLookup(), settings),
		waveView?: LiveWaveView,
	): NonNullable<DispatchPlanTaskResolution["forecasts"]> | null {
		if (resolution.runtimeId === "acp") return null;
		const recipe = agents.get(req.agentId);
		if (!recipe) return null;
		const hostId = resolution.host.id;
		const { resolution: routeResolution, evaluated } = resolveDispatchRoute(
			req,
			recipe.latencyClass,
			settings,
			providers,
			{
				measured: { hostId, samplesFor: reads.snapshot.samplesFor },
				live: liveContextFor(req, settings, hostId, reads, waveView),
			},
		);
		if (routeResolution.status !== "routed" || routeResolution.targets.length === 0) return null;
		const candidates: RouteCandidateForecast[] = [];
		for (const target of routeResolution.targets) {
			const evalResult = evaluated.get(formatRouteTarget(target));
			if (evalResult === undefined) continue;
			const executed =
				evalResult.connection.id === resolution.connectionId && evalResult.wireModelId === resolution.wireModelId;
			candidates.push({
				route: `${req.agentId} ${evalResult.connection.id}/${evalResult.wireModelId}@${hostId}`,
				executed,
				forecast: reads.snapshot.forecastFor({
					role: req.agentId,
					connection: evalResult.connection.id,
					model: evalResult.wireModelId,
					thinkingLevel: evalResult.thinkingLevel,
					host: hostId,
				}),
			});
		}
		if (candidates.length === 0) return null;
		candidates.sort((left, right) => Number(right.executed) - Number(left.executed));
		return {
			candidates: candidates.slice(0, PREVIEW_FORECAST_LIMIT),
			omitted: Math.max(0, candidates.length - PREVIEW_FORECAST_LIMIT),
		};
	}

	/** Deterministic Scout successor selection: match contract & authority, then route through `resolveRoute`. */
	const planAgentSelection: DispatchContract["planAgentSelection"] = (input) => {
		if (input.authorization === "harness-read-only" && input.requestedAuthority !== "read-only") {
			throw new Error("dispatch: harness Scout continuation permits read-only authority only");
		}
		const settings = getEffectiveSettings();
		const reads = routeReads();
		const specs = agents
			.listSpecs()
			.filter(
				(spec) =>
					isUserVisibleAgent(spec) &&
					spec.resultContract.kind === input.expectedResultContract &&
					spec.capabilityClass === input.requestedAuthority,
			);
		const classifiedId = dispatchJobRecipe(classifyAgentTask(input.request.task).job);
		const spec =
			specs.find((candidate) => candidate.id === classifiedId) ??
			specs.find((candidate) => candidate.id === input.request.agentId) ??
			specs[0];
		if (spec === undefined) {
			throw new Error("dispatch: Scout successor has no hard-admissible route");
		}
		const executionRole = requestRunRole(
			{ ...input.request, agentId: spec.id },
			agentRoleFactsResolver((id) => agents.getSpec(id)),
		);
		const selectedRequest: DispatchRequest = {
			...input.request,
			agentId: spec.id,
			executionRole,
			agentSelection: {
				version: 1,
				mode: "auto",
				baselineAgentId: input.request.agentId,
				approvedAuthorities: [input.requestedAuthority],
				authorityBasis: input.authorization,
			},
		};
		const resolution = withPreviewAdmission(
			selectedRequest,
			rt.preview.previewFixed(selectedRequest, settings, reads),
			settings,
			reads,
		);
		return { resolution, agentSpec: spec };
	};

	/** Journal the admitted route resolution summary as `route.decided` on the owning fleet or session scope. */
	function recordRouteResolution(req: DispatchRequest, summary: RouteResolutionSummary): void {
		const ctx =
			fleetRootTelemetryContext(req.lineage?.rootRunId) ??
			fleetRootTelemetryContext(req.lineage?.parentRunId ?? undefined);
		routeObserver.record(summary, ctx);
	}

	/**
	 * A context naming the run alone. A run whose journal is not open has no sink under it, so a run-scoped record is
	 * counted unowned rather than written into whichever scope the async context names (#434).
	 */
	function sinklessRunContext(runId: string, sessionId: string | null | undefined): TelemetryContext {
		return { sessionId: sessionId ?? null, runId, agent: workerAgent(runId) };
	}

	return {
		beginPreviewWave,
		liveContextFor,
		liveRetryOrderFor,
		planAgentSelection,
		previewAdmission,
		previewForecasts,
		recordRouteResolution,
		routeReads,
		sinklessRunContext,
		workerRouteHints,
	};
}
