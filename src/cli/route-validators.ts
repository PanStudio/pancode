// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { parseRouteTable } from "../core/routes.js";
import { readStrictLayeredSettings } from "../core/settings-layers.js";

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
