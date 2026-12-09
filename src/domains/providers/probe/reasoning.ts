// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Explicit, generating reasoning qualification and doctor-style paired
 * `max_tokens: 1` probes for OpenAI-compatible endpoints.
 *
 * Observing reasoning is positive evidence; an ordinary answer, error or timeout
 * cannot establish that the model does not support reasoning.
 *
 * Paired `max_tokens: 1` probes test off-control reachability and prompt
 * sensitivity cheaply without hot-path execution and cache results per
 * route/version. Prompt-token delta supports prompt sensitivity, NOT reasoning
 * off; equal prompt-token counts are inconclusive.
 */
import { performance } from "node:perf_hooks";
import { timeoutAbortReason } from "../../../core/timeout-reason.js";
import type { ReasoningOffReachable } from "../types/capability-flags.js";
import {
	type CachedReasoningProbeRecord,
	type PairedProbeLegObservation,
	type ProbePromptSensitivity,
	readCachedReasoningProbe,
	routeProbeVersionKey,
	writeCachedReasoningProbe,
} from "./reasoning-cache.js";

const PROMPT = "What is 2+2? Think briefly, then answer.";
const PAIRED_PROBE_PROMPT = "Compute 17 * 23. Answer with just the number.";

interface ProbeReasoningOptions {
	baseUrl: string;
	modelId: string;
	timeoutMs: number;
	apiKey?: string;
	headers?: Record<string, string>;
	signal?: AbortSignal;
}

interface ProbeReasoningResult {
	reasoning: true | null;
	field?: "reasoning_content" | "reasoning" | "reasoning_text";
	latencyMs: number;
	error?: string;
}

interface ChatCompletionResponse {
	model?: unknown;
	system_fingerprint?: unknown;
	choices?: Array<{
		finish_reason?: unknown;
		message?: {
			content?: unknown;
			reasoning_content?: unknown;
			reasoning?: unknown;
			reasoning_text?: unknown;
		};
	}>;
	usage?: {
		prompt_tokens?: unknown;
		completion_tokens?: unknown;
		prompt_tokens_details?: { cached_tokens?: unknown };
		completion_tokens_details?: { reasoning_tokens?: unknown };
		reasoning_tokens?: unknown;
	};
}

function nonEmptyString(value: unknown): boolean {
	return typeof value === "string" && value.trim().length > 0;
}

function nonnegativeFinite(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function detectReasoningField(
	data: ChatCompletionResponse,
): "reasoning_content" | "reasoning" | "reasoning_text" | null {
	const message = data.choices?.[0]?.message;
	if (!message) return null;
	if (nonEmptyString(message.reasoning_content)) return "reasoning_content";
	if (nonEmptyString(message.reasoning)) return "reasoning";
	if (nonEmptyString(message.reasoning_text)) return "reasoning_text";
	return null;
}

function completionsEndpoint(baseUrl: string): string {
	const trimmed = baseUrl.endsWith("/") ? baseUrl.slice(0, -1) : baseUrl;
	return trimmed.endsWith("/v1") ? `${trimmed}/chat/completions` : `${trimmed}/v1/chat/completions`;
}

/**
 * POST one non-streaming chat completion under the probe timeout and the
 * caller's signal. `onResponse` runs inside the same guard, so a body read that
 * fails or aborts reaches `onError` with the timeout, caller-abort or error text.
 */
async function postChatCompletion<T>(
	opts: Pick<ProbeReasoningOptions, "baseUrl" | "timeoutMs" | "apiKey" | "headers" | "signal">,
	operation: string,
	body: Record<string, unknown>,
	onResponse: (response: Response, latencyMs: number, signal: AbortSignal) => Promise<T>,
	onError: (error: string, latencyMs: number) => T,
): Promise<T> {
	const controller = new AbortController();
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		controller.abort(timeoutAbortReason(operation, opts.timeoutMs));
	}, opts.timeoutMs);
	const onExternalAbort = () => controller.abort(opts.signal?.reason);
	if (opts.signal) {
		if (opts.signal.aborted) controller.abort(opts.signal.reason);
		else opts.signal.addEventListener("abort", onExternalAbort, { once: true });
	}

	const headers: Record<string, string> = { "content-type": "application/json" };
	if (opts.apiKey && opts.apiKey.length > 0) headers.authorization = `Bearer ${opts.apiKey}`;
	Object.assign(headers, opts.headers);

	const url = completionsEndpoint(opts.baseUrl);
	const started = performance.now();
	try {
		const response = await fetch(url, {
			method: "POST",
			headers,
			body: JSON.stringify(body),
			signal: controller.signal,
		});
		return await onResponse(response, Math.round(performance.now() - started), controller.signal);
	} catch (err) {
		const latencyMs = Math.round(performance.now() - started);
		if (timedOut) return onError(`timeout after ${opts.timeoutMs}ms`, latencyMs);
		if (opts.signal?.aborted) return onError("aborted by caller", latencyMs);
		return onError(err instanceof Error ? err.message : String(err), latencyMs);
	} finally {
		clearTimeout(timer);
		if (opts.signal) opts.signal.removeEventListener("abort", onExternalAbort);
	}
}

