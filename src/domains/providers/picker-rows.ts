// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Build and cache the shared model picker rows for every surface (terminal picker, ACP, web app) in one fixed order
 * (#61). Interactive-only presentation (theme tokens, health colours, residency prose) stays in `src/interactive/`.
 */

import type { PancodeSettings } from "../../core/config.js";
import type { DataClassFact } from "../../core/data-class.js";
import { dataClassOf } from "../../core/data-class.js";
import type { FundingDefinitions } from "../../core/funding-config.js";
import { isSubscriptionFundedRoute, resolveFundingBinding } from "../../core/funding-config.js";
import { listRecentModels } from "../../core/recent-models.js";
import { type JobRow, jobRoles } from "../../core/route-jobs.js";
import { mainRoute } from "../../core/route-layers.js";
import { planWithInferredMain } from "../../core/route-rows.js";
import type { RouteTarget } from "../../core/routes.js";
import { renderRatesPerMillion } from "../../core/telemetry/render.js";
import type { PickerFunding, PickerMark, PickerRow } from "../../core/views/model-picker.js";
import { orderPickerRows } from "../../core/views/model-picker.js";
import { supportsAgentRoleTools } from "./capabilities.js";
import { resolveEffectivePricing } from "./catalog.js";
import type { ConnectionStatus, ProvidersContract } from "./contract.js";
import { isOrchestratorEligibleRuntime } from "./eligibility.js";
import { connectionFundingEvidence } from "./funding-evidence.js";
import type { ProviderModelSource } from "./model-discovery.js";
import { chatModelCandidatesForStatus, modelListNoteForStatus } from "./model-discovery.js";
import { thinkingEffectNote } from "./model-runtime-capabilities.js";
import { type ModelFit, modelFitFor, planRoutes, type RouteInventoryAgent } from "./route-defaults.js";
import type { RuntimeCapabilityDecision, RuntimeResolutionDiagnostic } from "./runtime-resolution.js";
import { resolveRuntimeConnection } from "./runtime-resolution.js";
import type { CapabilityFlags, ThinkingLevel } from "./types/capability-flags.js";

export interface PickerRowsInput {
	settings: Readonly<PancodeSettings>;
	providers: ProvidersContract;
	activeTarget?: RouteTarget | null;
	requireTools?: boolean;
	allowAllRuntimes?: boolean;
}

export interface PickerEntry {
	row: PickerRow;
	status: ConnectionStatus;
	source: ProviderModelSource | "missing";
	sourceNote?: string;
	loadState?: string;
	loadStateDetail?: string;
	authText: string;
	capabilities: CapabilityFlags;
	capabilityDecisions: RuntimeCapabilityDecision;
	/** The thinking display the runtime resolves for the active level, or "unresolved". */
	thinking: string;
	thinkingEffectiveLevel?: ThinkingLevel;
	thinkingNote: string | null;
	streaming: boolean;
	diagnostics: RuntimeResolutionDiagnostic[];
	scoped: boolean;
	freeHosted: boolean;
	recent?: boolean;
	focusPinned?: boolean;
}

interface RowRuntimeResolution {
	diagnostics: RuntimeResolutionDiagnostic[];
	capabilities: CapabilityFlags;
	capabilityDecisions: RuntimeCapabilityDecision;
	thinking: string;
	thinkingEffectiveLevel?: ThinkingLevel;
	thinkingNote: string | null;
	thinkingLevels: ThinkingLevel[];
	streaming: boolean;
}

interface RowPricing {
	funding: PickerFunding;
	price: string;
	freeHosted: boolean;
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

/** Resolve the same runtime and capability descriptor used by the footer and chat loop for one picker row (#61). */
function resolveRowRuntimeConnection(input: {
	providers: ProvidersContract;
	status: ConnectionStatus;
	wireModelId: string;
	requestedThinkingLevel?: ThinkingLevel;
}): RowRuntimeResolution {
	const resolution = resolveRuntimeConnection(providersWithStatusFallback(input.providers, input.status), {
		connectionId: input.status.connection.id,
		wireModelId: input.wireModelId,
		requestedThinkingLevel: input.requestedThinkingLevel ?? "low",
		use: "orchestrator",
		requireTools: true,
		requireStreaming: true,
		requireOutputBudget: true,
	});
	if (resolution.ok) {
		return {
			diagnostics: resolution.diagnostics,
			capabilities: resolution.connection.capabilities,
			capabilityDecisions: resolution.connection.capabilityDecisions,
			thinking: resolution.connection.modelRuntime.thinking.display,
			thinkingEffectiveLevel: resolution.connection.modelRuntime.thinking.effectiveLevel,
			thinkingNote: thinkingEffectNote({
				...resolution.connection.modelRuntime.thinking,
				model: resolution.connection.modelRuntime.modelId,
			}),
			thinkingLevels: [...resolution.connection.modelRuntime.thinking.supportedLevels],
			streaming: resolution.connection.capabilityDecisions.streaming,
		};
	}
	const capabilities = input.status.capabilities;
	const decisions = fallbackCapabilityDecisions(input.status, capabilities);
	return {
		diagnostics: resolution.diagnostics,
		capabilities,
		capabilityDecisions: decisions,
		thinking: "unresolved",
		thinkingNote: null,
		thinkingLevels: [],
		streaming: decisions.streaming,
	};
}

function shortRuntimeName(name: string): string {
	return name
		.replace(/\s*\(OpenAI-compat\)\s*/g, "")
		.replace(/\s+native API$/i, "")
		.replace(/\s+API$/i, "")
		.replace(/\s+SDK$/i, "");
}

function authLabel(providers: ProvidersContract, status: ConnectionStatus): string {
	if (!status.runtime) return "unknown";
	const auth = providers.auth.statusForConnection(status.connection, status.runtime);
	if (!auth.available) return "disconnected";
	if (auth.source === "environment") return auth.detail ? `env:${auth.detail}` : "environment";
	if (auth.source === "none") return "not required";
	return auth.detail ? `${auth.source}:${auth.detail}` : auth.source;
}

const splitModelLabel = (value: string): string[] =>
	value
		.toLowerCase()
		.split(/[^\p{L}\p{N}]+/u)
		.filter(Boolean);

/** Display name when it adds words the model id does not already carry, or undefined when it only restates the id. */
function getDistinctModelName(id: string, name?: string): string | undefined {
	const trimmed = name?.trim();
	if (!trimmed) return undefined;
	const idWords = splitModelLabel(id);
	const idTokens = new Set(idWords);
	const compactId = idWords.join("");
	const isCovered = (word: string) => idTokens.has(word) || (word.length > 1 && compactId.includes(word));
	return splitModelLabel(trimmed).every(isCovered) ? undefined : trimmed;
}

function isConnectionSubscriptionFunded(status: ConnectionStatus, fundingDefs?: Readonly<FundingDefinitions>): boolean {
	const { connection, runtime } = status;
	const observation =
		fundingDefs &&
		connection.funding &&
		Object.hasOwn(fundingDefs, connection.funding.pool) &&
		fundingDefs[connection.funding.pool]?.scheme === "detected"
			? connectionFundingEvidence(connection, runtime ?? undefined).observation
			: undefined;
	const funding = fundingDefs ? resolveFundingBinding(fundingDefs, connection.funding, observation) : null;
	return isSubscriptionFundedRoute({ runtime: runtime ?? connection.runtime, funding });
}

/** Resolve funding, formatted rate, and free-hosted flag without inferring locality from price (#50, #61). */
function resolveRowPricing(
	status: ConnectionStatus,
	wireModelId: string,
	dataClass: DataClassFact,
	subscriptionFunded: boolean,
): RowPricing {
	if (subscriptionFunded) {
		const freeHosted =
			dataClass.class === "hosted" &&
			(status.connection.pricing === "free" ||
				(status.connection.pricing !== undefined &&
					status.runtime !== null &&
					resolveEffectivePricing(status.connection, status.runtime, wireModelId).pricedBy === "free"));
		return { funding: "subscription", price: "", freeHosted };
	}
	const effective =
		status.runtime !== null ? resolveEffectivePricing(status.connection, status.runtime, wireModelId) : null;
	const freeHosted =
		dataClass.class === "hosted" && (status.connection.pricing === "free" || effective?.pricedBy === "free");
	if (effective?.pricedBy === "free") {
		return { funding: "no charge", price: "", freeHosted };
	}
	if (effective !== null && effective.rates !== null) {
		return { funding: "rates", price: renderRatesPerMillion(effective.rates), freeHosted };
	}
	return { funding: "unpriced", price: "", freeHosted };
}

function positiveContextWindow(value: number): number | null {
	return Number.isFinite(value) && value > 0 ? value : null;
}

function buildFavoriteRankMap(favorites: ReadonlyArray<string>, cycleSet: ReadonlyArray<string>): Map<string, number> {
	const ranks = new Map<string, number>();
	for (let i = 0; i < favorites.length; i++) {
		const ref = favorites[i];
		if (ref !== undefined && !ranks.has(ref)) ranks.set(ref, i);
	}
	// Exact connection/model entries in cycleSet pin rows as favourites after explicit settings favourites (#61).
	for (let i = 0; i < cycleSet.length; i++) {
		const ref = cycleSet[i];
		if (ref?.includes("/") && !ranks.has(ref)) {
			ranks.set(ref, favorites.length + i);
		}
	}
	return ranks;
}

function buildRecentRankMap(recents: ReadonlyArray<string>): Map<string, number> {
	const ranks = new Map<string, number>();
	for (let i = 0; i < recents.length; i++) {
		const ref = recents[i];
		if (ref !== undefined && !ranks.has(ref)) ranks.set(ref, i);
	}
	return ranks;
}

function eligibleStatuses(input: PickerRowsInput): ConnectionStatus[] {
	return input.providers.list().filter((status) => {
		if (status.runtime === null) return false;
		return input.allowAllRuntimes === true || isOrchestratorEligibleRuntime(status.runtime);
	});
}

/** Build every entry now, ordered by orderPickerRows. */
export function buildPickerEntries(input: PickerRowsInput): PickerEntry[] {
	const activeMain = input.activeTarget !== undefined ? input.activeTarget : mainRoute(input.settings);
	const activeConnection = activeMain?.connection.trim() ?? "";
	const activeModel = activeMain?.model?.trim() ?? "";
	const activeThinking = activeMain?.thinkingLevel ?? undefined;
	const requireTools = input.requireTools !== false;
	const modelPicker = input.settings.chat.modelPicker;
	const favorites = modelPicker?.favorites ?? [];
	const cycleSet = modelPicker?.cycleSet ?? [];
	const recentLimit = modelPicker?.recentLimit ?? 12;
	const recents = listRecentModels({ limit: recentLimit });
	const favoriteRank = buildFavoriteRankMap(favorites, cycleSet);
	const recentRank = buildRecentRankMap(recents);
	const scopeSet = new Set(cycleSet);
	const list = eligibleStatuses(input);
	const singleConnection = list.length === 1;
	const entries: PickerEntry[] = [];

	for (const status of list) {
		const { connection } = status;
		const runtimeName = status.runtime?.displayName ?? connection.runtime;
		const runtime = shortRuntimeName(runtimeName);
		const discoveredCandidates = chatModelCandidatesForStatus(status);
		const sourceNote = modelListNoteForStatus(status);
		const authText = authLabel(input.providers, status);
		const connectionActive = connection.id === activeConnection;
		const subscriptionFunded = isConnectionSubscriptionFunded(status, input.settings.funding);
		const candidates =
			connectionActive && activeModel.length > 0 && !discoveredCandidates.some((candidate) => candidate.id === activeModel)
				? [{ id: activeModel, source: "configured" as const }, ...discoveredCandidates]
				: discoveredCandidates;

		if (candidates.length === 0) {
			const fallbackModel = connection.defaultModel?.trim() ?? "";
			const dataClass = dataClassOf(connection, fallbackModel.length > 0 ? fallbackModel : null, status.runtime?.tier);
			const pricing = resolveRowPricing(status, fallbackModel, dataClass, subscriptionFunded);
			const resolution =
				fallbackModel.length > 0
					? resolveRowRuntimeConnection({
							providers: input.providers,
							status,
							wireModelId: fallbackModel,
							...(activeThinking !== undefined ? { requestedThinkingLevel: activeThinking } : {}),
						})
					: null;
			const capabilities = resolution?.capabilities ?? status.capabilities;
			const decisions = resolution?.capabilityDecisions ?? fallbackCapabilityDecisions(status, capabilities);
			const mark: PickerMark | null = connectionActive ? "active" : null;
			const row: PickerRow = {
				value: connection.id,
				connection: connection.id,
				model: "",
				runtime,
				mark,
				rank: 0,
				short: mark !== null,
				connectionActive,
				price: pricing.price,
				funding: pricing.funding,
				dataClass,
				contextWindow: positiveContextWindow(decisions.contextWindow),
				caps: { tools: decisions.tools, images: decisions.vision, reasoning: decisions.reasoning },
				thinkingLevels: resolution?.thinkingLevels ?? [],
				selectable: false,
				refusal: "no model configured",
			};
			entries.push({
				row,
				status,
				source: "missing",
				...(sourceNote ? { sourceNote } : {}),
				authText,
				capabilities,
				capabilityDecisions: decisions,
				thinking: resolution?.thinking ?? "unresolved",
				...(resolution?.thinkingEffectiveLevel !== undefined
					? { thinkingEffectiveLevel: resolution.thinkingEffectiveLevel }
					: {}),
				thinkingNote: resolution?.thinkingNote ?? null,
				streaming: decisions.streaming,
				diagnostics: resolution?.diagnostics ?? [
					{
						severity: "error",
						code: "model-not-configured",
						message: `connection '${connection.id}' has no model configured`,
					},
				],
				scoped: scopeSet.has(connection.id),
				freeHosted: pricing.freeHosted,
			});
			continue;
		}

		for (const candidate of candidates) {
			const wireModel = candidate.id;
			const rowRef = `${connection.id}/${wireModel}`;
			const resolution = resolveRowRuntimeConnection({
				providers: input.providers,
				status,
				wireModelId: wireModel,
				...(activeThinking !== undefined ? { requestedThinkingLevel: activeThinking } : {}),
			});
			const capabilities = resolution.capabilities;
			const decisions = resolution.capabilityDecisions;
			const scoped = scopeSet.has(rowRef) || scopeSet.has(connection.id);
			const active = connectionActive && wireModel === activeModel;
			const favRank = favoriteRank.get(rowRef);
			const recRank = recentRank.get(rowRef);
			const defaultModel = wireModel === connection.defaultModel;
			const focusPinned = singleConnection && candidate.source === "configured";

			let mark: PickerMark | null = null;
			let rank = 0;
			if (active) {
				mark = "active";
			} else if (favRank !== undefined) {
				mark = "favorite";
				rank = favRank;
			} else if (recRank !== undefined) {
				mark = "recent";
				rank = recRank;
			} else if (defaultModel || focusPinned) {
				mark = "default";
			}

			const dataClass = dataClassOf(connection, wireModel, status.runtime?.tier);
			const pricing = resolveRowPricing(status, wireModel, dataClass, subscriptionFunded);
			const label = getDistinctModelName(wireModel, candidate.label);
			const selectable = !requireTools || supportsAgentRoleTools(decisions);

			const row: PickerRow = {
				value: rowRef,
				connection: connection.id,
				model: wireModel,
				...(label !== undefined ? { label } : {}),
				runtime,
				mark,
				rank,
				short: mark !== null,
				connectionActive,
				price: pricing.price,
				funding: pricing.funding,
				dataClass,
				contextWindow: positiveContextWindow(decisions.contextWindow),
				caps: { tools: decisions.tools, images: decisions.vision, reasoning: decisions.reasoning },
				thinkingLevels: resolution.thinkingLevels,
				selectable,
				...(selectable ? {} : { refusal: "cannot call tools" }),
			};
			entries.push({
				row,
				status,
				source: candidate.source,
				...(sourceNote ? { sourceNote } : {}),
				...(candidate.loadState ? { loadState: candidate.loadState } : {}),
				...(candidate.loadStateDetail ? { loadStateDetail: candidate.loadStateDetail } : {}),
				authText,
				capabilities,
				capabilityDecisions: decisions,
				thinking: resolution.thinking,
				...(resolution.thinkingEffectiveLevel !== undefined
					? { thinkingEffectiveLevel: resolution.thinkingEffectiveLevel }
					: {}),
				thinkingNote: resolution.thinkingNote,
				streaming: resolution.streaming,
				diagnostics: resolution.diagnostics,
				scoped,
				freeHosted: pricing.freeHosted,
				...(recRank !== undefined ? { recent: true } : {}),
				...(focusPinned ? { focusPinned: true } : {}),
			});
		}
	}

	// Order entries by their rows through the shared view so every surface sees the same fixed order (#61).
	const byRow = new Map<PickerRow, PickerEntry>();
	for (const entry of entries) byRow.set(entry.row, entry);
	return orderPickerRows(entries.map((entry) => entry.row)).flatMap((row) => {
		const entry = byRow.get(row);
		return entry === undefined ? [] : [entry];
	});
}

function pickerCacheKey(input: PickerRowsInput): string {
	const activeMain = input.activeTarget !== undefined ? input.activeTarget : mainRoute(input.settings);
	const modelPicker = input.settings.chat.modelPicker;
	const recentLimit = modelPicker?.recentLimit ?? 12;
	const recents = listRecentModels({ limit: recentLimit });
	const authStates = eligibleStatuses(input).map(
		(status) => [status.connection.id, authLabel(input.providers, status)] as const,
	);
	return JSON.stringify([
		activeMain?.connection.trim() ?? "",
		activeMain?.model?.trim() ?? "",
		activeMain?.thinkingLevel ?? "",
		input.requireTools !== false,
		input.allowAllRuntimes === true,
		modelPicker?.favorites ?? [],
		modelPicker?.cycleSet ?? [],
		recentLimit,
		recents,
		input.settings.funding ?? null,
		input.providers.catalogRevision(),
		authStates,
	]);
}

let cachedMemo: { providers: ProvidersContract; key: string; entries: ReadonlyArray<PickerEntry> } | null = null;

/** The memo when its key is unchanged, else build synchronously and remember. */
export function pickerEntries(input: PickerRowsInput): ReadonlyArray<PickerEntry> {
	const key = pickerCacheKey(input);
	if (cachedMemo !== null && cachedMemo.providers === input.providers && cachedMemo.key === key) {
		return cachedMemo.entries;
	}
	const entries = buildPickerEntries(input);
	cachedMemo = { providers: input.providers, key, entries };
	return entries;
}

/** pickerEntries(input).map((entry) => entry.row): what ACP and the web app read. */
export function pickerRows(input: PickerRowsInput): PickerRow[] {
	return pickerEntries(input).map((entry) => entry.row);
}

const WARM_DEBOUNCE_MS = 250;
let warmTimer: ReturnType<typeof setTimeout> | null = null;

/** Rebuild the memo on a 250 ms debounce (unref'd timer), so the next open finds it ready. */
export function warmPickerRows(input: () => PickerRowsInput): void {
	if (warmTimer !== null) clearTimeout(warmTimer);
	warmTimer = setTimeout(() => {
		warmTimer = null;
		try {
			pickerEntries(input());
		} catch {
			// Background warming is opportunistic (#61): a torn-down or mid-reload input must not fail the session.
		}
	}, WARM_DEBOUNCE_MS);
	warmTimer.unref();
}

export interface JobPickerRows {
	/** Every configured model, whatever runs it; which jobs it can do is for `fitOf` to say. */
	readonly rows: PickerRow[];
	readonly fitOf: (jobId: string, row: PickerRow) => ModelFit;
}

/** The models and how each suits every job, for a surface that picks a model for a job from another process. */
export function pickerRowsForJobs(
	input: Pick<PickerRowsInput, "settings" | "providers"> & { agents: ReadonlyArray<RouteInventoryAgent> },
	jobs: ReadonlyArray<JobRow>,
): JobPickerRows {
	const { settings, providers, agents } = input;
	const plan = planWithInferredMain(settings, (main) =>
		planRoutes({
			settings,
			main,
			statuses: providers.list(),
			runtimeFor: (id) => providers.getRuntime(id),
			...(agents.length > 0 ? { agents } : {}),
			knowledgeBase: providers.knowledgeBase,
		}),
	);
	const mainRows = new Map(pickerRows({ settings, providers }).map((row) => [row.value, row]));
	const fits = new Map(jobs.map((job) => [job.id, modelFitFor(plan, jobRoles(job), settings)]));
	const refused = (refusal: string): ModelFit => ({ refusal, reason: refusal, rank: Number.POSITIVE_INFINITY });
	return {
		rows: buildPickerEntries({ settings, providers, activeTarget: null, requireTools: false, allowAllRuntimes: true })
			.map((entry) => entry.row)
			.filter((row) => row.model !== ""),
		fitOf: (jobId, row) => {
			const own = jobId === "main" ? mainRows.get(row.value) : row;
			if (own === undefined) return refused(`connection ${row.connection} cannot run the main chat`);
			const fit = fits.get(jobId)?.({ connection: row.connection, model: row.model, thinkingLevel: null });
			if (fit === undefined) return refused("cannot do this job");
			return fit.refusal !== null || own.selectable ? fit : refused(own.refusal ?? "cannot do this job");
		},
	};
}
