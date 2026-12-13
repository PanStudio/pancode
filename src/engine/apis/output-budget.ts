// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type {
	Api,
	AssistantMessage,
	Context,
	Model,
	ModelThinkingLevel,
	SimpleStreamOptions,
	StreamOptions,
	ThinkingBudgets,
} from "@earendil-works/pi-ai";
import { clampMaxTokensToContext, DEFAULT_THINKING_BUDGETS } from "@earendil-works/pi-ai/api/simple-options";
import { clampThinkingLevel } from "@earendil-works/pi-ai/models";
import { estimateMessageTokens, estimateTextTokens } from "@earendil-works/pi-ai/utils/estimate";
import { PANCODE_MIN_MAX_OUTPUT_TOKENS } from "../../core/context-floor.js";
import { defaultOutputLimit } from "../../core/output-bound.js";
import { SMALL_WINDOW_TOKENS } from "../../domains/context/fold/pressure.js";
import type { ReasoningOffReachable, ThinkingLevel } from "../../domains/providers/types/capability-flags.js";
import type { LocalModelQuirks, ThinkingMechanism } from "../../domains/providers/types/local-model-quirks.js";
import { ceilChars, estimateAgentMessageTokens, toolSchemaChars } from "../../domains/session/context-accounting.js";
import { normalizeContext, resolvedRequestContext } from "../context.js";

/**
 * Pi clamps max_tokens to the remaining window on every simple stream, with its
 * own safety margin. PanCode's clamp below reads that margin off Pi's clamp rather
 * than copying it, so a Pi change moves both. Only the margin comes from Pi: the
 * input is sized by {@link estimateInputTokensFromContext}, because Pi's
 * estimator anchors on the last assistant usage, which is stale after
 * observation masking or working-set eviction (the `contextUsageInvalidated`
 * stamp), and it throws on an assistant message that carries no usage. A worker
 * request carries its guard's own count instead ({@link PinnedInputTokens}).
 */
const MARGIN_PROBE_WINDOW = 1_000_000;
const CONTEXT_BUDGET_SAFETY_TOKENS =
	MARGIN_PROBE_WINDOW -
	clampMaxTokensToContext(
		{ contextWindow: MARGIN_PROBE_WINDOW } as Model<Api>,
		normalizeContext({ messages: [] }),
		MARGIN_PROBE_WINDOW,
	);

/**
 * The most Pi's clamp sends once a request is near full. Pi keeps a margin of 15% of the input while that still
 * leaves its minimum output, and past that point sends at most that minimum (32,768 in Pi 1.5.2..1.9.0), whatever the
 * window. Probe: Pi's clamp on a 1M window at an input of 900K, where the ratio room is negative and the fixed room
 * is not, so the result is that minimum and a Pi change moves it. A usable-output floor above it would admit a
 * request that the wire then refuses (o1 R04: gpt-6-luna's 272K window put the floor at 34,000).
 */
const PI_NEAR_FULL_OUTPUT_TOKENS = clampMaxTokensToContext(
	{ contextWindow: MARGIN_PROBE_WINDOW } as Model<Api>,
	normalizeContext({ messages: [probeAssistantAt(MARGIN_PROBE_WINDOW * 0.9)] }),
	MARGIN_PROBE_WINDOW,
);

/** An assistant turn whose usage Pi's estimator reads as `inputTokens` of context. */
function probeAssistantAt(inputTokens: number): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: "openai-responses",
		provider: "probe",
		model: "probe",
		stopReason: "stop",
		timestamp: 0,
		usage: {
			input: inputTokens,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: inputTokens,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
}

/**
 * APIs whose reasoning is drawn from the same `max_output_tokens` as the answer, with no thinking budget Pi adds on
 * top (Pi adds one only on anthropic-messages and bedrock): the OpenAI Responses wire, direct and on Codex. PanCode
 * sizes their output itself: a main turn gets {@link remainingContextMaxTokens} at the engine seam, and an answer cap
 * gets reasoning room ({@link answerOutputCap}).
 */
const RESPONSES_OUTPUT_APIS: ReadonlySet<string> = new Set(["openai-codex-responses", "openai-responses"]);

/**
 * APIs whose reasoning tokens are drawn from the same `max_tokens` / `max_output_tokens`
 * ceiling as the visible answer (with no separate thinking budget added on top).
 */
