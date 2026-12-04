// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** Deterministic placement: explicit host, profile pin, session choice, standing preference, then local. Registration alone never moves work. Durable leases own capacity admission. */

import type { PancodeSettings } from "../../core/config.js";
import type { FleetHostSettings } from "../../core/defaults.js";
import type { FleetRegistry } from "../scheduling/cluster.js";
import type { DispatchHostPlacement } from "./bundle-types.js";
import type { DispatchRequest } from "./contract.js";
import { sessionFleetHost } from "./fleet-placement-preference.js";
import type { FleetHostSandbox } from "./fleet-preflight.js";
import { fleetHostSandbox, fleetPreflightVerdict, readFleetPreflightRecords } from "./fleet-preflight.js";
import type { WorkerTransport } from "./transport.js";
import { createSshWorkerTransport, LOCAL_HOST_ID, localHostIdentity } from "./transport.js";
import type { RunHostIdentity, RunHostReroute } from "./types.js";

export interface FleetPlacementDeps {
	getSettings: () => Readonly<PancodeSettings> | undefined;
	/** Session identity is also available during plan preview, before requests are stamped. */
	getSessionId?: (() => string | null) | undefined;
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
	if (Object.hasOwn(settings?.fleet?.profiles ?? {}, requested)) {
		return admissionError(
			`unknown fleet host '${requested}'; '${requested}' is a fleet profile. ` +
				"The dispatch host field takes 'local' or a fleet.hosts id. Select the profile connection/model in dispatch, or use --agent-profile in the CLI.",
		);
	}
	if (settings?.connections.some((entry) => entry.id === requested)) {
		return admissionError(
			`unknown fleet host '${requested}'; '${requested}' is a connection id. ` +
				`The dispatch host field takes 'local' or a fleet.hosts id. Put '${requested}' in connection and omit host.`,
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

function requestedHostId(
	req: DispatchRequest,
	settings: Readonly<PancodeSettings> | undefined,
	sessionId: string | null | undefined,
): string | null {
	if (req.host !== undefined && req.host.trim().length > 0) return req.host.trim();
	const workers = settings?.fleet;
	if (!workers) return null;
	const profileName = req.workerProfile ?? workers.agentProfiles?.[req.agentId];
	const pin = profileName ? workers.profiles?.[profileName]?.host : undefined;
	if (pin !== undefined && pin.trim().length > 0) return pin.trim();
	return sessionFleetHost(req.ownerSessionId ?? sessionId) ?? workers.defaultHost ?? null;
}

/**
 * Resolve which host (local or a preflighted online SSH entry) a request maps to, applying `req.reroutes` host
 * exclusions identically for both preview and launch so failover never seals the failed host's sandbox or refuses
 * failover to local.
 */
function selectFleetHost(
	settings: Readonly<PancodeSettings> | undefined,
	deps: FleetPlacementDeps,
	projectRoot: string,
	requested: string | null,
	excludedHostIds: ReadonlySet<string>,
): { config: FleetHostSettings; sandbox: FleetHostSandbox | null } | null {
	const hosts = settings?.fleet?.hosts ?? [];
	const fleet = deps.fleet;
	if (requested !== null) {
		if (requested === LOCAL_HOST_ID) return null;
		const host = hosts.find((entry) => entry.id === requested);
		if (!host) throw unknownHostError(requested, settings);
		if (fleet === undefined) throw admissionError(`fleet registry unavailable; cannot place on host '${requested}'`);
		const snapshot = fleet.get(host.id);
		if (snapshot && snapshot.state !== "online") {
			throw admissionError(
				`fleet host '${host.id}' is ${snapshot.state}${snapshot.stateReason ? ` (${snapshot.stateReason})` : ""}`,
			);
		}
		// A concurrent --record can replace the file. Admit and describe the host from the same snapshot.
		const records = readFleetPreflightRecords();
		const preflight = (deps.preflightVerdict ?? fleetPreflightVerdict)(host, projectRoot, records);
		if (!preflight.ok) throw admissionError(preflight.reason ?? `host '${host.id}' is not preflighted`);
		return { config: host, sandbox: (deps.hostSandbox ?? fleetHostSandbox)(host.id, projectRoot, records) };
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
		// hosts are excluded from re-selection so a host-scoped failure moves to a
		// different eligible host instead of landing back on the failed one.
		const excludedHostIds = new Set((req.reroutes ?? []).map((hop) => hop.fromHost).filter((id) => id.length > 0));
		// A profile/agent-binding pin that names an excluded host is overridden by
		// the exclusion (an explicit req.host pin is dropped by the retry path
		// before this runs, so any surviving request is a soft pin).
		let requested = requestedHostId(req, settings, deps.getSessionId?.());
		if (requested !== null && excludedHostIds.has(requested)) requested = null;
		// No fleet configured and nothing requested: stay on the pre-fleet
		// local path with no host identity recorded at all.
		if (hosts.length === 0 && requested === null && !req.reroutes?.length) return null;

		const projectRoot = req.taskWorktree?.root ?? req.cwd ?? process.cwd();
		const selected = selectFleetHost(settings, deps, projectRoot, requested, excludedHostIds);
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
		let requested = requestedHostId(req, settings, deps.getSessionId?.());
		if (requested !== null && excludedHostIds.has(requested)) requested = null;
		const projectRoot = req.taskWorktree?.root ?? req.cwd ?? process.cwd();
		const selected = selectFleetHost(settings, deps, projectRoot, requested, excludedHostIds);
		if (selected === null) return { host: localHostIdentity() };
		return {
			host: { id: selected.config.id, kind: "ssh", host: selected.config.host },
			sandbox: selected.sandbox,
		};
	};
}
