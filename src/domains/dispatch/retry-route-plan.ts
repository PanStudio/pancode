// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Retry and failover route planning: the connection a request resolves to, the move around a cooling connection at
 * admission, the first eligible alternate route, and the route an unmet-obligation or context-overflow retry
 * may take. Lifted from createDispatchBundle; the bundle passes its contracts, breaker and route readers.
 */

import { endpointIdentityHash } from "../../lib/worker-wire/protocol.js";
import type { AgentsContract } from "../agents/contract.js";
import { canonicalizeWireModelId, type ProvidersContract } from "../providers/index.js";
import type { ActiveRun } from "./bundle-types.js";
import type { ConnectionBreaker } from "./connection-breaker.js";
import {
	capabilityInfoForModel,
	connectionUsabilityProblem,
	readWorkerConnections,
	requiredCapabilityFailureDetail,
	resolveDispatchConnection,
	resolveExplicitProfileBinding,
	sideRoleConnectionIds,
} from "./connection-resolution.js";
import type { DispatchRequest } from "./contract.js";
import type { EffectiveSettings } from "./envelope-stage.js";
import { failureClassWords, type RetryDecision } from "./failure-classification.js";
import { configuredJointConnections } from "./joint-route-resolver.js";
import type { Obligation } from "./obligation.js";
import * as recovery from "./recovery-candidates.js";
import { firstAvailableRouteCandidate, type RouteAvailability } from "./route-candidates.js";
import type { DispatchFailoverCandidate, DispatchFailoverMode } from "./validation.js";

/** What retry and failover route planning reads from the dispatch bundle; createDispatchBundle passes its own. */
export interface RetryRouteScope {
	agents: AgentsContract;
	providers: ProvidersContract;
	connectionBreaker: ConnectionBreaker;
	getEffectiveSettings: () => EffectiveSettings;
	failoverModeFor: (req: DispatchRequest) => DispatchFailoverMode;
	cooldownKey: (connectionId: string, runtimeId: string, wireModelId: string) => string;
	connectionCooldownReason: (connectionId: string, runtimeId: string, wireModelId: string) => string | null;
	routeCandidates: (req: DispatchRequest) => ReadonlyArray<DispatchFailoverCandidate>;
	approvedRetryCandidates: (run: ActiveRun, decision: RetryDecision) => DispatchFailoverCandidate[];
	memberRetryAttempt: (run: ActiveRun) => number;
	CONTEXT_OVERFLOW_RETRY: string;
}

/** The connection identity a request resolves to, without composing a worker. */
function resolveConnectionIdentity(
	{ agents, providers }: Pick<RetryRouteScope, "agents" | "providers">,
	req: DispatchRequest,
	settings: EffectiveSettings,
): { connectionId: string; runtimeId: string; wireModelId: string } {
	const recipe = agents.get(req.agentId);
	if (!recipe) throw new Error(`dispatch: unknown agent recipe: ${req.agentId}`);
	const connection = resolveDispatchConnection(req, recipe, settings, providers);
	return {
		connectionId: connection.connection.id,
		runtimeId: connection.runtime.id,
		wireModelId: connection.wireModelId,
	};
}

export function routeAroundCoolingConnection(
	{
		agents,
		cooldownKey,
		failoverModeFor,
		providers,
		routeCandidates,
		connectionBreaker,
		connectionCooldownReason,
	}: Pick<
		RetryRouteScope,
		| "agents"
		| "cooldownKey"
		| "failoverModeFor"
		| "providers"
		| "routeCandidates"
		| "connectionBreaker"
		| "connectionCooldownReason"
	>,
	req: DispatchRequest,
	settings: EffectiveSettings,
): DispatchRequest | null {
	if (req.lineage !== undefined || req.delegationAgentId !== undefined) return null;
	const mode = failoverModeFor(req);
	if (mode === "none") return null;
	const resolved = resolveConnectionIdentity({ agents, providers }, req, settings);
	const cooling = connectionBreaker.blocked(
		cooldownKey(resolved.connectionId, resolved.runtimeId, resolved.wireModelId),
	);
	if (cooling === null) return null;
	const candidates = (mode === "approved" ? (req.allowedCandidates ?? []) : routeCandidates(req)).filter(
		(candidate) => candidate.agentId === req.agentId,
	);
	if (candidates.length < 2) return null;
	const probes: RouteAvailability[] = candidates.map((candidate) => {
		try {
			const identity = resolveConnectionIdentity(
				{ agents, providers },
				{ ...req, connection: candidate.connection, model: candidate.model },
				settings,
			);
			return {
				candidate,
				unavailable: connectionCooldownReason(identity.connectionId, identity.runtimeId, identity.wireModelId),
			};
		} catch (error) {
			return { candidate, unavailable: error instanceof Error ? error.message : String(error) };
		}
	});
	const next = firstAvailableRouteCandidate(probes);
	if (next === null) return null;
	const rerouted: DispatchRequest = {
		...req,
		agentId: req.agentId,
		connection: next.connection,
		model: next.model,
		failover: mode,
		...(mode === "approved" ? { host: next.host } : {}),
		routeMove: {
			fromConnectionId: resolved.connectionId,
			fromModelId: resolved.wireModelId,
			reason:
				cooling.kind === "open"
					? `${resolved.connectionId} is cooling down for ${Math.ceil(cooling.remainingMs / 1000)}s after ${failureClassWords(cooling.reason)}`
					: `one probe run is testing ${resolved.connectionId} after ${failureClassWords(cooling.reason)}`,
		},
	};
	if (rerouted.plannedHost !== undefined && rerouted.plannedHost.id !== next.host) delete rerouted.plannedHost;
	return rerouted;
}

