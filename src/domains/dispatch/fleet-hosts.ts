// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { resolve } from "node:path";
import { updateSettings } from "../../core/config.js";
import type { FleetHostSettings } from "../../core/defaults.js";
import { agentsRoute } from "../../core/route-layers.js";
import { effectiveSettings } from "../../core/settings-layers.js";
import { pancodeStatePath } from "../../core/xdg.js";
import { connectionRequiresAuth, openAuthStorage, resolveAuthConnection } from "../providers/auth/index.js";
import { getRuntimeRegistry } from "../providers/registry.js";
import { registerBuiltinRuntimes } from "../providers/runtimes/builtins.js";
import type { FleetHostStateRecord } from "../telemetry/index.js";
import { loadLocalFleetHostStateRecords } from "../telemetry/index.js";
import { capacityLeaseUsage } from "./capacity-lease.js";
import type { FleetPreflightConnection, FleetPreflightRecord, FleetPreflightRunOptions } from "./fleet-preflight.js";
import {
	fleetPreflightVerdict,
	readFleetPreflightRecords,
	recordFleetPreflight,
	runFleetHostPreflight,
} from "./fleet-preflight.js";
import { verifyFleetProject } from "./fleet-project-verification.js";

export type FleetHostReadiness = "not checked" | "ready for this project" | "needs attention" | "offline";

export interface FleetHostInspection {
	host: FleetHostSettings;
	readiness: FleetHostReadiness;
	/** Whether the recorded check admits this host for this project; null when it is missing, old or about another build. */
	eligible: boolean | null;
	/** When the host was classified offline after the last check that reached it, else null. */
	offlineAt: string | null;
	reason: string | null;
	checkedAt: string | null;
	ageMs: number | null;
	/** Active workers currently holding durable capacity leases on this host. */
	activeWorkers: number;
	/** Most recent passing preflight or online transition timestamp for this host. */
	lastSeenAt: string | null;
	record: FleetPreflightRecord | null;
}

function laterIso(a: string | null, b: string | null): string | null {
	if (!a) return b;
	if (!b) return a;
	return Date.parse(b) > Date.parse(a) ? b : a;
}

function readHostStateEvents(): ReadonlyArray<FleetHostStateRecord> {
	try {
		return loadLocalFleetHostStateRecords(pancodeStatePath());
	} catch {
		// Unreadable or absent process telemetry journals degrade cleanly to preflight-only readiness.
		return [];
	}
}

export function readActiveLeaseHosts(): Readonly<Record<string, number>> {
	try {
		return capacityLeaseUsage().hosts;
	} catch {
		// Unreadable capacity-lease store falls back to zero active workers.
		return {};
	}
}

export function inspectFleetHosts(
	projectRoot = process.cwd(),
	leaseHosts: Readonly<Record<string, number>> = readActiveLeaseHosts(),
): FleetHostInspection[] {
	const records = readFleetPreflightRecords();
	const stateEvents = readHostStateEvents();
	const resolvedProject = resolve(projectRoot);
	return effectiveSettings(undefined, projectRoot).fleet.hosts.map((host) => {
		const record = records.find((item) => item.hostId === host.id && item.projectRoot === resolvedProject) ?? null;
		const verdict = fleetPreflightVerdict(host, resolvedProject, records);
		const age = record ? Date.now() - Date.parse(record.checkedAt) : null;
		const activeWorkers = leaseHosts[host.id] ?? 0;
		let latestState: FleetHostStateRecord | null = null;
		let latestOnlineAt: string | null = null;
		for (const entry of stateEvents) {
			if (entry.data.hostId !== host.id) continue;
			latestState = entry;
			if (entry.data.state === "online") latestOnlineAt = entry.t;
		}
		// A later check that reached the host ends an offline spell, even when it failed for another reason (#107).
		const checkedMs = record?.checks.reachable ? Date.parse(record.checkedAt) : Number.NEGATIVE_INFINITY;
		const offlineState =
			latestState !== null && latestState.data.state === "offline" && Date.parse(latestState.t) > checkedMs
				? latestState
				: null;
		const readiness: FleetHostReadiness =
			offlineState !== null
				? "offline"
				: verdict.ok
					? "ready for this project"
					: record === null
						? "not checked"
						: "needs attention";
		const reason =
			offlineState !== null
				? (offlineState.data.reason ?? `classified offline; run 'pancode fleet hosts test ${host.id} --record'`)
				: verdict.reason;
		return {
			host,
			record,
			reason,
			checkedAt: record?.checkedAt ?? null,
			ageMs: age !== null && Number.isFinite(age) ? Math.max(0, age) : null,
			activeWorkers,
			lastSeenAt: laterIso(record?.ok ? record.checkedAt : null, latestOnlineAt),
			readiness,
			eligible: verdict.current ? verdict.ok : null,
			offlineAt: offlineState?.t ?? null,
		};
	});
}

export function fleetHost(id: string, projectRoot = process.cwd()): FleetHostSettings {
	const host = effectiveSettings(undefined, projectRoot).fleet.hosts.find((item) => item.id === id);
	if (!host) throw new Error(`unknown fleet host '${id}'; use 'pancode fleet hosts list'`);
	return host;
}

export function addFleetHost(host: FleetHostSettings): void {
	if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(host.id) || host.id === "local") {
		throw new Error("host id must use letters, numbers, underscores or hyphens; 'local' is reserved");
	}
	if (
		!host.host.trim() ||
		host.host.startsWith("-") ||
		/\s/u.test(host.host) ||
		[...host.host].some((char) => char.charCodeAt(0) < 32)
	) {
		throw new Error("host must be an SSH alias, hostname or address; use --user for the SSH user");
	}
	if (host.port !== undefined && (host.port < 1 || host.port > 65535)) throw new Error("port must be 1 through 65535");
	updateSettings((settings) => {
		if (settings.fleet.hosts.some((item) => item.id === host.id))
			throw new Error(`fleet host '${host.id}' already exists`);
		settings.fleet.hosts.push(host);
	});
}

