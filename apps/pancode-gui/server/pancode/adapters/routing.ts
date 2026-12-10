// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** The routing view: resolved roles, the active route set, and default agent routing. */
import {
	agentsRoute,
	routeLayersOf,
	routeOf,
	STANDARD_ROUTE_ROLES,
	targetWithDefaultModel,
} from "../../../../../src/core/route-layers.js";
import { RESERVED_ROUTE_NAMES } from "../../../../../src/core/routes.js";
import { readLayeredSettings } from "../../../../../src/core/settings-layers.js";
import type { Routing } from "../../../contracts/connections-cli.js";

export function readRouting(cwd: string | null): Omit<Routing, "models" | "truncated"> {
	const { settings } = readLayeredSettings(cwd);
	const runtime = (id: string | null): string | null =>
		settings.connections.find((connection) => connection.id === id)?.runtime ?? null;
	const activeSet =
		routeLayersOf(settings).find((layer) => layer.set !== undefined)?.set?.name ??
		(typeof settings.routes.use === "string" ? settings.routes.use : null);
	const agents = agentsRoute(settings);
	const agentsHead = agents.resolution.steps.find((step) => step.skipped === null);
	const mapSource = (
		scope: string | undefined,
	): "built-in" | "cli" | "project" | "project.local" | "user" => {
		if (scope === "user" || scope === "project" || scope === "project.local") return scope;
		if (scope === "call" || scope === "session") return "cli";
		if (scope === "thread") return "project.local";
		return "built-in";
	};
	const explicitAgents = new Set<string>();
	for (const layer of routeLayersOf(settings)) {
		const tables = layer.set ? [layer.table, layer.set.table] : [layer.table];
		for (const table of tables) {
			for (const key of Object.keys(table.routes)) {
				if (!RESERVED_ROUTE_NAMES.has(key)) explicitAgents.add(key);
			}
		}
	}
	return {
		preset: activeSet,
		slots: STANDARD_ROUTE_ROLES.flatMap((spec) => {
			const first = routeOf(settings, spec).targets[0];
			const target = first ? targetWithDefaultModel(settings, first) : null;
			return target
				? [
						{
							slot: spec.id,
							connection: target.connection,
							runtime: runtime(target.connection),
							model: target.model,
							thinkingLevel: target.thinkingLevel ?? "off",
						},
					]
				: [];
		}),
		default: agents.target
			? {
					connection: agents.target.connection,
					runtime: runtime(agents.target.connection),
					model: agents.target.model,
					thinkingLevel: agents.target.thinkingLevel ?? "off",
					source: mapSource(agentsHead?.scope),
				}
			: null,
		bindings: [...explicitAgents].sort().map((agentId) => {
			const resolution = routeOf(settings, agentId);
			const first = resolution.targets[0];
			const route = first ? targetWithDefaultModel(settings, first) : null;
			const head = resolution.steps.find((step) => step.skipped === null);
			return {
				agentId,
				slot: head?.key ?? agentId,
				connection: route?.connection ?? null,
				model: route?.model ?? null,
				resolved: route !== null,
			};
		}),
	};
}
