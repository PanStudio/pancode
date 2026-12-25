// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Per-route, version-keyed disk cache for explicit doctor-style paired
 * `max_tokens: 1` reasoning probes.
 *
 * Reading never creates directories and never launches a network request, so
 * the hot chat path can passively consume previously verified route facts
 * without ever probing during turns.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { sha256Hex } from "../../../core/hash.js";
import { safeResourceWrite } from "../../../core/safe-resource-write.js";
import { pancodeCacheDir, pancodeCachePath } from "../../../core/xdg.js";
import type { RouteProbeEvidence } from "../route-reasoning-control.js";
import type { ReasoningOffReachable } from "../types/capability-flags.js";

export const REASONING_PROBE_CACHE_TTL_MS = 24 * 60 * 60 * 1_000;
const REASONING_PROBE_CACHE_SCHEMA_VERSION = 1;

export type ProbePromptSensitivity = "observed" | "inconclusive";

export interface PairedProbeLegObservation {
	label: string;
	maxTokens?: number;
	sent: Record<string, unknown>;
	httpStatus: number | null;
	ok: boolean;
	error?: string;
	reportedModel?: string;
	systemFingerprint?: string;
	promptTokens: number | null;
	completionTokens: number | null;
	reasoningTokens: number | null;
	reasoningTokensField: "sent" | "omitted";
	cachedTokens: number | null;
	cachedTokensField: "sent" | "omitted";
	reasoningField: "reasoning_content" | "reasoning" | "reasoning_text" | null;
	emittedReasoning: boolean;
	emittedContent: boolean;
	delimitedFirstToken?: boolean;
	finishReason: string | null;
	latencyMs: number;
}

export interface CachedReasoningProbeRecord {
	version: 1;
	connectionId: string;
	baseUrl: string;
	modelId: string;
	routeVersion: string;
	runtimeId: string;
	controlRuntime: string;
	observedAt: string;
	reportedModel?: string;
	systemFingerprint?: string;
	reasoningObserved: true | null;
	reasoningField: "reasoning_content" | "reasoning" | "reasoning_text" | null;
	offReachable: ReasoningOffReachable;
	workingOffControl: "enable_thinking_false" | "reasoning_effort_none" | "reasoning_effort_off" | null;
	/** Prompt-token delta between off-attempt leg and baseline leg; supports prompt sensitivity, never reasoning off. */
	promptTokenDelta: number | null;
	promptSensitivity: ProbePromptSensitivity;
	rejectedParams: string[];
	rejectedEfforts: string[];
	legs: PairedProbeLegObservation[];
}

function cacheKey(connectionId: string, baseUrl: string, modelId: string): string {
	return sha256Hex(`${connectionId}\0${baseUrl}\0${modelId}`).slice(0, 24);
}

const CACHE_SUBDIR = "provider-reasoning-probes";

function cacheFilePath(connectionId: string, baseUrl: string, modelId: string, cacheDir = pancodeCachePath()): string {
	return join(cacheDir, CACHE_SUBDIR, `${cacheKey(connectionId, baseUrl, modelId)}.json`);
}

/** Changes when a record is written, by this process or by `doctor --deep` in another, or runs out. */
export function reasoningProbeCacheStamp(): string {
	const dir = join(pancodeCachePath(), CACHE_SUBDIR);
	if (!existsSync(dir)) return "";
	const oldest = Date.now() - REASONING_PROBE_CACHE_TTL_MS;
	return readdirSync(dir)
		.map((name) => statSync(join(dir, name), { throwIfNoEntry: false })?.mtimeMs ?? 0)
		.filter((writtenAt) => writtenAt > oldest)
		.join();
}

/**
 * Deterministic version key for a route's probe cache entry. When the route's
 * control runtime, serving window, or reported deployment identity changes,
 * the previous cached probe does not match and will not be reused.
 */
export function routeProbeVersionKey(input: {
	runtimeId: string;
	controlRuntime?: string | undefined;
	contextWindow?: number | undefined;
	maxTokens?: number | undefined;
	reportedModel?: string | undefined;
	systemFingerprint?: string | undefined;
}): string {
	return sha256Hex(
		JSON.stringify({
			v: REASONING_PROBE_CACHE_SCHEMA_VERSION,
			runtimeId: input.runtimeId,
			controlRuntime: input.controlRuntime ?? input.runtimeId,
			contextWindow: input.contextWindow ?? 0,
			maxTokens: input.maxTokens ?? 0,
			reportedModel: input.reportedModel ?? "",
			systemFingerprint: input.systemFingerprint ?? "",
		}),
	).slice(0, 16);
}

