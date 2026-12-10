// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Retry and failover route planning: walking an agent's resolved `targets` chain on failure or cooldown, excluding
 * failed route parts (`connection`, `model`), and planning unmet-obligation and context-overflow retries over that
 * chain. One target means no failover.
 */

import { formatRouteTarget } from "../../core/routes.js";
import type { AgentsContract } from "../agents/contract.js";
import type { ProvidersContract, ThinkingLevel } from "../providers/index.js";
import type { ActiveRun } from "./bundle-types.js";
import type { ConnectionBreaker } from "./connection-breaker.js";
import {
	capabilityInfoForModel,
	type MeasuredRouteContext,
	resolveDispatchConnection,
	resolveDispatchRoute,
} from "./connection-resolution.js";
import type { DispatchRequest } from "./contract.js";
import type { EffectiveSettings } from "./envelope-stage.js";
import { failureClassWords, type RetryDecision, type RoutePart } from "./failure-classification.js";
import type { Obligation } from "./obligation.js";
import { type RouteResolutionSummary, routeResolutionSummary } from "./route-decision.js";
import type { DispatchFailoverCandidate, DispatchFailoverMode } from "./validation.js";

/** One scheduled retry target carrying optional chain metadata from `nextChainTarget`. */
export interface PlannedRetryRoute extends DispatchFailoverCandidate {
	thinkingLevel?: ThinkingLevel;
	routeFrom?: string;
	routeResolution?: RouteResolutionSummary;
}

/** What retry and failover route planning reads from the dispatch bundle; createDispatchBundle passes its own. */
interface RetryRouteScope {
	agents: AgentsContract;
	providers: ProvidersContract;
	connectionBreaker: ConnectionBreaker;
	getEffectiveSettings: () => EffectiveSettings;
	failoverModeFor: (req: DispatchRequest) => DispatchFailoverMode;
	cooldownKey: (connectionId: string, runtimeId: string, wireModelId: string) => string;
	connectionCooldownReason: (connectionId: string, runtimeId: string, wireModelId: string) => string | null;
	samplesFor?: MeasuredRouteContext["samplesFor"] | undefined;
	approvedRetryCandidates: (run: ActiveRun, decision: RetryDecision) => DispatchFailoverCandidate[];
	memberRetryAttempt: (run: ActiveRun) => number;
	CONTEXT_OVERFLOW_RETRY: string;
}

export interface ChainTargetChoice {
	agentId: string;
	connection: string;
	model: string;
	thinkingLevel?: ThinkingLevel;
	host: string;
	contextWindow: number;
	routeFrom: string;
	routeResolution: RouteResolutionSummary;
}

/** The connection identity a request resolves to, without composing a worker. */
function resolveConnectionIdentity(
	{ agents, providers, samplesFor }: Pick<RetryRouteScope, "agents" | "providers" | "samplesFor">,
	req: DispatchRequest,
	settings: EffectiveSettings,
	hostId = req.host ?? "local",
): { connectionId: string; runtimeId: string; wireModelId: string } {
	const recipe = agents.get(req.agentId);
	if (!recipe) throw new Error(`dispatch: unknown agent recipe: ${req.agentId}`);
	const connection = resolveDispatchConnection(
		req,
		recipe,
		settings,
		providers,
		samplesFor !== undefined ? { measured: { hostId, samplesFor } } : {},
	);
	return {
		connectionId: connection.connection.id,
		runtimeId: connection.runtime.id,
		wireModelId: connection.wireModelId,
	};
}

/**
 * Walk `resolution.targets` (the ordered target chain for `req`'s agent) and return the next usable target that does
 * not share any excluded part (`connection`, `model`), is not cooling down, and satisfies optional context-window or
 * envelope filters. Returns null when the chain has only one target or no remaining target qualifies.
 */