export async function probeOpenAICompatReasoning(opts: ProbeReasoningOptions): Promise<ProbeReasoningResult> {
	return postChatCompletion(
		opts,
		"reasoning capability probe",
		{
			model: opts.modelId,
			messages: [{ role: "user", content: PROMPT }],
			max_tokens: 200,
			temperature: 0,
			stream: false,
			reasoning_effort: "low",
		},
		async (response, latencyMs, signal): Promise<ProbeReasoningResult> => {
			if (!response.ok) {
				await response.body?.cancel();
				signal.throwIfAborted();
				return { reasoning: null, latencyMs, error: `HTTP ${response.status}: ${response.statusText}` };
			}
			const field = detectReasoningField((await response.json()) as ChatCompletionResponse);
			if (field) return { reasoning: true, field, latencyMs };
			return { reasoning: null, latencyMs };
		},
		(error, latencyMs) => ({ reasoning: null, latencyMs, error }),
	);
}

export interface PairedReasoningProbeOptions {
	connectionId: string;
	baseUrl: string;
	modelId: string;
	runtimeId: string;
	controlRuntime?: string;
	contextWindow?: number;
	maxTokens?: number;
	timeoutMs: number;
	apiKey?: string;
	headers?: Record<string, string>;
	signal?: AbortSignal;
	cacheDir?: string;
	forceRefresh?: boolean;
	/** Optional effort values to test with `max_tokens: 1` for acceptance/rejection and prompt sensitivity. */
	probeEfforts?: ReadonlyArray<string>;
}

export interface PairedReasoningProbeResult {
	record: CachedReasoningProbeRecord;
	fromCache: boolean;
}

/**
 * Opening reasoning/channel delimiter tokens emitted as token 1 before the
 * server's reasoning parser can classify subsequent tokens into
 * `reasoning_content` / `reasoning` (for example Gemma 4 `<|channel>` or
 * Inkling `<|message_model|>`). Seeing only one of these at `max_tokens: 1` is
 * never counted as visible answer content.
 */
const REASONING_OPENING_DELIMITER_RE =
	/^<(?:think|thinking|thought|\|channel>|\|channel\||\|thought\||\|message_model\||\|analysis\||\|begin_of_thought\||\|start\|)/iu;

function isReasoningOpeningDelimiter(content: string): boolean {
	const trimmed = content.trim();
	return trimmed.length > 0 && REASONING_OPENING_DELIMITER_RE.test(trimmed);
}

function hasReasoningKeyPresent(data: ChatCompletionResponse): boolean {
	const message = data.choices?.[0]?.message;
	if (!message || typeof message !== "object") return false;
	return (
		typeof message.reasoning_content === "string" ||
		typeof message.reasoning === "string" ||
		typeof message.reasoning_text === "string"
	);
}

function failedLeg(
	label: string,
	maxTokens: number,
	sent: Record<string, unknown>,
	httpStatus: number | null,
	error: string,
	latencyMs: number,
): PairedProbeLegObservation {
	return {
		label,
		maxTokens,
		sent,
		httpStatus,
		ok: false,
		error,
		promptTokens: null,
		completionTokens: null,
		reasoningTokens: null,
		reasoningTokensField: "omitted",
		cachedTokens: null,
		cachedTokensField: "omitted",
		reasoningField: null,
		emittedReasoning: false,
		emittedContent: false,
		finishReason: null,
		latencyMs,
	};
}

