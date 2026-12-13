// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { canonicalEndpointUrl } from "../../core/endpoint-key.js";
import type { ConnectionStatus } from "./contract.js";
import {
	type DiscoveredEndpointSlots,
	readDiscoveredEndpointSlots,
	recordDiscoveredEndpointSlots,
} from "./endpoint-slots-store.js";
import { isModelRoutedRuntime } from "./model-routed-provider.js";
import type { ConnectionDescriptor } from "./types/connection-descriptor.js";
import type { RuntimeDescriptor } from "./types/runtime-descriptor.js";

/**
 * Where an endpoint's slot bound came from, weakest first.
 *
 * `discovered-prior` is a slot count a previous process probed and persisted
 * (endpoint-slots-store.ts). It outranks the blind local default because it is
 * evidence, and it yields to a probe this process ran because that evidence is
 * newer.
 */
export type EndpointCapacitySource =
	| "override"
	| "discovered"
	| "discovered-prior"
	| "local-native-default"
	| "runtime-default";

const COPILOT_SDK_RUNTIME = "copilot-sdk";
const COPILOT_SDK_KEY_PREFIX = `${COPILOT_SDK_RUNTIME}://`;

/**
 * Requests a copilot-sdk connection admits at once unless `maxConcurrentRequests`
 * says otherwise. Copilot serves each request in the cloud, so one seat
 * refused every dispatch from a Copilot chat to a Copilot worker: the
 * foreground stream held the only slot (TC-1 QL1).
 */
const COPILOT_SDK_DEFAULT_CONCURRENCY = 16;

export interface EndpointCapacity {
	key: string;
	label: string;
	limit: number;
	source: EndpointCapacitySource;
}

/** Endpoint priors keyed by canonical endpoint key. */
type EndpointSlotPriors = Readonly<Record<string, DiscoveredEndpointSlots>>;

/** Runtime ids whose request schedulers are intentionally not modeled as fixed local slots. */
const UNBOUNDED_LOCAL_NATIVE_RUNTIMES = new Set(["vllm", "sglang"]);

/**
 * Canonical identity of the inference scheduler behind a configured connection.
 * Scheme, normalized host and port, and normalized base path participate. DNS
 * aliases do not collapse because PanCode cannot prove they reach the same server.
 */
export function canonicalEndpointKey(value: ConnectionDescriptor | string): string | null {
	// A copilot-sdk connection has no URL; the seat behind the connection is its scheduler.
	if (typeof value !== "string" && value.runtime === COPILOT_SDK_RUNTIME && value.url === undefined)
		return `${COPILOT_SDK_KEY_PREFIX}${encodeURIComponent(value.id)}`;
	return canonicalEndpointUrl(typeof value === "string" ? value : value.url);
}

const MODEL_KEY_SEPARATOR = "#model=";

/**
 * The slot key optional work admits against. Behind a model router that
 * nothing bounds, the request's own model is the scheduler it competes with;
 * once the router carries a bound, every model behind it counts.
 */
export function backgroundSlotKey(
	connection: ConnectionDescriptor,
	wireModelId: string,
	bounded: (routerKey: string) => boolean,
): string | null {
	const router = canonicalEndpointKey(connection);
	const model = modelEndpointKey(connection, wireModelId);
	if (router === null || model === router) return router;
	return bounded(router) ? router : model;
}

/**
 * Slot identity of one model's requests on a connection: the endpoint key, with
 * the model appended behind a model router. Every stream counted
 * under a model key also counts under its router key (`countStream`), so a
 * reader keyed by the router URL, dispatch admission included, sees the same
 * totals it always did.
 */
export function modelEndpointKey(
	connection: ConnectionDescriptor,
	wireModelId: string | null | undefined,
): string | null {
	const key = canonicalEndpointKey(connection);
	if (key === null || !wireModelId || !isModelRoutedRuntime(connection.runtime)) return key;
	return `${key}${MODEL_KEY_SEPARATOR}${encodeURIComponent(wireModelId)}`;
}

/**
 * Occupancy one key competes with in `usage` (an `endpointCapacityUsage` or
 * local stream map). A model key counts its own streams plus any counted on
 * its router without a model: a request the host could not attribute may be
 * on this very model, so it still blocks optional work. Any other key reads
 * its own count, exactly as before.
 */