/**
 * First configured route on another connection that can serve a retry: it
 * resolves to that connection, carries every required capability, and its
 * breaker is neither open nor probing. With minContextWindow the route may
 * also be another model on the failed connection, and its effective context
 * window must be strictly larger than minContextWindow. allowed narrows the
 * routes further, as an approved envelope does. otherModel instead admits
 * any connection, failed one included, whose route resolves to another model.
 */
export function eligibleAlternateRoute(
	{
		agents,
		getEffectiveSettings,
		providers,
		connectionCooldownReason,
	}: Pick<RetryRouteScope, "agents" | "getEffectiveSettings" | "providers" | "connectionCooldownReason">,
	run: ActiveRun,
	req: DispatchRequest,
	minContextWindow?: number,
	allowed?: (candidate: DispatchFailoverCandidate) => boolean,
	otherModel = false,
): (DispatchFailoverCandidate & { contextWindow: number }) | null {
	const settings = getEffectiveSettings();
	const workerConnections = readWorkerConnections(settings);
	const profileBinding = resolveExplicitProfileBinding(req, settings, workerConnections);
	const inApprovedEnvelope = allowed !== undefined && recovery.effectiveFailoverMode(req) === "approved";
	const excludedSideRoles = inApprovedEnvelope
		? null
		: sideRoleConnectionIds(settings, profileBinding, workerConnections);
	const pinnedProfileModel =
		!inApprovedEnvelope && profileBinding !== null && profileBinding.model !== null ? profileBinding.model : null;
	const failed = {
		connectionId: run.connectionId,
		modelId: run.wireModelId,
		runtimeId: run.runtimeId,
		endpointIdentityHash: "",
	};
	const routes = configuredJointConnections(settings?.connections ?? [], failed, endpointIdentityHash).filter(
		(route) =>
			!excludedSideRoles?.has(route.connectionId) &&
			(otherModel
				? route.modelId !== run.wireModelId
				: minContextWindow === undefined
					? route.connectionId !== run.connectionId
					: route.connectionId !== run.connectionId || route.modelId !== run.wireModelId),
	);
	const windows = new Map<string, number>();
	const probes: RouteAvailability[] = routes.map((route) => {
		const candidate: DispatchFailoverCandidate = {
			agentId: req.agentId,
			connection: route.connectionId,
			model: route.modelId,
			host: req.host ?? "local",
		};
		if (allowed !== undefined && !allowed(candidate)) {
			return { candidate, unavailable: "route is outside the approved failover envelope" };
		}
		try {
			const identity = resolveConnectionIdentity(
				{ agents, providers },
				{ ...req, connection: route.connectionId, model: route.modelId },
				settings,
			);
			if (identity.connectionId !== route.connectionId) {
				return { candidate, unavailable: `route resolved to connection '${identity.connectionId}'` };
			}
			if (identity.connectionId === run.connectionId && identity.wireModelId === run.wireModelId) {
				return { candidate, unavailable: "route resolved to the failed route" };
			}
			if (otherModel && identity.wireModelId === run.wireModelId) {
				return { candidate, unavailable: "route resolved to the failed model" };
			}
			if (pinnedProfileModel !== null) {
				const status = providers.list().find((entry) => entry.connection.id === identity.connectionId);
				const expectedWireModel = status ? canonicalizeWireModelId(status, pinnedProfileModel) : pinnedProfileModel;
				if (identity.wireModelId !== expectedWireModel && identity.wireModelId !== run.wireModelId) {
					return {
						candidate,
						unavailable: `profile '${profileBinding?.profileName}' binds model '${pinnedProfileModel}', not '${identity.wireModelId}'`,
					};
				}
			}
			// Admission refuses a connection that is down or unusable, so choosing one spent the retry on a refusal
			// while a healthy alternate sat later in the configured order.
			const usability = connectionUsabilityProblem(
				providers.list().find((entry) => entry.connection.id === identity.connectionId),
			);
			if (usability !== null) return { candidate, unavailable: usability };
			const capabilities = capabilityInfoForModel(providers, identity.connectionId, identity.wireModelId);
			const contextWindow = capabilities?.contextWindow ?? 0;
			windows.set(`${route.connectionId}\0${route.modelId}`, contextWindow);
			const tooSmall =
				minContextWindow !== undefined && contextWindow <= minContextWindow
					? contextWindow > 0
						? `context window ${contextWindow} is not larger than ${minContextWindow}`
						: `context window is unknown, so it is not shown to be larger than ${minContextWindow}`
					: null;
			return {
				candidate,
				unavailable:
					tooSmall ??
					requiredCapabilityFailureDetail(identity.connectionId, capabilities, req.requiredCapabilities) ??
					connectionCooldownReason(identity.connectionId, identity.runtimeId, identity.wireModelId),
			};
		} catch (error) {
			return { candidate, unavailable: error instanceof Error ? error.message : String(error) };
		}
	});
	const chosen = firstAvailableRouteCandidate(probes);
	return chosen === null
		? null
		: { ...chosen, contextWindow: windows.get(`${chosen.connection}\0${chosen.model}`) ?? 0 };
}