function runSingleProbeLeg(
	opts: PairedReasoningProbeOptions,
	label: string,
	extraFields: Record<string, unknown>,
	maxTokens = 1,
): Promise<PairedProbeLegObservation> {
	return postChatCompletion(
		opts,
		`paired reasoning probe (${label})`,
		{
			model: opts.modelId,
			messages: [{ role: "user", content: PAIRED_PROBE_PROMPT }],
			max_tokens: maxTokens,
			temperature: 0,
			stream: false,
			...extraFields,
		},
		async (response, latencyMs): Promise<PairedProbeLegObservation> => {
			if (!response.ok) {
				let detail = `HTTP ${response.status}: ${response.statusText}`;
				try {
					const errText = (await response.text()).replace(/\s+/gu, " ").trim().slice(0, 240);
					if (errText.length > 0) detail = `${detail}: ${errText}`;
				} catch {
					// Best-effort error excerpt for diagnostics.
				}
				return failedLeg(label, maxTokens, extraFields, response.status, detail, latencyMs);
			}
			const data = (await response.json()) as ChatCompletionResponse;
			const choice = data.choices?.[0];
			const message = choice?.message;
			const reasoningField = detectReasoningField(data);
			const content = typeof message?.content === "string" ? message.content : "";
			const promptTokens = nonnegativeFinite(data.usage?.prompt_tokens);
			const completionTokens = nonnegativeFinite(data.usage?.completion_tokens);
			const reasoningTokens =
				nonnegativeFinite(data.usage?.completion_tokens_details?.reasoning_tokens) ??
				nonnegativeFinite(data.usage?.reasoning_tokens);
			const cachedTokens = nonnegativeFinite(data.usage?.prompt_tokens_details?.cached_tokens);
			const emittedReasoning = reasoningField !== null || (reasoningTokens !== null && reasoningTokens > 0);
			const openingDelimiter = isReasoningOpeningDelimiter(content);
			const emittedContent = content.trim().length > 0 && !openingDelimiter;
			const delimitedFirstToken =
				!emittedReasoning && (openingDelimiter || (!emittedContent && hasReasoningKeyPresent(data)));
			const reportedModel = typeof data.model === "string" && data.model.length > 0 ? data.model : undefined;
			const systemFingerprint =
				typeof data.system_fingerprint === "string" && data.system_fingerprint.length > 0
					? data.system_fingerprint
					: undefined;
			return {
				label,
				maxTokens,
				sent: extraFields,
				httpStatus: response.status,
				ok: true,
				...(reportedModel ? { reportedModel } : {}),
				...(systemFingerprint ? { systemFingerprint } : {}),
				promptTokens,
				completionTokens,
				reasoningTokens,
				reasoningTokensField: reasoningTokens !== null ? "sent" : "omitted",
				cachedTokens,
				cachedTokensField: cachedTokens !== null ? "sent" : "omitted",
				reasoningField,
				emittedReasoning,
				emittedContent,
				...(delimitedFirstToken ? { delimitedFirstToken: true } : {}),
				finishReason: typeof choice?.finish_reason === "string" ? choice.finish_reason : null,
				latencyMs,
			};
		},
		(error, latencyMs) => failedLeg(label, maxTokens, extraFields, null, error, latencyMs),
	);
}

const EFFORT_ONLY_CONTROLS: ReadonlySet<string> = new Set(["lmstudio", "flm"]);
const DELIMITER_CONFIRM_MAX_TOKENS = 4;

function workingControlForLegLabel(
	label: string,
): "enable_thinking_false" | "reasoning_effort_none" | "reasoning_effort_off" | null {
	if (label.startsWith("off_enable_thinking_false")) return "enable_thinking_false";
	if (label.startsWith("off_reasoning_effort_none")) return "reasoning_effort_none";
	if (label.startsWith("off_reasoning_effort_off")) return "reasoning_effort_off";
	return null;
}

function isDecisiveWorkingOffLeg(leg: PairedProbeLegObservation): boolean {
	return (
		leg.ok &&
		leg.emittedContent &&
		!leg.emittedReasoning &&
		!leg.delimitedFirstToken &&
		(leg.reasoningTokens === null || leg.reasoningTokens === 0)
	);
}

/**
 * Run an explicit doctor-style paired `max_tokens: 1` reasoning probe against
 * one OpenAI-compatible route, caching the result per `(connectionId, baseUrl,
 * modelId, routeVersion)`. Never called on the hot chat path.
 *
 * When `max_tokens: 1` lands on a 1-token opening reasoning delimiter (such as
 * `<|channel>`, `<|message_model|>`, or an empty parser shell), runs one
 * bounded `max_tokens: 4` confirmation pair so the server's reasoning parser
 * advances past the opening delimiter without ever probing on the hot path.
 */
