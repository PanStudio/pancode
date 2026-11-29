// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { Api, Model } from "@earendil-works/pi-ai";

import type { ModelAdmissionReporter } from "../../core/model-admission.js";
import { residencyConnectionKey } from "../../core/residency-connection-key.js";
import {
	invalidateLmStudioCatalog,
	type LmStudioLoadedInstance,
	listLmStudioModels,
	lmStudioRootUrl,
	loadedContextLength,
	requestLmStudioJson,
	resolveLmStudioInstance,
} from "../../domains/providers/runtimes/common/lmstudio-http.js";
import type { ConnectionDescriptor } from "../../domains/providers/types/connection-descriptor.js";
import { forgetPancodeLoad, leasePancodeModel, pancodeOwnership, recordPancodeLoad } from "./lmstudio-ownership.js";
import { coResidentContextCeiling, fitLoadContextLength } from "./lmstudio-residency.js";
import {
	declareRuntimeNoticeProducer,
	emitResidencyMutation,
	markPancodeLoaded,
	reconcileResidency,
	residencyManagedFor,
} from "./residency.js";
import { withResidencyLock } from "./residency-lock.js";
import type { ResidentModelInfo } from "./resident-models.js";

interface LmStudioModelMetadata {
	pancode?: {
		connectionId: string;
		runtimeId: string;
		lifecycle?: "user-managed" | "pancode-managed";
		lmstudio?: ConnectionDescriptor["lmstudio"];
		lmstudioDefaultModel?: string;
	};
}

const ownedInstancesByConnection = new Map<string, Set<string>>();

function ownedInstances(connectionKey: string): Set<string> {
	let owned = ownedInstancesByConnection.get(connectionKey);
	if (!owned) {
		owned = new Set<string>();
		ownedInstancesByConnection.set(connectionKey, owned);
	}
	return owned;
}

function responseInstanceId(data: unknown): string | undefined {
	if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
	const id = (data as { instance_id?: unknown }).instance_id;
	return typeof id === "string" && id.trim().length > 0 ? id.trim() : undefined;
}

function metadata(model: Model<Api>): NonNullable<LmStudioModelMetadata["pancode"]> | undefined {
	return (model as Model<Api> & LmStudioModelMetadata).pancode;
}

function connectionForModel(model: Model<"openai-completions">): ConnectionDescriptor | null {
	const info = metadata(model);
	if (info?.runtimeId !== "lmstudio" || !model.baseUrl) return null;
	const load = effectiveLmStudioLoad(info.lmstudio, model.id);
	const lmstudio = info.lmstudio ? { ...info.lmstudio, ...(load ? { load } : {}) } : undefined;
	return {
		id: info.connectionId,
		runtime: "lmstudio",
		url: lmStudioRootUrl(model.baseUrl),
		defaultModel: info.lmstudioDefaultModel ?? model.id,
		...(model.headers ? { auth: { headers: model.headers } } : {}),
		...(info.lifecycle ? { lifecycle: info.lifecycle } : {}),
		...(lmstudio ? { lmstudio } : {}),
	};
}

type LmStudioLoad = NonNullable<NonNullable<ConnectionDescriptor["lmstudio"]>["load"]>;

/** Each load profile field and the key LM Studio's load body and instance config use for it. */
const LOAD_WIRE_KEYS = [
	["contextLength", "context_length"],
	["flashAttention", "flash_attention"],
	["evalBatchSize", "eval_batch_size"],
	["numExperts", "num_experts"],
	["offloadKvCacheToGpu", "offload_kv_cache_to_gpu"],
	["parallel", "parallel"],
	["speculativeDraftMaxTokens", "speculative_draft_max_tokens"],
] as const satisfies ReadonlyArray<readonly [keyof LmStudioLoad, string]>;

/** The connection's load profile with the selected model's override on top. */
export function effectiveLmStudioLoad(
	settings: ConnectionDescriptor["lmstudio"] | undefined,
	modelId: string,
): LmStudioLoad | undefined {
	const merged = { ...(settings?.load ?? {}), ...(settings?.models?.[modelId]?.load ?? {}) };
	return Object.keys(merged).length > 0 ? merged : undefined;
}

/** Whether the operator pinned this model's context in `lmstudio.models[id].load`, rather than inheriting it. */
function hasExplicitLmStudioContext(settings: ConnectionDescriptor["lmstudio"] | undefined, modelId: string): boolean {
	return settings?.models?.[modelId]?.load?.contextLength !== undefined;
}

function lmStudioLoadBody(modelKey: string, settings: LmStudioLoad): Record<string, unknown> {
	const body: Record<string, unknown> = { model: modelKey, echo_load_config: true };
	for (const [field, wire] of LOAD_WIRE_KEYS) {
		if (settings[field] !== undefined) body[wire] = settings[field];
	}
	return body;
}