export function nextChainTarget(
	{
		agents,
		getEffectiveSettings,
		providers,
		connectionCooldownReason,
		samplesFor,
	}: Pick<RetryRouteScope, "agents" | "getEffectiveSettings" | "providers" | "connectionCooldownReason" | "samplesFor">,
	run: Pick<ActiveRun, "agentId" | "connectionId" | "wireModelId" | "host">,
	req: DispatchRequest,
	options: {
		excludedParts?: ReadonlyArray<RoutePart>;
		minContextWindow?: number;
		allowed?: (candidate: DispatchFailoverCandidate) => boolean;
	} = {},
): ChainTargetChoice | null {
	const recipe = agents.get(req.agentId);
	if (!recipe) return null;
	const settings = getEffectiveSettings();
	const host = run.host?.id ?? "local";
	// Walk the declared chain (`req.route` or `settings.routes`) rather than a prior attempt's single-target pin.
	const ignoreSinglePin =
		req.route !== undefined || req.routeFree === true || req.routeMove !== undefined || req.lineage !== undefined;
	const { resolution, evaluated } = resolveDispatchRoute(req, recipe.latencyClass, settings, providers, {
		ignoreSinglePin,
		...(samplesFor !== undefined ? { measured: { hostId: host, samplesFor } } : {}),
	});
	// One target means no failover.
	if (resolution.status !== "routed" || resolution.targets.length <= 1) return null;
	const head = resolution.steps.find((step) => step.skipped === null);
	const routeFrom = head !== undefined ? `${head.scope}:${head.key}` : (req.routeFrom ?? `call:${req.agentId}`);
	const excluded = new Set(options.excludedParts ?? []);
	// Start strictly after the current target when it appears in the chain, so retries walk forward and never loop back.
	const currentIndex = resolution.targets.findIndex((target) => {
		const evalResult = evaluated.get(formatRouteTarget(target));
		return (
			evalResult !== undefined &&
			evalResult.connection.id === run.connectionId &&
			evalResult.wireModelId === run.wireModelId
		);
	});
	const startIndex = currentIndex >= 0 ? currentIndex + 1 : 0;
	for (let position = startIndex; position < resolution.targets.length; position += 1) {
		const target = resolution.targets[position];
		if (target === undefined) continue;
		const evalResult = evaluated.get(formatRouteTarget(target));
		if (evalResult === undefined) continue;
		const connectionId = evalResult.connection.id;
		const wireModelId = evalResult.wireModelId;
		if (connectionId === run.connectionId && wireModelId === run.wireModelId) continue;
		if (excluded.has("connection") && connectionId === run.connectionId) continue;
		if (excluded.has("model") && wireModelId === run.wireModelId) continue;
		const candidate: DispatchFailoverCandidate = {
			agentId: req.agentId,
			connection: connectionId,
			model: wireModelId,
			host,
		};
		if (options.allowed !== undefined && !options.allowed(candidate)) continue;
		const contextWindow = evalResult.modelCapabilities?.contextWindow ?? 0;
		if (options.minContextWindow !== undefined && contextWindow <= options.minContextWindow) continue;
		if (connectionCooldownReason(connectionId, evalResult.runtime.id, wireModelId) !== null) continue;
		return {
			agentId: req.agentId,
			connection: connectionId,
			model: wireModelId,
			thinkingLevel: evalResult.thinkingLevel,
			host,
			contextWindow,
			routeFrom,
			routeResolution: routeResolutionSummary({
				role: req.agentId,
				resolution,
				connection: connectionId,
				model: wireModelId,
				thinkingLevel: evalResult.thinkingLevel,
				host,
				position,
			}),
		};
	}
	return null;
}