const SHARED_REASONING_OUTPUT_APIS: ReadonlySet<string> = new Set([
	"openai-codex-responses",
	"openai-responses",
	"openai-completions",
	"ollama-native",
]);

/** Whether PanCode sets this API's output cap on a request that names none ({@link RESPONSES_OUTPUT_APIS}). */
export function budgetsResponsesOutput(api: string): boolean {
	return RESPONSES_OUTPUT_APIS.has(api);
}

/**
 * Reasoning room a thinking level adds to a cap that must still hold an answer. Pi's `DEFAULT_THINKING_BUDGETS` up to
 * high; xhigh and max get twice high. The one table: steering triage reads it too.
 */
const REASONING_ROOM_TOKENS: Readonly<Record<Exclude<ModelThinkingLevel, "off">, number>> = (() => {
	const pi = (level: keyof ThinkingBudgets): number => DEFAULT_THINKING_BUDGETS[level] ?? 0;
	return {
		minimal: pi("minimal"),
		low: pi("low"),
		medium: pi("medium"),
		high: pi("high"),
		xhigh: 2 * pi("high"),
		max: 2 * pi("high"),
	};
})();

export function reasoningRoomTokens(level: ModelThinkingLevel): number {
	return level === "off" ? 0 : REASONING_ROOM_TOKENS[level];
}

/**
 * The level whose effort the wire sends for `level` on `model`, as Pi's Responses adapters resolve it: clamped to the
 * model's levels, then through its `thinkingLevelMap` (Codex sends `minimal` as `low`). "off" when the request
 * carries no reasoning effort or effort `none`.
 */
function wireReasoningLevel(model: Model<Api>, level: ModelThinkingLevel): ModelThinkingLevel {
	if (level === "off" || !model.reasoning) return "off";
	const clamped = clampThinkingLevel(model, level);
	if (clamped === "off") return "off";
	const mapped = model.thinkingLevelMap?.[clamped];
	if (mapped === null || mapped === "none") return "off";
	return mapped !== undefined && mapped in REASONING_ROOM_TOKENS ? (mapped as ModelThinkingLevel) : clamped;
}

/**
 * The output cap of a call whose own cap sizes only its answer (a side question, a draft, a judge's verdict). On an
 * API where reasoning spends the same cap ({@link SHARED_REASONING_OUTPUT_APIS}) it adds the room of the effort the
 * wire sends, and also reserves room when `off` cannot disable thinking on that route (`always-on` or
 * `reasoningOffReachable === "unattainable"`), so a reasoning model cannot spend the whole cap thinking and answer
 * nothing; never above the model's limit (or half the serving window when `maxTokens` is a shared-context ceiling).
 * Other APIs get `answerTokens` unchanged.
 */
export function answerOutputCap(model: Model<Api>, level: ModelThinkingLevel, answerTokens: number): number {
	if (!SHARED_REASONING_OUTPUT_APIS.has(model.api)) return answerTokens;
	const pancodeMeta = (
		model as {
			pancode?: {
				reasoningOffReachable?: ReasoningOffReachable;
				outputLimitSource?: string;
				quirks?: { thinking?: { mechanism?: ThinkingMechanism } };
			};
		}
	).pancode;
	const mechanism = pancodeMeta?.quirks?.thinking?.mechanism;
	const offReachable = pancodeMeta?.reasoningOffReachable;
	const effectiveWireLevel = wireReasoningLevel(model, level);
	const unstoppablyReasoning =
		effectiveWireLevel === "off" &&
		model.reasoning === true &&
		mechanism !== "none" &&
		(mechanism === "always-on" || offReachable === "unattainable" || offReachable === "unknown");
	const room = unstoppablyReasoning ? reasoningRoomTokens("low") : reasoningRoomTokens(effectiveWireLevel);
	if (room === 0) return answerTokens;
	const sharedCeiling =
		pancodeMeta?.outputLimitSource === "shared-context-ceiling" ||
		(model.contextWindow > 0 && model.maxTokens >= model.contextWindow);
	const windowBound =
		model.contextWindow > 0 ? Math.max(answerTokens, Math.floor(model.contextWindow * 0.5)) : Number.POSITIVE_INFINITY;
	const modelCap = model.maxTokens > 0 && !sharedCeiling ? model.maxTokens : windowBound;
	return Math.max(answerTokens, Math.min(answerTokens + room, modelCap));
}

