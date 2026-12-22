// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { parseRouteTable } from "../core/routes.js";
import { readStrictLayeredSettings } from "../core/settings-layers.js";
import { filterKnownAgentRouteTable } from "../core/settings-validate-sections.js";

/** Why `--routes <name>` cannot apply, or null when the layered settings define it. */
export function unknownRouteSetError(name: string): string | null {
	let names: string[];
	try {
		names = Object.keys(readStrictLayeredSettings(process.cwd()).settings.routeSets);
	} catch {
		// Unreadable settings keep the boot path's own diagnostic.
		return null;
	}
	if (names.includes(name)) return null;
	return `route set '${name}' is not defined; ${names.length > 0 ? `defined: ${names.join(", ")}` : "settings define no route sets"}`;
}

/** Why `--route role=target` routes nothing: its role is no known role, group or agent. Ask once the agents are loaded. */
export function unknownRouteRoleError(
	routes: Readonly<Record<string, string>>,
	externalAgentIds: ReadonlySet<string>,
): string | null {
	const { table } = parseRouteTable(routes);
	const known = filterKnownAgentRouteTable(table, externalAgentIds);
	const lost =
		Object.keys(table.routes).find((role) => known.routes[role] === undefined) ??
		Object.keys(table.tasks).find((job) => known.tasks[job] === undefined);
	return lost === undefined
		? null
		: `--route: '${lost}' is no role or agent here; pancode routes and pancode agents list them`;
}

/** Why `--route role=target` names an unconfigured connection, or null when valid or settings are unreadable. */
export function missingRouteConnectionError(routes: Readonly<Record<string, string>>): string | null {
	let connectionIds: Set<string>;
	try {
		connectionIds = new Set(readStrictLayeredSettings(process.cwd()).settings.connections.map((entry) => entry.id));
	} catch {
		return null;
	}
	const parsed = parseRouteTable(routes);
	for (const [role, entry] of Object.entries(parsed.table.routes)) {
		for (const target of entry.to) {
			if (target !== "main" && !connectionIds.has(target.connection)) {
				return `route '${role}' names connection '${target.connection}', which is not in settings.connections`;
			}
		}
	}
	return null;
}