export function routeAroundCoolingConnection(
	{
		agents,
		cooldownKey,
		failoverModeFor,
		providers,
		connectionBreaker,
		connectionCooldownReason,
		samplesFor,
	}: Pick<
		RetryRouteScope,
		| "agents"
		| "cooldownKey"
		| "failoverModeFor"
		| "providers"
		| "connectionBreaker"
		| "connectionCooldownReason"
		| "samplesFor"
	>,
	req: DispatchRequest,
	settings: EffectiveSettings,
	hostId = req.host ?? "local",
): DispatchRequest | null {
	if (req.lineage !== undefined || req.delegationAgentId !== undefined) return null;
	const mode = failoverModeFor(req);
	if (mode === "none") return null;
	const recipe = agents.get(req.agentId);
	if (!recipe) return null;
	const resolved = resolveConnectionIdentity({ agents, providers, samplesFor }, req, settings, hostId);
	const cooling = connectionBreaker.blocked(
		cooldownKey(resolved.connectionId, resolved.runtimeId, resolved.wireModelId),
	);
	if (cooling === null) return null;
	const reason =
		cooling.kind === "open"
			? `${resolved.connectionId} is cooling down for ${Math.ceil(cooling.remainingMs / 1000)}s after ${failureClassWords(cooling.reason)}`
			: `one probe run is testing ${resolved.connectionId} after ${failureClassWords(cooling.reason)}`;

	if (mode === "approved") {
		const candidates = (req.allowedCandidates ?? []).filter((candidate) => candidate.agentId === req.agentId);
		if (candidates.length < 2) return null;
		const next = candidates.find((candidate) => {
			try {
				const identity = resolveConnectionIdentity(
					{ agents, providers },
					{ ...req, connection: candidate.connection, model: candidate.model },
					settings,
					candidate.host,
				);
				return connectionCooldownReason(identity.connectionId, identity.runtimeId, identity.wireModelId) === null;
			} catch {
				return false;
			}
		});
		if (next === undefined) return null;
		const rerouted: DispatchRequest = {
			...req,
			agentId: req.agentId,
			connection: next.connection,
			model: next.model,
			failover: mode,
			host: next.host,
			routeMove: { fromConnectionId: resolved.connectionId, fromModelId: resolved.wireModelId, reason },
		};
		if (rerouted.plannedHost !== undefined && rerouted.plannedHost.id !== next.host) delete rerouted.plannedHost;
		return rerouted;
	}

	const next = nextChainTarget(
		{ agents, getEffectiveSettings: () => settings, providers, connectionCooldownReason, samplesFor },
		{
			agentId: req.agentId,
			connectionId: resolved.connectionId,
			wireModelId: resolved.wireModelId,
			host: { id: hostId, kind: hostId === "local" ? "local" : "ssh" },
		},
		req,
		{ excludedParts: ["connection"] },
	);
	if (next === null) return null;
	return {
		...req,
		agentId: req.agentId,
		connection: next.connection,
		model: next.model,
		...(next.thinkingLevel !== undefined ? { thinkingLevel: next.thinkingLevel } : {}),
		routeFrom: next.routeFrom,
		routeResolution: next.routeResolution,
		failover: mode,
		routeMove: { fromConnectionId: resolved.connectionId, fromModelId: resolved.wireModelId, reason },
	};
}

/**
 * Ruling 5 retries an unmet obligation once, and only on another model from the agent's target chain (or approved
 * envelope): one target means no failover.
 */
export function planObligationRetry(
	{
		agents,
		approvedRetryCandidates,
		failoverModeFor,
		getEffectiveSettings,
		providers,
		connectionCooldownReason,
		samplesFor,
	}: Pick<
		RetryRouteScope,
		| "agents"
		| "approvedRetryCandidates"
		| "failoverModeFor"
		| "getEffectiveSettings"
		| "providers"
		| "connectionCooldownReason"
		| "samplesFor"
	>,
	run: ActiveRun,
	obligation: Obligation,
	decision: RetryDecision,
): { routes: PlannedRetryRoute[]; otherModelFallThrough: boolean } | { settlementDetail: string } {
	const unmet = (because: string) => ({
		settlementDetail: `obligation ${obligation} unmet, not retried because ${because}`,
	});
	const failedRoute = `${run.connectionId}/${run.wireModelId}`;
	const mode = failoverModeFor(run.req);
	if (mode === "none" && run.req.routeFree !== true) {
		return unmet(`the route is explicitly pinned to ${failedRoute}`);
	}
	const host = run.host?.id ?? "local";
	if (mode === "approved") {
		let candidates: DispatchFailoverCandidate[] = [];
		try {
			candidates = approvedRetryCandidates(run, decision);
		} catch {
			// An envelope with no next candidate has no other model either.
		}
		const routes = candidates.filter((candidate) => candidate.model !== run.wireModelId);
		return routes.length > 0
			? { routes, otherModelFallThrough: true }
			: unmet(`the approved failover envelope has no model other than ${run.wireModelId}, which left it unmet`);
	}
	const next = nextChainTarget(
		{ agents, getEffectiveSettings, providers, connectionCooldownReason, samplesFor },
		run,
		run.req,
		{
			excludedParts: ["model"],
		},
	);
	return next !== null
		? {
				routes: [
					{
						agentId: next.agentId,
						connection: next.connection,
						model: next.model,
						host,
						...(next.thinkingLevel !== undefined ? { thinkingLevel: next.thinkingLevel } : {}),
						routeFrom: next.routeFrom,
						routeResolution: next.routeResolution,
					},
				],
				otherModelFallThrough: true,
			}
		: unmet(`there is no other eligible model in the route chain (${failedRoute} left it unmet)`);
}

