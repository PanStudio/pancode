// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The model picker's terminal rows: `PickerRow` from the providers cache plus the terminal-only facts the detail pane
 * reads, the summary over them, and the residency words (#61). The table and detail modules draw these rows; the
 * overlay in `model-selector.ts` owns the keyboard, the refreshes and the frame.
 */

import { mainRoute } from "../../core/route-layers.js";
import { dataClassWord } from "../../core/views/data-class-words.js";
import type { PickerRow } from "../../core/views/model-picker.js";
import type {
	CapabilityFlags,
	ConnectionHealthStatus,
	ConnectionStatus,
	PickerRowsInput,
	ProviderModelSource,
	RuntimeCapabilityDecision,
	RuntimeResolutionDiagnostic,
	ThinkingLevel,
} from "../../domains/providers/index.js";
import {
	hasLiveModelCatalog,
	modelIdsForStatus,
	modelResidencyForStatus,
	newerModelNotice,
	pickerEntries,
} from "../../domains/providers/index.js";
import type { PancodeToken } from "../theme/index.js";
import { GLYPH } from "../theme/index.js";

export type ModelSource = ProviderModelSource | "missing";
export type ModelRefreshScope = "selected" | "all";

export interface ModelRow extends PickerRow {
	runtimeName: string;
	/** Human-readable data-class word from `dataClassWord` (#50). */
	bucket: string;
	/** True when classified Hosted while priced free, so the detail shows the no-charge note (#50). */
	freeHosted?: boolean;
	source: ModelSource;
	/** Present when the connection's list is not the provider's live answer: what it is instead, and why. */
	sourceNote?: string;
	loadState?: string;
	loadStateDetail?: string;
	/** Whether the model is in memory where it would run; null where residency is not a property of the route. */
	residency?: ModelResidencyWord | null;
	authText: string;
	available: boolean;
	reason: string;
	healthStatus: ConnectionHealthStatus;
	healthText: string;
	/** When the connection's health was last checked, as the provider recorded it; null before any check. */
	healthCheckedAt?: string | null;
	capabilities: CapabilityFlags;
	capabilityDecisions?: RuntimeCapabilityDecision;
	thinking?: string;
	thinkingEffectiveLevel?: ThinkingLevel;
	/** Why this model runs another level than the one asked for. */
	thinkingNote?: string | null;
	streaming?: boolean;
	diagnostics?: RuntimeResolutionDiagnostic[];
	scoped: boolean;
	favorite?: boolean;
	defaultModel?: boolean;
	recent?: boolean;
	focusPinned?: boolean;
	/** Why the model suits the job the picker was opened for, or, in short, why it cannot do it; `refusal` says that whole. */
	fit?: string;
}

export interface ModelOverlaySummary {
	totalModels: number;
	connections: number;
	yoursModels: number;
	hostedModels: number;
	noRetentionModels?: number;
	activeRef: string;
	focusedModels?: number;
	newerModelNotice?: string;
}

export type ModelResidencyWord = "resident" | "loading" | "unloaded" | "failed" | "unknown";

/** Residency applies to every runtime whose tier is not `cloud` or `subscription` (#50). */
function runtimeHasResidency(status: ConnectionStatus): boolean {
	const tier = status.runtime?.tier;
	return tier !== "cloud" && tier !== "subscription";
}

/**
 * Residency as the runtime reported it on its last live answer (J2-F15). A hosted cloud or subscription API always
 * serves, so it has none; a gateway or a runtime that does not report it reads `unknown` rather than a guess, and so
 * does a model list that is not the provider's live answer, because a cached state says nothing about what is loaded
 * now.
 */
export function modelResidencyWord(status: ConnectionStatus, modelId: string): ModelResidencyWord | null {
	if (!runtimeHasResidency(status)) return null;
	if (!hasLiveModelCatalog(status) || modelId.length === 0) return "unknown";
	if (status.discoveredModelStates?.[modelId]?.state === "failed") return "failed";
	switch (modelResidencyForStatus(status, modelId)) {
		case "resident":
			return "resident";
		case "loading":
			return "loading";
		case "absent":
			return "unloaded";
		default:
			return "unknown";
	}
}

/** The residency as one plain sentence, for the selected row's detail and the scope dialog. */
export function modelResidencySentence(
	word: ModelResidencyWord | null,
	model: string,
	connection: string,
): string | null {
	switch (word) {
		case "resident":
			return `${model} is loaded on ${connection}, so there is no load to wait for.`;
		case "loading":
			return `${model} is loading on ${connection}; the first reply waits for it.`;
		case "unloaded":
			return `${model} is not loaded on ${connection}; the first request loads it, which can take a minute.`;
		case "failed":
			return `${connection} reported that loading ${model} failed; the first request tries again.`;
		case "unknown":
			return `${connection} does not report whether ${model} is loaded.`;
		default:
			return null;
	}
}

export const RESIDENCY_TONES: Record<ModelResidencyWord, PancodeToken> = {
	resident: "success",
	loading: "warning",
	unloaded: "counter",
	failed: "error",
	unknown: "unknownValue",
};

/** Enumerate connection wire model ids with live discovery taking precedence when available. */
export function modelsForConnection(status: ConnectionStatus): string[] {
	return modelIdsForStatus(status);
}

export interface ModelItemsResult {
	rows: ModelRow[];
	summary: ModelOverlaySummary;
}

function healthText(status: ConnectionStatus): string {
	const latency =
		typeof status.health.latencyMs === "number" && Number.isFinite(status.health.latencyMs)
			? ` ${Math.round(status.health.latencyMs)}ms`
			: "";
	if (status.health.status === "unknown") return "unknown";
	if (status.health.lastError) return `${status.health.status}: ${status.health.lastError}`;
	return `${status.health.status}${latency}`;
}

function buildSummary(rows: ReadonlyArray<ModelRow>, connections: number, activeRef: string): ModelOverlaySummary {
	let yoursModels = 0;
	let noRetentionModels = 0;
	let hostedModels = 0;
	for (const row of rows) {
		if (!row.selectable) continue;
		const kind = row.dataClass.class;
		if (kind === "yours") yoursModels++;
		else if (kind === "no-retention") noRetentionModels++;
		else hostedModels++;
	}
	return {
		totalModels: yoursModels + noRetentionModels + hostedModels,
		connections,
		yoursModels,
		hostedModels,
		...(noRetentionModels > 0 ? { noRetentionModels } : {}),
		activeRef,
		focusedModels: rows.filter((row) => row.selectable && row.short).length,
	};
}

/**
 * Map the memoized provider picker entries into terminal `ModelRow`s without re-resolving connections (#61).
 * Each returned row is a shallow copy of `entry.row` so in-overlay favorite toggles never mutate the shared cache.
 */
export function buildModelItems(deps: PickerRowsInput): ModelItemsResult {
	const entries = pickerEntries(deps);
	const activeMain = deps.activeTarget !== undefined ? deps.activeTarget : mainRoute(deps.settings);
	const activeConnection = activeMain?.connection.trim() ?? "";
	const activeModel = activeMain?.model?.trim() ?? "";
	const activeRef = activeConnection && activeModel ? modelRefWords(activeConnection, activeModel) : activeConnection;
	const favoriteSet = new Set(deps.settings.chat.modelPicker?.favorites ?? []);
	const connections = new Set<string>();
	let activeStatus: ConnectionStatus | undefined;
	const rows: ModelRow[] = entries.map((entry) => {
		const { row, status } = entry;
		connections.add(row.connection);
		if (activeStatus === undefined && row.connection === activeConnection) activeStatus = status;
		const runtimeName = status.runtime?.displayName ?? status.connection.runtime;
		const favorite = favoriteSet.has(row.value) || row.mark === "favorite";
		const defaultModel = row.model.length > 0 && row.model === status.connection.defaultModel;
		return {
			...row,
			runtimeName,
			bucket: dataClassWord(row.dataClass),
			...(entry.freeHosted ? { freeHosted: true } : {}),
			source: entry.source,
			...(entry.sourceNote ? { sourceNote: entry.sourceNote } : {}),
			...(entry.loadState ? { loadState: entry.loadState } : {}),
			...(entry.loadStateDetail ? { loadStateDetail: entry.loadStateDetail } : {}),
			residency: modelResidencyWord(status, row.model),
			authText: entry.authText,
			available: status.available,
			reason: status.reason,
			healthStatus: status.health.status,
			healthText: healthText(status),
			healthCheckedAt: status.health.lastCheckAt,
			capabilities: entry.capabilities,
			capabilityDecisions: entry.capabilityDecisions,
			thinking: entry.thinking,
			...(entry.thinkingEffectiveLevel !== undefined ? { thinkingEffectiveLevel: entry.thinkingEffectiveLevel } : {}),
			thinkingNote: entry.thinkingNote,
			streaming: entry.streaming,
			diagnostics: entry.diagnostics,
			scoped: entry.scoped,
			...(favorite ? { favorite: true } : {}),
			...(defaultModel ? { defaultModel: true } : {}),
			...(entry.recent ? { recent: true } : {}),
			...(entry.focusPinned ? { focusPinned: true } : {}),
		};
	});
	const summary = buildSummary(rows, connections.size, activeRef);
	const notice = activeStatus
		? newerModelNotice(
				activeConnection,
				activeModel,
				activeStatus.discoveredModels,
				activeStatus.discoveredModelCreatedAt,
			)
		: null;
	if (notice !== null) summary.newerModelNotice = notice;
	return { rows, summary };
}

/** A connection and its model the way the composer names them: `mock · mock/judge-model`, never `mock/mock/judge-model`. */
export function modelRefWords(connection: string, model: string): string {
	return model.length > 0 ? `${connection} ${GLYPH.sep} ${model}` : connection;
}

const splitModelLabel = (value: string): string[] =>
	value
		.toLowerCase()
		.split(/[^\p{L}\p{N}]+/u)
		.filter(Boolean);

/**
 * Display name when it adds words the model id does not already carry, or
 * undefined when it only restates the id.
 */
export function getDistinctModelName(id: string, name?: string): string | undefined {
	const trimmed = name?.trim();
	if (!trimmed) return undefined;
	const idWords = splitModelLabel(id);
	const idTokens = new Set(idWords);
	const compactId = idWords.join("");
	const isCovered = (word: string) => idTokens.has(word) || (word.length > 1 && compactId.includes(word));
	return splitModelLabel(trimmed).every(isCovered) ? undefined : trimmed;
}