/**
 * The output reserve a request needs to be sendable at all on a small window: a
 * usable 4,096-token response plus the margin Pi's clamp subtracts, so the wire
 * still allocates that response (ContextFold A5).
 */
export const ADMISSIBLE_OUTPUT_RESERVE = 4_096 + CONTEXT_BUDGET_SAFETY_TOKENS;

/** The smallest reply a small window is still worth a request for. */
const MIN_USEFUL_REPLY_TOKENS = 1_024;

/**
 * Runtimes that take no per-request output cap, so no clamp subtracts Pi's margin from the window: the Copilot SDK
 * has no per-send counterpart to maxTokens (`src/engine/copilot/stream.ts`).
 */
const UNCAPPED_OUTPUT_APIS: ReadonlySet<string> = new Set(["copilot-sdk"]);

/**
 * {@link ADMISSIBLE_OUTPUT_RESERVE} scaled to a window under 52,428 tokens: a reply of an eighth of the window, at
 * least 1,024 and at most 4,096 tokens, plus Pi's margin on a route whose request carries an output cap Pi clamps.
 * From a 32,768-token window up a capped route reserves exactly {@link ADMISSIBLE_OUTPUT_RESERVE}; below it a fixed
 * 8,192 left a 20K window no room past its first tool call (bt-r2 finding 1).
 */
export function admissibleOutputReserve(window: number, api: string | undefined): number {
	const share = Number.isFinite(window) && window > 0 ? Math.floor(window * MIN_ADMITTED_OUTPUT_SHARE) : 4_096;
	const reply = Math.min(4_096, Math.max(MIN_USEFUL_REPLY_TOKENS, share));
	return reply + outputClampMargin(api);
}

/**
 * Whether PanCode's normal main-turn send path establishes the wire output cap
 * for `model` via {@link remainingContextMaxTokens}. Only these APIs apply
 * `chat.maxOutputTokens` / profile defaults on normal requests and may apply a
 * per-request `pancodeMaxOutputTokens` cap raise without lowering Pi's own
 * `model.maxTokens` default.
 */
export function establishesMainTurnWireCap(model: { api?: string; compat?: unknown } | null | undefined): boolean {
	const api = model?.api;
	if (!api || !clampsOutputAtWire(api)) return false;
	const compat = model?.compat as { supportsMaxOutputTokens?: boolean } | undefined;
	if (RESPONSES_OUTPUT_APIS.has(api) && compat?.supportsMaxOutputTokens === false) return false;
	return true;
}

/**
 * The room Pi's clamp keeps free past a request's input on a small or nearly full window before it allocates output:
 * its fixed margin on a route whose request carries an output cap, none on one that takes no cap.
 */
export function outputClampMargin(api: string | undefined): number {
	return UNCAPPED_OUTPUT_APIS.has(api ?? "") ? 0 : CONTEXT_BUDGET_SAFETY_TOKENS;
}

/**
 * Output budget when nothing more specific applies. It is the product floor,
 * not a conservative guess: a turn that writes a source file or a wiki page
 * routinely needs tens of thousands of tokens, and every runtime PanCode targets
 * serves at least this much.
 */
const DEFAULT_MAX_OUTPUT_TOKENS = PANCODE_MIN_MAX_OUTPUT_TOKENS;

/**
 * Process-wide default output budget requested per turn, sourced from
 * chat.maxOutputTokens at session start (see
 * {@link setGlobalDefaultMaxOutputTokens}). 0 means unset: callers fall back to
 * the model's advertised cap as before.
 */
let globalDefaultMaxOutputTokens = 0;

/**
 * Install the global default output budget. {@link remainingContextMaxTokens}
 * uses it as the requested value when the caller passes no explicit maxTokens.
 * The value is always clamped down to the model's cap and the remaining context window, so a model that
 * supports less still gets less. Non-positive values disable the default.
 */
