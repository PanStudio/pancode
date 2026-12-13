// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Session placement choices are operator answers written as a session-scope `agents` host entry through `setRoute`.
 */

import { formatRouteEntry, type RouteSettingsView, routeLayersOf, setRoute } from "../../core/route-layers.js";

export const FLEET_PLACEMENT_HEADER = "Fleet host";

export function sessionFleetHost(_sessionId: string | null | undefined, settings?: RouteSettingsView): string | null {
	if (settings === undefined) return null;
	const sessionLayer = routeLayersOf(settings, { includeDefault: false }).find((layer) => layer.scope === "session");
	return sessionLayer?.table.routes.agents?.hosts[0] ?? null;
}

export function rememberSessionFleetHost(_sessionId: string, hostId: string, settings?: RouteSettingsView): void {
	const existing = settings
		? routeLayersOf(settings, { includeDefault: false }).find((layer) => layer.scope === "session")?.table.routes.agents
		: undefined;
	const nextEntry = existing !== undefined ? formatRouteEntry({ ...existing, hosts: [hostId] }) : { host: hostId };
	setRoute("session", "agents", nextEntry);
}