export async function probeOpenAICompatReasoningControl(
	opts: PairedReasoningProbeOptions,
): Promise<PairedReasoningProbeResult> {
	const controlRuntime = opts.controlRuntime ?? opts.runtimeId;
	const baseRouteVersion = routeProbeVersionKey({
		runtimeId: opts.runtimeId,
		controlRuntime,
		contextWindow: opts.contextWindow,
		maxTokens: opts.maxTokens,
	});
	if (!opts.forceRefresh) {
		const cached = readCachedReasoningProbe(
			{
				connectionId: opts.connectionId,
				baseUrl: opts.baseUrl,
				modelId: opts.modelId,
				routeVersion: baseRouteVersion,
			},
			opts.cacheDir ? { cacheDir: opts.cacheDir } : undefined,
		);
		if (cached) return { record: cached, fromCache: true };
	}

	const legs: PairedProbeLegObservation[] = [];
	const rejectedParams = new Set<string>();
	const rejectedEfforts = new Set<string>();
	const allowEffortParam = opts.runtimeId === "litellm" ? { allowed_openai_params: ["reasoning_effort"] } : {};
	const effortFields = (effort: string) => ({ reasoning_effort: effort, ...allowEffortParam });
	const rejected = (leg: PairedProbeLegObservation) => !leg.ok && (leg.httpStatus === 400 || leg.httpStatus === 422);
	/** Run one leg, recording it in `legs` and then in `group` when one is given. */
	const runLeg = async (
		label: string,
		fields: Record<string, unknown>,
		maxTokens: number,
		group?: PairedProbeLegObservation[],
	): Promise<PairedProbeLegObservation> => {
		const leg = await runSingleProbeLeg(opts, label, fields, maxTokens);
		legs.push(leg);
		group?.push(leg);
		return leg;
	};

	// Leg 1: baseline default (no thinking override, max_tokens: 1).
	const baseline = await runLeg("baseline", {}, 1);

	// Leg 2+: off-control probes matched to the route's control dialect at max_tokens: 1.
	const offLegs: PairedProbeLegObservation[] = [];
	if (EFFORT_ONLY_CONTROLS.has(controlRuntime)) {
		if (rejected(await runLeg("off_reasoning_effort_none", effortFields("none"), 1, offLegs))) {
			rejectedEfforts.add("none");
		}
	} else {
		const templateOffLeg = await runLeg(
			"off_enable_thinking_false",
			{ chat_template_kwargs: { enable_thinking: false } },
			1,
			offLegs,
		);
		if (rejected(templateOffLeg)) rejectedParams.add("chat_template_kwargs");
		// If template flag was rejected OR still emitted reasoning, test effort off/none pairings.
		if (!templateOffLeg.ok || templateOffLeg.emittedReasoning) {
			const effortOffLeg = await runLeg("off_reasoning_effort_off", effortFields("off"), 1, offLegs);
			if (rejected(effortOffLeg)) rejectedEfforts.add("off");
			if (!effortOffLeg.ok || effortOffLeg.emittedReasoning) {
				if (rejected(await runLeg("off_reasoning_effort_none", effortFields("none"), 1, offLegs))) {
					rejectedEfforts.add("none");
				}
			}
		}
	}

	// Bounded 4-token confirmation ONLY when max_tokens: 1 landed on an opening
	// delimiter / empty shell so the parser could not yet classify token 1.
	const confirmOffLegs: PairedProbeLegObservation[] = [];
	const baselineNeedsConfirm = baseline.ok && !baseline.emittedReasoning && baseline.delimitedFirstToken === true;
	const offNeedsConfirm = offLegs.some((leg) => leg.ok && !leg.emittedReasoning && leg.delimitedFirstToken === true);
	let effectiveBaseline = baseline;
	if (baselineNeedsConfirm || offNeedsConfirm) {
		if (baselineNeedsConfirm) {
			const confirmedBase = await runLeg("baseline_confirm", {}, DELIMITER_CONFIRM_MAX_TOKENS);
			if (confirmedBase.ok) effectiveBaseline = confirmedBase;
		}
		if (EFFORT_ONLY_CONTROLS.has(controlRuntime)) {
			await runLeg(
				"off_reasoning_effort_none_confirm",
				effortFields("none"),
				DELIMITER_CONFIRM_MAX_TOKENS,
				confirmOffLegs,
			);
		} else {
			const firstTemplateOff = offLegs.find((l) => l.label === "off_enable_thinking_false");
			if (firstTemplateOff && isDecisiveWorkingOffLeg(firstTemplateOff)) {
				confirmOffLegs.push(firstTemplateOff);
			} else if (!rejectedParams.has("chat_template_kwargs")) {
				const confirmedTpl = await runLeg(
					"off_enable_thinking_false_confirm",
					{ chat_template_kwargs: { enable_thinking: false } },
					DELIMITER_CONFIRM_MAX_TOKENS,
					confirmOffLegs,
				);
				if (confirmedTpl.emittedReasoning) {
					const confirmedOff = await runLeg(
						"off_reasoning_effort_off_confirm",
						effortFields("off"),
						DELIMITER_CONFIRM_MAX_TOKENS,
						confirmOffLegs,
					);
					if (rejected(confirmedOff)) rejectedEfforts.add("off");
					if (!confirmedOff.ok || confirmedOff.emittedReasoning) {
						const confirmedNone = await runLeg(
							"off_reasoning_effort_none_confirm",
							effortFields("none"),
							DELIMITER_CONFIRM_MAX_TOKENS,
							confirmOffLegs,
						);
						if (rejected(confirmedNone)) rejectedEfforts.add("none");
					}
				}
			}
		}
	}

	// Optional explicit effort-level probes (max_tokens: 1 each).
	for (const effort of opts.probeEfforts ?? []) {
		if (rejected(await runLeg(`effort_${effort}`, effortFields(effort), 1))) rejectedEfforts.add(effort);
	}

	const reasoningObserved: true | null = legs.some((leg) => leg.emittedReasoning) ? true : null;
	const reasoningField = legs.find((leg) => leg.reasoningField !== null)?.reasoningField ?? null;

	// Determine honest offReachable verdict using confirmed legs when delimiter confirmation ran.
	const judgedOffLegs = confirmOffLegs.length > 0 ? confirmOffLegs : offLegs;
	const workingOffLeg = judgedOffLegs.find(isDecisiveWorkingOffLeg);
	const allOkOffLegsStillReasoned =
		judgedOffLegs.some((leg) => leg.ok) && judgedOffLegs.filter((leg) => leg.ok).every((leg) => leg.emittedReasoning);

	let offReachable: ReasoningOffReachable = "unknown";
	let workingOffControl: CachedReasoningProbeRecord["workingOffControl"] = null;
	if (workingOffLeg && (effectiveBaseline.emittedReasoning || reasoningObserved === true)) {
		offReachable = "supported";
		workingOffControl = workingControlForLegLabel(workingOffLeg.label);
	} else if (allOkOffLegsStillReasoned) {
		offReachable = "unattainable";
	}

	// Prompt token delta: computed from paired max_tokens: 1 legs; supports prompt
	// sensitivity ONLY, never proves reasoning off. Equal counts are inconclusive.
	const primaryOffLeg = offLegs.find(isDecisiveWorkingOffLeg) ?? offLegs.find((leg) => leg.ok);
	const promptTokenDelta =
		baseline.ok && baseline.promptTokens !== null && primaryOffLeg !== undefined && primaryOffLeg.promptTokens !== null
			? primaryOffLeg.promptTokens - baseline.promptTokens
			: null;
	const promptSensitivity: ProbePromptSensitivity =
		promptTokenDelta !== null && promptTokenDelta !== 0 ? "observed" : "inconclusive";

	const reportedModel = baseline.reportedModel ?? legs.find((l) => l.reportedModel)?.reportedModel;
	const systemFingerprint = baseline.systemFingerprint ?? legs.find((l) => l.systemFingerprint)?.systemFingerprint;

	const record: CachedReasoningProbeRecord = {
		version: 1,
		connectionId: opts.connectionId,
		baseUrl: opts.baseUrl,
		modelId: opts.modelId,
		routeVersion: baseRouteVersion,
		runtimeId: opts.runtimeId,
		controlRuntime,
		observedAt: new Date().toISOString(),
		...(reportedModel ? { reportedModel } : {}),
		...(systemFingerprint ? { systemFingerprint } : {}),
		reasoningObserved,
		reasoningField,
		offReachable,
		workingOffControl,
		promptTokenDelta,
		promptSensitivity,
		rejectedParams: [...rejectedParams],
		rejectedEfforts: [...rejectedEfforts],
		legs,
	};

	// Persist only when at least one HTTP leg succeeded so transient offline failures do not poison the cache.
	if (legs.some((leg) => leg.ok)) {
		writeCachedReasoningProbe(record, opts.cacheDir ? { cacheDir: opts.cacheDir } : undefined);
	}

	return { record, fromCache: false };
}
