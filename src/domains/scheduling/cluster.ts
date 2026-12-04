// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Fleet host registry: N machines become one addressable, pinnable capacity
 * pool. Host configuration comes from `fleet.hosts` in settings (read fresh
 * on every call so settings edits apply next dispatch); runtime state
 * (channel health and last-seen observations) lives here. Durable capacity
 * and admission draining are owned by the dispatch admission store.
 *
 * State semantics:
 *   - online   channel healthy as far as this registry knows. Hosts start
 *              online; dispatch eligibility additionally requires a passing
 *              doctor preflight (durable, checked at placement).
 *   - offline  classified dead after consecutive channel failures. Placement
 *              skips it; its in-flight runs are reaped for reroute by the
 *              dispatch domain. A later channel success restores it.
 *
 * Staleness is advisory: `lastSeenAt` records the last probe or worker
 * heartbeat, but an idle host is never auto-offlined for silence, because no
 * signal is expected from a host with no work.
 */

import type { FleetHostSettings } from "../../core/defaults.js";
import type { EventPayload } from "../../core/telemetry/events.js";
import type { LocalCapacity, LocalCapacityBound } from "./local-capacity.js";

export type FleetHostState = "online" | "offline";

export interface FleetHostSnapshot {
	id: string;
	host: string;
	kind: "local" | "ssh";
	state: FleetHostState;
	stateReason: string | null;
	activeWorkers: number;
	maxWorkers: number;
	/** What bound `maxWorkers`; null for SSH hosts, which declare their own. */
	capacityBound: LocalCapacityBound | null;
	labels: ReadonlyArray<string>;
	lastSeenAt: string | null;
	verification?: { ok: boolean; reason: string | null };
}

export interface FleetRegistry {
	/** True when at least one remote host is configured. */
	hasRemoteHosts(): boolean;
	/** All hosts, implicit local first, then declaration order. */
	list(): FleetHostSnapshot[];
	get(id: string): FleetHostSnapshot | null;
	/** Raw settings entry for a remote host; null for local/unknown ids. */
	config(id: string): FleetHostSettings | null;
	/** Record a probe or worker heartbeat for staleness display. */
	seen(id: string): void;
	/**
	 * Channel failure accounting. Consecutive failures at or beyond the death
	 * threshold classify the host offline. Returns the resulting state.
	 */
	recordChannelFailure(id: string, reason: string): FleetHostState;
	recordChannelSuccess(id: string): void;
	/**
	 * Attach the durable per-host usage source. The dispatch domain owns the
	 * capacity leases, so it binds the reader once at bundle construction; until
	 * then a snapshot reports zero rather than inventing a process-local count.
	 */
	bindActiveWorkers(source: (hostId: string) => number): void;
	/** Lease-derived active workers on one host; zero before a source is bound. */
	activeWorkers(hostId: string): number;
	/**
	 * Attach the fleet preflight verdict a remote host's snapshot reports. The
	 * dispatch domain owns the preflight records, so it binds the reader once at
	 * bundle construction; until then a snapshot carries no verification.
	 */
	bindPreflightVerdict(source: FleetPreflightVerdictSource): void;
}

/** The preflight verdict for one configured remote host, judged against a project root. */
export type FleetPreflightVerdictSource = (
	host: FleetHostSettings,
	projectRoot: string,
) => { ok: boolean; reason: string | null };

export const LOCAL_HOST_ID = "local";

/** Consecutive channel failures before a host is classified dead. */
const HOST_DEATH_FAILURE_THRESHOLD = 2;

interface HostRuntimeState {
	state: FleetHostState;
	stateReason: string | null;
	consecutiveFailures: number;
	lastSeenMs: number | null;
}

export interface FleetRegistryOptions {
	now?: () => number;
	/** Display-only limit for the implicit local host and what bound it. */
	localCapacity?: () => LocalCapacity;
	/** Durable lease-derived usage; never a process-local counter. */
	activeWorkers?: (hostId: string) => number;
	/** Invoked when a host transitions to offline or confirms online on a channel success. */
	onStateChange?: (change: EventPayload<"host.state_changed">) => void;
}