/**
 * Where a loaded instance's config differs from the load PanCode would issue, as
 * `key loaded to wanted` lines. A key the instance config does not report cannot be
 * verified and counts as matching, so an unreported field never forces a reload loop.
 */
export function lmStudioLoadDrift(body: Record<string, unknown>, config: Readonly<Record<string, unknown>>): string[] {
	const drift: string[] = [];
	for (const [, wire] of LOAD_WIRE_KEYS) {
		const wanted = body[wire];
		const loaded = config[wire];
		if (wanted === undefined || loaded === undefined || loaded === wanted) continue;
		drift.push(`${wire} ${String(loaded)} to ${String(wanted)}`);
	}
	return drift;
}

async function post(
	connection: ConnectionDescriptor,
	path: string,
	body: Record<string, unknown>,
	apiKey: string | undefined,
	signal: AbortSignal | undefined,
): Promise<unknown> {
	const headers = new Headers(connection.auth?.headers);
	headers.set("content-type", "application/json");
	if (apiKey?.trim() && !headers.has("authorization")) headers.set("authorization", `Bearer ${apiKey.trim()}`);
	invalidateLmStudioCatalog(connection);
	const response = await requestLmStudioJson(
		`${lmStudioRootUrl(connection.url ?? "")}${path}`,
		{ method: "POST", headers, body: JSON.stringify(body) },
		path === "/api/v1/models/load" ? 120_000 : 5_000,
		signal,
	);
	if (!response.ok) throw new Error(response.error ?? `LM Studio ${path} returned HTTP ${response.status}`);
	invalidateLmStudioCatalog(connection);
	return response.data;
}

/** Unload one instance whoever loaded it. Only a load-profile mismatch on a managed connection reaches this. */
async function unloadInstance(
	connection: ConnectionDescriptor,
	connectionKey: string,
	instanceId: string,
	apiKey: string | undefined,
	signal: AbortSignal | undefined,
): Promise<void> {
	await post(connection, "/api/v1/models/unload", { instance_id: instanceId }, apiKey, signal);
	ownedInstances(connectionKey).delete(instanceId);
	await forgetPancodeLoad(connectionKey, instanceId);
}

async function unloadOwnedInstance(
	connection: ConnectionDescriptor,
	connectionKey: string,
	instanceId: string,
	apiKey: string | undefined,
	signal: AbortSignal | undefined,
): Promise<boolean> {
	const owned = ownedInstances(connectionKey);
	if (!owned.has(instanceId)) return false;
	await post(connection, "/api/v1/models/unload", { instance_id: instanceId }, apiKey, signal);
	owned.delete(instanceId);
	await forgetPancodeLoad(connectionKey, instanceId);
	return true;
}

/** The load config LM Studio echoes for a load, empty when the server version does not echo one. */
function echoedLoadConfig(data: unknown): Readonly<Record<string, unknown>> {
	const config = (data as { load_config?: unknown } | null)?.load_config;
	return config !== null && typeof config === "object" && !Array.isArray(config)
		? (config as Record<string, unknown>)
		: {};
}

async function loadOwnedInstance(
	connection: ConnectionDescriptor,
	connectionKey: string,
	body: Record<string, unknown>,
	apiKey: string | undefined,
	signal: AbortSignal | undefined,
	requestModel?: Model<"openai-completions">,
): Promise<{ instanceId: string | undefined; config: Readonly<Record<string, unknown>> }> {
	const data = await post(connection, "/api/v1/models/load", body, apiKey, signal);
	const config = echoedLoadConfig(data);
	if (requestModel) capToLoadedContext(requestModel, config.context_length);
	const instanceId = responseInstanceId(data);
	if (instanceId) {
		ownedInstances(connectionKey).add(instanceId);
		if (typeof body.model === "string") {
			markPancodeLoaded(connectionKey, body.model);
			await recordPancodeLoad(connectionKey, instanceId, body.model);
		}
	}
	return { instanceId, config };
}

/** A load body that recreates one instance from the load config the server reported for it. */
function restoreLoadBody(modelKey: string, config: Readonly<Record<string, unknown>>): Record<string, unknown> {
	const body: Record<string, unknown> = { model: modelKey, echo_load_config: true };
	for (const [, key] of LOAD_WIRE_KEYS) {
		if (config[key] !== undefined) body[key] = config[key];
	}
	return body;
}

/** An instance a load-profile reload unloaded, kept so a failed replacement can put it back. */
interface ReplacedInstance {
	modelKey: string;
	instance: LmStudioLoadedInstance;
	/** PanCode loaded it, so the restored copy is PanCode-owned too; another client's stays that client's. */
	owned: boolean;
}

/**
 * Put back an instance a profile reload unloaded once the replacement load failed, so a working server
 * is not left empty. A replacement that landed anyway (a load that outlived its timeout) is kept as is.
 */
