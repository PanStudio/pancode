// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Background next-prompt suggestion service for role `suggest` (#55).
 *
 * Generates four one-line follow-up paths (`recommended`, `bold`, `safe`, `stop`)
 * on a proven `"small"` model strictly distinct from the live `main` route.
 * Runs at most one non-blocking bounded call with zero retries, zero fallback
 * chain walking, zero sensitive persistence, and #50 conversation-data + live
 * flow admission enforced at both dispatch and delivery.
 */

import { classifyCallFailure } from "../../core/call-failure.js";
import type { PancodeSettings } from "../../core/config.js";
import { conversationDataRefusal, dataClassOf } from "../../core/data-class.js";
import type { ThinkingLevel } from "../../core/defaults.js";
import { defaultModelTier, type ModelTier } from "../../core/model-tier.js";
import { keepRouteLayers, mainRoute, targetWithDefaultModel } from "../../core/route-layers.js";
import { requestedThinking } from "../../core/telemetry/call-effort.js";
import type { TelemetryHub } from "../../core/telemetry/hub.js";
import type { CallRouteOrigin } from "../../core/telemetry/schemas.js";
import { isRecord } from "../../core/type-guards.js";
import { sanitizeCallTargetText } from "../../lib/call-target/call-target.js";
import { redactForMemoryRoute } from "../../lib/secrets/memory-route.js";
import {
	type ConnectionDescriptor,
	canonicalizeWireModelId,
	isModelRoutedRuntime,
	type ProvidersContract,
	type ResolvedRuntimeConnection,
	type ResolvedSideTarget,
	resolveRuntimeConnection,
	resolveSideRoute,
} from "../providers/index.js";
import { openCallScope } from "../telemetry/index.js";
import {
	type AdmitBackgroundMeteredCall,
	type AdmitBackgroundModelFlow,
	type BackgroundBudgetInputs,
	type BackgroundCallJournal,
	backgroundMemoryEndpointBusy,
	prepareBackgroundMemoryModel,
	prepareBackgroundMemoryRoute,
} from "./background-route.js";
import {
	TaskMemoryBudgetSkipError,
	TaskMemoryEndpointBusyError,
	TaskMemoryEndpointPreemptedError,
	TaskMemoryInformationFlowBlockedError,
} from "./task-memory-policy.js";

/** Four one-line next-prompt paths returned to the operator composer. */
export interface NextPromptSuggestions {
	readonly recommended: string;
	readonly bold: string;
	readonly safe: string;
	readonly stop: string;
}

/** Bounded turn context handed to the suggestion service; never persisted. */
export interface NextPromptSuggestionInput {
	readonly lastUserPrompt: string;
	readonly lastAssistantSummary: string;
	readonly activeTasks?: readonly string[];
	readonly recentTools?: readonly string[];
	/** Originating session id when known, so metered admission cannot borrow another session's grant (#90). */
	readonly sessionId?: string | null | undefined;
}

export type NextPromptSuggestionSkipReason =
	| "aborted"
	| "empty_input"
	| "unrouted"
	| "main_fallback"
	| "no_main_route"
	| "route_unavailable"
	| "same_as_main"
	| "tier_not_small"
	| "tier_unproven"
	| "privacy_refused"
	| "endpoint_busy"
	| "budget_skipped"
	| "client_error"
	| "malformed";

export type NextPromptSuggestionOutcome =
	| {
			readonly status: "ready";
			readonly suggestions: NextPromptSuggestions;
			readonly route: { readonly connectionId: string; readonly modelId: string };
	  }
	| {
			readonly status: "skipped";
			readonly reason: NextPromptSuggestionSkipReason;
	  };

export type SuggestionRouteEligibility =
	| {
			readonly eligible: true;
			readonly connectionId: string;
			readonly wireModelId: string;
			readonly resolved: ResolvedSideTarget;
			readonly refined: ResolvedRuntimeConnection;
	  }
	| {
			readonly eligible: false;
			readonly reason: Extract<
				NextPromptSuggestionSkipReason,
				| "unrouted"
				| "main_fallback"
				| "no_main_route"
				| "route_unavailable"
				| "same_as_main"
				| "tier_not_small"
				| "tier_unproven"
			>;
	  };