function freshState(): HostRuntimeState {
	return { state: "online", stateReason: null, consecutiveFailures: 0, lastSeenMs: null };
}

export function createFleetRegistry(
	getHosts: () => ReadonlyArray<FleetHostSettings>,
	options?: FleetRegistryOptions,
): FleetRegistry {
	const now = options?.now ?? (() => Date.now());
	const runtime = new Map<string, HostRuntimeState>();
	let activeWorkers = options?.activeWorkers;
	let preflightVerdict: FleetPreflightVerdictSource | undefined;

	function stateFor(id: string): HostRuntimeState {
		let state = runtime.get(id);
		if (!state) {
			state = freshState();
			runtime.set(id, state);
		}
		return state;
	}

	function snapshotFor(id: string, config: FleetHostSettings | null): FleetHostSnapshot {
		const state = stateFor(id);
		if (config === null) {
			const capacity = options?.localCapacity?.();
			return {
				id: LOCAL_HOST_ID,
				host: "localhost",
				kind: "local",
				state: state.state,
				stateReason: state.stateReason,
				activeWorkers: activeWorkers?.(LOCAL_HOST_ID) ?? 0,
				maxWorkers: capacity?.limit ?? Number.POSITIVE_INFINITY,
				capacityBound: capacity?.bound ?? null,
				labels: [],
				lastSeenAt: state.lastSeenMs !== null ? new Date(state.lastSeenMs).toISOString() : null,
			};
		}
		return {
			id: config.id,
			host: config.host,
			kind: "ssh",
			state: state.state,
			stateReason: state.stateReason,
			activeWorkers: activeWorkers?.(id) ?? 0,
			maxWorkers: config.maxWorkers,
			capacityBound: null,
			labels: [...(config.labels ?? [])],
			...(preflightVerdict !== undefined ? { verification: preflightVerdict(config, process.cwd()) } : {}),
			lastSeenAt: state.lastSeenMs !== null ? new Date(state.lastSeenMs).toISOString() : null,
		};
	}

	function findConfig(id: string): FleetHostSettings | null {
		return getHosts().find((host) => host.id === id) ?? null;
	}

	return {
		hasRemoteHosts() {
			return getHosts().length > 0;
		},
		list() {
			return [snapshotFor(LOCAL_HOST_ID, null), ...getHosts().map((host) => snapshotFor(host.id, host))];
		},
		get(id) {
			if (id === LOCAL_HOST_ID) return snapshotFor(LOCAL_HOST_ID, null);
			const config = findConfig(id);
			return config ? snapshotFor(id, config) : null;
		},
		config(id) {
			return id === LOCAL_HOST_ID ? null : findConfig(id);
		},
		seen(id) {
			stateFor(id).lastSeenMs = now();
		},
		recordChannelFailure(id, reason) {
			const state = stateFor(id);
			state.consecutiveFailures += 1;
			if (state.state === "online" && state.consecutiveFailures >= HOST_DEATH_FAILURE_THRESHOLD) {
				state.state = "offline";
				state.stateReason = `classified dead after ${state.consecutiveFailures} consecutive channel failures (${reason})`;
				options?.onStateChange?.({
					hostId: id,
					state: "offline",
					reason: state.stateReason,
				});
			}
			return state.state;
		},
		bindActiveWorkers(source) {
			activeWorkers = source;
		},
		activeWorkers(hostId) {
			return activeWorkers?.(hostId) ?? 0;
		},
		bindPreflightVerdict(source) {
			preflightVerdict = source;
		},
		recordChannelSuccess(id) {
			const state = stateFor(id);
			state.consecutiveFailures = 0;
			state.lastSeenMs = now();
			state.state = "online";
			state.stateReason = null;
			// Emit on every SSH channel success so another process's offline mark clears and lastSeenAt stays fresh.
			options?.onStateChange?.({
				hostId: id,
				state: "online",
				reason: null,
			});
		},
	};
}
