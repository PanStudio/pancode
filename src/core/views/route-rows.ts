// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Shared route row model for every operator surface (TUI `/routes`, CLI `pancode routes`, ACP, GUI).
 * Pure and browser-safe: built strictly from `routeOf` and `explainRoute` plus caller-supplied probe facts.
 */

import {
	routeLayersOf,
	type RouteSettingsView,
	type RouteUnusable,
	routeOf,
	targetWithDefaultModel,
} from "../route-layers.js";
import {
	agentRole,
	explainRoute,
	formatRouteTarget,
	MAIN_ROLE,
	RESERVED_ROUTE_NAMES,
	ROLE_WANTS,
	type RoleSpec,
	type RoleWant,
	type RouteOrder,
	type RouteOrigin,
	type RouteResolution,
	type RouteScope,
	type RouteTarget,
	SIDE_ROLES,
} from "../routes.js";

export { explainRoute };

/** State word derived from the last provider probe, dispatch breaker, and account quota snapshots. */
export type RouteProbeState = "resident" | "cold" | "cooling" | "quota" | "unavailable";

export interface RouteRowOrigin {
	readonly scope: RouteScope;
	readonly key: string;
	readonly set?: string;
}

export interface RouteRow {
	readonly role: string;
	readonly group: RoleSpec["group"];
	readonly wants: RoleWant;
	readonly status: RouteResolution["status"];
	/** First resolved target (with connection defaultModel filled when omitted), or null when off/unrouted. */
	readonly target: RouteTarget | null;
	/** Display form of the primary target: `connection/model[:thinking]`, `off`, or `(unrouted)`. */
	readonly targetText: string;
	/** Where the winning route entry came from, or null when unrouted. */
	readonly origin: RouteRowOrigin | null;
	/** Formatted origin (`scope: key` or `scope: key in set <name>`), empty when unrouted. */
	readonly originText: string;
	/** Remaining fallback targets in resolution order. */
	readonly fallbacks: ReadonlyArray<string>;
	/** Fleet host placement order. */
	readonly hosts: ReadonlyArray<string>;
	/** Where `hosts` came from, if any. */
	readonly placedBy: RouteRowOrigin | null;
	readonly order: RouteOrder;
	/** Probe/breaker/quota state word for the primary target, or null when nothing notable is known. */
	readonly state: RouteProbeState | null;
	/** Full `explainRoute(resolution)` lines. */
	readonly explanation: ReadonlyArray<string>;
}

export interface RouteAgentDescriptor {
	readonly id: string;
	readonly wants: RoleWant;
}

export interface RouteProbeConnection {
	readonly id: string;
	readonly available?: boolean;
	readonly healthStatus?: string;
	readonly modelStates?: Readonly<Record<string, { readonly state?: string }>> | null;
	readonly quotaExhausted?: boolean;
}

export interface RouteProbeBreaker {
	readonly connectionId: string;
	readonly wireModelId?: string;
	readonly state: string;
}

export interface RouteProbeSnapshot {
	readonly connections?: ReadonlyArray<RouteProbeConnection>;
	readonly breakers?: ReadonlyArray<RouteProbeBreaker>;
}

export interface BuildRouteRowsOptions {
	readonly agents?: ReadonlyArray<RouteAgentDescriptor>;
	readonly probes?: RouteProbeSnapshot;
	readonly unusable?: RouteUnusable;
}

const WANT_RANK: Readonly<Record<RoleWant, number>> = Object.fromEntries(
	ROLE_WANTS.map((want, index) => [want, index]),
) as Readonly<Record<RoleWant, number>>;

export function formatRouteOrigin(origin: RouteOrigin | RouteRowOrigin): string {
	return `${origin.scope}: ${origin.key}${origin.set !== undefined ? ` in set ${origin.set}` : ""}`;
}

/** Resolve the single state word for a primary target from the last probe, breaker and quota snapshots. */
export function routeProbeStateFor(
	target: RouteTarget | null,
	probes?: RouteProbeSnapshot,
): RouteProbeState | null {
	if (target === null || probes === undefined) return null;
	const conn = probes.connections?.find((item) => item.id === target.connection);
	if (conn !== undefined) {
		if (conn.available === false || conn.healthStatus === "down") return "unavailable";
		if (conn.quotaExhausted === true) return "quota";
	}
	const cooling = probes.breakers?.some(
		(breaker) =>
			breaker.connectionId === target.connection &&
			(breaker.wireModelId === undefined || target.model === null || breaker.wireModelId === target.model) &&
			(breaker.state === "open" ||
				breaker.state === "half-open" ||
				breaker.state === "probing" ||
				breaker.state === "cooling"),
	);
	if (cooling === true) return "cooling";
	if (conn?.modelStates && target.model !== null) {
		const modelState = conn.modelStates[target.model]?.state;
		if (modelState === "loaded" || modelState === "resident") return "resident";
		if (modelState === "unloaded" || modelState === "loading" || modelState === "cold") return "cold";
		if (modelState === "failed" || modelState === "unavailable") return "unavailable";
	}
	return null;
}

