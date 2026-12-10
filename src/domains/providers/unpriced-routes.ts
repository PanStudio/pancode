// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { PancodeSettings } from "../../core/config.js";
import { agentsRoute, mainRoute, routeLayersOf, routeOf } from "../../core/route-layers.js";
import { parseRouteTable, SIDE_ROLES } from "../../core/routes.js";
import { resolveEffectivePricing } from "./catalog.js";
import type { ProvidersContract } from "./contract.js";
import type { ConnectionDescriptor } from "./types/connection-descriptor.js";

export function resolveConnection(
	providers: ProvidersContract,
	connectionId: string | null | undefined,
): ConnectionDescriptor | null {
	if (!connectionId) return null;
	return providers.getConnection(connectionId);
}

/**
 * The routes a `pancode run --max-cost-usd` run can reach whose cost is
 * unknown: the chat route, the compaction route, the default worker route,
 * every worker slot of the active preset (recipe slots and coordinator
 * slot picks resolve to one), every roster member, and each configured
 * connection at its default model, which a coordinator pin naming only a connection
 * takes. Paid-request admission checks only known or estimated pricing, so
 * the cap cannot bound these; LiteLLM stays unknown until its connection declares
 * `pricing`. A model a coordinator names one-off is not known at boot.
 *
 * `reach` narrows the set to what `run --require-priced` checks before a main run (SPEC 6.9): `main` is the chat
 * and compaction routes of a `--no-delegate` run, `delegating` adds the fleet default, preset worker slots and roster members.
 * Dispatch admission rechecks the route each worker actually resolves.
 */
export function unpricedRunRoutes(
	settings: Readonly<PancodeSettings>,
	providers: ProvidersContract | undefined,
	reach: "all" | "delegating" | "main" = "all",
): string[] {
	if (!providers) return [];
	const routes: Array<{ connection: string | null | undefined; model?: string | null | undefined }> = [];
	const main = mainRoute(settings);
	if (main) routes.push(main);
	if (reach !== "main") {
		const agents = agentsRoute(settings).target;
		if (agents) routes.push(agents);
		const sideIds = new Set(SIDE_ROLES.map((spec) => spec.id));
		for (const layer of routeLayersOf(settings)) {
			const tables = layer.set ? [layer.table, layer.set.table] : [layer.table];
			for (const table of tables) {
				for (const [key, entry] of Object.entries(table.routes)) {
					if (key === "main" || key === "side" || sideIds.has(key)) continue;
					for (const target of entry.to) {
						if (target !== "main") routes.push(target);
					}
				}
			}
		}
		for (const roster of Object.values(settings.fleet.rosters)) {
			for (const member of roster.members) {
				const entry = parseRouteTable({ seat: member.route }).table.routes.seat;
				for (const target of entry?.to ?? []) {
					if (target !== "main") routes.push(target);
				}
			}
		}
	}
	if (reach === "all") routes.push(...settings.connections.map((connection) => ({ connection: connection.id })));
	const compaction = routeOf(settings, "compaction").targets[0];
	if (compaction) routes.push(compaction);
	const unpriced = new Set<string>();
	for (const route of routes) {
		const connection = resolveConnection(providers, route.connection);
		const runtime = connection ? providers.getRuntime(connection.runtime) : null;
		const model = route.model ?? connection?.defaultModel;
		if (!connection || !runtime || !model) continue;
		if (resolveEffectivePricing(connection, runtime, model).pricedBy === "none")
			unpriced.add(`${connection.id}/${model}`);
	}
	return [...unpriced];
}
