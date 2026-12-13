// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/** Connection, fleet host and endpoint rows, with the route breaker words and health segments. */
import type { PancodeSettings } from "../../core/config.js";
import { agentsRoute, mainRoute, routeOf } from "../../core/route-layers.js";
import { capacityLeaseUsage } from "../../domains/dispatch/capacity-lease.js";
import type { RouteBreakerView } from "../../domains/dispatch/contract.js";
import {
	type ConnectionHealth,
	endpointCapacitiesForStatuses,
	endpointCapacityForStatus,
	type ProvidersContract,
} from "../../domains/providers/index.js";
import type { FleetHostSnapshot } from "../../domains/scheduling/cluster.js";
import { describeLocalCapacity } from "../../domains/scheduling/local-capacity.js";
import { clockLocal } from "../../core/format-time.js";
import { GLYPH } from "../theme/index.js";
import type { FleetHostSettingsUi } from "./fleet-host-settings.js";
import { fleetHostSettingsSubmenu } from "./fleet-host-settings.js";
import type { BuildSettingItemsOptions, SettingsCenterItem, SettingsValueSegment } from "./settings-center-model.js";
import { connectionActionsSubmenu } from "./settings-editors.js";
import { settingItem } from "./settings-item-rows.js";

/** One short phrase for a route's breaker, keyed by the model it serves. */
export function routeBreakerPhrase(route: RouteBreakerView): string {
	switch (route.state) {
		case "open":
			return `${route.wireModelId} paused ${Math.ceil(route.remainingMs / 1000)}s after ${route.reason}`;
		case "half-open":
			return `${route.wireModelId} recovering after ${route.reason}; the next call tests it`;
		case "probing":
			return `${route.wireModelId} probing after ${route.reason}`;
		case "closed":
			return `${route.wireModelId} ${route.consecutiveFailures} failure${route.consecutiveFailures === 1 ? "" : "s"} (${route.reason})`;
	}
}

/** The health cell a tripped route takes over: paused first, then a probe in flight, then recovering. */
function routeBreakerSegment(routes: ReadonlyArray<RouteBreakerView>): SettingsValueSegment | null {
	const open = routes.filter((route) => route.state === "open");
	if (open.length > 0) {
		const remainingMs = Math.max(...open.map((route) => route.remainingMs));
		return { text: `${GLYPH.hollow} paused ${Math.ceil(remainingMs / 1000)}s`, tone: "unhealthy" };
	}
	if (routes.some((route) => route.state === "probing")) return { text: `${GLYPH.degraded} probing`, tone: "degraded" };
	if (routes.some((route) => route.state === "half-open"))
		return { text: `${GLYPH.degraded} recovering`, tone: "degraded" };
	return null;
}

export function connectionRows(
	settings: Readonly<PancodeSettings>,
	options: BuildSettingItemsOptions | undefined,
): SettingsCenterItem[] {
	const providers = options?.providers;
	const statuses = new Map(providers?.list().map((status) => [status.connection.id, status] as const) ?? []);
	const breakers = options?.getRouteBreakers?.() ?? [];
	const mainConn = mainRoute(settings)?.connection ?? null;
	const agentsConn = agentsRoute(settings).target?.connection ?? null;
	const memoryConn = routeOf(settings, "memory").targets[0]?.connection ?? null;
	return settings.connections.map((connection) => {
		const status = statuses.get(connection.id);
		const roles = [
			mainConn === connection.id ? "main" : null,
			agentsConn === connection.id ? "agents" : null,
			memoryConn === connection.id ? "memory" : null,
		].filter((role) => role !== null);
		const health = status?.health.status ?? "unknown";
		const operation = options?.getConnectionOperation?.(connection.id) ?? null;
		const roleText = roles.length > 0 ? roles.join("+") : GLYPH.none;
		const healthSegment = connectionHealthSegment(health);
		const activitySegment: SettingsValueSegment | null = operation
			? {
					text: `${GLYPH.running} ${operation === "connect" ? "connecting" : "probing"}`,
					tone: "activity",
				}
			: null;
		const routes = breakers.filter((route) => route.connectionId === connection.id);
		const liveHealth = activitySegment ?? routeBreakerSegment(routes) ?? healthSegment;
		const breakerText = routes.length > 0 ? ` ${GLYPH.sep} Breaker: ${routes.map(routeBreakerPhrase).join("; ")}` : "";
		const runtime = status?.runtime?.id ?? connection.runtime;
		// A down connection's latency is how fast the connection was refused, which read as a healthy `2 ms` beside `down`.
		const latency =
			status?.health.latencyMs === null || status?.health.latencyMs === undefined || status.health.status === "down"
				? GLYPH.none
				: `${status.health.latencyMs} ms`;
		const lastProbe = status?.health.lastCheckAt ? clockLocal(status.health.lastCheckAt) : "never";
		const failureReason = status?.health.lastError ?? (!status?.available && status?.reason ? status.reason : null);
		const valueSegments = [
			liveHealth,
			{ text: `  ${connection.id}`, tone: "neutral" as const },
			{ text: `  ${roleText}`, tone: "neutral" as const },
			{ text: `  ${runtime}`, tone: "neutral" as const },
			{ text: `  ${latency}`, tone: "neutral" as const },
		];
		const value = `${health} ${GLYPH.sep} ${connection.id} ${GLYPH.sep} ${roleText} ${GLYPH.sep} ${runtime} ${GLYPH.sep} ${latency}${breakerText}`;
		const item = settingItem(`connections.${connection.id}`, value, {
			label: connection.id,
			description: `URL: ${connection.url ?? "(none)"} ${GLYPH.sep} Default model: ${connection.defaultModel ?? "(none)"}`,
			// A connection with no failure says nothing about one; `Failure reason: none` read as a failure at a glance.
			help: `Last probe: ${lastProbe}${failureReason === null ? "" : ` ${GLYPH.sep} Failure reason: ${failureReason}`}${breakerText}`,
			submenu: connectionActionsSubmenu(connection.id, options),
			affordance: options?.connectConnection
				? "Enter: use, connect, probe, edit, remove"
				: "Enter: use, probe, edit, remove",
			presentationKind: "status",
			valueSegments,
		});
		item.connectionConsole = {
			health: liveHealth,
			id: connection.id,
			roles: roleText,
			runtime,
			latency,
			url: connection.url ?? "(none)",
			defaultModel: connection.defaultModel ?? "(none)",
			lastProbe,
			failureReason: failureReason ?? "none",
		};
		return item;
	});
}

