// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Session placement choices are operator answers written as a session-scope `agents` host entry through `setRoute`.
 * An in-process fallback map keeps tests without a registered session route writer working.
 */

import {
	formatRouteEntry,
	type RouteSettingsView,
	routeLayersOf,
	setRoute,
} from "../../core/route-layers.js";

const fallbackChoices = new Map<string, string>();
export const FLEET_PLACEMENT_HEADER = "Fleet host";

export function sessionFleetHost(
	sessionId: string | null | undefined,
	settings?: RouteSettingsView,
): string | null {
	if (settings !== undefined) {
		const sessionLayer = routeLayersOf(settings, { includeDefault: false }).find((layer) => layer.scope === "session");
		const host = sessionLayer?.table.routes.agents?.hosts[0];
		if (host !== undefined) return host;
	}
	return sessionId ? (fallbackChoices.get(sessionId) ?? null) : null;
}

export function rememberSessionFleetHost(
	sessionId: string,
	hostId: string,
	settings?: RouteSettingsView,
): void {
	try {
		const existing = settings
			? routeLayersOf(settings, { includeDefault: false }).find((layer) => layer.scope === "session")?.table.routes
					.agents
			: undefined;
		const nextEntry =
			existing !== undefined
				? formatRouteEntry({ ...existing, hosts: [hostId] })
				: { host: hostId };
		setRoute("session", "agents", nextEntry);
		fallbackChoices.delete(sessionId);
		return;
	} catch {
		// Outside a running session (unit tests without a registered session writer), keep the bounded in-memory choice.
	}
	if (!fallbackChoices.has(sessionId) && fallbackChoices.size >= 128) {
		const oldest = fallbackChoices.keys().next().value;
		if (oldest) fallbackChoices.delete(oldest);
	}
	fallbackChoices.set(sessionId, hostId);
}