async function restoreReplacedInstance(
	connection: ConnectionDescriptor,
	connectionKey: string,
	replaced: ReplacedInstance,
	apiKey: string | undefined,
): Promise<{ window: number | undefined; instanceId?: string; error?: string }> {
	try {
		const catalog = await listLmStudioModels(
			connection,
			{ credentialsPresent: new Set<string>(), httpTimeoutMs: 5_000, ...(apiKey ? { authToken: apiKey } : {}) },
			0,
		);
		const landed = catalog.ok
			? catalog.models.find((entry) => entry.key === replaced.modelKey)?.loadedInstances[0]
			: undefined;
		if (landed) return { window: loadedContextLength(landed), instanceId: landed.id };
		const body = restoreLoadBody(replaced.modelKey, replaced.instance.config);
		let config: Readonly<Record<string, unknown>>;
		let instanceId: string | undefined;
		if (replaced.owned) {
			({ config, instanceId } = await loadOwnedInstance(connection, connectionKey, body, apiKey, undefined));
		} else {
			const data = await post(connection, "/api/v1/models/load", body, apiKey, undefined);
			config = echoedLoadConfig(data);
			instanceId = responseInstanceId(data);
		}
		const window = config.context_length ?? replaced.instance.config.context_length;
		return {
			window: typeof window === "number" && Number.isFinite(window) ? window : undefined,
			...(instanceId !== undefined ? { instanceId } : {}),
		};
	} catch (error) {
		return { window: undefined, error: error instanceof Error ? error.message : String(error) };
	}
}

/**
 * Pins LM Studio loaded but not as asked, keyed by connection, model, and the drift the instance shows
 * (`context_length 65536 to 880000`). The drift text carries both the pin and the server's result, so
 * a changed pin or a reloaded instance is a new key. Without this, a server that caps a load below
 * the pin leaves every later turn drifted and reloads the model each time. Per process is enough.
 */
const unmetLoadPins = new Set<string>();

function unmetLoadPinKey(connectionKey: string, modelKey: string, drift: readonly string[]): string {
	return `${connectionKey}|${modelKey}|${drift.join(",")}`;
}

function capToLoadedContext(model: Model<"openai-completions">, window: unknown): void {
	if (typeof window === "number" && Number.isFinite(window) && window > 0) {
		model.contextWindow = Math.min(model.contextWindow > 0 ? model.contextWindow : window, window);
	}
}

/**
 * Residency runs before every request, and the same co-residency facts held
 * every turn, so the peer warning printed once per turn (issue #185). Each
 * distinct fact is said once per process; a new connection, model, or peer set is
 * a new fact.
 */
const announcedResidencyFacts = new Set<string>();

const emitResidencyNotice = declareRuntimeNoticeProducer("lmstudio-residency", ["co-resident", "stress", "swap"]);

function emitResidencyNoticeOnce(key: string, notice: Parameters<typeof emitResidencyNotice>[0]): void {
	if (announcedResidencyFacts.has(key)) return;
	announcedResidencyFacts.add(key);
	emitResidencyNotice(notice);
}

/** The instance a request should name, and the lease that keeps other PanCode processes from releasing it. */
interface LmStudioResidency {
	wireModelId: string;
	/** Ends this process's use of the model. Call it when the stream ends, success or not. */
	release(): Promise<void>;
}

const NO_LEASE = (): Promise<void> => Promise.resolve();

function unleased(wireModelId: string): LmStudioResidency {
	return { wireModelId, release: NO_LEASE };
}

interface LmStudioResidencyOptions {
	apiKey?: string;
	signal?: AbortSignal;
	onAdmission?: ModelAdmissionReporter | undefined;
}

export async function ensureLmStudioResidency(
	model: Model<"openai-completions">,
	options: LmStudioResidencyOptions = {},
): Promise<LmStudioResidency> {
	const info = metadata(model);
	const load = effectiveLmStudioLoad(info?.lmstudio, model.id);
	if (
		info?.runtimeId === "lmstudio" &&
		model.baseUrl &&
		residencyManagedFor(info.lifecycle) &&
		load &&
		Object.keys(load).length > 0
	) {
		// Read the catalog after taking the lock so concurrent loads reuse the new instance.
		return withResidencyLock(
			residencyConnectionKey("lmstudio", lmStudioRootUrl(model.baseUrl)),
			() => ensureLmStudioResidencyUnlocked(model, options),
			options.signal,
			{ wants: model.id, report: options.onAdmission },
		);
	}
	return ensureLmStudioResidencyUnlocked(model, options);
}