function connectionHealthSegment(status: ConnectionHealth["status"]): SettingsValueSegment {
	switch (status) {
		case "healthy":
			return { text: `${GLYPH.running} healthy`, tone: "healthy" };
		case "degraded":
			return { text: `${GLYPH.degraded} degraded`, tone: "degraded" };
		case "down":
			return { text: `${GLYPH.hollow} down`, tone: "unhealthy" };
		case "unknown":
			return { text: "? unknown", tone: "unknown" };
	}
}

/** Placement and host management share the live scheduler snapshot. */
export function fleetHostRows(hosts: ReadonlyArray<FleetHostSnapshot>, ui?: FleetHostSettingsUi): SettingsCenterItem[] {
	return hosts.map((host) => {
		const bound =
			host.capacityBound === null ? null : describeLocalCapacity({ limit: host.maxWorkers, bound: host.capacityBound });
		const busy = `${host.maxWorkers > 0 ? `${host.activeWorkers}/${host.maxWorkers} busy` : `${host.activeWorkers} busy`}${bound ? ` ${GLYPH.sep} ${bound}` : ""}`;
		const readiness =
			host.state === "offline"
				? "offline"
				: host.kind === "local"
					? "ready"
					: host.verification?.ok
						? "ready for this project"
						: host.verification?.reason?.includes("has not passed")
							? "not checked"
							: "needs attention";
		return settingItem(`fleet.hosts.${host.id}`, `${readiness} ${GLYPH.sep} ${busy}`, {
			label: `host ${host.id}`,
			description: `${host.kind} ${GLYPH.sep} ${host.host}${host.stateReason ? ` ${GLYPH.sep} ${host.stateReason}` : ""}${host.lastSeenAt ? ` ${GLYPH.sep} seen ${clockLocal(host.lastSeenAt)}` : ""}`,
			affordance:
				host.kind === "ssh" && ui
					? "open evidence, test, install or remove"
					: (host.verification?.reason ?? "Local worker capacity"),
			readOnly: host.kind === "local" || !ui,
			...(host.kind === "ssh" && ui ? { submenu: fleetHostSettingsSubmenu("manage", ui, host.id) } : {}),
			presentationKind: "status",
			valueSegments: [
				{
					text: `${host.state === "online" && (host.kind === "local" || host.verification?.ok) ? GLYPH.running : GLYPH.hollow} ${readiness}`,
					tone: host.state === "online" && (host.kind === "local" || host.verification?.ok) ? "healthy" : "unhealthy",
				},
				{ text: ` ${GLYPH.sep} ${busy}`, tone: "neutral" },
			],
		});
	});
}

/** Read-only endpoint rows show the independent inference scheduler dimension. */
export function fleetEndpointRows(providers: ProvidersContract | undefined): SettingsCenterItem[] {
	if (providers === undefined) return [];
	let usage: Readonly<Record<string, number>> = {};
	try {
		usage = capacityLeaseUsage().endpoints;
	} catch {
		// A damaged capacity file belongs to admission. Settings still shows the configured limits.
	}
	const capacities = endpointCapacitiesForStatuses(providers.list());
	const connectionsByEndpoint = new Map<string, string[]>();
	for (const status of providers.list()) {
		const endpoint = endpointCapacityForStatus(status);
		if (endpoint === null) continue;
		connectionsByEndpoint.set(endpoint.key, [...(connectionsByEndpoint.get(endpoint.key) ?? []), status.connection.id]);
	}
	return Object.entries(capacities).map(([key, endpoint]) => {
		const slots = `slots ${usage[key] ?? 0}/${endpoint.limit}`;
		return settingItem(`fleet.endpoints.${key}`, slots, {
			label: `endpoint ${endpoint.label}`,
			description: `Connections: ${(connectionsByEndpoint.get(key) ?? []).join(", ")} ${GLYPH.sep} Limit source: ${endpoint.source}`,
			affordance: "read-only inference endpoint capacity",
			readOnly: true,
			presentationKind: "status",
			valueSegments: [{ text: slots, tone: "neutral" }],
		});
	});
}