/**
 * Ordered role list for every surface: `main`, then the `side` group, then agents ordered by `wants`
 * (`fast`, `balanced`, `deep`) and `id`. Any explicit non-reserved agent key present in a route layer
 * is included even if its recipe is not loaded.
 */
export function collectRouteRoles(
	settings: RouteSettingsView,
	agents?: ReadonlyArray<RouteAgentDescriptor>,
): RoleSpec[] {
	const byId = new Map<string, RoleSpec>();
	for (const agent of agents ?? []) {
		const id = agent.id.trim();
		if (!id || RESERVED_ROUTE_NAMES.has(id)) continue;
		byId.set(id, agentRole(id, agent.wants));
	}
	for (const layer of routeLayersOf(settings)) {
		const tables = layer.set ? [layer.table, layer.set.table] : [layer.table];
		for (const table of tables) {
			for (const key of Object.keys(table.routes)) {
				if (RESERVED_ROUTE_NAMES.has(key) || byId.has(key)) continue;
				byId.set(key, agentRole(key, "balanced"));
			}
		}
	}
	const agentRoles = [...byId.values()].sort(
		(a, b) => WANT_RANK[a.wants] - WANT_RANK[b.wants] || a.id.localeCompare(b.id),
	);
	if (agentRoles.length === 0) {
		agentRoles.push(agentRole("agents", "balanced"));
	}
	return [MAIN_ROLE, ...SIDE_ROLES, ...agentRoles];
}

/** Build one `RouteRow` from a role spec and settings view. */
export function buildRouteRow(
	settings: RouteSettingsView,
	spec: RoleSpec,
	options: { probes?: RouteProbeSnapshot; unusable?: RouteUnusable } = {},
): RouteRow {
	const resolution = routeOf(settings, spec, options.unusable);
	const head = resolution.steps.find((step) => step.skipped === null);
	const firstRaw = resolution.targets[0];
	const target = firstRaw === undefined ? null : targetWithDefaultModel(settings, firstRaw);
	const targetText =
		resolution.status === "off"
			? "off"
			: target === null
				? "(unrouted)"
				: formatRouteTarget(target);
	const origin: RouteRowOrigin | null =
		head === undefined
			? null
			: { scope: head.scope, key: head.key, ...(head.set !== undefined ? { set: head.set } : {}) };
	const fallbacks = resolution.targets
		.slice(1)
		.map((item) => formatRouteTarget(targetWithDefaultModel(settings, item)));
	const placedBy: RouteRowOrigin | null =
		resolution.placedBy === null
			? null
			: {
					scope: resolution.placedBy.scope,
					key: resolution.placedBy.key,
					...(resolution.placedBy.set !== undefined ? { set: resolution.placedBy.set } : {}),
				};
	return {
		role: spec.id,
		group: spec.group,
		wants: spec.wants,
		status: resolution.status,
		target,
		targetText,
		origin,
		originText: origin === null ? "" : formatRouteOrigin(origin),
		fallbacks,
		hosts: resolution.hosts,
		placedBy,
		order: resolution.order,
		state: resolution.status === "routed" ? routeProbeStateFor(target, options.probes) : null,
		explanation: explainRoute(resolution),
	};
}

/** Build the ordered route table rows for every role. */
export function buildRouteRows(settings: RouteSettingsView, options: BuildRouteRowsOptions = {}): RouteRow[] {
	const roles = collectRouteRoles(settings, options.agents);
	const rowOptions = {
		...(options.probes !== undefined ? { probes: options.probes } : {}),
		...(options.unusable !== undefined ? { unusable: options.unusable } : {}),
	};
	return roles.map((spec) => buildRouteRow(settings, spec, rowOptions));
}

/** True when any route currently in effect resolves from session scope (or a session-only route set/task). */
export function hasSessionOnlyRoute(
	settings: RouteSettingsView,
	options: { agents?: ReadonlyArray<RouteAgentDescriptor>; unusable?: RouteUnusable } = {},
): boolean {
	const layers = routeLayersOf(settings, { includeDefault: false });
	const sessionLayer = layers.find((layer) => layer.scope === "session");
	if (sessionLayer === undefined) return false;
	if (Object.keys(sessionLayer.table.tasks).length > 0) return true;
	const roles = collectRouteRoles(settings, options.agents);
	for (const spec of roles) {
		const res = routeOf(settings, spec, options.unusable);
		const head = res.steps.find((step) => step.skipped === null);
		if (head?.scope === "session" || res.placedBy?.scope === "session") return true;
	}
	return false;
}