async function ensureLmStudioResidencyUnlocked(
	model: Model<"openai-completions">,
	options: LmStudioResidencyOptions = {},
): Promise<LmStudioResidency> {
	const connection = connectionForModel(model);
	if (!connection) return unleased(model.id);
	const info = metadata(model);
	if (!info) return unleased(model.id);
	options.signal?.throwIfAborted();
	const managed = residencyManagedFor(info.lifecycle);
	const load = connection.lmstudio?.load;
	const explicitLoad = managed && load !== undefined && Object.keys(load).length > 0;
	const ctx = {
		credentialsPresent: new Set<string>(),
		httpTimeoutMs: 5_000,
		...(options.apiKey ? { authToken: options.apiKey } : {}),
		...(options.signal ? { signal: options.signal } : {}),
	};
	const catalog = await listLmStudioModels(connection, ctx, explicitLoad ? 0 : 3000);
	if (!catalog.ok) {
		if (!explicitLoad) return unleased(model.id);
		throw new Error(catalog.error ?? "LM Studio model listing failed");
	}
	const resolution = resolveLmStudioInstance(connection, catalog.models, model.id, info.lmstudioDefaultModel);
	if (resolution.state === "unknown") {
		if (!explicitLoad) return unleased(model.id);
		const resident = catalog.models.flatMap((entry) => entry.loadedInstances.map((instance) => instance.id));
		throw new Error(
			`LM Studio connection '${info.connectionId}' does not advertise model '${model.id}'. Resident instances: ${resident.length > 0 ? resident.join(", ") : "none"}. Configure an explicit LM Studio load before requesting an unlisted model.`,
		);
	}
	if (resolution.wireModelId !== model.id) {
		emitResidencyNoticeOnce(`resolved|${info.connectionId}|${model.id}|${resolution.wireModelId}`, {
			kind: "co-resident",
			level: "info",
			connectionId: info.connectionId,
			runtimeId: "lmstudio",
			model: model.id,
			message: `LM Studio resolved '${model.id}' to loaded instance '${resolution.wireModelId}' on connection '${info.connectionId}'.`,
			detail: { requestedModel: model.id, wireModel: resolution.wireModelId },
		});
	}
	if (resolution.peerConnections.length > 0) {
		const peers = resolution.peerConnections.join(", ");
		const requested = resolution.wireModelId === model.id ? "" : ` (requested '${model.id}')`;
		emitResidencyNoticeOnce(`peer|${info.connectionId}|${model.id}|${resolution.wireModelId}|${peers}`, {
			kind: "co-resident",
			level: "warning",
			connectionId: info.connectionId,
			runtimeId: "lmstudio",
			model: resolution.wireModelId,
			message: `LM Studio instance '${resolution.wireModelId}'${requested} is also loaded on ${peers}; a request may be served by that LM Link peer, and the footer and usage ledger name the id that answered when it differs.`,
			detail: { requestedModel: model.id, wireModel: resolution.wireModelId, peerConnections: peers },
		});
	}
	const keepLoaded = (): string => {
		capToLoadedContext(model, loadedContextLength(resolution.instance));
		return resolution.wireModelId;
	};
	if (!explicitLoad || !load || catalog.tier !== "0.4+") {
		// LM Studio loads this one just in time, so the catalog just read is the last word before the wait.
		if (!resolution.instance) options.onAdmission?.({ stage: "cold", state: "absent" });
		return unleased(keepLoaded());
	}
	const modelKey = resolution.model?.key ?? model.id;
	let instances = catalog.models.flatMap((entry) =>
		entry.loadedInstances.map((instance) => ({ modelKey: entry.key, identifier: instance.id, instance })),
	);
	const connectionKey = residencyConnectionKey("lmstudio", connection.url ?? model.baseUrl);
	const contextLength = load.contextLength;
	const explicitContext = hasExplicitLmStudioContext(info.lmstudio, model.id);
	const ownership = await pancodeOwnership(connectionKey);
	let replaced: ReplacedInstance | undefined;
	let replacedDrift: string[] = [];
	// Taken while the residency lock is still held, so no other process releases the model in between.
	const leased = async (wireModelId: string): Promise<LmStudioResidency> => ({
		wireModelId,
		release: await leasePancodeModel(connectionKey, modelKey),
	});
	if (resolution.instance) {
		// Another client's just-in-time load takes the server's GUI defaults. The operator's
		// profile is the contract on a managed connection, so a drifted instance is reloaded.
		const wanted = lmStudioLoadBody(modelKey, load);
		if (contextLength !== undefined) {
			wanted.context_length = fitLoadContextLength({
				requested: contextLength,
				resident: instances,
				keepModelId: modelKey,
				ceiling: coResidentContextCeiling(),
				explicit: explicitContext,
			}).contextLength;
		}
		const drift = lmStudioLoadDrift(wanted, resolution.instance.config);
		if (drift.length === 0) return leased(keepLoaded());
		// The server already answered this pin with this result; another reload would only repeat it.
		if (unmetLoadPins.has(unmetLoadPinKey(connectionKey, modelKey, drift))) return leased(keepLoaded());
		if (ownership.leased.has(modelKey)) {
			// Another PanCode request is streaming on this instance; reloading would fail it.
			emitResidencyNoticeOnce(`busy-drift|${info.connectionId}|${modelKey}|${drift.join(",")}`, {
				kind: "stress",
				level: "warning",
				connectionId: info.connectionId,
				runtimeId: "lmstudio",
				model: modelKey,
				message: `'${modelKey}' on connection '${info.connectionId}' differs from its load profile (${drift.join(", ")}) but another PanCode request is using it; PanCode reloads it on a later turn once it is idle.`,
			});
			return leased(keepLoaded());
		}
		const stale = resolution.instance.id;
		const staleOwned =
			ownedInstances(connectionKey).has(stale) || ownership.loads.some((record) => record.instanceId === stale);
		options.onAdmission?.({ stage: "unloading", model: modelKey });
		await unloadInstance(connection, connectionKey, stale, options.apiKey, options.signal);
		replaced = { modelKey, instance: resolution.instance, owned: staleOwned };
		replacedDrift = drift;
		instances = instances.filter((entry) => entry.identifier !== stale);
		emitResidencyMutation({
			connectionKey,
			connectionId: info.connectionId,
			runtimeId: "lmstudio",
			model: modelKey,
			operation: "evict",
		});
		emitResidencyNotice({
			kind: "swap",
			level: "info",
			connectionId: info.connectionId,
			runtimeId: "lmstudio",
			model: modelKey,
			message: `reloading '${modelKey}' on connection '${info.connectionId}' to match its load profile: ${drift.join(", ")}`,
			detail: { instance: stale, drift: drift.join("; ") },
		});
	}
	// LM Studio answers an oversubscribed card by offloading to CPU rather than refusing the load, so a
	// co-resident load is never tested by a capacity error. Release what PanCode loaded earlier on this
	// server, from any PanCode process, before loading; a model another PanCode process is streaming on stays.
	const residentIds = new Set(instances.map((entry) => entry.identifier));
	for (const record of ownership.loads) {
		if (!residentIds.has(record.instanceId)) await forgetPancodeLoad(connectionKey, record.instanceId);
	}
	const recorded = new Set(ownership.loads.map((record) => record.instanceId));
	for (const entry of [...instances]) {
		if (entry.modelKey === modelKey || !recorded.has(entry.identifier) || ownership.leased.has(entry.modelKey)) {
			continue;
		}
		options.onAdmission?.({ stage: "switching", from: entry.modelKey, to: modelKey });
		await unloadInstance(connection, connectionKey, entry.identifier, options.apiKey, options.signal);
		instances = instances.filter((resident) => resident.identifier !== entry.identifier);
		emitResidencyMutation({
			connectionKey,
			connectionId: info.connectionId,
			runtimeId: "lmstudio",
			model: entry.modelKey,
			operation: "evict",
		});
		emitResidencyNotice({
			kind: "swap",
			level: "info",
			connectionId: info.connectionId,
			runtimeId: "lmstudio",
			model: entry.modelKey,
			message: `unloading '${entry.modelKey}', which PanCode loaded earlier on connection '${info.connectionId}', before loading '${modelKey}'`,
			detail: { instance: entry.identifier, replacement: modelKey },
		});
	}
	const plan = await reconcileResidency({
		connectionKey,
		connectionId: info.connectionId,
		runtimeId: "lmstudio",
		keepModelId: modelKey,
		managed,
		strategy: "jit",
		ttlMs: 0, // The fresh catalog, not a previous load attempt, determines residency.
		...(options.signal ? { signal: options.signal } : {}),
		onAdmission: options.onAdmission,
		...(contextLength !== undefined ? { contextLength } : {}),
		...(model.contextWindow > 0 ? { modelMaxContext: model.contextWindow } : {}),
		listResident: async () => [...new Set(instances.map((entry) => entry.modelKey))].map((modelId) => ({ modelId })),
		unload: async (id) => {
			const released = new Set<string>();
			for (const entry of instances.filter((resident) => resident.modelKey === id)) {
				if (await unloadOwnedInstance(connection, connectionKey, entry.identifier, options.apiKey, options.signal)) {
					released.add(entry.identifier);
				}
			}
			instances = instances.filter((resident) => !released.has(resident.identifier));
		},
	});
	let body = lmStudioLoadBody(modelKey, load);
	if (load.contextLength !== undefined) {
		const fit = fitLoadContextLength({
			requested: load.contextLength,
			resident: instances,
			keepModelId: modelKey,
			ceiling: coResidentContextCeiling(),
			explicit: explicitContext,
		});
		body = { ...body, context_length: fit.contextLength };
		if (fit.clampedFrom !== undefined) {
			emitResidencyNotice({
				kind: "stress",
				level: "warning",
				connectionId: info.connectionId,
				runtimeId: "lmstudio",
				model: model.id,
				message: `loading '${model.id}' alongside ${fit.neighbours.join(", ")}: context clamped ${fit.clampedFrom} to ${fit.contextLength} tokens`,
				detail: { requestedContext: fit.clampedFrom, loadContext: fit.contextLength },
			});
		} else if (fit.aboveCeiling !== undefined) {
			emitResidencyNotice({
				kind: "stress",
				level: "warning",
				connectionId: info.connectionId,
				runtimeId: "lmstudio",
				model: model.id,
				message: `loading '${model.id}' alongside ${fit.neighbours.join(", ")}: context ${fit.contextLength} is above the ${fit.aboveCeiling}-token co-residency ceiling and kept because lmstudio.models sets it explicitly`,
				detail: { requestedContext: fit.contextLength, ceiling: fit.aboveCeiling },
			});
		}
	}
	const loadAndReport = async (): Promise<string> => {
		// LM Studio answers this POST only when the load ends, so "requested" is all the connection says until then.
		options.onAdmission?.({ stage: "loading", model: modelKey, evidence: "requested" });
		const { instanceId, config } = await loadOwnedInstance(
			connection,
			connectionKey,
			body,
			options.apiKey,
			options.signal,
			model,
		);
		emitResidencyMutation({
			connectionKey,
			connectionId: info.connectionId,
			runtimeId: "lmstudio",
			model: modelKey,
			operation: "load",
		});
		// LM Studio may accept a load and serve less than was asked (a context it caps below the pin).
		const unmet = lmStudioLoadDrift(body, config);
		if (unmet.length > 0) {
			unmetLoadPins.add(unmetLoadPinKey(connectionKey, modelKey, unmet));
			const served = typeof config.context_length === "number" ? `, serving a ${config.context_length}-token window` : "";
			emitResidencyNoticeOnce(`unmet|${connectionKey}|${modelKey}|${unmet.join(",")}`, {
				kind: "stress",
				level: "warning",
				connectionId: info.connectionId,
				runtimeId: "lmstudio",
				model: modelKey,
				message: `LM Studio loaded '${modelKey}' on connection '${info.connectionId}' but not as its load profile asks (${unmet.join(", ")}). PanCode keeps it${served} and will not reload it for this profile.`,
				detail: { unmet: unmet.join("; ") },
			});
		}
		return instanceId ?? model.id;
	};
	const loadWithCapacityFallback = async (): Promise<LmStudioResidency> => {
		try {
			return await leased(await loadAndReport());
		} catch (error) {
			options.signal?.throwIfAborted();
			const message = error instanceof Error ? error.message : String(error);
			const capacityError =
				/insufficient[_ ](?:system[_ ])?(?:resources|memory)|out of (?:device |gpu |system )?memory|not enough (?:free )?(?:vram|memory)/i.test(
					message,
				);
			if (!capacityError || plan.decision !== "reconcile" || plan.fallbackEvict.length === 0) throw error;
			const evicted: typeof instances = [];
			try {
				for (const candidate of plan.fallbackEvict) {
					for (const entry of instances.filter((resident) => resident.modelKey === candidate.modelId)) {
						options.onAdmission?.({ stage: "switching", from: candidate.modelId, to: modelKey });
						if (await unloadOwnedInstance(connection, connectionKey, entry.identifier, options.apiKey, options.signal)) {
							evicted.push(entry);
							emitResidencyMutation({
								connectionKey,
								connectionId: info.connectionId,
								runtimeId: "lmstudio",
								model: candidate.modelId,
								operation: "evict",
							});
						}
					}
				}
				if (evicted.length === 0) throw error;
				return await leased(await loadAndReport());
			} catch (retryError) {
				// A rejected replacement must not leave an otherwise working server empty.
				for (const entry of evicted) {
					try {
						options.onAdmission?.({ stage: "restoring", model: entry.modelKey });
						await loadOwnedInstance(
							connection,
							connectionKey,
							restoreLoadBody(entry.modelKey, entry.instance.config),
							options.apiKey,
							undefined,
						);
						emitResidencyMutation({
							connectionKey,
							connectionId: info.connectionId,
							runtimeId: "lmstudio",
							model: entry.modelKey,
							operation: "load",
						});
					} catch {
						emitResidencyNotice({
							kind: "stress",
							level: "error",
							connectionId: info.connectionId,
							runtimeId: "lmstudio",
							model: entry.modelKey,
							message: `LM Studio could not restore '${entry.modelKey}' after the replacement load failed. Reload it on the server.`,
						});
					}
				}
				throw retryError;
			}
		}
	};
	try {
		return await loadWithCapacityFallback();
	} catch (error) {
		if (!replaced) throw error;
		options.onAdmission?.({ stage: "restoring", model: replaced.modelKey });
		const outcome = await restoreReplacedInstance(connection, connectionKey, replaced, options.apiKey);
		if (outcome.error === undefined) {
			emitResidencyMutation({
				connectionKey,
				connectionId: info.connectionId,
				runtimeId: "lmstudio",
				model: replaced.modelKey,
				operation: "load",
			});
		} else {
			emitResidencyNotice({
				kind: "stress",
				level: "error",
				connectionId: info.connectionId,
				runtimeId: "lmstudio",
				model: replaced.modelKey,
				message: `LM Studio could not restore '${replaced.modelKey}' after the replacement load failed. Reload it on the server.`,
			});
		}
		// An abort is the caller's decision, not a load failure to describe.
		if (options.signal?.aborted) throw error;
		const reason = error instanceof Error ? error.message : String(error);
		const pin = replacedDrift.join(", ");
		if (outcome.error !== undefined) {
			throw new Error(
				`LM Studio could not load '${replaced.modelKey}' on connection '${info.connectionId}' to match its load profile (${pin}): ${reason}. PanCode could not restore the previous instance (${outcome.error}).`,
				{ cause: error },
			);
		}
		// The restored instance answers the turn. Asking again would unload and restore it every turn
		// to hear the same refusal, so this pin against this instance is remembered for the process.
		unmetLoadPins.add(unmetLoadPinKey(connectionKey, modelKey, replacedDrift));
		capToLoadedContext(model, outcome.window);
		emitResidencyNotice({
			kind: "stress",
			level: "warning",
			connectionId: info.connectionId,
			runtimeId: "lmstudio",
			model: modelKey,
			message: `LM Studio could not load '${modelKey}' on connection '${info.connectionId}' to match its load profile (${pin}): ${reason}. PanCode restored the previous instance${outcome.window !== undefined ? `, which serves ${outcome.window} tokens` : ""}, and will not retry this profile until the instance or the profile changes.`,
			detail: { unmet: pin },
		});
		return leased(outcome.instanceId ?? model.id);
	}
}