/** What removing a host leaves on it, said wherever a host is removed. */
export const FILES_LEFT_ON_HOST =
	"Files on the host stay: PanCode installs under workers/ in the host's PanCode data directory, PanCode state under ~/.local/state/pancode/, and project checkouts with their task worktrees.";

export function removeFleetHost(id: string): void {
	updateSettings((settings) => {
		if (!settings.fleet.hosts.some((host) => host.id === id)) throw new Error(`unknown fleet host '${id}'`);
		if (agentsRoute(settings).hosts.includes(id))
			throw new Error(`host '${id}' is named in routes.agents.host; clear that host route first`);
		settings.fleet.hosts = settings.fleet.hosts.filter((host) => host.id !== id);
	});
}

/**
 * Resolve each pinned connection's credential the way a dispatch does (same order, same project-URL refusal, no stored
 * fallback), but never refresh an OAuth login or write credential state during diagnostics. Only connections this host is
 * pinned to carry credentials; a dispatch sends one connection's key, and a check must not send every key the operator
 * holds. Other connections, and connections that need no credential, get an anonymous probe.
 */
async function fleetPreflightConnections(
	hostId: string,
	projectRoot = process.cwd(),
): Promise<FleetPreflightConnection[]> {
	const registry = getRuntimeRegistry();
	registerBuiltinRuntimes(registry);
	const auth = openAuthStorage();
	const settings = effectiveSettings(undefined, projectRoot);
	const agents = agentsRoute(settings);
	const pinned = new Set<string | null>();
	if (agents.hosts.includes(hostId)) pinned.add(agents.target?.connection ?? null);
	const connections: FleetPreflightConnection[] = [];
	for (const connection of settings.connections) {
		const runtime = registry.get(connection.runtime);
		const credentialed = pinned.has(connection.id);
		const headers: Record<string, string> = credentialed ? { ...connection.auth?.headers } : {};
		if (runtime && credentialed && connectionRequiresAuth(connection, runtime)) {
			const resolution = await auth.resolveForConnection(resolveAuthConnection(connection, runtime), {
				includeFallback: false,
				refresh: false,
			});
			const token = resolution.available ? resolution.apiKey : undefined;
			if (token && !headers.authorization) headers.authorization = `Bearer ${token}`;
		}
		const family = runtime?.apiFamily;
		const listing =
			family === "ollama-native"
				? "ollama"
				: family === "openai-completions" || family === "openai-responses"
					? "openai"
					: undefined;
		connections.push({
			id: connection.id,
			runtimeId: connection.runtime,
			headers,
			...(connection.url !== undefined ? { url: connection.url } : {}),
			...(connection.defaultModel !== undefined ? { wireModelId: connection.defaultModel } : {}),
			...(listing !== undefined ? { listing } : {}),
		});
	}
	return connections;
}

export async function testFleetHost(
	id: string,
	projectRoot = process.cwd(),
	options: FleetPreflightRunOptions & { record?: boolean; verifyProject?: boolean; sharedProbe?: boolean } = {},
): Promise<FleetPreflightRecord> {
	const host = fleetHost(id, projectRoot);
	const result = await runFleetHostPreflight(host, resolve(projectRoot), {
		...options,
		connections: options.connections ?? (await fleetPreflightConnections(id, projectRoot)),
	});
	if (result.ok && options.verifyProject !== false) {
		result.project = await verifyFleetProject(
			host,
			resolve(projectRoot),
			options.record === true || options.sharedProbe === true,
		);
		if (result.project.kind === "unverified") {
			result.ok = false;
			result.detail = result.project.reason;
		}
	}
	rejectSameMachineHosts([result]);
	if (options.record) recordFleetPreflight([result]);
	return result;
}

function machineHolders(excluded: ReadonlySet<string>): FleetPreflightRecord[] {
	const registered = new Set(effectiveSettings().fleet.hosts.map((host) => host.id));
	return readFleetPreflightRecords().filter(
		(record) => record.ok && record.machine && registered.has(record.hostId) && !excluded.has(record.hostId),
	);
}

function sameMachineDetail(id: string, twin: string): string {
	return `host '${id}' is the same machine as host '${twin}', and two entries for one machine double its worker capacity; remove one of them`;
}

/** The other registered host with a passing record that already holds this machine, or null. */
export function sameMachineHolder(id: string, machine: string | null | undefined): string | null {
	if (!machine) return null;
	return machineHolders(new Set([id])).find((record) => record.machine === machine)?.hostId ?? null;
}

/** Why another registered host with a passing record already holds this machine, or null. */
export function sameMachineConflict(id: string, machine: string | null | undefined): string | null {
	const twin = sameMachineHolder(id, machine);
	return twin === null ? null : sameMachineDetail(id, twin);
}

/**
 * Fails a passing check for a host whose machine another registered host already holds, because
 * two entries for one machine double its worker capacity. A host recorded earlier keeps the
 * machine; within one batch, such as a doctor sweep, the first host listed keeps it.
 */
export function rejectSameMachineHosts(records: FleetPreflightRecord[]): void {
	const holders = machineHolders(new Set(records.map((record) => record.hostId)));
	for (const result of records) {
		if (!result.ok || !result.machine) continue;
		const twin = holders.find((record) => record.hostId !== result.hostId && record.machine === result.machine);
		if (twin === undefined) {
			holders.push(result);
			continue;
		}
		result.ok = false;
		result.detail = sameMachineDetail(result.hostId, twin.hostId);
	}
}