export function setGlobalDefaultMaxOutputTokens(value: number): void {
	globalDefaultMaxOutputTokens = Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/**
 * The output budget a model's profile suggests, read off the model metadata local synthesis
 * attaches. It ranks below every value the operator or the request set and above the model's
 * own cap, and the callers still clamp it to that cap and the remaining window.
 */
function recommendedOutputTokens(model: unknown, servingWindow?: number): number | undefined {
	const value = (model as { pancode?: { quirks?: { outputTokens?: unknown } } } | null | undefined)?.pancode?.quirks
		?.outputTokens;
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
	// A profile is written against the model's native window, but the runtime may
	// serve far less: qwen3.8-27b recommends 131072 and LM Studio loads it at
	// 131072, which leaves no room for input (D5). Bound the recommendation by the
	// window actually served.
	return Math.min(Math.floor(value), windowOutputBound(servingWindow));
}

/** Largest share of the serving window a profile recommendation or the product default may claim for output. */
const MAX_RECOMMENDED_OUTPUT_SHARE = 0.5;

function windowOutputBound(servingWindow: number | undefined): number {
	return servingWindow !== undefined && Number.isFinite(servingWindow) && servingWindow > 0
		? Math.max(1, Math.floor(servingWindow * MAX_RECOMMENDED_OUTPUT_SHARE))
		: Number.POSITIVE_INFINITY;
}

function clampsOutputAtWire(api: string): boolean {
	return api === "openai-completions" || api === "ollama-native" || RESPONSES_OUTPUT_APIS.has(api);
}

/**
 * The output reserve one request is admitted against, at that request's own
 * input size: the model's capability cap, the configured budget, the profile
 * recommendation and the serving window, through {@link resolveReservedOutputTokens}.
 * The main loop's admission and the worker pressure guard both resolve through
 * it, so a worker on the parent's model and window reserves what the parent's
 * fit check assumed (D1-5). The reserve depends on the input for wire-clamped
 * transports, so a caller tests `input + reserve(input) <= window` rather than
 * deriving a fixed ceiling from one reserve (D5).
 */
export function requestOutputReserve(
	model: { api?: string } | null | undefined,
	maxOutputTokens: number | null | undefined,
	contextWindow: number,
	inputTokens: number,
	overrideMaxOutputTokens?: number | null,
): number {
	return resolveReservedOutputTokens(
		maxOutputTokens,
		{ api: model?.api ?? "", contextWindow, inputTokens },
		recommendedOutputTokens(model, contextWindow),
		overrideMaxOutputTokens,
	);
}

/**
 * The output ceiling a reserve starts from. A configured chat.maxOutputTokens
 * is the operator's choice and is held as is, up to the model's cap, even when
 * the window cannot hold it, so admission refuses it by name instead of
 * shrinking it silently. Without one, the profile recommendation or the product
 * default may claim at most half the serving window: a 40K window capped by
 * --max-context-tokens would otherwise reserve 32768 and refuse every request
 * (bt-13).
 */
function outputCeiling(
	maxOutputTokens: number | null | undefined,
	recommendedTokens: number | undefined,
	window?: number,
	overrideMaxOutputTokens?: number | null,
) {
	const limit =
		typeof maxOutputTokens === "number" && Number.isFinite(maxOutputTokens) && maxOutputTokens > 0
			? maxOutputTokens
			: Number.POSITIVE_INFINITY;
	const configured =
		typeof overrideMaxOutputTokens === "number" && Number.isFinite(overrideMaxOutputTokens) && overrideMaxOutputTokens > 0
			? Math.floor(overrideMaxOutputTokens)
			: globalDefaultMaxOutputTokens;
	if (configured > 0) return Math.min(limit, configured);
	return Math.min(limit, recommendedTokens ?? DEFAULT_MAX_OUTPUT_TOKENS, windowOutputBound(window));
}

/** The operator's chat.maxOutputTokens, or null when unset. */
export function configuredMaxOutputTokens(): number | null {
	return globalDefaultMaxOutputTokens > 0 ? globalDefaultMaxOutputTokens : null;
}

/**
 * Tokens a preflight context check should hold back for the response: the
 * smaller of the model's advertised output limit and the configured output
 * budget, falling back to the product default when no budget is configured.
 * The default never claims more than half of the request's window, and on a
 * transport that does not clamp at the wire it is bounded further by
 * {@link constantReserveBound}.
 * The safety margin is not added to the full allowance: at request time
 * {@link remainingContextMaxTokens} subtracts it from the window and degrades
 * the output budget gracefully, so a hard preflight reservation of
 * limit + safety would compact earlier than the engine actually needs. For the
 * transports that degrade, the reserve still covers a usable floor plus that
 * margin, so the degraded allocation can never shrink to nothing.
 */
export function resolveReservedOutputTokens(
	maxOutputTokens?: number | null,
	request?: { api: string; contextWindow: number; inputTokens: number },
	recommendedTokens?: number,
	overrideMaxOutputTokens?: number | null,
): number {
	const ceiling = outputCeiling(maxOutputTokens, recommendedTokens, request?.contextWindow, overrideMaxOutputTokens);
	// These routes already reduce the wire ceiling to remaining room: PanCode's
	// openai-completions transport, and the Responses seam
	// ({@link withResponsesOutputBudget}). Preflight must use that same allocation,
	// rather than demanding room for the entire configured maximum (which may equal
	// the context window). Other transports retain their existing reservation contract.
	if (request && clampsOutputAtWire(request.api)) return admissionReserve(ceiling, request);
	const hasHardBudget =
		(typeof overrideMaxOutputTokens === "number" &&
			Number.isFinite(overrideMaxOutputTokens) &&
			overrideMaxOutputTokens > 0) ||
		globalDefaultMaxOutputTokens > 0;
	return hasHardBudget ? ceiling : Math.min(ceiling, constantReserveBound(request?.contextWindow));
}

/** The floor of {@link constantReserveBound}: half of the 32,768 product default. */
const MIN_BOUNDED_RESERVE_TOKENS = 16_384;

/**
 * The most an unconfigured reserve claims on a transport that does not clamp at
 * the wire, from 52,428 tokens up: a quarter of the window, never under 16,384.
 * Half a 64K window held for output put the trigger and the fit line at 32,768,
 * so autocompact ran on almost every turn (bt-48-12). The wire still asks for the
 * room left, so a request admitted against this reserve is never sent asking for
 * more than the window holds. Smaller windows keep the A5 rules.
 */
function constantReserveBound(window: number | undefined): number {
	return window !== undefined && Number.isFinite(window) && window >= SMALL_WINDOW_TOKENS
		? Math.max(MIN_BOUNDED_RESERVE_TOKENS, Math.floor(window / 4))
		: Number.POSITIVE_INFINITY;
}

/** Smallest share of the serving window a wire-clamped request must still leave for the response. */
const MIN_ADMITTED_OUTPUT_SHARE = 1 / 8;

/**
 * The reserve a wire-clamped request is admitted against. The wire shrinks
 * max_tokens to the room left after input and the safety margin, which alone
 * would admit a near-full request with a one-token response. The reserve is
 * therefore never below a usable floor plus the margin the wire subtracts, so
 * `input + reserve <= window` holds exactly when the wire allocation is at
 * least that floor. A larger wire allocation is reserved as is.
 */
function admissionReserve(ceiling: number, request: { contextWindow: number; inputTokens: number }): number {
	const window = request.contextWindow;
	if (!(window > 0) || !Number.isFinite(window)) return ceiling;
	const floor = usableOutputFloor(ceiling, window);
	const wire = clampOutputToRemainingContext(ceiling, window, request.inputTokens);
	return Math.max(floor + CONTEXT_BUDGET_SAFETY_TOKENS, wire);
}

/**
 * The smallest response a request is worth sending with: a share of the window, never above what was asked for nor
 * above what Pi's clamp sends near full ({@link PI_NEAR_FULL_OUTPUT_TOKENS}), so a request admission accepts is one
 * the wire does not then refuse.
 */
function usableOutputFloor(ceiling: number, contextWindow: number): number {
	return Math.min(
		ceiling,
		PI_NEAR_FULL_OUTPUT_TOKENS,
		Math.max(1, Math.floor(contextWindow * MIN_ADMITTED_OUTPUT_SHARE)),
	);
}

function clampOutputToRemainingContext(
	ceiling: number,
	contextWindow: number,
	inputTokens: number,
	margin = CONTEXT_BUDGET_SAFETY_TOKENS,
): number {
	const available =
		contextWindow > 0 && Number.isFinite(contextWindow)
			? Math.max(1, contextWindow - inputTokens - margin)
			: Number.POSITIVE_INFINITY;
	return Math.min(ceiling, available);
}

export function estimateInputTokensFromContext(input: Context): number {
	const context = resolvedRequestContext(input);
	const system = context.systemPrompt ? ceilChars(context.systemPrompt.length) : 0;
	const messages = context.messages.reduce((sum, msg) => sum + estimateAgentMessageTokens(msg), 0);
	const tools = (context.tools ?? []).reduce((sum, tool) => sum + ceilChars(toolSchemaChars(tool)), 0);
	return system + messages + tools;
}

/**
 * A request's input as its caller already counted and admitted it. A worker's
 * context guard sets `pancodeInputTokens` to the figure its fit check passed, so
 * admission sizes the request it fitted rather than recounting it another way
 * (A2c). The main loop sets it on every main request to the figure its
 * admission read from the published view: the A4 count after an overflow fit,
 * the live estimate otherwise.
 */
export interface PinnedInputTokens {
	pancodeInputTokens?: number;
	/** Per-request main-turn output ceiling override that still passes through local fit/overflow guards. */
	pancodeMaxOutputTokens?: number;
}

function requestInputTokens(context: Context, options: PinnedInputTokens | undefined): number {
	const pinned = options?.pancodeInputTokens;
	return typeof pinned === "number" && Number.isFinite(pinned) && pinned > 0
		? pinned
		: estimateInputTokensFromContext(context);
}

/**
 * The provider-bound copy of a request whose input the caller already counted,
 * re-anchored so Pi's clamp reads that same count. Pi sizes the input from the
 * newest assistant usage plus the messages after it, and a worker's projection
 * changes the prefix under that usage without invalidating it, so a guard
 * eviction left Pi clamping against the request before the eviction. The anchor
 * Pi would pick gets usage equal to the count less Pi's own estimate of the
 * trailing messages. Usage never reaches the wire, and the originals are not
 * touched. A request with no assistant to anchor on keeps Pi's own estimate.
 */
export function anchorContextAtInputTokens(context: Context, inputTokens: number): Context {
	if (!(inputTokens > 0) || !Number.isFinite(inputTokens)) return context;
	let latest = Number.NEGATIVE_INFINITY;
	let anchor: AssistantMessage | undefined;
	let trailing = 0;
	// Pi's rule (`getLastAssistantUsageInfo`): a usable answer no newer prefix message precedes.
	for (const message of normalizeContext(context).messages) {
		if (
			message.role === "assistant" &&
			message.timestamp >= latest &&
			message.stopReason !== "aborted" &&
			message.stopReason !== "error"
		) {
			anchor = message;
			trailing = 0;
		} else trailing += estimateMessageTokens(message);
		latest = Math.max(latest, message.timestamp);
	}
	if (anchor === undefined) return context;
	const tokens = Math.max(1, Math.round(inputTokens) - trailing);
	const usage = { ...anchor.usage, input: tokens, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: tokens };
	return {
		...context,
		messages: context.messages.map((message) => (message === anchor ? { ...anchor, usage } : message)),
	};
}

/**
 * The output a request may still produce inside its window. A route that takes no output cap
 * ({@link UNCAPPED_OUTPUT_APIS}) has no Pi clamp to subtract a margin, and admission reserves none for it
 * ({@link admissibleOutputReserve}); subtracting it here left a 25K copilot-sdk window that admission had fitted with
 * room for a reply a one-token tool-argument ceiling (memory-audit 13).
 */
export function remainingContextMaxTokens(
	model: Pick<Model<Api>, "contextWindow" | "maxTokens"> & { api?: string; pancode?: unknown },
	context: Context,
	options: (Pick<StreamOptions, "maxTokens"> & PinnedInputTokens) | undefined,
): number {
	const inputTokens = requestInputTokens(context, options);
	const contextWindow = model.contextWindow > 0 ? model.contextWindow : Number.POSITIVE_INFINITY;
	const margin = outputClampMargin(model.api);
	const resolved = clampOutputToRemainingContext(
		requestedOutputCeiling(model, options),
		contextWindow,
		inputTokens,
		margin,
	);
	return Number.isFinite(resolved) ? resolved : DEFAULT_MAX_OUTPUT_TOKENS;
}

/**
 * Exact remaining output tokens available for `context` inside a known positive
 * serving window (0 when the window is unknown or already full). Unlike
 * {@link remainingContextMaxTokens}, this never clamps an exhausted window up
 * to 1 and never falls back to `DEFAULT_MAX_OUTPUT_TOKENS` on an unknown window.
 */
export function knownRemainingContextTokens(
	model: Pick<Model<Api>, "contextWindow" | "maxTokens"> & { api?: string; pancode?: unknown },
	context: Context,
	options: PinnedInputTokens | undefined,
	effectiveWindow?: number,
): number {
	const window =
		typeof effectiveWindow === "number" && Number.isFinite(effectiveWindow) && effectiveWindow > 0
			? effectiveWindow
			: model.contextWindow;
	if (!(window > 0) || !Number.isFinite(window)) return 0;
	const inputTokens = requestInputTokens(context, options);
	const margin = outputClampMargin(model.api);
	return Math.max(0, Math.floor(window - inputTokens - margin));
}

function requestedOutputCeiling(
	model: Pick<Model<Api>, "contextWindow" | "maxTokens"> & { pancode?: unknown },
	options: (Pick<StreamOptions, "maxTokens"> & PinnedInputTokens) | undefined,
): number {
	const modelLimit = model.maxTokens > 0 ? model.maxTokens : Number.POSITIVE_INFINITY;
	// Precedence for the requested ceiling when the caller gave no explicit
	// maxTokens: a per-request main-turn recovery override, then the global
	// default, then the profile's recommendation, then the model's advertised
	// cap. A model that advertises no cap uses the product floor instead of
	// requesting its entire remaining context window. Math.min below clamps the
	// result down to every known boundary, so frontier providers with a known
	// cap never receive a larger max_tokens value.
	const contextWindow = model.contextWindow > 0 ? model.contextWindow : Number.POSITIVE_INFINITY;
	const overrideMax =
		typeof options?.pancodeMaxOutputTokens === "number" &&
		Number.isFinite(options.pancodeMaxOutputTokens) &&
		options.pancodeMaxOutputTokens > 0
			? Math.floor(options.pancodeMaxOutputTokens)
			: undefined;
	const defaultLimit = defaultOutputLimit(
		model,
		globalDefaultMaxOutputTokens,
		recommendedOutputTokens(model, contextWindow),
	);
	// A per-request recovery override may only raise above the normal default, never lower it.
	const requested =
		options?.maxTokens ?? (overrideMax !== undefined ? Math.max(overrideMax, defaultLimit) : defaultLimit);
	return Math.min(requested, modelLimit);
}

/**
 * The final output cap that reaches the wire after both PanCode's clamp
 * ({@link remainingContextMaxTokens}) and Pi's `clampMaxTokensToContext` on the
 * provider-bound context. Used by {@link outputBudgetShortfall} and recovery
 * sizing so a claimed cap raise never exceeds what the wire will actually send.
 */
export function resolvedWireMaxTokens(
	model: Pick<Model<Api>, "contextWindow" | "maxTokens"> & {
		api?: string;
		compat?: unknown;
		pancode?: unknown;
	},
	context: Context,
	options: (Pick<StreamOptions, "maxTokens"> & PinnedInputTokens) | undefined,
): number {
	if (model.api === "ollama-native" || UNCAPPED_OUTPUT_APIS.has(model.api ?? "")) {
		return remainingContextMaxTokens(model, context, options);
	}
	if (options?.maxTokens === undefined && !establishesMainTurnWireCap(model) && model.maxTokens > 0) {
		// APIs outside PanCode's wire-clamped set do not apply globalDefaultMaxOutputTokens
		// on normal requests; Pi's buildBaseOptions clamps model.maxTokens directly.
		return clampMaxTokensToContext(model as Model<Api>, normalizeContext(context), model.maxTokens);
	}
	const pancode = remainingContextMaxTokens(model, context, options);
	return clampMaxTokensToContext(model as Model<Api>, normalizeContext(context), pancode);
}

/** Opens the overflow error PanCode raises itself, before any provider call, so recovery can say who refused. */
export const LOCAL_CONTEXT_OVERFLOW_PREFIX = "Context window exceeded before the provider call";

/**
 * A Responses request ({@link RESPONSES_OUTPUT_APIS}) as PanCode budgets it. A request that names no maxTokens (a
 * main turn, including one carrying a per-request `pancodeMaxOutputTokens` recovery cap) gets
 * {@link remainingContextMaxTokens}: the per-request recovery cap, else chat.maxOutputTokens, else the profile, else
 * the model's limit, clamped to the room its pinned input leaves, which Pi's clamp then fits again. One whose
 * allocation falls below the usable floor is refused as a local overflow ({@link outputBudgetShortfall}), as the
 * openai-completions transport does. Only APIs where PanCode establishes the normal main-turn wire cap
 * ({@link establishesMainTurnWireCap}) honor `pancodeMaxOutputTokens`; other APIs keep Pi's own normal default so
 * recovery can never lower an existing cap. A request with its own explicit maxTokens (a worker, a side call,
 * prewarm, keepalive) passes as is.
 */
export function withResponsesOutputBudget<T extends Pick<StreamOptions, "maxTokens"> & PinnedInputTokens>(
	model: Model<Api>,
	context: Context,
	options: T | undefined,
): { options: T | undefined; refusal: null } | { options: undefined; refusal: string } {
	if (options?.maxTokens !== undefined || !establishesMainTurnWireCap(model)) return { options, refusal: null };
	const isResponses = RESPONSES_OUTPUT_APIS.has(model.api);
	const hasMainCapOverride =
		typeof options?.pancodeMaxOutputTokens === "number" &&
		Number.isFinite(options.pancodeMaxOutputTokens) &&
		options.pancodeMaxOutputTokens > 0;
	if (!isResponses && !hasMainCapOverride) return { options, refusal: null };
	// openai-completions runs outputBudgetShortfall inside withLocalResidency against its
	// resolved requestModel and effectiveContext; Responses and ollama-native check shortfall here.
	if (model.api === "openai-completions") return { options, refusal: null };
	const refusal = outputBudgetShortfall(model, context, options);
	if (refusal !== null) return { options: undefined, refusal };
	if (model.api === "ollama-native") return { options, refusal: null };
	return { options: { ...options, maxTokens: remainingContextMaxTokens(model, context, options) } as T, refusal: null };
}

/**
 * Why a request must not go out: the output budget it would actually carry
 * falls below the usable floor preflight admission reserves. `sent` is the
 * final wire value, after Pi's own clamp of the provider-bound `context`, and
 * `options` are the caller's options before {@link remainingContextMaxTokens}
 * filled them in. A request with a token or two of output budget ends at
 * `stopReason=length` having said nothing, so it is refused before the call as
 * a context overflow, which the session answers with a forced fit and one retry.
 * Null when the request may be sent.
 */
export function outputBudgetShortfall(
	model: Pick<Model<Api>, "contextWindow" | "maxTokens"> & { api?: string; pancode?: unknown },
	context: Context,
	options: (Pick<StreamOptions, "maxTokens"> & PinnedInputTokens) | undefined,
): string | null {
	const contextWindow = model.contextWindow;
	if (!(contextWindow > 0) || !Number.isFinite(contextWindow)) return null;
	const ceiling = requestedOutputCeiling(model, options);
	if (!Number.isFinite(ceiling)) return null;
	const sent = resolvedWireMaxTokens(model, context, options);
	const floor = usableOutputFloor(ceiling, contextWindow);
	if (sent >= floor) return null;
	return `${LOCAL_CONTEXT_OVERFLOW_PREFIX}: the request would leave ${sent} output tokens of a ${contextWindow}-token window (estimated input ${requestInputTokens(context, options)}), below the usable minimum of ${floor}.`;
}

/** Reasoning tokens inferred from visible thinking text, for servers that report none. */
export function estimateReasoningTokens(content: AssistantMessage["content"]): number {
	return estimateTextTokens(content.map((block) => (block.type === "thinking" ? block.thinking : "")).join(""));
}

export function thinkingLevelFromSimple(options: SimpleStreamOptions | undefined): ThinkingLevel {
	const reasoning = options?.reasoning;
	if (reasoning === undefined) return "off";
	return reasoning as ThinkingLevel;
}

export function pancodeQuirks<TApi extends Api>(model: Model<TApi>): LocalModelQuirks | undefined {
	return (model as Model<TApi> & { pancode?: { quirks?: LocalModelQuirks } }).pancode?.quirks;
}