function isOffReachable(value: unknown): value is ReasoningOffReachable {
	return value === "supported" || value === "unattainable" || value === "unknown";
}

function isReasoningField(value: unknown): value is "reasoning_content" | "reasoning" | "reasoning_text" | null {
	return value === null || value === "reasoning_content" || value === "reasoning" || value === "reasoning_text";
}

function isWorkingOffControl(
	value: unknown,
): value is "enable_thinking_false" | "reasoning_effort_none" | "reasoning_effort_off" | null {
	return (
		value === null ||
		value === "enable_thinking_false" ||
		value === "reasoning_effort_none" ||
		value === "reasoning_effort_off"
	);
}

function parseRecord(raw: unknown): CachedReasoningProbeRecord | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const row = raw as Partial<CachedReasoningProbeRecord>;
	if (row.version !== REASONING_PROBE_CACHE_SCHEMA_VERSION) return null;
	if (typeof row.connectionId !== "string" || row.connectionId.length === 0) return null;
	if (typeof row.baseUrl !== "string" || row.baseUrl.length === 0) return null;
	if (typeof row.modelId !== "string" || row.modelId.length === 0) return null;
	if (typeof row.routeVersion !== "string" || row.routeVersion.length === 0) return null;
	if (typeof row.runtimeId !== "string" || row.runtimeId.length === 0) return null;
	if (typeof row.controlRuntime !== "string" || row.controlRuntime.length === 0) return null;
	if (typeof row.observedAt !== "string" || !Number.isFinite(Date.parse(row.observedAt))) return null;
	if (row.reasoningObserved !== true && row.reasoningObserved !== null) return null;
	if (!isReasoningField(row.reasoningField)) return null;
	if (!isOffReachable(row.offReachable)) return null;
	if (!isWorkingOffControl(row.workingOffControl)) return null;
	if (row.promptSensitivity !== "observed" && row.promptSensitivity !== "inconclusive") return null;
	if (!Array.isArray(row.rejectedParams) || !Array.isArray(row.rejectedEfforts) || !Array.isArray(row.legs)) {
		return null;
	}
	return row as CachedReasoningProbeRecord;
}

export function readCachedReasoningProbe(
	input: {
		connectionId: string;
		baseUrl: string;
		modelId: string;
		routeVersion?: string;
	},
	options?: { cacheDir?: string; nowMs?: number; ttlMs?: number },
): CachedReasoningProbeRecord | null {
	const filePath = cacheFilePath(input.connectionId, input.baseUrl, input.modelId, options?.cacheDir);
	if (!existsSync(filePath)) return null;
	let parsed: CachedReasoningProbeRecord | null = null;
	try {
		parsed = parseRecord(JSON.parse(readFileSync(filePath, "utf8")));
	} catch {
		return null;
	}
	if (!parsed) return null;
	if (
		parsed.connectionId !== input.connectionId ||
		parsed.baseUrl !== input.baseUrl ||
		parsed.modelId !== input.modelId
	) {
		return null;
	}
	if (input.routeVersion !== undefined && parsed.routeVersion !== input.routeVersion) return null;
	const nowMs = options?.nowMs ?? Date.now();
	const ttlMs = options?.ttlMs ?? REASONING_PROBE_CACHE_TTL_MS;
	const ageMs = nowMs - Date.parse(parsed.observedAt);
	if (!Number.isFinite(ageMs) || ageMs < 0 || ageMs > ttlMs) return null;
	return parsed;
}

export function writeCachedReasoningProbe(record: CachedReasoningProbeRecord, options?: { cacheDir?: string }): void {
	const root = options?.cacheDir ?? pancodeCacheDir();
	const filePath = cacheFilePath(record.connectionId, record.baseUrl, record.modelId, root);
	safeResourceWrite(filePath, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
}

export function probeEvidenceFromCachedRecord(
	record: CachedReasoningProbeRecord | null,
): RouteProbeEvidence | undefined {
	if (!record) return undefined;
	return {
		reasoningObserved: record.reasoningObserved,
		offReachable: record.offReachable,
		reasoningField: record.reasoningField,
		workingOffControl: record.workingOffControl,
		...(record.rejectedParams.length > 0 ? { rejectedParams: record.rejectedParams } : {}),
		...(record.rejectedEfforts.length > 0 ? { rejectedEfforts: record.rejectedEfforts } : {}),
	};
}
