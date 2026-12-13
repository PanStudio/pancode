// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The model picker's rows: one row per connection and model built from the providers' live status, the summary over
 * them, the residency words, and the search that ranks them. The table and detail modules draw these rows; the
 * overlay in `model-selector.ts` owns the keyboard, the refreshes and the frame.
 */

import type { PancodeSettings } from "../../core/config.js";
import { type DataClassFact, dataClassOf } from "../../core/data-class.js";
import { formatCount } from "../../core/format-time.js";
import { listRecentModels } from "../../core/recent-models.js";
import { mainRoute } from "../../core/route-layers.js";
import type { RouteTarget } from "../../core/routes.js";
import { dataClassWord } from "../../core/views/data-class-words.js";
import type {
	CapabilityFlags,
	ConnectionStatus,
	ProviderModelSource,
	ProvidersContract,
	ResolvedRuntimeConnection,
	RuntimeCapabilityDecision,
	RuntimeResolutionDiagnostic,
	ThinkingLevel,
} from "../../domains/providers/index.js";
import {
	chatModelCandidatesForStatus,
	hasLiveModelCatalog,
	isOrchestratorEligibleRuntime,
	modelIdsForStatus,
	modelListNoteForStatus,
	modelResidencyForStatus,
	newerModelNotice,
	resolveEffectivePricing,
	resolveRuntimeConnection,
	supportsAgentRoleTools,
	thinkingEffectNote,
} from "../../domains/providers/index.js";
import { fuzzyFilter } from "../../engine/tui.js";
import type { PancodeToken } from "../theme/index.js";
import { GLYPH } from "../theme/index.js";

function healthToken(status: ConnectionStatus): PancodeToken {
	switch (status.health.status) {
		case "healthy":
			return "success";
		case "degraded":
			return "warning";
		case "down":
			return "error";
		default:
			return "annotation";
	}
}

function capabilityBadges(caps: CapabilityFlags): string {
	let badges = "";
	if (caps.tools) badges += "T";
	if (caps.reasoning) badges += "R";
	if (caps.vision) badges += "V";
	if (caps.embeddings) badges += "E";
	if (caps.rerank) badges += "K";
	if (caps.fim) badges += "F";
	return badges.length > 0 ? badges : "-";
}

function compactTokenCount(value: number): string {
	return Number.isFinite(value) && value > 0 ? formatCount(value) : "?";
}

function contextDecisionLabel(decisions: RuntimeCapabilityDecision): string {
	return `${compactTokenCount(decisions.contextWindow)}ctx`;
}

function maxTokensDecisionLabel(decisions: RuntimeCapabilityDecision): string {
	return compactTokenCount(decisions.maxTokens);
}

export type ModelSource = ProviderModelSource | "missing";
export type ModelRefreshScope = "selected" | "all";

