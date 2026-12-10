// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Wire model ids the operator's routes reference, each with the role it serves. The residency layer
 * (src/engine/apis/residency.ts) protects them from eviction by any other PanCode stream, in the orchestrator and,
 * through each WorkerSpec, in workers. The role travels with the id so an eviction notice names the plane it stops.
 */

import { type RouteSettingsView, routeLayersOf, routeOf, targetWithDefaultModel } from "./route-layers.js";
import { agentRole, MAIN_ROLE, RESERVED_ROUTE_NAMES, ROLE_WANTS, SIDE_ROLES } from "./routes.js";

/**
 * Which plane of the operator's configuration references a model:
 *   - `chat`: the orchestrator (`main`) model, the one the interactive session talks to.
 *   - `memory`: the side plane (`memory`, `compaction`, `judge`, `triage`, `title`, `vision`, `decide`, `embed`).
 *   - `worker`: any agent group (`agents.fast`, `agents.balanced`, `agents.deep`) or explicitly routed agent.
 *   - `connection-default`: a connection's `defaultModel`, the fallback any session picks up.
 */
export type ResidencyRole = "chat" | "memory" | "worker" | "connection-default";

export interface ProtectedModelRef {
	modelId: string;
	role: ResidencyRole;
}

/**
 * Resolved model ids across every role with their residency plane. The first role that claims an id wins,
 * ordered chat > side (memory, compaction, judge, triage, ...) > worker (agents.* and named agents) >
 * connection-default, so a model serving both the chat plane and a connection default is reported by the more
 * specific role.
 */
export function protectedResidencyModels(settings: RouteSettingsView): ProtectedModelRef[] {
	const byId = new Map<string, ResidencyRole>();
	const add = (id: string | null | undefined, role: ResidencyRole): void => {
		const trimmed = id?.trim();
		if (!trimmed || byId.has(trimmed)) return;
		byId.set(trimmed, role);
	};
	const addResolved = (spec: Parameters<typeof routeOf>[1], role: ResidencyRole): void => {
		const resolution = routeOf(settings, spec);
		if (resolution.status !== "routed") return;
		for (const target of resolution.targets) {
			add(targetWithDefaultModel(settings, target).model, role);
		}
	};

	addResolved(MAIN_ROLE, "chat");
	for (const side of SIDE_ROLES) addResolved(side, "memory");
	for (const want of ROLE_WANTS) addResolved(agentRole(`agents.${want}`, want), "worker");

	const explicitAgents = new Set<string>();
	for (const layer of routeLayersOf(settings)) {
		for (const key of Object.keys(layer.table.routes)) {
			if (!RESERVED_ROUTE_NAMES.has(key)) explicitAgents.add(key);
		}
		if (layer.set !== undefined) {
			for (const key of Object.keys(layer.set.table.routes)) {
				if (!RESERVED_ROUTE_NAMES.has(key)) explicitAgents.add(key);
			}
		}
	}
	for (const agentId of [...explicitAgents].sort()) {
		addResolved(agentRole(agentId, "balanced"), "worker");
	}

	for (const connection of settings.connections) add(connection.defaultModel, "connection-default");
	return [...byId].map(([modelId, role]) => ({ modelId, role }));
}
