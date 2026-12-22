// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Offline routing view fallback: resolved roles, active route set, and explanation lines from layered settings. No
 * runtime is attached, so the default layer and the usability test come from the route plan over the saved probe
 * facts, the same plan the CLI's table reads. Visible agent ids and their recipe latency classes are read directly
 * from recipe files so class-routed agents match dispatch even offline.
 */
import { buildJobSnapshot } from "../../../../../src/core/route-jobs.js";
import { setDefaultRouteLayer } from "../../../../../src/core/route-layers.js";
import { routeConnectionLookup } from "../../../../../src/core/route-rows.js";
import { readLayeredSettings } from "../../../../../src/core/settings-layers.js";
import {
	discoverAgentRecipes,
	isUserVisibleAgent,
	normalizeAgentSpec,
} from "../../../../../src/domains/agents/index.js";
import { createMeasuredRouteOrderer } from "../../../../../src/domains/dispatch/index.js";
import { loadSkills } from "../../../../../src/domains/hub/skills/loader.js";
import { planRoutes, routeTableOptions } from "../../../../../src/domains/providers/index.js";
import { getRuntimeRegistry } from "../../../../../src/domains/providers/registry.js";
import { registerBuiltinRuntimes } from "../../../../../src/domains/providers/runtimes/builtins.js";
import type { AcpRoutesGetResult } from "../../../contracts/wire.js";

export function readRouting(cwd: string | null): AcpRoutesGetResult {
	const { settings } = readLayeredSettings(cwd);
	const registry = getRuntimeRegistry();
	if (registry.list().length === 0) registerBuiltinRuntimes(registry);
	const agents = discoverAgentRecipes(loadSkills, cwd ?? process.cwd())
		.map(normalizeAgentSpec)
		.filter(isUserVisibleAgent)
		.map((spec) => ({ id: spec.id, wants: spec.latencyClass, capabilityClass: spec.capabilityClass }));
	// Cleared first so the plan's own main never comes from the previous read's defaults.
	setDefaultRouteLayer(null);
	setDefaultRouteLayer(planRoutes({ settings, agents }).table);
	return buildJobSnapshot(settings, {
		...routeTableOptions({ settings, agents }),
		connectionFor: routeConnectionLookup(settings.connections, (id) => registry.get(id)?.tier),
		orderMeasured: createMeasuredRouteOrderer(),
	});
}