export interface ModelRow {
	value: string;
	connection: string;
	model: string;
	displayName?: string;
	runtimeName: string;
	runtimeShortName: string;
	runtimeId: string;
	apiFamily: string;
	/** Human-readable data-class word from `dataClassWord` (#50). */
	bucket: string;
	/** Structured data-class fact for summary counts and tone (#50). */
	dataClass?: DataClassFact;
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
	healthToken: PancodeToken;
	healthText: string;
	/** When the connection's health was last checked, as the provider recorded it; null before any check. */
	healthCheckedAt?: string | null;
	caps: CapabilityFlags;
	capabilityDecisions?: RuntimeCapabilityDecision;
	thinking?: string;
	/** Why this model runs another level than the one asked for. */
	thinkingNote?: string | null;
	streaming?: boolean;
	diagnostics?: RuntimeResolutionDiagnostic[];
	badges: string;
	context: string;
	maxTokens: string;
	active: boolean;
	scoped: boolean;
	favorite?: boolean;
	recent?: boolean;
	defaultModel?: boolean;
	focusPinned?: boolean;
	visibleByDefault?: boolean;
	selectable: boolean;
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

function fallbackCapabilityDecisions(status: ConnectionStatus, caps: CapabilityFlags): RuntimeCapabilityDecision {
	const kind = status.runtime?.kind;
	return {
		chat: caps.chat,
		tools: caps.tools,
		reasoning: caps.reasoning,
		vision: caps.vision,
		streaming: kind === "http",
		contextWindow: caps.contextWindow,
		maxTokens: caps.maxTokens,
	};
}

function providersWithStatusFallback(providers: ProvidersContract, status: ConnectionStatus): ProvidersContract {
	return {
		...providers,
		getConnection: (id) => providers.getConnection(id) ?? (id === status.connection.id ? status.connection : null),
		getRuntime: (id) => providers.getRuntime(id) ?? (status.runtime && id === status.runtime.id ? status.runtime : null),
	};
}

interface OverlayRuntimeResolution {
	connection: ResolvedRuntimeConnection | null;
	diagnostics: RuntimeResolutionDiagnostic[];
	capabilities: CapabilityFlags;
	capabilityDecisions: RuntimeCapabilityDecision;
	thinking: string;
	thinkingNote: string | null;
	streaming: boolean;
}

/** Resolve the same runtime/capability descriptor used by the footer and chat loop for one overlay row. */
function resolveOverlayRuntimeConnection(input: {
	providers: ProvidersContract;
	status: ConnectionStatus;
	wireModelId: string;
	requestedThinkingLevel?: ThinkingLevel;
}): OverlayRuntimeResolution {
	const resolution = resolveRuntimeConnection(providersWithStatusFallback(input.providers, input.status), {
		connectionId: input.status.connection.id,
		wireModelId: input.wireModelId,
		requestedThinkingLevel: input.requestedThinkingLevel ?? "off",
		use: "orchestrator",
		requireTools: true,
		requireStreaming: true,
		requireOutputBudget: true,
	});
	if (resolution.ok) {
		return {
			connection: resolution.connection,
			diagnostics: resolution.diagnostics,
			capabilities: resolution.connection.capabilities,
			capabilityDecisions: resolution.connection.capabilityDecisions,
			thinking: resolution.connection.modelRuntime.thinking.display,
			thinkingNote: thinkingEffectNote({
				...resolution.connection.modelRuntime.thinking,
				model: resolution.connection.modelRuntime.modelId,
			}),
			streaming: resolution.connection.capabilityDecisions.streaming,
		};
	}
	const capabilities = input.status.capabilities;
	const decisions = fallbackCapabilityDecisions(input.status, capabilities);
	return {
		connection: null,
		diagnostics: resolution.diagnostics,
		capabilities,
		capabilityDecisions: decisions,
		thinking: "unresolved",
		thinkingNote: null,
		streaming: decisions.streaming,
	};
}

function isFreeHostedRow(status: ConnectionStatus, modelId: string, fact: DataClassFact): boolean {
	if (fact.class !== "hosted") return false;
	if (status.connection.pricing === "free") return true;
	if (status.runtime === null) return false;
	return resolveEffectivePricing(status.connection, status.runtime, modelId).pricedBy === "free";
}

function shortRuntimeName(name: string): string {
	return name
		.replace(/\s*\(OpenAI-compat\)\s*/g, "")
		.replace(/\s+native API$/i, "")
		.replace(/\s+API$/i, "")
		.replace(/\s+SDK$/i, "");
}

function authLabel(deps: { providers: ProvidersContract; status: ConnectionStatus }): string {
	const { providers, status } = deps;
	if (!status.runtime) return "unknown";
	const auth = providers.auth.statusForConnection(status.connection, status.runtime);
	if (!auth.available) return "disconnected";
	if (auth.source === "environment") return auth.detail ? `env:${auth.detail}` : "environment";
	if (auth.source === "none") return "not required";
	return auth.detail ? `${auth.source}:${auth.detail}` : auth.source;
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

function statusPriority(status: ConnectionStatus): number {
	if (status.available && status.health.status === "healthy") return 0;
	if (status.available && status.health.status !== "down") return 1;
	return 2;
}

function buildSummary(rows: ReadonlyArray<ModelRow>, connections: number, activeRef: string): ModelOverlaySummary {
	let yoursModels = 0;
	let noRetentionModels = 0;
	let hostedModels = 0;
	for (const row of rows) {
		if (!row.selectable) continue;
		const kind = row.dataClass?.class;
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
		focusedModels: rows.filter((row) => row.selectable && row.visibleByDefault !== false).length,
	};
}

/**
 * Build the connection-first model picker. Each configured connection renders one
 * row per candidate wire model (see `modelsForConnection`). Connections without
 * a resolvable wire model still render a single "no-model" row so users can
 * see the connection exists and why it is not selectable. Scope stars come from
 * `settings.chat.modelPicker.cycleSet`: both plain `connectionId` and `connectionId/wireModelId` refs
 * match so a user can pin either granularity.
 */
export function buildModelItems(deps: {
	settings: Readonly<PancodeSettings>;
	providers: ProvidersContract;
	activeTarget?: RouteTarget | null;
	requireTools?: boolean;
	allowAllRuntimes?: boolean;
}): ModelItemsResult {
	const activeMain = deps.activeTarget !== undefined ? deps.activeTarget : mainRoute(deps.settings);
	const activeConnection = activeMain?.connection.trim() ?? "";
	const activeModel = activeMain?.model?.trim() ?? "";
	const activeThinking = activeMain?.thinkingLevel ?? undefined;
	const requireTools = deps.requireTools !== false;
	const activeRef = activeConnection && activeModel ? modelRefWords(activeConnection, activeModel) : activeConnection;
	const favoriteSet = new Set(deps.settings.chat.modelPicker?.favorites ?? []);
	const recentSet = new Set(listRecentModels({ limit: deps.settings.chat.modelPicker?.recentLimit ?? 12 }));
	const list = [...deps.providers.list()]
		.filter((status) => {
			if (status.runtime === null) return false;
			return deps.allowAllRuntimes === true || isOrchestratorEligibleRuntime(status.runtime);
		})
		.sort((a, b) => {
			const aActive = a.connection.id === activeConnection ? 0 : 1;
			const bActive = b.connection.id === activeConnection ? 0 : 1;
			return (
				aActive - bActive ||
				statusPriority(a) - statusPriority(b) ||
				(a.runtime?.displayName ?? a.connection.runtime).localeCompare(b.runtime?.displayName ?? b.connection.runtime) ||
				a.connection.id.localeCompare(b.connection.id)
			);
		});
	const scopeSet = new Set(deps.settings.chat.modelPicker.cycleSet ?? []);
	const rows: ModelRow[] = [];
	for (const status of list) {
		const { connection } = status;
		const runtimeName = status.runtime?.displayName ?? connection.runtime;
		const runtimeShortName = shortRuntimeName(runtimeName);
		const candidates = chatModelCandidatesForStatus(status);
		const sourceNote = modelListNoteForStatus(status);
		const authText = authLabel({ providers: deps.providers, status });
		const singleConnection = list.length === 1;
		if (candidates.length === 0) {
			const fallbackModel = connection.defaultModel?.trim() ?? "";
			const dataClass = dataClassOf(connection, fallbackModel.length > 0 ? fallbackModel : null, status.runtime?.tier);
			const freeHosted = isFreeHostedRow(status, fallbackModel, dataClass);
			const resolution =
				fallbackModel.length > 0
					? resolveOverlayRuntimeConnection({
							providers: deps.providers,
							status,
							wireModelId: fallbackModel,
							...(activeThinking !== undefined ? { requestedThinkingLevel: activeThinking } : {}),
						})
					: null;
			const rowCaps = resolution?.capabilities ?? status.capabilities;
			const decisions = resolution?.capabilityDecisions ?? fallbackCapabilityDecisions(status, rowCaps);
			const row: ModelRow = {
				value: connection.id,
				connection: connection.id,
				model: "",
				runtimeName,
				runtimeShortName,
				runtimeId: status.runtime?.id ?? connection.runtime,
				apiFamily: status.runtime?.apiFamily ?? "unknown",
				bucket: dataClassWord(dataClass),
				dataClass,
				...(freeHosted ? { freeHosted } : {}),
				source: "missing",
				residency: runtimeHasResidency(status) ? "unknown" : null,
				authText,
				available: status.available,
				reason: status.reason,
				healthToken: healthToken(status),
				healthText: healthText(status),
				healthCheckedAt: status.health.lastCheckAt,
				caps: rowCaps,
				capabilityDecisions: decisions,
				thinking: resolution?.thinking ?? "unresolved",
				thinkingNote: resolution?.thinkingNote ?? null,
				streaming: decisions.streaming,
				diagnostics: resolution?.diagnostics ?? [
					{
						severity: "error",
						code: "model-not-configured",
						message: `connection '${connection.id}' has no model configured`,
					},
				],
				badges: capabilityBadges(rowCaps),
				context: contextDecisionLabel(decisions),
				maxTokens: maxTokensDecisionLabel(decisions),
				active: connection.id === activeConnection,
				scoped: scopeSet.has(connection.id),
				favorite: false,
				recent: false,
				defaultModel: false,
				visibleByDefault: connection.id === activeConnection || scopeSet.has(connection.id),
				selectable: false,
			};
			rows.push(row);
			continue;
		}
		for (const candidate of candidates) {
			const wireModel = candidate.id;
			const rowRef = `${connection.id}/${wireModel}`;
			const resolution = resolveOverlayRuntimeConnection({
				providers: deps.providers,
				status,
				wireModelId: wireModel,
				...(activeThinking !== undefined ? { requestedThinkingLevel: activeThinking } : {}),
			});
			const rowCaps = resolution.capabilities;
			const decisions = resolution.capabilityDecisions;
			const badges = capabilityBadges(rowCaps);
			const exactScopeHit = scopeSet.has(rowRef);
			const connectionScopeHit = scopeSet.has(connection.id);
			const scopeHit = exactScopeHit || connectionScopeHit;
			const active = connection.id === activeConnection && wireModel === activeModel;
			const favorite = favoriteSet.has(rowRef) || exactScopeHit;
			const recent = recentSet.has(rowRef);
			const defaultModel = wireModel === connection.defaultModel;
			const connectionScopedFocus = connectionScopeHit && (active || defaultModel);
			const focusPinned = singleConnection && candidate.source === "configured";
			const dataClass = dataClassOf(connection, wireModel, status.runtime?.tier);
			const freeHosted = isFreeHostedRow(status, wireModel, dataClass);
			const row: ModelRow = {
				value: rowRef,
				connection: connection.id,
				model: wireModel,
				...(candidate.label ? { displayName: candidate.label } : {}),
				runtimeName,
				runtimeShortName,
				runtimeId: status.runtime?.id ?? connection.runtime,
				apiFamily: status.runtime?.apiFamily ?? "unknown",
				bucket: dataClassWord(dataClass),
				dataClass,
				...(freeHosted ? { freeHosted } : {}),
				source: candidate.source,
				...(sourceNote ? { sourceNote } : {}),
				...(candidate.loadState ? { loadState: candidate.loadState } : {}),
				...(candidate.loadStateDetail ? { loadStateDetail: candidate.loadStateDetail } : {}),
				residency: modelResidencyWord(status, wireModel),
				authText,
				available: status.available,
				reason: status.reason,
				healthToken: healthToken(status),
				healthText: healthText(status),
				healthCheckedAt: status.health.lastCheckAt,
				caps: rowCaps,
				capabilityDecisions: decisions,
				thinking: resolution.thinking,
				thinkingNote: resolution.thinkingNote,
				streaming: resolution.streaming,
				diagnostics: resolution.diagnostics,
				badges,
				context: contextDecisionLabel(decisions),
				maxTokens: maxTokensDecisionLabel(decisions),
				active,
				scoped: scopeHit,
				favorite,
				recent,
				defaultModel,
				focusPinned,
				visibleByDefault: active || favorite || recent || defaultModel || connectionScopedFocus || focusPinned,
				// A model that cannot call tools stays listed so the operator can see it
				// exists and why it is refused, but it cannot be chosen for roles requiring tools.
				selectable: !requireTools || supportsAgentRoleTools(decisions),
			};
			rows.push(row);
		}
	}
	const summary = buildSummary(rows, list.length, activeRef);
	const activeStatus = list.find((status) => status.connection.id === activeConnection);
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

/**
 * Keep the connection-qualified ref ahead of the bare model id. This mirrors
 * pi-coding-agent's provider-first model-selector search text, so an exact
 * connection/model query ranks ahead of a proxy connection carrying that ref as its
 * model id. PanCode's runtime and availability facts remain searchable after the
 * ranking prefix.
 */
function modelSelectorSearchText(row: ModelRow): string {
	const qualifiedModel = row.model.length > 0 ? `${row.connection}/${row.model}` : row.connection;
	return [
		row.connection,
		qualifiedModel,
		row.connection,
		row.model,
		row.displayName ?? "",
		row.runtimeName,
		row.runtimeShortName,
		row.runtimeId,
		row.apiFamily,
		row.bucket,
		row.source,
		row.loadState ?? "",
		row.loadStateDetail ?? "",
		row.badges,
		row.context,
		row.maxTokens,
		row.authText,
		row.healthText,
	].join(" ");
}

/**
 * Rows a query names, best first: a word of the ref that starts with the query, then the ref containing every word of
 * it, then the row's other facts (runtime, health, residency) containing them. A scattered-letter match only answers
 * when nothing contains the query, because `ornith` matching an embedding model through letters spread across its
 * runtime name and health is noise, not a result (J2-F09).
 */
export function filterModelRows(rows: ReadonlyArray<ModelRow>, query: string): ModelRow[] {
	const words = query.trim().toLowerCase().split(/\s+/u).filter(Boolean);
	if (words.length === 0) return [...rows];
	const tiers: ModelRow[][] = [[], [], []];
	for (const row of rows) {
		const ref = (row.model.length > 0 ? `${row.connection}/${row.model}` : row.connection).toLowerCase();
		const facts = modelSelectorSearchText(row).toLowerCase();
		if (!words.every((word) => ref.includes(word))) {
			if (words.every((word) => facts.includes(word))) tiers[2]?.push(row);
			continue;
		}
		const first = words[0] ?? "";
		const startsWord = ref.split(/[/\s:_.-]+/u).some((part) => part.startsWith(first)) || ref.startsWith(first);
		tiers[startsWord ? 0 : 1]?.push(row);
	}
	const contained = tiers.flat();
	return contained.length > 0 ? contained : fuzzyFilter([...rows], query, modelSelectorSearchText);
}