export interface NextPromptSuggestionServiceOptions {
	readonly providers: ProvidersContract;
	readonly getSettings: () => Readonly<PancodeSettings> | undefined;
	readonly bus?: Pick<TelemetryHub, "emit"> | null;
	readonly admitModelFlow: AdmitBackgroundModelFlow;
	readonly sessionSpendUsd?: () => number;
	readonly admitMeteredCall?: AdmitBackgroundMeteredCall;
	readonly callJournal: BackgroundCallJournal;
	/** Hard per-call timeout cap in ms (bounded by `settings.context.memory.timeoutMs`). */
	readonly timeoutMs?: number;
	/** Tight completion token budget for the four one-line suggestions. */
	readonly maxTokens?: number;
}

export interface NextPromptSuggestionService {
	/** Run one non-blocking suggestion pass, aborting any prior in-flight pass. */
	request(input: NextPromptSuggestionInput, signal?: AbortSignal): Promise<NextPromptSuggestionOutcome>;
	/** Immediately abort any in-flight suggestion pass. */
	cancel(): void;
}

const DEFAULT_SUGGESTION_TIMEOUT_MS = 8_000;
const DEFAULT_SUGGESTION_MAX_TOKENS = 192;
const MAX_SUGGESTION_CHARS = 120;
const MIN_SUGGESTION_GRAPHEMES = 3;
const MAX_USER_PROMPT_INPUT_CHARS = 600;
const MAX_ASSISTANT_SUMMARY_INPUT_CHARS = 900;
const MAX_TASK_INPUT_CHARS = 120;
const MAX_TOOL_INPUT_CHARS = 40;
const OPAQUE_ALIAS_IDS: ReadonlySet<string> = new Set([
	"auto",
	"default",
	"fusion",
	"fast",
	"smart",
	"balanced",
	"cheap",
	"router",
	"best",
	"primary",
	"secondary",
]);
const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });

// Explicit ANSI CSI / OSC / single-ESC stripper layered with `sanitizeCallTargetText`.
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional terminal escape sequence sanitization
const ANSI_ESCAPE_RE = /\u001b(?:\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/gu;

const SUGGESTION_SYSTEM_PROMPT = `You suggest four ultra-concise, single-line next prompts for an engineering agent operator after a completed turn.
Return ONLY one JSON object with exactly these four string keys:
{"recommended":"most likely next step","bold":"ambitious or broader next step","safe":"cautious verify-first next step","stop":"clean wrap-up or stop prompt"}
Rules:
- Each value must be one plain line under 120 characters, actionable, and written as the operator's next message.
- Never start any suggestion with "/" (no slash commands).
- Never include markdown fences, quotes, bullet prefixes, secrets, or terminal escape codes.`;

function toGraphemes(text: string): string[] {
	return Array.from(GRAPHEME_SEGMENTER.segment(text), ({ segment }) => segment);
}

function takeWithinCap(graphemes: readonly string[], maxChars: number): string {
	let out = "";
	let codePoints = 0;
	let count = 0;
	for (const grapheme of graphemes) {
		const cp = [...grapheme].length;
		if (count + 1 > maxChars || codePoints + cp > maxChars) break;
		out += grapheme;
		count += 1;
		codePoints += cp;
	}
	return out;
}

function cleanInputField(raw: string, maxChars: number): string {
	const cleaned = redactForMemoryRoute(sanitizeCallTargetText(raw.replace(ANSI_ESCAPE_RE, " ")))
		.replace(/\p{Cc}+/gu, " ")
		.replace(/\s+/gu, " ")
		.trim();
	const graphemes = toGraphemes(cleaned);
	if (graphemes.length <= maxChars && [...cleaned].length <= maxChars) return cleaned;
	return takeWithinCap(graphemes, maxChars).trim();
}

/**
 * Sanitize one suggestion line: strip terminal escape sequences and control characters,
 * redact secrets, collapse to a single line, bound length, and reject leading `/` slash commands.
 * Returns null when the result is empty, malformed, or starts with `/`.
 */
export function sanitizeSuggestionText(raw: string, maxChars = MAX_SUGGESTION_CHARS): string | null {
	if (typeof raw !== "string") return null;
	const cleaned = redactForMemoryRoute(sanitizeCallTargetText(raw.replace(ANSI_ESCAPE_RE, " ")))
		.replace(/```[\s\S]*?```/gu, " ")
		.replace(/`([^`]+)`/gu, "$1")
		.replace(/[\p{Cc}\p{Cf}]+/gu, " ")
		.replace(/^[\s"'`*\-•]+|[\s"'`]+$/gu, "")
		.replace(/\s+/gu, " ")
		.trim();
	if (cleaned.length === 0 || cleaned.startsWith("/")) return null;
	const graphemes = toGraphemes(cleaned);
	const bounded =
		graphemes.length <= maxChars && [...cleaned].length <= maxChars ? cleaned : takeWithinCap(graphemes, maxChars).trim();
	if (bounded.length === 0 || bounded.startsWith("/")) return null;
	if (toGraphemes(bounded).length < MIN_SUGGESTION_GRAPHEMES) return null;
	if (!/[\p{L}\p{N}]/u.test(bounded)) return null;
	return bounded;
}

