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
import { cannotDoJob, type JobRow, jobRoles, type ModelFit } from "../../core/route-jobs.js";
import { mainRoute } from "../../core/route-layers.js";
import type { RouteTarget } from "../../core/routes.js";
import { renderRatesPerMillion } from "../../core/telemetry/render.js";
import type { PickerFunding, PickerMark, PickerRow } from "../../core/views/model-picker.js";
import { orderPickerRows } from "../../core/views/model-picker.js";
import { supportsAgentRoleTools } from "./capabilities.js";
import { resolveEffectivePricing } from "./catalog.js";
import { connectionCatalogRevision } from "./connection-catalog-rows.js";
import type { ConnectionStatus, ProvidersContract } from "./contract.js";
import { isOrchestratorEligibleRuntime } from "./eligibility.js";
import { connectionFundingEvidence } from "./funding-evidence.js";
import type { ProviderModelSource } from "./model-discovery.js";
import { chatModelCandidatesForStatus, modelListNoteForStatus } from "./model-discovery.js";
import { thinkingEffectNote } from "./model-runtime-capabilities.js";
import { reasoningProbeCacheStamp } from "./probe/reasoning-cache.js";
import { currentRoutePlan, modelFitFor } from "./route-defaults.js";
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
	/** The connection's status as of the last `pickerEntries` call; a new check time alone does not rebuild the row. */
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

/** Build every entry, ordered by orderPickerRows, pausing after each so a caller can spread the work. */
function* pickerEntrySteps(input: PickerRowsInput): Generator<undefined, PickerEntry[]> {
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
			yield;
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
			yield;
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

/** Build every entry now. */
export function buildPickerEntries(input: PickerRowsInput): PickerEntry[] {
	const steps = pickerEntrySteps(input);
	for (;;) {
		const step = steps.next();
		if (step.done) return step.value;
	}
}

/** Everything a row is built from: what the picker shows is stale exactly when this changes. */
function pickerCacheKey(input: PickerRowsInput): string {
	const activeMain = input.activeTarget !== undefined ? input.activeTarget : mainRoute(input.settings);
	const modelPicker = input.settings.chat.modelPicker;
	const recentLimit = modelPicker?.recentLimit ?? 12;
	const recents = listRecentModels({ limit: recentLimit });
	const credentials = eligibleStatuses(input).map((status) => [
		status.connection.id,
		authLabel(input.providers, status),
		isConnectionSubscriptionFunded(status, input.settings.funding),
	]);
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
		input.providers.catalogRevision(),
		connectionCatalogRevision(),
		reasoningProbeCacheStamp(),
		credentials,
	]);
}

interface PickerMemo {
	providers: ProvidersContract;
	key: string;
	steps: ReturnType<typeof pickerEntrySteps>;
	/** Null until `steps` has run to its end. */
	entries: ReadonlyArray<PickerEntry> | null;
}

let memo: PickerMemo | null = null;

/** The entries for this input, or null when `until` passes first; the next call for the same input goes on from there. */
function advancePickerEntries(input: PickerRowsInput, until: number): ReadonlyArray<PickerEntry> | null {
	const { providers } = input;
	const key = pickerCacheKey(input);
	const build: PickerMemo =
		memo?.providers === providers && memo.key === key
			? memo
			: { providers, key, steps: pickerEntrySteps(input), entries: null };
	memo = null; // A build that throws is not picked up again.
	while (build.entries === null) {
		const step = build.steps.next();
		if (step.done) build.entries = step.value;
		else if (performance.now() >= until) break;
	}
	memo = build;
	if (build.entries === null) return null;
	const statuses = new Map(providers.list().map((status) => [status.connection.id, status]));
	for (const entry of build.entries) entry.status = statuses.get(entry.row.connection) ?? entry.status;
	return build.entries;
}

/** The memo when its key is unchanged, else build synchronously, from where a warm-up stopped, and remember. */
export function pickerEntries(input: PickerRowsInput): ReadonlyArray<PickerEntry> {
	return advancePickerEntries(input, Number.POSITIVE_INFINITY) ?? [];
}

/** pickerEntries(input).map((entry) => entry.row): what ACP and the web app read. */
export function pickerRows(input: PickerRowsInput): PickerRow[] {
	return pickerEntries(input).map((entry) => entry.row);
}

const WARM_DEBOUNCE_MS = 250;
/** How long a warm-up holds the main thread at a time, and how long it then leaves it to keys and frames. */
const WARM_SLICE_MS = 8;
let warmTimer: ReturnType<typeof setTimeout> | null = null;

/** Rebuild the memo in slices after a 250 ms debounce (unref'd timers), so the next open finds it ready. */
export function warmPickerRows(input: () => PickerRowsInput, delayMs = WARM_DEBOUNCE_MS): void {
	if (warmTimer !== null) clearTimeout(warmTimer);
	warmTimer = setTimeout(() => {
		warmTimer = null;
		try {
			if (advancePickerEntries(input(), performance.now() + WARM_SLICE_MS) === null) warmPickerRows(input, WARM_SLICE_MS);
		} catch {
			// Background warming is opportunistic (#61): a torn-down or mid-reload input must not fail the session.
		}
	}, delayMs);
	warmTimer.unref();
}

export interface JobPickerRows {
	/** Every configured model, whatever runs it; which jobs it can do is for `fitOf` to say. */
	readonly rows: PickerRow[];
	readonly jobIds: ReadonlyArray<string>;
	readonly fitOf: (jobId: string, ref: Pick<PickerRow, "connection" | "model">) => ModelFit;
}

/** The models and how each suits every job, the main chat's own limits included. */
export function pickerRowsForJobs(
	input: Parameters<typeof currentRoutePlan>[0],
	jobs: ReadonlyArray<JobRow>,
): JobPickerRows {
	const { settings, providers } = input;
	const plan = currentRoutePlan(input);
	const rows = buildPickerEntries({
		settings,
		providers,
		activeTarget: null,
		requireTools: false,
		allowAllRuntimes: true,
	}).flatMap(({ row }) => (row.model === "" ? [] : [row]));
	const byValue = (list: ReadonlyArray<PickerRow>) => new Map(list.map((row) => [row.value, row]));
	const every = byValue(rows);
	const forMain = byValue(pickerRows({ settings, providers }));
	const fits = new Map(jobs.map((job) => [job.id, modelFitFor(plan, jobRoles(job), settings)]));
	return {
		rows,
		jobIds: jobs.map((job) => job.id),
		fitOf: (jobId, { connection, model }) => {
			const own = (jobId === "main" ? forMain : every).get(`${connection}/${model}`);
			if (own === undefined && jobId === "main") return cannotDoJob(`connection ${connection} cannot run the main chat`);
			const fit = fits.get(jobId)?.({ connection, model, thinkingLevel: null }) ?? cannotDoJob();
			return fit.refusal !== null || own?.selectable !== false ? fit : cannotDoJob(own.refusal);
		},
	};
}
