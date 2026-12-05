// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Disposable per-connection model catalogs discovered by provider probes.
 *
 * A live endpoint catalog is machine state, not operator policy. Persisting it
 * in settings.yaml made a three-connection config carry hundreds of volatile model
 * ids. Cache files keep that snapshot available to a new process without
 * turning the hand-edited settings file into a probe transcript.
 *
 * Reading never creates the cache root.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type CatalogRow, parseCatalogRow } from "../../core/catalog-row.js";
import { sha256Hex } from "../../core/hash.js";
import { safeResourceWrite, safeResourceWriteAsync } from "../../core/safe-resource-write.js";
import { pancodeCacheDir, pancodeCachePath } from "../../core/xdg.js";
import { setConnectionCatalogRows } from "./connection-catalog-rows.js";
import { type CapabilityFlags, THINKING_LEVELS, type ThinkingLevel } from "./types/capability-flags.js";
import {
	type ConnectionDescriptor,
	type CopilotModelContextWindows,
	copilotContextTierOf,
} from "./types/connection-descriptor.js";
import type { ProbeResult, RuntimeDescriptor } from "./types/runtime-descriptor.js";

export const CONNECTION_MODEL_CACHE_TTL_MS = 24 * 60 * 60 * 1_000;
const CONNECTION_MODEL_CACHE_VERSION = 1;
const CONNECTION_MODEL_CACHE_MAX_MODELS = 4_096;
const CONNECTION_MODEL_CACHE_MAX_MODEL_ID_CHARS = 1_024;

export interface ConnectionModelSnapshot {
	version: 1;
	connectionId: string;
	runtimeId: string;
	url: string | null;
	models: string[];
	modelLabels?: Record<string, string>;
	modelCreatedAt?: Record<string, string>;
	/**
	 * What the listing said about each model, for runtimes whose listing carries capabilities. A snapshot without
	 * it still lists models, and its capabilities count as unknown.
	 */
	modelCapabilities?: Record<string, CachedModelCapabilities>;
	/**
	 * Each model's context window on every tier the listing published, for runtimes whose window depends on a
	 * connection's context tier. `modelCapabilities` holds the writing connection's tier; this lets any tier resolve.
	 */
	modelContextWindows?: CopilotModelContextWindows;
	/** The connection's own price and limits per model (OpenRouter `/models/user`), over the public catalog row. */
	modelRates?: Record<string, CatalogRow>;
	observedAt: string;
}

/** The listed capabilities a later process may trust: they describe the account's model, not a serving state. */
export type CachedModelCapabilities = Partial<
	Pick<
		CapabilityFlags,
		"reasoning" | "reasoningLevels" | "reasoningDefaultLevel" | "vision" | "contextWindow" | "maxTokens"
	>
>;

interface ConnectionModelCacheOptions {
	cacheDir?: string;
	nowMs?: number;
	ttlMs?: number;
	modelLabels?: Readonly<Record<string, string>>;
	modelCreatedAt?: Readonly<Record<string, string>>;
	modelCapabilities?: Readonly<Record<string, Partial<CapabilityFlags>>>;
	modelContextWindows?: Readonly<CopilotModelContextWindows>;
	modelRates?: Readonly<Record<string, CatalogRow>>;
}

function connectionCacheKey(connectionId: string): string {
	return sha256Hex(connectionId).slice(0, 24);
}

export function connectionModelSnapshotPath(connectionId: string, cacheDir = pancodeCachePath()): string {
	return join(cacheDir, "provider-connection-models", `${connectionCacheKey(connectionId)}.json`);
}

function normalizedModels(models: ReadonlyArray<string>): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const raw of models) {
		const model = raw.trim();
		if (model.length === 0 || model.length > CONNECTION_MODEL_CACHE_MAX_MODEL_ID_CHARS || seen.has(model)) continue;
		seen.add(model);
		out.push(model);
		if (out.length >= CONNECTION_MODEL_CACHE_MAX_MODELS) break;
	}
	return out;
}