function stripReasoningAndFences(raw: string): string {
	return raw
		.replace(/<(think|thinking|reasoning|scratchpad)\b[^>]*>[\s\S]*?<\/\1\s*>/giu, " ")
		.replace(/<(think|thinking|reasoning|scratchpad)\b[^>]*>[\s\S]*$/iu, " ")
		.replace(/^[^\S\n]*```[^\n]*$/gmu, " ")
		.trim();
}

/**
 * Parse and sanitize a raw model completion into `{ recommended, bold, safe, stop }`.
 * Returns null when JSON is missing/malformed or any of the four lines fails sanitization.
 */
export function parseNextPromptSuggestions(raw: string): NextPromptSuggestions | null {
	if (typeof raw !== "string" || raw.trim().length === 0) return null;
	const cleaned = stripReasoningAndFences(raw);
	const match = /\{[^{}]*\}/u.exec(cleaned);
	if (match === null) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(match[0]);
	} catch {
		return null;
	}
	if (!isRecord(parsed)) return null;
	const recommended = typeof parsed.recommended === "string" ? sanitizeSuggestionText(parsed.recommended) : null;
	const bold = typeof parsed.bold === "string" ? sanitizeSuggestionText(parsed.bold) : null;
	const safe = typeof parsed.safe === "string" ? sanitizeSuggestionText(parsed.safe) : null;
	const stop = typeof parsed.stop === "string" ? sanitizeSuggestionText(parsed.stop) : null;
	if (recommended === null || bold === null || safe === null || stop === null) return null;
	return { recommended, bold, safe, stop };
}

/**
 * Canonical unprefixed model identifier used to detect when two connections or
 * router aliases serve the same underlying model (e.g. `openrouter/anthropic/claude-haiku-4.5`
 * vs `anthropic/claude-haiku-4-5`).
 */
function canonicalUnprefixedModelId(modelId: string): string {
	const trimmed = modelId.trim().toLowerCase();
	const withoutPrefix = trimmed.split("/").at(-1) ?? trimmed;
	const withoutBracket = withoutPrefix.replace(/\[\d+[km]\]$/u, "");
	return withoutBracket.replace(/(\d)\.(\d)/gu, "$1-$2");
}

function collectModelIdForms(
	providers: ProvidersContract,
	connectionId: string,
	rawModelIds: ReadonlyArray<string | null | undefined>,
): { exact: Set<string>; canonical: Set<string> } {
	const exact = new Set<string>();
	const canonical = new Set<string>();
	const status = providers.list().find((entry) => entry.connection.id === connectionId);
	const add = (value: string | null | undefined): void => {
		const trimmed = value?.trim();
		if (!trimmed) return;
		exact.add(trimmed.toLowerCase());
		canonical.add(canonicalUnprefixedModelId(trimmed));
		if (status !== undefined) {
			const canon = canonicalizeWireModelId(status, trimmed).trim();
			if (canon.length > 0) {
				exact.add(canon.toLowerCase());
				canonical.add(canonicalUnprefixedModelId(canon));
			}
		}
	};
	for (const id of rawModelIds) add(id);
	return { exact, canonical };
}

function isSameModelAsMain(
	providers: ProvidersContract,
	settings: Readonly<PancodeSettings>,
	candidateConnectionId: string,
	candidateModels: ReadonlyArray<string | null | undefined>,
	mainConnectionId: string,
	mainTargetModel: string | null,
	mainThinkingLevel: ThinkingLevel,
): boolean {
	const mainForms = collectModelIdForms(providers, mainConnectionId, [mainTargetModel]);
	try {
		const mainResolved = resolveRuntimeConnection(providers, {
			connectionId: mainConnectionId,
			...(mainTargetModel ? { wireModelId: mainTargetModel } : {}),
			requestedThinkingLevel: mainThinkingLevel,
			use: "orchestrator",
			requireTools: false,
		});
		if (mainResolved.ok) {
			const resolvedId = mainResolved.connection.wireModelId.trim();
			if (resolvedId.length > 0) {
				mainForms.exact.add(resolvedId.toLowerCase());
				mainForms.canonical.add(canonicalUnprefixedModelId(resolvedId));
			}
		}
	} catch {
		// Fall through to fail-closed check below if main cannot resolve a model id.
	}
	if (mainTargetModel === null) {
		const mainConnection =
			providers.getConnection(mainConnectionId) ?? settings.connections.find((c) => c.id === mainConnectionId);
		if (mainConnection?.defaultModel) {
			const def = mainConnection.defaultModel.trim();
			if (def.length > 0) {
				mainForms.exact.add(def.toLowerCase());
				mainForms.canonical.add(canonicalUnprefixedModelId(def));
			}
		}
	}
	// Fail closed when live main has no provable model identity.
	if (mainForms.exact.size === 0) return true;

	const candidateForms = collectModelIdForms(providers, candidateConnectionId, candidateModels);
	if (candidateForms.exact.size === 0) return true;

	if (candidateConnectionId === mainConnectionId) {
		for (const id of candidateForms.exact) {
			if (mainForms.exact.has(id)) return true;
		}
	}
	for (const canon of candidateForms.canonical) {
		if (mainForms.canonical.has(canon)) return true;
	}
	return false;
}

/**
 * Evaluate whether role `suggest` has a ready, non-main, positively proven `"small"` model.
 * Performs zero network I/O and emits zero notices.
 */
export function evaluateSuggestionRouteEligibility(
	providers: ProvidersContract,
	settings: Readonly<PancodeSettings>,
): SuggestionRouteEligibility {
	const resolution = resolveSideRoute(providers, settings, "suggest", { announce: false });
	if (resolution.status !== "routed" || resolution.targets.length === 0) {
		return { eligible: false, reason: "unrouted" };
	}
	const resolved = resolution.targets[0] as ResolvedSideTarget;
	const acceptedSteps = resolution.resolution.steps.filter((step) => step.skipped === null);
	const winningStep = acceptedSteps[resolved.index];
	if (resolved.implicit || resolved.origin.key === "main" || winningStep?.target === "main") {
		return { eligible: false, reason: "main_fallback" };
	}

	const rawMain = mainRoute(settings);
	if (rawMain === null) {
		return { eligible: false, reason: "no_main_route" };
	}
	const mainTarget = targetWithDefaultModel(settings, rawMain);

	const connectionId = resolved.target.connection.trim();
	const requestedModelId = resolved.model?.trim() ?? "";
	if (!connectionId || !requestedModelId) {
		return { eligible: false, reason: "unrouted" };
	}

	let refined: ResolvedRuntimeConnection;
	try {
		refined = prepareBackgroundMemoryModel(providers, connectionId, requestedModelId, "off").refined;
	} catch {
		return { eligible: false, reason: "route_unavailable" };
	}

	if (
		isSameModelAsMain(
			providers,
			settings,
			connectionId,
			[requestedModelId, refined.wireModelId],
			mainTarget.connection,
			mainTarget.model,
			mainTarget.thinkingLevel ?? "off",
		)
	) {
		return { eligible: false, reason: "same_as_main" };
	}

	const redirected = resolved.model !== refined.wireModelId;

	// Positive small-model proof:
	// 1. Explicit operator override (`settings.models.<id>.tier` / `providers.modelTierOverride`).
	// On redirect (`resolved.model !== refined.wireModelId`), never fall back to the pre-redirect
	// `resolved.model`, and fail closed unless `refined.wireModelId` itself has explicit `tier === "small"`.
	const explicitTier: ModelTier | null =
		settings.models?.[refined.wireModelId]?.tier ?? providers.modelTierOverride?.(refined.wireModelId) ?? null;
	if (explicitTier !== null) {
		if (explicitTier !== "small") return { eligible: false, reason: "tier_not_small" };
		return { eligible: true, connectionId, wireModelId: refined.wireModelId, resolved, refined };
	}
	if (redirected) {
		return { eligible: false, reason: "tier_unproven" };
	}

	// Opaque router aliases never prove small tier without an explicit operator override.
	const fullLower = refined.wireModelId.trim().toLowerCase();
	const unprefixedLower = (fullLower.split("/").at(-1) ?? "").trim();
	if (OPAQUE_ALIAS_IDS.has(fullLower) || OPAQUE_ALIAS_IDS.has(unprefixedLower)) {
		return { eligible: false, reason: "tier_unproven" };
	}

	// 2. Classified tier from `resolveSideRoute` when wire model matches resolved model.
	if (resolved.model !== null && refined.wireModelId === resolved.model && resolved.classifiedTier != null) {
		if (resolved.classifiedTier !== "small") return { eligible: false, reason: "tier_not_small" };
		return { eligible: true, connectionId, wireModelId: refined.wireModelId, resolved, refined };
	}

	// 3. Default model-tier heuristic (`defaultModelTier`).
	const inferredTier = defaultModelTier({
		modelId: refined.wireModelId,
		contextWindow: refined.contextWindowDetails.effectiveContextWindow,
		...(refined.runtimeTier !== undefined ? { runtimeTier: refined.runtimeTier } : {}),
		inCatalog: false,
	});
	if (inferredTier !== "small") {
		return { eligible: false, reason: "tier_unproven" };
	}

	return { eligible: true, connectionId, wireModelId: refined.wireModelId, resolved, refined };
}

function checkSuggestionPrivacyAndFlow(input: {
	settings: Readonly<PancodeSettings> | undefined;
	providers: ProvidersContract;
	connectionId: string;
	wireModelId: string;
	origin: CallRouteOrigin;
	fallbackConnection?: ConnectionDescriptor;
	fallbackRuntimeTier?: string | undefined;
	admitModelFlow: AdmitBackgroundModelFlow;
}): string | null {
	const { settings, providers, connectionId, wireModelId, origin, admitModelFlow } = input;
	if (settings === undefined) return "settings unavailable";
	if (typeof admitModelFlow !== "function") return "privacy flow admission is unavailable";
	const settingsConnection = settings.connections.find((c) => c.id === connectionId);
	const baseConnection = providers.getConnection(connectionId) ?? input.fallbackConnection ?? null;
	let connection: ConnectionDescriptor | null;
	if (settingsConnection !== undefined) {
		if (baseConnection !== null) {
			const { data: _staleData, ...baseWithoutData } = baseConnection;
			connection = { ...baseWithoutData, ...settingsConnection };
		} else {
			connection = settingsConnection;
		}
	} else {
		connection = baseConnection;
	}
	if (connection === null) return `connection ${connectionId} is no longer configured`;
	const runtime = providers.getRuntime(connection.runtime);
	const runtimeTier = runtime?.tier ?? input.fallbackRuntimeTier;
	const main = mainRoute(settings);
	if (main === null) return "main route is not configured";
	const dataRefusal = conversationDataRefusal({
		destination: {
			connectionId,
			model: wireModelId,
			fact: dataClassOf(connection, wireModelId, runtimeTier),
		},
		main,
		modelRouted: connection.modelRouter === true || isModelRoutedRuntime(connection.runtime),
		originScope: origin.scope,
	});
	if (dataRefusal !== null) return dataRefusal;
	const flowRefusal = admitModelFlow({
		connectionId,
		runtimeId: connection.runtime,
		wireModelId,
		origin,
		connection,
		runtimeTier,
	});
	if (flowRefusal !== null) return flowRefusal;
	return null;
}

function buildSuggestionUserPrompt(input: NextPromptSuggestionInput): string | null {
	const cleanPrompt = cleanInputField(input.lastUserPrompt, MAX_USER_PROMPT_INPUT_CHARS);
	const cleanSummary = cleanInputField(input.lastAssistantSummary, MAX_ASSISTANT_SUMMARY_INPUT_CHARS);
	if (cleanPrompt.length === 0 && cleanSummary.length === 0) return null;
	const cleanTasks = (input.activeTasks ?? [])
		.map((task) => cleanInputField(task, MAX_TASK_INPUT_CHARS))
		.filter((task) => task.length > 0)
		.slice(0, 3);
	const cleanTools = (input.recentTools ?? [])
		.map((tool) => cleanInputField(tool, MAX_TOOL_INPUT_CHARS))
		.filter((tool) => tool.length > 0)
		.slice(0, 4);
	const lines: string[] = [];
	if (cleanTasks.length > 0) lines.push(`Active tasks: ${cleanTasks.join(" | ")}`);
	if (cleanTools.length > 0) lines.push(`Recent tools: ${cleanTools.join(", ")}`);
	if (cleanPrompt.length > 0) lines.push(`Last user prompt: ${cleanPrompt}`);
	if (cleanSummary.length > 0) lines.push(`Last assistant reply: ${cleanSummary}`);
	return lines.join("\n");
}

/**
 * Execute one non-blocking, bounded suggestion call on role `suggest`.
 * Enforces positive small-model proof, distinctness from live `main`, #50 privacy
 * and live flow admission at both dispatch and delivery, and strict cancellation.
 * Never retries, never walks fallback chains, and never persists prompt or suggestion text.
 */
export async function generateNextPromptSuggestions(
	options: NextPromptSuggestionServiceOptions,
	input: NextPromptSuggestionInput,
	signal?: AbortSignal,
): Promise<NextPromptSuggestionOutcome> {
	if (signal?.aborted) return { status: "skipped", reason: "aborted" };
	if (typeof options.admitModelFlow !== "function") return { status: "skipped", reason: "privacy_refused" };
	if (typeof options.callJournal !== "function") return { status: "skipped", reason: "route_unavailable" };

	const rawUserPrompt = buildSuggestionUserPrompt(input);
	if (rawUserPrompt === null) return { status: "skipped", reason: "empty_input" };

	const currentSettings = options.getSettings();
	if (currentSettings === undefined) return { status: "skipped", reason: "unrouted" };
	const snapshot = structuredClone(currentSettings);
	keepRouteLayers(currentSettings, snapshot);

	const eligibility = evaluateSuggestionRouteEligibility(options.providers, snapshot);
	if (!eligibility.eligible) return { status: "skipped", reason: eligibility.reason };

	const { connectionId, wireModelId, resolved, refined } = eligibility;

	// Dispatch gate: #50 conversation-data refusal + live flow admission before ANY network I/O.
	const dispatchRefusal = checkSuggestionPrivacyAndFlow({
		settings: snapshot,
		providers: options.providers,
		connectionId,
		wireModelId,
		origin: resolved.origin,
		fallbackConnection: refined.connection,
		fallbackRuntimeTier: refined.runtime.tier,
		admitModelFlow: options.admitModelFlow,
	});
	if (dispatchRefusal !== null) return { status: "skipped", reason: "privacy_refused" };

	const configuredTimeout = options.timeoutMs ?? DEFAULT_SUGGESTION_TIMEOUT_MS;
	const effectiveTimeoutMs = Math.max(
		1_000,
		Math.min(configuredTimeout, snapshot.context.memory.timeoutMs || configuredTimeout),
	);
	const maxTokens = Math.max(64, Math.min(options.maxTokens ?? DEFAULT_SUGGESTION_MAX_TOKENS, 256));

	let originSessionId: string | undefined = input.sessionId ?? options.callJournal.currentSessionId?.() ?? undefined;
	const admitMetered = options.admitMeteredCall;
	// Omit `sideShare`: `"suggest"` is journaled under `role: "helper"` (not `"memory"`)
	// and must never consume memory's `SIDE_SHARE_FREE_CALLS` or leave ghost holds on it.
	const budget: BackgroundBudgetInputs = {
		settings: snapshot,
		...(options.sessionSpendUsd === undefined ? {} : { sessionSpendUsd: options.sessionSpendUsd }),
		...(originSessionId !== undefined ? { sessionId: originSessionId } : {}),
		...(admitMetered === undefined
			? {}
			: {
					admitMeteredCall: (target) =>
						admitMetered({
							...target,
							...(target.sessionId === undefined && originSessionId !== undefined ? { sessionId: originSessionId } : {}),
						}),
				}),
	};

	const combinedAdmitFlow: AdmitBackgroundModelFlow = (destination) => {
		const liveSettings = options.getSettings();
		if (liveSettings === undefined) return "settings unavailable";
		const live = evaluateSuggestionRouteEligibility(options.providers, liveSettings);
		if (
			!live.eligible ||
			live.connectionId !== connectionId ||
			live.wireModelId !== wireModelId ||
			live.connectionId !== destination.connectionId ||
			live.wireModelId !== destination.wireModelId
		) {
			return live.eligible ? "suggest route changed before send" : `suggest route is no longer eligible (${live.reason})`;
		}
		return checkSuggestionPrivacyAndFlow({
			settings: liveSettings,
			providers: options.providers,
			connectionId: destination.connectionId,
			wireModelId: destination.wireModelId,
			origin: live.resolved.origin,
			fallbackConnection: live.refined.connection,
			fallbackRuntimeTier: live.refined.runtime.tier,
			admitModelFlow: options.admitModelFlow,
		});
	};

	let prepared: ReturnType<typeof prepareBackgroundMemoryRoute>;
	try {
		prepared = prepareBackgroundMemoryRoute(
			options.providers,
			connectionId,
			wireModelId,
			effectiveTimeoutMs,
			options.bus ?? null,
			snapshot.connections,
			resolved.origin,
			"suggest",
			combinedAdmitFlow,
			budget,
			"off",
		);
	} catch {
		return { status: "skipped", reason: "route_unavailable" };
	}

	// Non-blocking endpoint occupancy pre-check before metadata probe or auth.
	if (backgroundMemoryEndpointBusy(options.providers, prepared.endpointKey, snapshot.connections)) {
		return { status: "skipped", reason: "endpoint_busy" };
	}

	if (signal?.aborted) return { status: "skipped", reason: "aborted" };

	const controller = new AbortController();
	const onExternalAbort = (): void => {
		controller.abort();
	};
	let timer: ReturnType<typeof setTimeout> | null = null;
	let listenerAttached = false;
	let scope: Awaited<ReturnType<typeof openCallScope>> | null = null;

	try {
		if (signal !== undefined) {
			signal.addEventListener("abort", onExternalAbort, { once: true });
			listenerAttached = true;
			if (signal.aborted) {
				return { status: "skipped", reason: "aborted" };
			}
		}

		const hardDeadlineMs = effectiveTimeoutMs + (prepared.client.loadAllowanceMs?.() ?? 0);
		timer = setTimeout(() => controller.abort(), hardDeadlineMs);

		const journalOptions = options.callJournal(connectionId, prepared.wireModelId, "suggest", prepared.origin);
		if (journalOptions === undefined) {
			return { status: "skipped", reason: "route_unavailable" };
		}
		if (originSessionId === undefined && journalOptions.origin !== null) {
			originSessionId = journalOptions.origin.id;
		}

		const runtime = options.providers.getRuntime(journalOptions.runtimeId);
		const connection = options.providers.getConnection(connectionId);
		const openedScope = await openCallScope(
			{
				...journalOptions,
				tier: runtime?.tier ?? "unknown",
				baseUrl: connection?.url ?? "",
				cacheTrackerMode: "stateless-head",
			},
			{
				api: runtime?.apiFamily ?? "unknown",
				id: prepared.wireModelId,
				baseUrl: connection?.url ?? "",
			},
		);
		scope = openedScope;

		if (signal?.aborted || controller.signal.aborted) {
			return { status: "skipped", reason: "aborted" };
		}

		const callTelemetry = {
			...openedScope,
			startAttempt(next?: Parameters<typeof openedScope.startAttempt>[0]) {
				openedScope.startAttempt({ ...requestedThinking(prepared.client.thinkingLevel), ...next });
			},
		};
		callTelemetry.startAttempt();

		const runCall = () =>
			prepared.client.complete({
				purpose: "suggest",
				systemPrompt: SUGGESTION_SYSTEM_PROMPT,
				userPrompt: redactForMemoryRoute(rawUserPrompt),
				maxTokens,
				signal: controller.signal,
				callTelemetry,
			});

		const response = await openedScope.withContext(runCall);

		if (signal?.aborted || controller.signal.aborted) {
			return { status: "skipped", reason: "aborted" };
		}

		// Delivery gate: re-evaluate live route eligibility (including main-becoming-suggest),
		// #50 conversation-data refusal, and live flow admission against live settings,
		// live origin, and live connection descriptor before returning any suggestion.
		const liveDeliverySettings = options.getSettings();
		if (liveDeliverySettings === undefined) {
			return { status: "skipped", reason: "unrouted" };
		}
		const liveDelivery = evaluateSuggestionRouteEligibility(options.providers, liveDeliverySettings);
		if (!liveDelivery.eligible) {
			return { status: "skipped", reason: liveDelivery.reason };
		}
		if (liveDelivery.connectionId !== connectionId || liveDelivery.wireModelId !== prepared.wireModelId) {
			return { status: "skipped", reason: "route_unavailable" };
		}
		const deliveryRefusal = checkSuggestionPrivacyAndFlow({
			settings: liveDeliverySettings,
			providers: options.providers,
			connectionId,
			wireModelId: prepared.wireModelId,
			origin: liveDelivery.resolved.origin,
			fallbackConnection: liveDelivery.refined.connection,
			fallbackRuntimeTier: liveDelivery.refined.runtime.tier,
			admitModelFlow: options.admitModelFlow,
		});
		if (deliveryRefusal !== null) {
			return { status: "skipped", reason: "privacy_refused" };
		}

		const suggestions = parseNextPromptSuggestions(response.text);
		if (suggestions === null) {
			return { status: "skipped", reason: "malformed" };
		}

		return {
			status: "ready",
			suggestions,
			route: { connectionId, modelId: prepared.wireModelId },
		};
	} catch (error) {
		if (scope !== null) {
			try {
				scope.settle({
					stopReason: controller.signal.aborted ? "aborted" : "error",
					failure: classifyCallFailure(error, { invoked: false, aborted: controller.signal.aborted }),
				});
			} catch {
				// Ignore settlement failure so cleanup proceeds safely.
			}
		}
		if (signal?.aborted || controller.signal.aborted) {
			return { status: "skipped", reason: "aborted" };
		}
		if (error instanceof TaskMemoryInformationFlowBlockedError) {
			return { status: "skipped", reason: "privacy_refused" };
		}
		if (error instanceof TaskMemoryEndpointBusyError || error instanceof TaskMemoryEndpointPreemptedError) {
			return { status: "skipped", reason: "endpoint_busy" };
		}
		if (error instanceof TaskMemoryBudgetSkipError) {
			return { status: "skipped", reason: "budget_skipped" };
		}
		return { status: "skipped", reason: "client_error" };
	} finally {
		if (timer !== null) clearTimeout(timer);
		if (listenerAttached) signal?.removeEventListener("abort", onExternalAbort);
		if (scope !== null) {
			try {
				await scope.close();
			} catch {
				// Ignore scope release failure during cleanup.
			}
		}
	}
}

/**
 * Create a reusable, non-activated next-prompt suggestion service that keeps at most
 * one request in flight and cancels prior work on new requests or explicit `cancel()`.
 */
export function createNextPromptSuggestionService(
	options: NextPromptSuggestionServiceOptions,
): NextPromptSuggestionService {
	let inFlight: AbortController | null = null;
	return {
		async request(input, signal) {
			if (signal?.aborted) return { status: "skipped", reason: "aborted" };
			inFlight?.abort();
			const local = new AbortController();
			inFlight = local;
			const onAbort = (): void => {
				local.abort();
			};
			let listenerAttached = false;
			try {
				if (signal !== undefined) {
					signal.addEventListener("abort", onAbort, { once: true });
					listenerAttached = true;
					if (signal.aborted) return { status: "skipped", reason: "aborted" };
				}
				return await generateNextPromptSuggestions(options, input, local.signal);
			} catch {
				return {
					status: "skipped",
					reason: signal?.aborted || local.signal.aborted ? "aborted" : "client_error",
				};
			} finally {
				if (listenerAttached) signal?.removeEventListener("abort", onAbort);
				if (inFlight === local) inFlight = null;
			}
		},
		cancel() {
			inFlight?.abort();
			inFlight = null;
		},
	};
}