export function modelStreamUsage(usage: Readonly<Record<string, number>>, endpointKey: string): number {
	const router = routerEndpointKey(endpointKey);
	if (router === endpointKey) return usage[endpointKey] ?? 0;
	const prefix = `${router}${MODEL_KEY_SEPARATOR}`;
	let attributed = 0;
	for (const [key, count] of Object.entries(usage)) if (key.startsWith(prefix)) attributed += count;
	return (usage[endpointKey] ?? 0) + Math.max(0, (usage[router] ?? 0) - attributed);
}

/** The endpoint key a model key belongs to; any other key is its own. Canonical URLs never carry a fragment. */
export function routerEndpointKey(endpointKey: string): string {
	const index = endpointKey.indexOf(MODEL_KEY_SEPARATOR);
	return index < 0 ? endpointKey : endpointKey.slice(0, index);
}

/** Compact operator-facing identity. A non-root base path remains visible. */
export function endpointLabel(endpointKey: string): string {
	const index = endpointKey.indexOf(MODEL_KEY_SEPARATOR);
	if (index >= 0)
		return `${endpointLabel(endpointKey.slice(0, index))} ${decodeURIComponent(endpointKey.slice(index + MODEL_KEY_SEPARATOR.length))}`;
	try {
		const url = new URL(endpointKey);
		return `${url.host}${url.pathname === "/" ? "" : url.pathname}`;
	} catch {
		return endpointKey;
	}
}

/**
 * How a capacity denial tells the reader to raise the bound. A copilot-sdk key
 * is one connection, so the denial names it and its default; a URL endpoint may
 * serve several connections, so `urlRemedy` speaks of the connection that dispatched.
 */
export function maxConcurrentRequestsRemedy(endpointKey: string, urlRemedy: string): string {
	const router = routerEndpointKey(endpointKey);
	if (!router.startsWith(COPILOT_SDK_KEY_PREFIX)) return urlRemedy;
	const connectionId = decodeURIComponent(router.slice(COPILOT_SDK_KEY_PREFIX.length));
	return `set maxConcurrentRequests on connection '${connectionId}' above its default of ${COPILOT_SDK_DEFAULT_CONCURRENCY}`;
}