/**
 * A context overflow is a verdict on the prompt against one window, so it
 * earns one retry, and only onto a target in the chain (or approved envelope)
 * whose window is strictly larger.
 */
export function planOverflowRetry(
	{
		CONTEXT_OVERFLOW_RETRY,
		agents,
		failoverModeFor,
		getEffectiveSettings,
		memberRetryAttempt,
		providers,
		connectionCooldownReason,
		samplesFor,
	}: Pick<
		RetryRouteScope,
		| "CONTEXT_OVERFLOW_RETRY"
		| "agents"
		| "failoverModeFor"
		| "getEffectiveSettings"
		| "memberRetryAttempt"
		| "providers"
		| "connectionCooldownReason"
		| "samplesFor"
	>,
	run: ActiveRun,
	currentRetryReason: string | null,
	maxRetries: number,
): { route: PlannedRetryRoute; reason: string } | { settlementDetail: string } {
	const mode = failoverModeFor(run.req);
	if (mode === "none") {
		return { settlementDetail: "context overflow not retried because failover is none, which pins the route" };
	}
	if (currentRetryReason?.startsWith(`${CONTEXT_OVERFLOW_RETRY}:`) === true) {
		return { settlementDetail: "context overflow not retried again because this attempt was already an overflow retry" };
	}
	if (maxRetries <= 0 || memberRetryAttempt(run) >= maxRetries) {
		return { settlementDetail: "context overflow not retried because the retry budget is spent" };
	}
	const failedWindow = capabilityInfoForModel(providers, run.connectionId, run.wireModelId)?.contextWindow ?? 0;
	const failedRoute = `${run.connectionId}/${run.wireModelId}`;
	if (failedWindow <= 0) {
		return {
			settlementDetail: `context overflow not retried because the context window of ${failedRoute} is unknown`,
		};
	}
	const host = run.host?.id ?? "local";
	if (mode === "approved") {
		const envelope = run.req.allowedCandidates ?? [];
		for (const candidate of envelope) {
			if (candidate.agentId !== run.agentId) continue;
			if (candidate.connection === run.connectionId && candidate.model === run.wireModelId) continue;
			const caps = capabilityInfoForModel(providers, candidate.connection, candidate.model);
			const window = caps?.contextWindow ?? 0;
			if (window <= failedWindow) continue;
			const runtimeId = providers.getConnection(candidate.connection)?.runtime ?? "";
			if (connectionCooldownReason(candidate.connection, runtimeId, candidate.model) !== null) continue;
			return {
				route: { agentId: candidate.agentId, connection: candidate.connection, model: candidate.model, host },
				reason: `${CONTEXT_OVERFLOW_RETRY}: ${failedWindow} -> ${window} on ${candidate.connection}/${candidate.model}`,
			};
		}
		return {
			settlementDetail: `context overflow not retried because no eligible route has a context window larger than ${failedWindow} on ${failedRoute}`,
		};
	}
	const next = nextChainTarget(
		{ agents, getEffectiveSettings, providers, connectionCooldownReason, samplesFor },
		run,
		run.req,
		{
			minContextWindow: failedWindow,
		},
	);
	if (next === null) {
		return {
			settlementDetail: `context overflow not retried because no eligible route has a context window larger than ${failedWindow} on ${failedRoute}`,
		};
	}
	return {
		route: {
			agentId: next.agentId,
			connection: next.connection,
			model: next.model,
			host,
			...(next.thinkingLevel !== undefined ? { thinkingLevel: next.thinkingLevel } : {}),
			routeFrom: next.routeFrom,
			routeResolution: next.routeResolution,
		},
		reason: `${CONTEXT_OVERFLOW_RETRY}: ${failedWindow} -> ${next.contextWindow} on ${next.connection}/${next.model}`,
	};
}
