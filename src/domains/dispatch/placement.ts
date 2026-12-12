// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Deterministic placement through the shared route table: call `host` / `hosts`, session `routes.agents.host`,
 * `routes.<agent>.host`, `routes.agents.<want>.host`, `routes.agents.host`, then local. Registration alone never moves
 * work. Failover walks the resolved `hosts` list in order, skipping hosts recorded as failed in `req.reroutes`.
 */

import type { PancodeSettings } from "../../core/config.js";
import type { FleetHostSettings } from "../../core/defaults.js";
import { buildRouteLayer, overlayRouteLayer } from "../../core/route-layers.js";
import { agentRole, type RoleWant, type RouteResolution, resolveRoute } from "../../core/routes.js";
import type { FleetRegistry } from "../scheduling/cluster.js";
import type { DispatchHostPlacement } from "./bundle-types.js";
import { dispatchRouteLayers } from "./connection-resolution.js";
import type { DispatchRequest } from "./contract.js";
import { sessionFleetHost } from "./fleet-placement-preference.js";
import type { FleetHostSandbox } from "./fleet-preflight.js";
import { fleetHostSandbox, fleetPreflightVerdict, readFleetPreflightRecords } from "./fleet-preflight.js";
import type { WorkerTransport } from "./transport.js";
import { createSshWorkerTransport, LOCAL_HOST_ID, localHostIdentity } from "./transport.js";
import type { RunHostIdentity, RunHostReroute } from "./types.js";

interface FleetPlacementDeps {
	getSettings: () => Readonly<PancodeSettings> | undefined;
	/** Session identity is also available during plan preview, before requests are stamped. */
	getSessionId?: (() => string | null) | undefined;
	/** Agent latency class for `agents.<want>` placement inheritance; defaults to `"balanced"`. */
	getAgentLatency?: ((agentId: string) => RoleWant) | undefined;
	fleet: FleetRegistry | undefined;
	/** Transport seam; contract tests substitute a fake ssh channel. */
	transportForHost?: (host: FleetHostSettings) => WorkerTransport;
	/** Preflight seam; defaults to the durable doctor store. */
	preflightVerdict?: typeof fleetPreflightVerdict;
	/** The placed host's recorded sandbox; defaults to the durable doctor store. */
	hostSandbox?: typeof fleetHostSandbox;
}

/** Side-effect-free placement used to build an immutable approval plan. */
export interface FleetPlacementPreview {
	host: RunHostIdentity;
	/** An SSH host's recorded OS sandbox, null when it has none; absent for local placement. */
	sandbox?: FleetHostSandbox | null;
}

function admissionError(reason: string): Error {
	return new Error(`dispatch: admission denied: ${reason}`);
}

function unknownHostError(requested: string, settings: Readonly<PancodeSettings> | undefined): Error {
	if (settings?.connections.some((entry) => entry.id === requested)) {
		return admissionError(
			`unknown fleet host '${requested}'; '${requested}' is a connection id. ` +
				`The dispatch host field takes 'local' or a fleet.hosts id. Put '${requested}' in route and omit host.`,
		);
	}
	return admissionError(`unknown fleet host '${requested}'`);
}

/**
 * Fill the placement target into reroute hops the retry path left open
 * (fromHost recorded at requeue time, toHost known only at placement).
 */
function completedReroutes(
	reroutes: ReadonlyArray<RunHostReroute> | undefined,
	toHost: string,
): RunHostReroute[] | undefined {
	if (!reroutes || reroutes.length === 0) return undefined;
	return reroutes.map((hop) => (hop.toHost.length === 0 ? { ...hop, toHost } : hop));
}

/**
 * Ordered candidate host list for `req`:
 * 1. Explicit call `req.host` (single pin) or `req.hosts` (ordered list),
 * 2. Otherwise the route table (`routes.<agent>.host`, `routes.agents.<want>.host`, `routes.agents.host`) across
 *    scopes (session, thread, project.local, project, user, default),
 * 3. Plus legacy in-memory session fallback when no session route writer was registered.
 */
export function resolveDispatchHosts(
	req: Pick<DispatchRequest, "agentId" | "host" | "hosts" | "ownerSessionId">,
	settings: Readonly<PancodeSettings> | undefined,
	sessionId: string | null | undefined,
	wants: RoleWant = "balanced",
): Pick<RouteResolution, "hosts" | "placedBy"> {
	if (req.host !== undefined && req.host.trim().length > 0) return { hosts: [req.host.trim()], placedBy: null };
	if (req.hosts !== undefined && req.hosts.length > 0) {
		return { hosts: req.hosts.map((entry) => entry.trim()).filter((entry) => entry.length > 0), placedBy: null };
	}
	const fallbackSession = sessionFleetHost(req.ownerSessionId ?? sessionId, settings);
	if (settings) {
		let layers = dispatchRouteLayers({ agentId: req.agentId }, settings);
		if (fallbackSession !== null && !layers.some((layer) => layer.scope === "session")) {
			layers = overlayRouteLayer(layers, buildRouteLayer("session", { agents: { host: fallbackSession } }));
		}
		const resolution = resolveRoute(agentRole(req.agentId, wants), {
			layers,
			unusable: () => null,
		});
		if (resolution.hosts.length > 0) return resolution;
	}
	return fallbackSession !== null
		? { hosts: [fallbackSession], placedBy: { scope: "session", key: "agents" } }
		: { hosts: [], placedBy: null };
}

/**
 * Resolve which host (local or a preflighted online SSH entry) a request maps to, walking the candidate host list and
 * skipping every host in `excludedHostIds` so host failover moves to the next declared host rather than local-only.
 */