function positiveInteger(value: unknown): number | undefined {
	return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

/** The runtime facts capacity resolution needs; a full descriptor satisfies it. */
type EndpointRuntimeIdentity = Pick<RuntimeDescriptor, "id" | "tier">;

interface EndpointCapacityInput {
	connection: ConnectionDescriptor;
	/** Null when no runtime descriptor has resolved yet for `connection.runtime`. */
	runtime: EndpointRuntimeIdentity | null;
	/** Slot count a probe in this process discovered, if one has landed. */
	discoveredSlots?: number | undefined;
}

/**
 * Resolve one endpoint's concurrency bound.
 *
 * The order is the whole contract, because it is what makes the answer
 * independent of when it is asked:
 *
 *   1. `maxConcurrentRequests` on the connection. The operator said so.
 *   2. A probe this process ran.
 *   3. A probe a previous process ran and persisted, still inside its
 *      staleness bound and still describing the same runtime.
 *   4. The runtime default: sixteen requests for a copilot-sdk connection, else
 *      the conservative local-native default of one slot.
 *
 * Steps 2 and 3 answer with the same number for the same server, so a dispatch
 * typed one second after boot and one typed a minute later resolve identically.
 * Runtimes whose schedulers are not fixed local slots stay unbounded (null).
 */
export function endpointCapacityFor(
	input: EndpointCapacityInput,
	priors: EndpointSlotPriors = readDiscoveredEndpointSlots(),
): EndpointCapacity | null {
	const key = canonicalEndpointKey(input.connection);
	if (key === null) return null;
	const label = endpointLabel(key);
	const override = positiveInteger(input.connection.maxConcurrentRequests);
	if (override !== undefined) return { key, label, limit: override, source: "override" };
	// A model's parallelism is never evidence of a router-wide limit, even in a persisted prior.
	if (isModelRoutedRuntime(input.connection.runtime)) return null;
	const discovered = positiveInteger(input.discoveredSlots);
	if (discovered !== undefined) return { key, label, limit: discovered, source: "discovered" };
	const prior = priors[key];
	// A record written by another runtime describes another server that once
	// answered on this host and port, which is not evidence about this one.
	if (prior !== undefined && prior.runtimeId === (input.runtime?.id ?? input.connection.runtime)) {
		return { key, label, limit: prior.slots, source: "discovered-prior" };
	}
	if ((input.runtime?.id ?? input.connection.runtime) === COPILOT_SDK_RUNTIME)
		return { key, label, limit: COPILOT_SDK_DEFAULT_CONCURRENCY, source: "runtime-default" };
	if (input.runtime?.tier !== "local-native" || UNBOUNDED_LOCAL_NATIVE_RUNTIMES.has(input.runtime.id)) return null;
	return { key, label, limit: 1, source: "local-native-default" };
}

/** Resolve the endpoint bound from configuration, discovery, priors, or the local-native fallback. */
export function endpointCapacityForStatus(
	status: ConnectionStatus,
	priors: EndpointSlotPriors = readDiscoveredEndpointSlots(),
): EndpointCapacity | null {
	return endpointCapacityFor(
		{
			connection: status.connection,
			runtime: status.runtime ?? null,
			discoveredSlots: status.probeCapabilities?.parallelSlots,
		},
		priors,
	);
}

function sourceRank(source: EndpointCapacitySource): number {
	switch (source) {
		case "override":
			return 3;
		case "discovered":
			return 2;
		case "discovered-prior":
			return 1;
		default:
			return 0;
	}
}

/** Strongest evidence wins; among equals the smaller bound wins. */
function foldCapacity(capacities: Record<string, EndpointCapacity>, candidate: EndpointCapacity | null): void {
	if (candidate === null) return;
	const current = capacities[candidate.key];
	if (
		current === undefined ||
		sourceRank(candidate.source) > sourceRank(current.source) ||
		(sourceRank(candidate.source) === sourceRank(current.source) && candidate.limit < current.limit)
	) {
		capacities[candidate.key] = candidate;
	}
}

/** Resolve one conservative limit per scheduler, preferring an explicit override. */
export function endpointCapacitiesForStatuses(
	statuses: ReadonlyArray<ConnectionStatus>,
): Readonly<Record<string, EndpointCapacity>> {
	const priors = readDiscoveredEndpointSlots();
	const capacities: Record<string, EndpointCapacity> = {};
	for (const status of statuses) foldCapacity(capacities, endpointCapacityForStatus(status, priors));
	return capacities;
}

/**
 * Every endpoint the configured fleet can reach, whether or not a probe has
 * built a status for it yet.
 *
 * Resolving from `statuses` alone made the endpoint set depend on how far
 * provider startup had progressed. An endpoint missing from that set carries no
 * limit, and a capacity check with no limit is not a conservative check, it is
 * no check: a plan needing two slots on a one-slot server was admitted whole
 * when it was typed before the provider domain had finished building statuses,
 * and denied afterwards. Configured connections fill the gap so the set is the same
 * at both moments.
 */
export function resolveEndpointCapacities(input: {
	statuses: ReadonlyArray<ConnectionStatus>;
	connections?: ReadonlyArray<ConnectionDescriptor>;
	runtimeFor?: (runtimeId: string) => EndpointRuntimeIdentity | null | undefined;
}): Readonly<Record<string, EndpointCapacity>> {
	const priors = readDiscoveredEndpointSlots();
	const capacities: Record<string, EndpointCapacity> = {};
	const covered = new Set<string>();
	for (const status of input.statuses) {
		covered.add(status.connection.id);
		foldCapacity(capacities, endpointCapacityForStatus(status, priors));
		foldModelCapacities(
			capacities,
			status.connection,
			status.runtime?.id ?? status.connection.runtime,
			status.probeModelCapabilities,
			priors,
		);
	}
	for (const connection of input.connections ?? []) {
		if (covered.has(connection.id)) continue;
		const runtime = input.runtimeFor?.(connection.runtime) ?? null;
		foldCapacity(capacities, endpointCapacityFor({ connection, runtime }, priors));
		foldModelCapacities(capacities, connection, runtime?.id ?? connection.runtime, null, priors);
	}
	return capacities;
}

/**
 * Per-model concurrency bounds behind a model router (`router#model=<id>`).
 * Keeping these on the model key leaves the router key unbounded unless the
 * operator set `maxConcurrentRequests`, so distinct upstream servers behind one
 * LiteLLM gateway keep their own discovered slot counts instead of collapsing
 * onto one shared router bound or falling back to a blind 1-slot default.
 */
function foldModelCapacities(
	capacities: Record<string, EndpointCapacity>,
	connection: ConnectionDescriptor,
	runtimeId: string | undefined,
	probeModelCapabilities: ConnectionStatus["probeModelCapabilities"] | undefined,
	priors: EndpointSlotPriors,
): void {
	if (!isModelRoutedRuntime(connection.runtime) || runtimeId === undefined) return;
	const routerKey = canonicalEndpointKey(connection);
	if (routerKey === null) return;
	const prefix = `${routerKey}${MODEL_KEY_SEPARATOR}`;
	for (const prior of Object.values(priors)) {
		if (!prior.endpointKey.startsWith(prefix) || prior.runtimeId !== runtimeId) continue;
		foldCapacity(capacities, {
			key: prior.endpointKey,
			label: endpointLabel(prior.endpointKey),
			limit: prior.slots,
			source: "discovered-prior",
		});
	}
	if (probeModelCapabilities === null || probeModelCapabilities === undefined) return;
	for (const [modelId, caps] of Object.entries(probeModelCapabilities)) {
		const slots = positiveInteger(caps.parallelSlots);
		if (slots === undefined) continue;
		const key = modelEndpointKey(connection, modelId);
		if (key === null || key === routerKey) continue;
		foldCapacity(capacities, { key, label: endpointLabel(key), limit: slots, source: "discovered" });
	}
}

/**
 * Persist what a live probe just learned about this connection's endpoint (and
 * any per-model upstream slots behind a model router) so the next process
 * starts with the count instead of the blind default. A status with no probed
 * slot count writes nothing: absence is not an observation, and overwriting a
 * good record with silence would lose the fact this exists to keep.
 */
export async function recordEndpointSlotsFromStatus(
	status: ConnectionStatus,
	options?: { nowMs?: number; onError?: (error: unknown) => void },
): Promise<void> {
	const key = canonicalEndpointKey(status.connection);
	const runtimeId = status.runtime?.id ?? status.connection.runtime;
	if (key === null || runtimeId === undefined) return;
	const entries: Array<{ endpointKey: string; runtimeId: string; slots: number }> = [];
	const slots = positiveInteger(status.probeCapabilities?.parallelSlots);
	if (slots !== undefined) entries.push({ endpointKey: key, runtimeId, slots });
	if (isModelRoutedRuntime(status.connection.runtime) && status.probeModelCapabilities) {
		for (const [modelId, caps] of Object.entries(status.probeModelCapabilities)) {
			const modelSlots = positiveInteger(caps.parallelSlots);
			if (modelSlots === undefined) continue;
			const mKey = modelEndpointKey(status.connection, modelId);
			if (mKey !== null && mKey !== key) entries.push({ endpointKey: mKey, runtimeId, slots: modelSlots });
		}
	}
	for (const entry of entries) await recordDiscoveredEndpointSlots(entry, options);
}

/**
 * The orchestrator's own request lives only in this process. It deliberately
 * never enters dispatch-admission.json because process exit releases it.
 */
const foregroundStreams = new Map<string, number>();

/**
 * Background-stream keys that a foreground claim on `endpointKey` can preempt:
 * a hold admitted against the whole router yields to any of its models, and an
 * unattributed router claim may collide with any model behind it.
 */
function affectedBackgroundKeys(endpointKey: string): string[] {
	const router = routerEndpointKey(endpointKey);
	return router === endpointKey
		? [endpointKey, ...[...backgroundStreams.keys()].filter((key) => routerEndpointKey(key) === endpointKey)]
		: [endpointKey, router];
}

/**
 * Hold one slot for a request the operator is waiting on. A background memory
 * hold on the same endpoint that no longer fits its admitted bound is
 * preempted in the same synchronous step, so a one-slot server yields to the
 * foreground instead of making it queue behind optional work.
 */
export function registerForegroundStream(endpointKey: string): () => void {
	const release = countStream(endpointKey);
	for (const key of new Set(affectedBackgroundKeys(endpointKey))) preemptBackgroundStreams(key);
	return release;
}

/** Active, unpreempted background holds that a foreground claim on `endpointKey` would preempt. */
export function backgroundStreamUsage(endpointKey: string): number {
	let count = 0;
	for (const key of new Set(affectedBackgroundKeys(endpointKey))) {
		const holders = backgroundStreams.get(key);
		if (holders === undefined) continue;
		for (const holder of holders) if (!holder.preempted) count += 1;
	}
	return count;
}

export function foregroundStreamUsage(): Readonly<Record<string, number>> {
	return Object.fromEntries(foregroundStreams);
}

/**
 * The slot bound background memory admits against on one endpoint.
 *
 * Dispatch treats an endpoint with no resolved capacity as unbounded, which is
 * right for a worker the operator asked for. A background memory step is
 * optional, so here an endpoint is one slot unless an operator override or a
 * discovered slot count (this process's probe or a persisted prior) proves
 * more. A runtime tier or scheduler name is not reported free-slot evidence.
 */
export function backgroundMemoryAdmissionLimit(capacity: EndpointCapacity | null | undefined): number {
	return capacity?.limit ?? 1;
}

interface BackgroundStreamHolder {
	limit: number;
	preempt: () => void;
	preempted: boolean;
}

const backgroundStreams = new Map<string, BackgroundStreamHolder[]>();

/**
 * Hold one endpoint slot for an optional background request.
 *
 * The slot counts in the same per-process usage every admission reader sees,
 * so dispatch and the next memory admission both observe it. Unlike a
 * foreground hold it is preemptible: a foreground claim that pushes the
 * endpoint past the bound this request was admitted under calls `preempt`, and
 * the slot stays counted until the caller releases it after its transport has
 * actually settled. Releasing on the preempt signal would report a server slot
 * as free while it may still be finishing the aborted prefill.
 */
export function registerBackgroundStream(
	endpointKey: string,
	options: { limit: number; preempt: () => void },
): () => void {
	const release = countStream(endpointKey);
	const holder: BackgroundStreamHolder = { limit: options.limit, preempt: options.preempt, preempted: false };
	const holders = backgroundStreams.get(endpointKey) ?? [];
	holders.push(holder);
	backgroundStreams.set(endpointKey, holders);
	let held = true;
	return () => {
		if (!held) return;
		held = false;
		const current = backgroundStreams.get(endpointKey)?.filter((candidate) => candidate !== holder) ?? [];
		if (current.length === 0) backgroundStreams.delete(endpointKey);
		else backgroundStreams.set(endpointKey, current);
		release();
	};
}

/** Newest background holds yield first, until local usage fits every remaining holder's bound. */
function preemptBackgroundStreams(endpointKey: string): void {
	const holders = backgroundStreams.get(endpointKey);
	if (holders === undefined) return;
	const used = modelStreamUsage(Object.fromEntries(foregroundStreams), endpointKey);
	let yielded = 0;
	for (let index = holders.length - 1; index >= 0; index -= 1) {
		const holder = holders[index];
		if (holder === undefined || holder.preempted) {
			if (holder?.preempted) yielded += 1;
			continue;
		}
		if (used - yielded <= holder.limit) continue;
		holder.preempted = true;
		yielded += 1;
		try {
			holder.preempt();
		} catch {
			// A failing preempt callback must not stop the foreground request that claimed the slot.
		}
	}
}

function countStream(endpointKey: string): () => void {
	const router = routerEndpointKey(endpointKey);
	const keys = router === endpointKey ? [endpointKey] : [endpointKey, router];
	for (const key of keys) foregroundStreams.set(key, (foregroundStreams.get(key) ?? 0) + 1);
	let held = true;
	return () => {
		if (!held) return;
		held = false;
		for (const key of keys) {
			const next = (foregroundStreams.get(key) ?? 1) - 1;
			if (next <= 0) foregroundStreams.delete(key);
			else foregroundStreams.set(key, next);
		}
	};
}
