// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { resolve } from "node:path";
import { readSettings, updateSettings } from "../../core/config.js";
import type { FleetNodeSettings } from "../../core/defaults.js";
import { pancodeStateDir } from "../../core/xdg.js";
import { connectionRequiresAuth, openAuthStorage, resolveAuthConnection } from "../providers/auth/index.js";
import { getRuntimeRegistry } from "../providers/registry.js";
import { registerBuiltinRuntimes } from "../providers/runtimes/builtins.js";
import { type HostNodeHealthRecord, loadHostNodeHealthRecords } from "../telemetry/index.js";
import { capacityLeaseUsage } from "./capacity-lease.js";
import {
	type FleetPreflightConnection,
	type FleetPreflightRecord,
	type FleetPreflightRunOptions,
	fleetPreflightVerdict,
	readFleetPreflightRecords,
	recordFleetPreflight,
	runFleetNodePreflight,
} from "./fleet-preflight.js";
import { verifyFleetProject } from "./fleet-project-verification.js";

export type FleetNodeReadiness = "not checked" | "ready for this project" | "needs attention" | "offline";

export interface FleetNodeInspection {
	node: FleetNodeSettings;
	readiness: FleetNodeReadiness;
	reason: string | null;
	checkedAt: string | null;
	ageMs: number | null;
	/** Active workers currently holding durable capacity leases on this node. */
	activeWorkers: number;
	/** Most recent passing preflight, online transition, or alive heartbeat timestamp for this node. */
	lastSeenAt: string | null;
	record: FleetPreflightRecord | null;
}

function newestIso(values: Iterable<string | null | undefined>): string | null {
	let best: string | null = null;
	let bestMs = Number.NEGATIVE_INFINITY;
	for (const value of values) {
		if (!value) continue;
		const ms = Date.parse(value);
		if (Number.isFinite(ms) && ms > bestMs) {
			bestMs = ms;
			best = value;
		}
	}
	return best;
}

function readNodeHealthEvents(): ReadonlyArray<HostNodeHealthRecord> {
	try {
		return loadHostNodeHealthRecords(pancodeStateDir());
	} catch {
		// Unreadable or absent process telemetry journals degrade cleanly to preflight-only readiness.
		return [];
	}
}

function readActiveLeaseNodes(): Readonly<Record<string, number>> {
	try {
		return capacityLeaseUsage().nodes;
	} catch {
		// Unreadable capacity-lease store falls back to zero active workers.
		return {};
	}
}

export function inspectFleetNodes(
	projectRoot = process.cwd(),
	leaseNodes: Readonly<Record<string, number>> = readActiveLeaseNodes(),
): FleetNodeInspection[] {
	const records = readFleetPreflightRecords();
	const healthEvents = readNodeHealthEvents();
	const resolvedProject = resolve(projectRoot);
	return readSettings().fleet.nodes.map((node) => {
		const record = records.find((item) => item.nodeId === node.id && item.projectRoot === resolvedProject) ?? null;
		const verdict = fleetPreflightVerdict(node, resolvedProject, records);
		const age = record ? Date.now() - Date.parse(record.checkedAt) : null;
		const activeWorkers = leaseNodes[node.id] ?? 0;
		let latestState: Extract<HostNodeHealthRecord, { k: "node.state_changed" }> | null = null;
		const seenStamps: Array<string | null | undefined> = [record?.ok ? record.checkedAt : null];
		for (const entry of healthEvents) {
			if (entry.k === "node.state_changed" && entry.data.nodeId === node.id) {
				latestState = entry;
				if (entry.data.state === "online") seenStamps.push(entry.t);
			} else if (entry.k === "run.heartbeat_changed" && entry.data.nodeId === node.id && entry.data.status === "alive") {
				seenStamps.push(entry.data.heartbeatAt ?? entry.t);
			}
		}
		const checkedMs = record?.ok ? Date.parse(record.checkedAt) : Number.NEGATIVE_INFINITY;
		const offlineState =
			latestState !== null && latestState.data.state === "offline" && Date.parse(latestState.t) > checkedMs
				? latestState
				: null;
		const readiness: FleetNodeReadiness =
			offlineState !== null
				? "offline"
				: verdict.ok
					? "ready for this project"
					: record === null
						? "not checked"
						: "needs attention";
		const reason =
			offlineState !== null
				? (offlineState.data.reason ?? `classified offline; run 'pancode fleet nodes test ${node.id} --record'`)
				: verdict.reason;
		return {
			node,
			record,
			reason,
			checkedAt: record?.checkedAt ?? null,
			ageMs: age !== null && Number.isFinite(age) ? Math.max(0, age) : null,
			activeWorkers,
			lastSeenAt: newestIso(seenStamps),
			readiness,
		};
	});
}

export function fleetNode(id: string): FleetNodeSettings {
	const node = readSettings().fleet.nodes.find((item) => item.id === id);
	if (!node) throw new Error(`unknown fleet node '${id}'; use 'pancode fleet nodes list'`);
	return node;
}