function selectFleetHost(
	settings: Readonly<PancodeSettings> | undefined,
	deps: FleetPlacementDeps,
	projectRoot: string,
	candidates: ReadonlyArray<string>,
	excludedHostIds: ReadonlySet<string>,
): { config: FleetHostSettings; sandbox: FleetHostSandbox | null } | null {
	const hosts = settings?.fleet?.hosts ?? [];
	const fleet = deps.fleet;
	const remaining = candidates.filter((id) => !excludedHostIds.has(id));
	if (candidates.length > 0 && remaining.length === 0) {
		throw admissionError(`no eligible fleet host remains after excluding ${[...excludedHostIds].join(", ")}`);
	}
	if (remaining.length > 0) {
		let records: ReturnType<typeof readFleetPreflightRecords> | undefined;
		let firstError: Error | undefined;
		for (const requested of remaining) {
			if (requested === LOCAL_HOST_ID) return null;
			const host = hosts.find((entry) => entry.id === requested);
			if (!host) {
				firstError ??= unknownHostError(requested, settings);
				continue;
			}
			if (fleet === undefined) {
				firstError ??= admissionError(`fleet registry unavailable; cannot place on host '${requested}'`);
				continue;
			}
			const snapshot = fleet.get(host.id);
			if (snapshot && snapshot.state !== "online") {
				firstError ??= admissionError(
					`fleet host '${host.id}' is ${snapshot.state}${snapshot.stateReason ? ` (${snapshot.stateReason})` : ""}`,
				);
				continue;
			}
			// A concurrent --record can replace the file. Admit and describe the host from the same snapshot.
			records ??= readFleetPreflightRecords();
			const preflight = (deps.preflightVerdict ?? fleetPreflightVerdict)(host, projectRoot, records);
			if (!preflight.ok) {
				firstError ??= admissionError(preflight.reason ?? `host '${host.id}' is not preflighted`);
				continue;
			}
			return { config: host, sandbox: (deps.hostSandbox ?? fleetHostSandbox)(host.id, projectRoot, records) };
		}
		throw firstError ?? admissionError("no eligible fleet host");
	}
	// A host exclusion that also excludes local has no eligible host left:
	// fail closed rather than silently re-running on the excluded local host.
	if (excludedHostIds.has(LOCAL_HOST_ID)) {
		throw admissionError(`no eligible fleet host remains after excluding ${[...excludedHostIds].join(", ")}`);
	}
	return null;
}

export function createFleetPlacementResolver(
	deps: FleetPlacementDeps,
): (req: DispatchRequest) => DispatchHostPlacement | null {
	const transportForHost = deps.transportForHost ?? ((host: FleetHostSettings) => createSshWorkerTransport(host));

	return (req: DispatchRequest): DispatchHostPlacement | null => {
		const settings = deps.getSettings();
		const hosts = settings?.fleet?.hosts ?? [];
		// Failover retries record each failed host as a reroute `fromHost`. Those
		// hosts are excluded from re-selection so a host-scoped failure moves to the
		// next eligible host in the resolved `hosts` list.
		const excludedHostIds = new Set((req.reroutes ?? []).map((hop) => hop.fromHost).filter((id) => id.length > 0));
		const wants = deps.getAgentLatency?.(req.agentId) ?? "balanced";
		const candidates = resolveDispatchHosts(req, settings, deps.getSessionId?.(), wants).hosts;
		// No fleet configured and nothing requested: stay on the pre-fleet
		// local path with no host identity recorded at all.
		if (hosts.length === 0 && candidates.length === 0 && !req.reroutes?.length) return null;

		const projectRoot = req.taskWorktree?.root ?? req.cwd ?? process.cwd();
		const selected = selectFleetHost(settings, deps, projectRoot, candidates, excludedHostIds);
		if (selected === null) {
			const reroutes = completedReroutes(req.reroutes, LOCAL_HOST_ID);
			return { host: localHostIdentity(), ...(reroutes !== undefined ? { reroutes } : {}) };
		}
		const transport = transportForHost(selected.config);
		const reroutes = completedReroutes(req.reroutes, selected.config.id);
		return {
			host: transport.host,
			spawn: (spec, opts) => transport.spawn(spec, opts),
			sandbox: selected.sandbox,
			...(reroutes !== undefined ? { reroutes } : {}),
		};
	};
}

/**
 * Resolve the host that the normal placement policy would choose without
 * acquiring capacity. The approved request is subsequently pinned to this
 * host, so a capacity/state change fails launch instead of silently drifting
 * to a different host after approval.
 */
export function createFleetPlacementPreviewResolver(
	deps: FleetPlacementDeps,
): (req: DispatchRequest) => FleetPlacementPreview {
	return (req: DispatchRequest): FleetPlacementPreview => {
		const settings = deps.getSettings();
		const excludedHostIds = new Set((req.reroutes ?? []).map((hop) => hop.fromHost).filter((id) => id.length > 0));
		const wants = deps.getAgentLatency?.(req.agentId) ?? "balanced";
		const candidates = resolveDispatchHosts(req, settings, deps.getSessionId?.(), wants).hosts;
		const projectRoot = req.taskWorktree?.root ?? req.cwd ?? process.cwd();
		const selected = selectFleetHost(settings, deps, projectRoot, candidates, excludedHostIds);
		if (selected === null) return { host: localHostIdentity() };
		return {
			host: { id: selected.config.id, kind: "ssh", host: selected.config.host },
			sandbox: selected.sandbox,
		};
	};
}
