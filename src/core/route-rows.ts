// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Build surface-agnostic `RouteRow` tables from a layered settings view using `routeOf` + `explainRoute`
 * and the pure row projector in `src/core/views/route-rows.ts`.
 */

import {
	type RouteSettingsView,
	type RouteUnusable,
	routeLayersOf,
	routeOf,
	targetWithDefaultModel,
} from "./route-layers.js";
import {
	agentRole,
	explainRoute,
	MAIN_ROLE,
	RESERVED_ROUTE_NAMES,
	ROLE_WANTS,
	type RoleSpec,
	type RoleWant,
	SIDE_ROLES,
} from "./routes.js";
import {
	projectRouteRow,
	type RouteAgentDescriptor,
	type RouteProbeSnapshot,
	type RouteRow,
} from "./views/route-rows.js";

export type {
	RouteAgentDescriptor,
	RouteProbeBreaker,
	RouteProbeConnection,
	RouteProbeSnapshot,
	RouteProbeState,
	RouteRow,
	RouteRowOrigin,
} from "./views/route-rows.js";

export interface BuildRouteRowsOptions {
	readonly agents?: ReadonlyArray<RouteAgentDescriptor>;
	readonly probes?: RouteProbeSnapshot;
	readonly unusable?: RouteUnusable;
}

const WANT_RANK: Readonly<Record<RoleWant, number>> = Object.fromEntries(
	ROLE_WANTS.map((want, index) => [want, index]),
) as Readonly<Record<RoleWant, number>>;

function collectRouteRoles(settings: RouteSettingsView, agents?: ReadonlyArray<RouteAgentDescriptor>): RoleSpec[] {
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
	if (agentRoles.length === 0) agentRoles.push(agentRole("agents", "balanced"));
	return [MAIN_ROLE, ...SIDE_ROLES, ...agentRoles];
}

/** Build one `RouteRow` from a role spec and settings view. */
export function buildRouteRow(
	settings: RouteSettingsView,
	spec: RoleSpec,
	options: { probes?: RouteProbeSnapshot; unusable?: RouteUnusable } = {},
): RouteRow {
	const resolution = routeOf(settings, spec, options.unusable);
	return projectRouteRow(
		spec,
		resolution,
		explainRoute(resolution),
		(target) => targetWithDefaultModel(settings, target),
		options.probes,
	);
}

/** Build the ordered route table rows for every role: main, side roles, then agents by want and id. */
export function buildRouteRows(settings: RouteSettingsView, options: BuildRouteRowsOptions = {}): RouteRow[] {
	const roles = collectRouteRoles(settings, options.agents);
	const rowOptions = {
		...(options.probes !== undefined ? { probes: options.probes } : {}),
		...(options.unusable !== undefined ? { unusable: options.unusable } : {}),
	};
	return roles.map((spec) => buildRouteRow(settings, spec, rowOptions));
}

/** True when any route currently in effect resolves from session scope (or a session-only task). */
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