export function addFleetNode(node: FleetNodeSettings): void {
	if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(node.id) || node.id === "local") {
		throw new Error("node id must use letters, numbers, underscores or hyphens; 'local' is reserved");
	}
	if (
		!node.host.trim() ||
		node.host.startsWith("-") ||
		/\s/u.test(node.host) ||
		[...node.host].some((char) => char.charCodeAt(0) < 32)
	) {
		throw new Error("host must be an SSH alias, hostname or address; use --user for the SSH user");
	}
	if (node.port !== undefined && (node.port < 1 || node.port > 65535)) throw new Error("port must be 1 through 65535");
	updateSettings((settings) => {
		if (settings.fleet.nodes.some((item) => item.id === node.id))
			throw new Error(`fleet node '${node.id}' already exists`);
		settings.fleet.nodes.push(node);
	});
}

export function removeFleetNode(id: string): void {
	updateSettings((settings) => {
		if (!settings.fleet.nodes.some((node) => node.id === id)) throw new Error(`unknown fleet node '${id}'`);
		if (settings.fleet.defaultNode === id)
			throw new Error(`node '${id}' is the standing fleet.defaultNode preference; clear that preference first`);
		const pins = Object.entries(settings.fleet.profiles)
			.filter(([, profile]) => profile.node === id)
			.map(([name]) => name);
		if (pins.length) throw new Error(`node '${id}' is pinned by profiles ${pins.join(", ")}; remove those pins first`);
		settings.fleet.nodes = settings.fleet.nodes.filter((node) => node.id !== id);
	});
}

/**
 * Resolve each pinned connection's credential the way a dispatch does (same order, same project-URL refusal, no stored
 * fallback), but never refresh an OAuth login or write credential state during diagnostics. Only connections this node is
 * pinned to carry credentials; a dispatch sends one connection's key, and a check must not send every key the operator
 * holds. Other connections, and connections that need no credential, get an anonymous probe.
 */
async function fleetPreflightConnections(nodeId: string): Promise<FleetPreflightConnection[]> {
	const registry = getRuntimeRegistry();
	registerBuiltinRuntimes(registry);
	const auth = openAuthStorage();
	const settings = readSettings();
	const pinned = new Set(
		Object.values(settings.fleet.profiles)
			.filter((profile) => profile.node === nodeId)
			.map((profile) => profile.connection),
	);
	if (settings.fleet.defaultNode === nodeId) pinned.add(settings.fleet.default.connection);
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

export async function testFleetNode(
	id: string,
	projectRoot = process.cwd(),
	options: FleetPreflightRunOptions & { record?: boolean; verifyProject?: boolean; sharedProbe?: boolean } = {},
): Promise<FleetPreflightRecord> {
	const node = fleetNode(id);
	const result = await runFleetNodePreflight(node, resolve(projectRoot), {
		...options,
		connections: options.connections ?? (await fleetPreflightConnections(id)),
	});
	if (result.ok && options.verifyProject !== false) {
		result.project = await verifyFleetProject(
			node,
			resolve(projectRoot),
			options.record === true || options.sharedProbe === true,
		);
		if (result.project.kind === "unverified") {
			result.ok = false;
			result.detail = result.project.reason;
		}
	}
	rejectSameMachineNodes([result]);
	if (options.record) recordFleetPreflight([result]);
	return result;
}

function machineHolders(excluded: ReadonlySet<string>): FleetPreflightRecord[] {
	const registered = new Set(readSettings().fleet.nodes.map((node) => node.id));
	return readFleetPreflightRecords().filter(
		(record) => record.ok && record.machine && registered.has(record.nodeId) && !excluded.has(record.nodeId),
	);
}

function sameMachineDetail(id: string, twin: string): string {
	return `node '${id}' is the same machine as node '${twin}', and two entries for one machine double its worker capacity; remove one of them`;
}

/** The other registered node with a passing record that already holds this machine, or null. */
export function sameMachineHolder(id: string, machine: string | null | undefined): string | null {
	if (!machine) return null;
	return machineHolders(new Set([id])).find((record) => record.machine === machine)?.nodeId ?? null;
}

/** Why another registered node with a passing record already holds this machine, or null. */
export function sameMachineConflict(id: string, machine: string | null | undefined): string | null {
	const twin = sameMachineHolder(id, machine);
	return twin === null ? null : sameMachineDetail(id, twin);
}

/**
 * Fails a passing check for a node whose machine another registered node already holds, because
 * two entries for one machine double its worker capacity. A node recorded earlier keeps the
 * machine; within one batch, such as a doctor sweep, the first node listed keeps it.
 */
export function rejectSameMachineNodes(records: FleetPreflightRecord[]): void {
	const holders = machineHolders(new Set(records.map((record) => record.nodeId)));
	for (const result of records) {
		if (!result.ok || !result.machine) continue;
		const twin = holders.find((record) => record.nodeId !== result.nodeId && record.machine === result.machine);
		if (twin === undefined) {
			holders.push(result);
			continue;
		}
		result.ok = false;
		result.detail = sameMachineDetail(result.nodeId, twin.nodeId);
	}
}
