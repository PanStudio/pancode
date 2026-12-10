// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { formatRouteTarget } from "../../core/routes.js";
import { type TelemetryContext, workerAgent } from "../../core/telemetry/context.js";
import { type CheckoutRootLookup, checkoutRootLookup } from "../../tools/task-worktree.js";
import { dispatchJobRecipe } from "../agents/dispatch-jobs.js";
import { isHoareResultContract } from "../agents/result-contract-types.js";
import { isUserVisibleAgent, normalizeAgentSpec } from "../agents/spec.js";
import { workspaceStoreTags } from "../store/index.js";
import {
	EXTERNAL_READ_APPROVAL_REQUIRED,
	externalReadShapeAdmissible,
	missingStoreTagRefusal,
	remoteStoreGrantRefusal,
	storeGrantScopeRefusal,
} from "./admission-scope.js";
import { classifyAgentTask } from "./agent-candidates.js";
import type { DispatchRuntime } from "./bundle-runtime.js";
import { budgetExemptRoute, PREVIEW_FORECAST_LIMIT } from "./bundle-support.js";
import { resolveDispatchRoute } from "./connection-resolution.js";
import type { DispatchContract, DispatchPlanTaskResolution, DispatchRequest } from "./contract.js";
import type { EffectiveSettings } from "./envelope-stage.js";
import { agentRoleFactsResolver, dispatchResultContract, requestRunRole } from "./execution-role.js";
import { requestedWriteNone } from "./obligation.js";
import type { RouteResolutionSummary } from "./route-decision.js";
import type { RouteHistorySnapshot } from "./route-observer.js";
import type { RouteCandidateForecast } from "./route-policy.js";
import { fleetRootTelemetryContext } from "./run-telemetry.js";

/**
 * What one request's admission reads once and every stage of it shares: the checkout lookup and the route history
 * snapshot its preview, measured ordering and forecasts read on, so they agree with each other.
 */
export interface RouteReads {
	checkoutRoot: CheckoutRootLookup;
	snapshot: RouteHistorySnapshot;
}

export function createRouteSelection(rt: DispatchRuntime) {
	const { options } = rt;
	const { agents, getEffectiveSettings, providers, routeObserver, scheduling } = rt.core;

	const routeReads = (checkoutRoot: CheckoutRootLookup = checkoutRootLookup()): RouteReads => ({
		checkoutRoot,
		snapshot: routeObserver.snapshot(),
	});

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
		return withPreviewAdmission(req, rt.preview.previewFixed(req, settings, reads), settings, reads);
	}

	function withPreviewAdmission(
		req: DispatchRequest,
		resolution: DispatchPlanTaskResolution,
		settings: EffectiveSettings,
		reads: RouteReads,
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
		const forecasts = previewForecasts(routed, resolution, settings, reads);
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
		reads: RouteReads = routeReads(),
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
		planAgentSelection,
		previewAdmission,
		previewForecasts,
		recordRouteResolution,
		routeReads,
		sinklessRunContext,
	};
}
