// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Wire model ids the operator's configuration references, each with the role it serves. The residency layer
 * (src/engine/apis/residency.ts) protects them from eviction by any other PanCode stream, in the orchestrator and,
 * through each WorkerSpec, in workers. The role travels with the id so an eviction notice names the plane it stops.
 */

import type { PancodeSettings } from "./config.js";
import { agentsRoute, mainRoute, routeLayersOf, routeOf } from "./route-layers.js";
import { SIDE_ROLES } from "./routes.js";

/**
 * Which plane of the operator's configuration references a model:
 *   - `chat`: the orchestrator model, the one the interactive session talks to.
 *   - `memory`: the background plane for proactive task memory.
 *   - `worker`: the worker default or any configured agent route.
 *   - `connection-default`: a connection's `defaultModel`, the fallback any session picks up.
 */
export type ResidencyRole = "chat" | "memory" | "worker" | "connection-default";

export interface ProtectedModelRef {
	modelId: string;
	role: ResidencyRole;
}

/**
 * Configured model ids with their roles. The first role that claims an id wins,
 * ordered chat > memory > worker > connection-default, so a model serving both the
 * chat plane and a connection default is reported by the more specific role.
 */
export function protectedResidencyModels(settings: PancodeSettings): ProtectedModelRef[] {
	const byId = new Map<string, ResidencyRole>();
	const add = (id: string | null | undefined, role: ResidencyRole): void => {
		const trimmed = id?.trim();
		if (!trimmed || byId.has(trimmed)) return;
		byId.set(trimmed, role);
	};
	add(mainRoute(settings)?.model, "chat");
	add(routeOf(settings, "memory").targets[0]?.model, "memory");
	add(agentsRoute(settings).target?.model, "worker");
	const sideIds = new Set(SIDE_ROLES.map((spec) => spec.id));
	for (const layer of routeLayersOf(settings)) {
		const tables = layer.set ? [layer.table, layer.set.table] : [layer.table];
		for (const table of tables) {
			for (const [key, entry] of Object.entries(table.routes)) {
				if (key === "main" || key === "side" || sideIds.has(key)) continue;
				for (const target of entry.to) {
					if (target !== "main") add(target.model, "worker");
				}
			}
		}
	}
	for (const connection of settings.connections) add(connection.defaultModel, "connection-default");
	return [...byId].map(([modelId, role]) => ({ modelId, role }));
}
