// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Offline routing view fallback: resolved roles, active route set, and explanation lines from layered settings. No
 * runtime is attached, so the default layer and the usability test come from the route plan over the saved probe
 * facts, the same plan the CLI's table reads. Visible agent ids and their recipe latency classes are read directly
 * from recipe files so class-routed agents match dispatch even offline.
 */
import { buildJobSnapshot, buildJobTable, writeRoutes } from "../../../../../src/core/route-jobs.js";
import { setDefaultRouteLayer } from "../../../../../src/core/route-layers.js";
import { routeConnectionLookup } from "../../../../../src/core/route-rows.js";
import { readLayeredSettings } from "../../../../../src/core/settings-layers.js";
import { assertOperatorTrustWriter } from "../../../../../src/core/workspace-trust.js";
import {
	discoverAgentRecipes,
	externalDelegationSpec,
	isUserVisibleAgent,
	normalizeAgentSpec,
} from "../../../../../src/domains/agents/index.js";
import { createMeasuredRouteOrderer } from "../../../../../src/domains/dispatch/index.js";
import { loadSkills } from "../../../../../src/domains/hub/skills/loader.js";
import { planRoutes, routeTableOptions } from "../../../../../src/domains/providers/index.js";
import { getRuntimeRegistry } from "../../../../../src/domains/providers/registry.js";
import { registerBuiltinRuntimes } from "../../../../../src/domains/providers/runtimes/builtins.js";
import type { AcpRoutesGetResult, AcpRoutesSetParams } from "../../../contracts/wire.js";
import { AppProblem } from "../../services/problem.js";

function routingSource(cwd: string | null) {
	const { settings } = readLayeredSettings(cwd);
	const registry = getRuntimeRegistry();
	if (registry.list().length === 0) registerBuiltinRuntimes(registry);
	const agents = [
		...discoverAgentRecipes(loadSkills, cwd ?? process.cwd()).map(normalizeAgentSpec),
		...(settings.integrations.externalAgents?.entries ?? []).map(externalDelegationSpec),
	]
		.filter(isUserVisibleAgent)
		.map((spec) => ({ id: spec.id, wants: spec.latencyClass, capabilityClass: spec.capabilityClass }));
	// Cleared first so the plan's own main never comes from the previous read's defaults.
	setDefaultRouteLayer(null);
	setDefaultRouteLayer(planRoutes({ settings, agents }).table);
	const options = {
		...routeTableOptions({ settings, agents }),
		connectionFor: routeConnectionLookup(settings.connections, (id) => registry.get(id)?.tier),
		orderMeasured: createMeasuredRouteOrderer(),
	};
	return { settings, options };
}

export function readRouting(cwd: string | null): AcpRoutesGetResult {
	const { settings, options } = routingSource(cwd);
	return buildJobSnapshot(settings, options);
}

/**
 * The routes write of the page, in the thread that takes the server's writes. The writers and the trust rule are the
 * terminal's own; a refusal reaches the page as the sentence they throw.
 */
export function writeRouting(cwd: string | null, request: AcpRoutesSetParams): AcpRoutesGetResult {
	if (cwd === null && request.scope !== "user")
		throw new AppProblem("validation", "No project is open here, so a choice saves for everywhere only. Open one first.");
	let saved: ReturnType<typeof writeRoutes>;
	try {
		// Asked before the writer takes its lock, which makes the folder's `.pancode` directory.
		if (request.scope === "project.local") assertOperatorTrustWriter();
		saved = writeRoutes(
			() => {
				const { settings, options } = routingSource(cwd);
				return { settings, table: buildJobTable(settings, options) };
			},
			request,
			{ cwd },
		);
	} catch (error) {
		throw new AppProblem("validation", error instanceof Error ? error.message : String(error));
	}
	return { ...readRouting(cwd), ...(saved !== null ? { saved } : {}) };
}
