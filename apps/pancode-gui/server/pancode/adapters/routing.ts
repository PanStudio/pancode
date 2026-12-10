// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** Offline routing view fallback: resolved roles, active route set, and explanation lines from layered settings. */
import { routeLayersOf, routeOf, targetWithDefaultModel } from "../../../../../src/core/route-layers.js";
import {
	agentRole,
	explainRoute,
	formatRouteTarget,
	MAIN_ROLE,
	RESERVED_ROUTE_NAMES,
	ROLE_WANTS,
	type RoleSpec,
	type RoleWant,
	SIDE_ROLES,
} from "../../../../../src/core/routes.js";
import { readLayeredSettings } from "../../../../../src/core/settings-layers.js";
import type { AcpRoutesGetResult } from "../../../contracts/wire.js";

const WANT_RANK: Readonly<Record<RoleWant, number>> = Object.fromEntries(
	ROLE_WANTS.map((want, index) => [want, index]),
) as Readonly<Record<RoleWant, number>>;

export function readRouting(cwd: string | null): AcpRoutesGetResult {
	const { settings } = readLayeredSettings(cwd);
	const layers = routeLayersOf(settings);
	const activeSet =
		layers.find((layer) => layer.set !== undefined)?.set?.name ??
		(typeof settings.routes.use === "string" ? settings.routes.use : null);
	const agentSpecs = new Map<string, RoleSpec>();
	for (const layer of layers) {
		const tables = layer.set ? [layer.table, layer.set.table] : [layer.table];
		for (const table of tables) {
			for (const key of Object.keys(table.routes)) {
				if (!RESERVED_ROUTE_NAMES.has(key) && !agentSpecs.has(key)) {
					agentSpecs.set(key, agentRole(key, "balanced"));
				}
			}
		}
	}
	const orderedAgents = [...agentSpecs.values()].sort(
		(a, b) => WANT_RANK[a.wants] - WANT_RANK[b.wants] || a.id.localeCompare(b.id),
	);
	if (orderedAgents.length === 0) orderedAgents.push(agentRole("agents", "balanced"));
	const roles: RoleSpec[] = [MAIN_ROLE, ...SIDE_ROLES, ...orderedAgents];
	const rows = roles.map((spec) => {
		const resolution = routeOf(settings, spec);
		const head = resolution.steps.find((step) => step.skipped === null);
		const firstRaw = resolution.targets[0];
		const target = firstRaw === undefined ? null : targetWithDefaultModel(settings, firstRaw);
		const targetText =
			resolution.status === "off" ? "off" : target === null ? "(unrouted)" : formatRouteTarget(target);
		const origin =
			head === undefined
				? null
				: { scope: head.scope, key: head.key, ...(head.set !== undefined ? { set: head.set } : {}) };
		const originText =
			origin === null ? "" : `${origin.scope}: ${origin.key}${origin.set !== undefined ? ` in set ${origin.set}` : ""}`;
		return {
			role: spec.id,
			group: spec.group,
			wants: spec.wants,
			status: resolution.status,
			target,
			targetText,
			origin,
			originText,
			fallbacks: resolution.targets.slice(1).map((item) => formatRouteTarget(targetWithDefaultModel(settings, item))),
			hosts: [...resolution.hosts],
			placedBy:
				resolution.placedBy === null
					? null
					: {
							scope: resolution.placedBy.scope,
							key: resolution.placedBy.key,
							...(resolution.placedBy.set !== undefined ? { set: resolution.placedBy.set } : {}),
						},
			order: resolution.order,
			state: null,
			explanation: explainRoute(resolution),
		};
	});
	return {
		activeSet,
		routeSets: Object.keys(settings.routeSets ?? {}),
		hasSessionRoute: rows.some((row) => row.origin?.scope === "session" || row.placedBy?.scope === "session"),
		rows,
	};
}