/**
 * Ruling 5 retries an unmet obligation once, and only on another model:
 * the routes that retry may run on, in order, or why there is none. A
 * route the caller pinned, or a plan or approval sealed, never moves.
 * Admission seals failover none on every request, so only `routeFree`,
 * recorded before admission stamped the tuple, lets that default move the
 * one retry to the first eligible route with a different wire model on any
 * connection. A model the caller named is a pin too, though only a connection or
 * host pin turns the request's failover to none; a route the domain moved
 * around a cooling connection is not. An approved plan moves only inside its
 * envelope, in envelope order. Requests bound via `workerProfile` or
 * `fleet.agentProfiles` stay on their bound profile rather than switching models.
 */
export function planObligationRetry(
	{
		agents,
		approvedRetryCandidates,
		failoverModeFor,
		getEffectiveSettings,
		providers,
		connectionCooldownReason,
	}: Pick<
		RetryRouteScope,
		| "agents"
		| "approvedRetryCandidates"
		| "failoverModeFor"
		| "getEffectiveSettings"
		| "providers"
		| "connectionCooldownReason"
	>,
	run: ActiveRun,
	obligation: Obligation,
	decision: RetryDecision,
): { routes: DispatchFailoverCandidate[]; otherModelFallThrough: boolean } | { settlementDetail: string } {
	const unmet = (because: string) => ({
		settlementDetail: `obligation ${obligation} unmet, not retried because ${because}`,
	});
	const failedRoute = `${run.connectionId}/${run.wireModelId}`;
	const mode = failoverModeFor(run.req);
	const settings = getEffectiveSettings();
	const profileBinding = resolveExplicitProfileBinding(run.req, settings);
	const callerPin = mode === "automatic" && run.req.routeMove === undefined && run.req.model !== undefined;
	if ((mode === "none" && run.req.routeFree !== true) || callerPin) {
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
	if (profileBinding !== null) {
		return {
			routes: [{ agentId: run.agentId, connection: run.connectionId, model: run.wireModelId, host }],
			otherModelFallThrough: false,
		};
	}
	const route = eligibleAlternateRoute(
		{ agents, getEffectiveSettings, providers, connectionCooldownReason },
		run,
		run.req,
		undefined,
		undefined,
		true,
	);
	return route !== null
		? {
				routes: [{ agentId: route.agentId, connection: route.connection, model: route.model, host }],
				otherModelFallThrough: true,
			}
		: unmet(`there is no other eligible model (${failedRoute} left it unmet)`);
}

/**
 * A context overflow is a verdict on the prompt against one window, so it
 * earns one retry, and only onto a route whose window is strictly larger.
 * Exact failover never moves, an approved plan moves only inside its
 * envelope, and an overflow retry that overflows again is final.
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
	}: Pick<
		RetryRouteScope,
		| "CONTEXT_OVERFLOW_RETRY"
		| "agents"
		| "failoverModeFor"
		| "getEffectiveSettings"
		| "memberRetryAttempt"
		| "providers"
		| "connectionCooldownReason"
	>,
	run: ActiveRun,
	currentRetryReason: string | null,
	maxRetries: number,
): { route: DispatchFailoverCandidate; reason: string } | { settlementDetail: string } {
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
	const envelope = run.req.allowedCandidates ?? [];
	const route = eligibleAlternateRoute(
		{ agents, getEffectiveSettings, providers, connectionCooldownReason },
		run,
		run.req,
		failedWindow,
		mode === "approved"
			? (candidate) => envelope.some((entry) => recovery.sameFailoverCandidate(entry, { ...candidate, host }))
			: undefined,
	);
	if (route === null) {
		return {
			settlementDetail: `context overflow not retried because no eligible route has a context window larger than ${failedWindow} on ${failedRoute}`,
		};
	}
	return {
		route: { agentId: route.agentId, connection: route.connection, model: route.model, host },
		reason: `${CONTEXT_OVERFLOW_RETRY}: ${failedWindow} -> ${route.contextWindow} on ${route.connection}/${route.model}`,
	};
}