function normalizedLabels(models: ReadonlyArray<string>, labels: unknown): Record<string, string> | undefined {
	if (typeof labels !== "object" || labels === null || Array.isArray(labels)) return undefined;
	const source = labels as Record<string, unknown>;
	const out: Record<string, string> = {};
	for (const id of models) {
		const label = source[id];
		if (typeof label !== "string") continue;
		const trimmed = label.trim();
		if (trimmed.length === 0 || trimmed.length > CONNECTION_MODEL_CACHE_MAX_MODEL_ID_CHARS || /[\r\n\0]/u.test(trimmed)) {
			continue;
		}
		out[id] = trimmed;
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

const THINKING_LEVEL_SET = new Set<string>(THINKING_LEVELS);

function isThinkingLevel(value: unknown): value is ThinkingLevel {
	return typeof value === "string" && THINKING_LEVEL_SET.has(value);
}

function positiveInteger(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function cachedCapabilities(value: unknown): CachedModelCapabilities | null {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
	const row = value as Record<string, unknown>;
	const out: CachedModelCapabilities = {};
	if (typeof row.reasoning === "boolean") out.reasoning = row.reasoning;
	if (Array.isArray(row.reasoningLevels) && row.reasoningLevels.length > 0 && row.reasoningLevels.every(isThinkingLevel))
		out.reasoningLevels = [...new Set(row.reasoningLevels)];
	if (isThinkingLevel(row.reasoningDefaultLevel)) out.reasoningDefaultLevel = row.reasoningDefaultLevel;
	if (typeof row.vision === "boolean") out.vision = row.vision;
	if (positiveInteger(row.contextWindow)) out.contextWindow = row.contextWindow;
	if (positiveInteger(row.maxTokens)) out.maxTokens = row.maxTokens;
	return out;
}

function normalizedCapabilities(
	models: ReadonlyArray<string>,
	capabilities: unknown,
): Record<string, CachedModelCapabilities> | undefined {
	if (typeof capabilities !== "object" || capabilities === null || Array.isArray(capabilities)) return undefined;
	const source = capabilities as Record<string, unknown>;
	const out: Record<string, CachedModelCapabilities> = {};
	for (const id of models) {
		const row = cachedCapabilities(source[id]);
		if (row !== null) out[id] = row;
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

function normalizedRates(models: ReadonlyArray<string>, rates: unknown): Record<string, CatalogRow> | undefined {
	if (typeof rates !== "object" || rates === null || Array.isArray(rates)) return undefined;
	const source = rates as Record<string, unknown>;
	const out: Record<string, CatalogRow> = {};
	for (const id of models) {
		const row = parseCatalogRow(source[id]);
		if (row !== null) out[id] = row;
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

/** Kept only when every model has an entry, possibly empty: a partial record cannot vouch for any tier. */
function normalizedContextWindows(
	models: ReadonlyArray<string>,
	windows: unknown,
): CopilotModelContextWindows | undefined {
	if (typeof windows !== "object" || windows === null || Array.isArray(windows) || models.length === 0) return undefined;
	const source = windows as Record<string, unknown>;
	const out: CopilotModelContextWindows = {};
	for (const id of models) {
		const row = source[id];
		if (typeof row !== "object" || row === null || Array.isArray(row)) return undefined;
		const tiers = row as Record<string, unknown>;
		const entry: CopilotModelContextWindows[string] = {};
		if (positiveInteger(tiers.default)) entry.default = tiers.default;
		if (positiveInteger(tiers.long_context)) entry.long_context = tiers.long_context;
		out[id] = entry;
	}
	return out;
}

function parseSnapshot(value: unknown): ConnectionModelSnapshot | null {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
	const row = value as Partial<ConnectionModelSnapshot>;
	if (row.version !== CONNECTION_MODEL_CACHE_VERSION) return null;
	if (typeof row.connectionId !== "string" || row.connectionId.length === 0) return null;
	if (typeof row.runtimeId !== "string" || row.runtimeId.length === 0) return null;
	if (row.url !== null && typeof row.url !== "string") return null;
	if (!Array.isArray(row.models) || row.models.some((model) => typeof model !== "string")) return null;
	if (typeof row.observedAt !== "string" || !Number.isFinite(Date.parse(row.observedAt))) return null;
	const models = normalizedModels(row.models);
	if (models.length !== row.models.length) return null;
	const snapshot: ConnectionModelSnapshot = {
		version: CONNECTION_MODEL_CACHE_VERSION,
		connectionId: row.connectionId,
		runtimeId: row.runtimeId,
		url: row.url,
		models,
		observedAt: row.observedAt,
	};
	const modelLabels = normalizedLabels(models, row.modelLabels);
	if (modelLabels !== undefined) snapshot.modelLabels = modelLabels;
	const modelCreatedAt = normalizedLabels(models, row.modelCreatedAt);
	if (modelCreatedAt !== undefined) snapshot.modelCreatedAt = modelCreatedAt;
	const modelCapabilities = normalizedCapabilities(models, row.modelCapabilities);
	if (modelCapabilities !== undefined) snapshot.modelCapabilities = modelCapabilities;
	const modelContextWindows = normalizedContextWindows(models, row.modelContextWindows);
	if (modelContextWindows !== undefined) snapshot.modelContextWindows = modelContextWindows;
	const modelRates = normalizedRates(models, row.modelRates);
	if (modelRates !== undefined) snapshot.modelRates = modelRates;
	return snapshot;
}

/**
 * The listed capabilities as the reading connection's context tier sees them. The file is keyed by connection id alone, so
 * `modelCapabilities` holds the writer's tier: each window is replaced by the reader's tier window from the per-tier
 * record. A Copilot snapshot without that record does not say which tier wrote it, so its windows
 * are dropped rather than trusted.
 */
function projectToReaderTier(
	snapshot: ConnectionModelSnapshot,
	connection: Pick<ConnectionDescriptor, "runtime" | "contextTier">,
): ConnectionModelSnapshot {
	const capabilities = snapshot.modelCapabilities;
	const windows = snapshot.modelContextWindows;
	if (!capabilities || (!windows && snapshot.runtimeId !== "copilot-sdk")) return snapshot;
	const tier = copilotContextTierOf(connection);
	const projected: Record<string, CachedModelCapabilities> = {};
	for (const [id, caps] of Object.entries(capabilities)) {
		const { contextWindow: _writersTier, ...rest } = caps;
		const tiers = windows?.[id];
		const window = tier === "long_context" ? (tiers?.long_context ?? tiers?.default) : tiers?.default;
		projected[id] = window !== undefined ? { ...rest, contextWindow: window } : rest;
	}
	return { ...snapshot, modelCapabilities: projected };
}

/**
 * Read a fresh snapshot only when it still describes this connection identity. Every read also sets the connection's
 * catalog rows to what the snapshot says, so an expired, missing or re-pointed snapshot stops pricing its models.
 */
export function readConnectionModelSnapshot(
	connection: Pick<ConnectionDescriptor, "id" | "runtime" | "url"> & Partial<Pick<ConnectionDescriptor, "contextTier">>,
	options: ConnectionModelCacheOptions = {},
): ConnectionModelSnapshot | null {
	const snapshot = readSnapshotFile(connection, options);
	setConnectionCatalogRows(connection, snapshot?.modelRates);
	return snapshot;
}

function readSnapshotFile(
	connection: Pick<ConnectionDescriptor, "id" | "runtime" | "url"> & Partial<Pick<ConnectionDescriptor, "contextTier">>,
	options: ConnectionModelCacheOptions,
): ConnectionModelSnapshot | null {
	const path = connectionModelSnapshotPath(connection.id, options.cacheDir);
	if (!existsSync(path)) return null;
	try {
		const snapshot = parseSnapshot(JSON.parse(readFileSync(path, "utf8")) as unknown);
		if (snapshot === null) return null;
		if (snapshot.connectionId !== connection.id || snapshot.runtimeId !== connection.runtime) return null;
		if (snapshot.url !== (connection.url ?? null)) return null;
		const observedMs = Date.parse(snapshot.observedAt);
		const nowMs = options.nowMs ?? Date.now();
		const ttlMs = options.ttlMs ?? CONNECTION_MODEL_CACHE_TTL_MS;
		if (observedMs > nowMs || nowMs - observedMs >= ttlMs) return null;
		return projectToReaderTier(snapshot, connection);
	} catch {
		return null;
	}
}

function buildConnectionModelSnapshot(
	connection: Pick<ConnectionDescriptor, "id" | "runtime" | "url"> & Partial<Pick<ConnectionDescriptor, "contextTier">>,
	models: ReadonlyArray<string>,
	options: Pick<
		ConnectionModelCacheOptions,
		"cacheDir" | "nowMs" | "modelLabels" | "modelCreatedAt" | "modelCapabilities" | "modelContextWindows" | "modelRates"
	>,
): ConnectionModelSnapshot | null {
	if (connection.id.length === 0 || connection.runtime.length === 0) return null;
	const snapshot: ConnectionModelSnapshot = {
		version: CONNECTION_MODEL_CACHE_VERSION,
		connectionId: connection.id,
		runtimeId: connection.runtime,
		url: connection.url ?? null,
		models: normalizedModels(models),
		observedAt: new Date(options.nowMs ?? Date.now()).toISOString(),
	};
	const modelLabels = normalizedLabels(snapshot.models, options.modelLabels);
	if (modelLabels !== undefined) snapshot.modelLabels = modelLabels;
	const modelCreatedAt = normalizedLabels(snapshot.models, options.modelCreatedAt);
	if (modelCreatedAt !== undefined) snapshot.modelCreatedAt = modelCreatedAt;
	const modelCapabilities = normalizedCapabilities(snapshot.models, options.modelCapabilities);
	if (modelCapabilities !== undefined) snapshot.modelCapabilities = modelCapabilities;
	const modelContextWindows = normalizedContextWindows(snapshot.models, options.modelContextWindows);
	if (modelContextWindows !== undefined) snapshot.modelContextWindows = modelContextWindows;
	const modelRates = normalizedRates(snapshot.models, options.modelRates);
	if (modelRates !== undefined) snapshot.modelRates = modelRates;
	// This process prices from what was just listed, whether or not the file write below succeeds.
	setConnectionCatalogRows(connection, snapshot.modelRates);
	return snapshot;
}

/** Per-target monotonic generation so an older in-flight async snapshot never overwrites a newer sync or async write. */
const snapshotWriteGeneration = new Map<string, number>();

function nextSnapshotGeneration(targetPath: string): number {
	const next = (snapshotWriteGeneration.get(targetPath) ?? 0) + 1;
	snapshotWriteGeneration.set(targetPath, next);
	return next;
}

/** Best-effort atomic replacement of one connection's disposable probe snapshot. */
export function recordConnectionModelSnapshot(
	connection: Pick<ConnectionDescriptor, "id" | "runtime" | "url"> & Partial<Pick<ConnectionDescriptor, "contextTier">>,
	models: ReadonlyArray<string>,
	options: Pick<
		ConnectionModelCacheOptions,
		"cacheDir" | "nowMs" | "modelLabels" | "modelCreatedAt" | "modelCapabilities" | "modelContextWindows" | "modelRates"
	> = {},
): boolean {
	const snapshot = buildConnectionModelSnapshot(connection, models, options);
	if (snapshot === null) return false;
	try {
		// Every successful probe confirms the same list. Rewriting it costs a synchronous fsync on the probe path,
		// so a snapshot that already says the same and is not yet half way to expiry stands as written.
		const existing = readSnapshotFile(connection, {
			...(options.cacheDir !== undefined ? { cacheDir: options.cacheDir } : {}),
			...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
			ttlMs: CONNECTION_MODEL_CACHE_TTL_MS / 2,
		});
		const targetPath = connectionModelSnapshotPath(connection.id, options.cacheDir);
		nextSnapshotGeneration(targetPath);
		if (existing !== null && sameSnapshotContent(existing, snapshot)) return true;
		// The writer's root check; reads resolve the root without creating it.
		const cacheDir = options.cacheDir ?? pancodeCacheDir();
		safeResourceWrite(connectionModelSnapshotPath(connection.id, cacheDir), `${JSON.stringify(snapshot, null, 2)}\n`, {
			encoding: "utf8",
		});
		return true;
	} catch {
		return false;
	}
}

/** Async variant for background provider probes so fsync runs in libuv instead of stalling the TUI loop. */
export async function recordConnectionModelSnapshotAsync(
	connection: Pick<ConnectionDescriptor, "id" | "runtime" | "url"> & Partial<Pick<ConnectionDescriptor, "contextTier">>,
	models: ReadonlyArray<string>,
	options: Pick<
		ConnectionModelCacheOptions,
		"cacheDir" | "nowMs" | "modelLabels" | "modelCreatedAt" | "modelCapabilities" | "modelContextWindows" | "modelRates"
	> = {},
): Promise<boolean> {
	const snapshot = buildConnectionModelSnapshot(connection, models, options);
	if (snapshot === null) return false;
	const targetPath = connectionModelSnapshotPath(connection.id, options.cacheDir);
	const gen = nextSnapshotGeneration(targetPath);
	let superseded = false;
	try {
		const existing = readSnapshotFile(connection, {
			...(options.cacheDir !== undefined ? { cacheDir: options.cacheDir } : {}),
			...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
			ttlMs: CONNECTION_MODEL_CACHE_TTL_MS / 2,
		});
		if (existing !== null && sameSnapshotContent(existing, snapshot)) return true;
		const cacheDir = options.cacheDir ?? pancodeCacheDir();
		await safeResourceWriteAsync(
			connectionModelSnapshotPath(connection.id, cacheDir),
			`${JSON.stringify(snapshot, null, 2)}\n`,
			{
				encoding: "utf8",
				withRename: (commit) => {
					if (snapshotWriteGeneration.get(targetPath) !== gen) {
						superseded = true;
						return;
					}
					commit();
				},
			},
		);
		return true;
	} catch {
		return superseded;
	}
}

/**
 * Record what a successful probe listed, with everything the listing said. A probe that answered from this cache
 * records nothing, and a partial rewrite would drop the capabilities a later process needs to answer from it.
 */
export function recordProbedModelSnapshot(
	connection: Pick<ConnectionDescriptor, "id" | "runtime" | "url"> & Partial<Pick<ConnectionDescriptor, "contextTier">>,
	runtime: Pick<RuntimeDescriptor, "listsModelCapabilities">,
	probe: ProbeResult,
): void {
	if (!probe.ok || probe.modelsSource === "cache" || probe.models === undefined || probe.models.length === 0) return;
	recordConnectionModelSnapshot(connection, probe.models, {
		...(probe.modelLabels ? { modelLabels: probe.modelLabels } : {}),
		...(probe.modelCreatedAt ? { modelCreatedAt: probe.modelCreatedAt } : {}),
		...(runtime.listsModelCapabilities && probe.modelCapabilities ? { modelCapabilities: probe.modelCapabilities } : {}),
		...(probe.modelContextWindows ? { modelContextWindows: probe.modelContextWindows } : {}),
		...(probe.modelRates ? { modelRates: probe.modelRates } : {}),
	});
}

/** Async variant of `recordProbedModelSnapshot` for live background probes. */
export async function recordProbedModelSnapshotAsync(
	connection: Pick<ConnectionDescriptor, "id" | "runtime" | "url"> & Partial<Pick<ConnectionDescriptor, "contextTier">>,
	runtime: Pick<RuntimeDescriptor, "listsModelCapabilities">,
	probe: ProbeResult,
): Promise<void> {
	if (!probe.ok || probe.modelsSource === "cache" || probe.models === undefined || probe.models.length === 0) return;
	await recordConnectionModelSnapshotAsync(connection, probe.models, {
		...(probe.modelLabels ? { modelLabels: probe.modelLabels } : {}),
		...(probe.modelCreatedAt ? { modelCreatedAt: probe.modelCreatedAt } : {}),
		...(runtime.listsModelCapabilities && probe.modelCapabilities ? { modelCapabilities: probe.modelCapabilities } : {}),
		...(probe.modelContextWindows ? { modelContextWindows: probe.modelContextWindows } : {}),
		...(probe.modelRates ? { modelRates: probe.modelRates } : {}),
	});
}

function sameSnapshotContent(left: ConnectionModelSnapshot, right: ConnectionModelSnapshot): boolean {
	const { observedAt: _left, ...leftContent } = left;
	const { observedAt: _right, ...rightContent } = right;
	return JSON.stringify(leftContent) === JSON.stringify(rightContent);
}