/** The LM Studio server and model key behind one LiteLLM route. */
interface RoutedLmStudioDeployment {
	controlUrl: string;
	modelKey: string;
}

/**
 * Read the LM Studio deployment behind `alias` from a LiteLLM `/v1/model/info` body.
 * Only a route with exactly one deployment that the router declares as
 * `model_info.runtime: lm-studio` qualifies, the same deployment declaration the
 * thinking controls rely on; a host name, port or alias is never taken as evidence.
 */
export function lmStudioDeploymentFromModelInfo(body: unknown, alias: string): RoutedLmStudioDeployment | null {
	const data = (body as { data?: unknown } | null)?.data;
	if (!Array.isArray(data)) return null;
	const rows = data.filter(
		(row): row is { litellm_params?: Record<string, unknown>; model_info?: Record<string, unknown> } =>
			typeof row === "object" && row !== null && (row as { model_name?: unknown }).model_name === alias,
	);
	if (rows.length !== 1) return null;
	const [row] = rows;
	if (row?.model_info?.runtime !== "lm-studio") return null;
	const apiBase = row.litellm_params?.api_base;
	const upstream = row.litellm_params?.model;
	if (typeof apiBase !== "string" || typeof upstream !== "string") return null;
	// One LiteLLM provider prefix, never more: an LM Studio key may itself hold a slash (openai/gpt-oss-20b).
	const modelKey = upstream.replace(/^(?:openai|lm_studio)\//u, "");
	if (modelKey.length === 0) return null;
	try {
		const url = new URL(apiBase);
		if (url.protocol !== "http:" && url.protocol !== "https:") return null;
	} catch {
		// An api_base that is not a URL names no server PanCode could load on.
		return null;
	}
	return { controlUrl: lmStudioRootUrl(apiBase), modelKey };
}

const ROUTED_DEPLOYMENT_TTL_MS = 5 * 60_000;
const routedDeployments = new Map<string, { at: number; deployment: RoutedLmStudioDeployment | null }>();

async function routedLmStudioDeployment(
	model: Model<"openai-completions">,
	options: { apiKey?: string; signal?: AbortSignal },
): Promise<RoutedLmStudioDeployment | null> {
	if (!model.baseUrl) return null;
	const root = lmStudioRootUrl(model.baseUrl);
	const cacheKey = `${root}\u0000${model.id}`;
	const cached = routedDeployments.get(cacheKey);
	if (cached && Date.now() - cached.at < ROUTED_DEPLOYMENT_TTL_MS) return cached.deployment;
	const headers = new Headers(model.headers);
	if (options.apiKey?.trim() && !headers.has("authorization"))
		headers.set("authorization", `Bearer ${options.apiKey.trim()}`);
	const response = await requestLmStudioJson(`${root}/v1/model/info`, { headers }, 5_000, options.signal);
	// Detail metadata may be restricted to admin keys; without it the route stays router-owned.
	const deployment = response.ok ? lmStudioDeploymentFromModelInfo(response.data, model.id) : null;
	routedDeployments.set(cacheKey, { at: Date.now(), deployment });
	return deployment;
}

/** The LM Studio control-plane model that residency runs against for a routed model. */
function routedControlModel(
	model: Model<"openai-completions">,
	deployment: RoutedLmStudioDeployment,
	load: LmStudioLoad,
): Model<"openai-completions"> {
	const info = metadata(model);
	// The control model is keyed by LM Studio's own model key, so a context the
	// operator pinned under the router alias is re-keyed for the residency rule.
	const pinned = hasExplicitLmStudioContext(info?.lmstudio, model.id) && load.contextLength !== undefined;
	const { headers: _routerHeaders, ...rest } = model;
	// The router's credentials stay with the router; the LM Studio server gets none.
	return {
		...rest,
		id: deployment.modelKey,
		provider: "lmstudio",
		baseUrl: `${deployment.controlUrl}/v1`,
		pancode: {
			connectionId: info?.connectionId ?? model.provider,
			runtimeId: "lmstudio",
			...(info?.lifecycle ? { lifecycle: info.lifecycle } : {}),
			lmstudio: {
				load,
				...(pinned ? { models: { [deployment.modelKey]: { load: { contextLength: load.contextLength } } } } : {}),
			},
		},
	} as Model<"openai-completions">;
}

/** Whether a LiteLLM route carries an LM Studio load profile PanCode may enforce. */
export function routedLmStudioProfile(model: Model<Api>): LmStudioLoad | undefined {
	const info = metadata(model);
	if (info?.runtimeId !== "litellm" || !residencyManagedFor(info.lifecycle)) return undefined;
	return effectiveLmStudioLoad(info.lmstudio, model.id);
}

/**
 * Load a LiteLLM route's LM Studio model with the connection's load profile before the
 * request, on the LM Studio server the router names for that route. A route that is not
 * a single declared LM Studio deployment, or a router that hides its detail metadata,
 * stays router-owned and untouched. The request itself still goes to the router alias.
 */
export async function ensureRoutedLmStudioResidency(
	model: Model<"openai-completions">,
	options: LmStudioResidencyOptions = {},
): Promise<() => Promise<void>> {
	const load = routedLmStudioProfile(model);
	if (!load) return NO_LEASE;
	const deployment = await routedLmStudioDeployment(model, options);
	if (!deployment) return NO_LEASE;
	const control = routedControlModel(model, deployment, load);
	const residency = await ensureLmStudioResidency(control, {
		...(options.signal ? { signal: options.signal } : {}),
		onAdmission: options.onAdmission,
	});
	if (control.contextWindow > 0 && (model.contextWindow <= 0 || control.contextWindow < model.contextWindow)) {
		model.contextWindow = control.contextWindow;
	}
	return residency.release;
}

/** Resident model keys on the LM Studio server behind a routed model, for the degraded-inference notice. */
export async function listRoutedLmStudioResidentModels(
	model: Model<"openai-completions">,
	options: { apiKey?: string; signal?: AbortSignal } = {},
): Promise<ResidentModelInfo[]> {
	const load = routedLmStudioProfile(model);
	const deployment = load ? await routedLmStudioDeployment(model, options) : null;
	if (!load || !deployment) return [];
	return listLmStudioResidentModels(
		routedControlModel(model, deployment, load),
		options.signal ? { signal: options.signal } : {},
	);
}

/**
 * Model keys with at least one loaded instance on the model's LM Studio connection,
 * as the REST listing reports them now. The degraded-inference watchdog calls
 * this when a turn slows down, so the notice names what shares the server.
 */
export async function listLmStudioResidentModels(
	model: Model<"openai-completions">,
	options: { apiKey?: string; signal?: AbortSignal } = {},
): Promise<ResidentModelInfo[]> {
	const connection = connectionForModel(model);
	if (!connection) throw new Error("no LM Studio connection for model");
	const catalog = await listLmStudioModels(connection, {
		credentialsPresent: new Set<string>(),
		httpTimeoutMs: 1_500,
		...(options.apiKey ? { authToken: options.apiKey } : {}),
		...(options.signal ? { signal: options.signal } : {}),
	});
	if (!catalog.ok) throw new Error(catalog.error ?? "LM Studio model listing failed");
	return catalog.models.filter((entry) => entry.loadedInstances.length > 0).map((entry) => ({ modelId: entry.key }));
}
