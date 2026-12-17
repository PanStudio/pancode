// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { TextDecoder, TextEncoder } from "node:util";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import {
	type Api,
	type AssistantMessage,
	type AssistantMessageEvent,
	type AssistantMessageEventStream,
	type Context,
	createAssistantMessageEventStream,
	type Model,
	type OpenAICompletionsOptions,
	type SimpleStreamOptions,
	type StreamOptions,
	type TextContent,
	type ThinkingBudgets,
	type ThinkingContent,
	type Tool,
	type Usage,
} from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import type { ServerSentEvent } from "@earendil-works/pi-ai/utils/sse";
import { SseDecoder } from "@earendil-works/pi-ai/utils/sse";
import type { BackendCompletionTimings, BackendTimingsSource } from "../../core/cache-telemetry.js";
import {
	liteLLMRouteFailureMessage,
	liteLLMRoutingFromHeaders,
	type ModelRoutingObservation,
} from "../../core/model-router-routing.js";
import type { ResponseModelIdObservation } from "../../core/response-model-id.js";
import type { CacheReadField, CacheWriteField, ReasoningTokensField } from "../../core/token-split.js";
import { stripDeadToolCallMarkup } from "../../core/tool-call-markup.js";
import { isRecord } from "../../core/type-guards.js";
import {
	type ResolvedModelRuntimeCapabilities,
	reasoningClassForMechanism,
	resolveModelRuntimeCapabilitiesForModel,
} from "../../domains/providers/model-runtime-capabilities.js";
import {
	invalidateLmStudioCatalog,
	lmStudioReasoningEffort,
} from "../../domains/providers/runtimes/common/lmstudio-http.js";
import type { ThinkingLevel } from "../../domains/providers/types/capability-flags.js";
import { redactSecretString } from "../../lib/secrets/redaction.js";
import { isProviderContentFilter, providerContentFilterMessage } from "../ai.js";
import { normalizeContext, resolvedRequestContext } from "../context.js";
import { gemmaChannelStage, usesGemmaChannelMarkers } from "../gemma-channel-filter.js";
import {
	HARMONY_SERVER_ERROR_PATTERN,
	harmonyIncompleteMessage,
	harmonyServerErrorMessage,
} from "../harmony-failure.js";
import type { HarmonyRetryReason } from "../harmony-stream.js";
import {
	annotateHarmonyRetry,
	doneReason,
	harmonyStage,
	isHarmonyIncompleteStop,
	isVisibleContent,
} from "../harmony-stream.js";
import { modelAdmissionReporter } from "../model-admission.js";
import { observeErrorBody, restoreTruncatedErrorBody } from "../provider-error-body.js";
import { deferResponseDeadline } from "../response-deadline.js";
import type { RelayStage } from "../stream-relay.js";
import { relayStream, retryOnce } from "../stream-relay.js";
import { createSentinelStripper, stripTokenizerSentinels } from "../strip-tokenizer-sentinels.js";
import { zeroUsage } from "../types.js";
import { createDegradedInferenceStream, type WatchDegradedInferenceOptions } from "./degraded-inference.js";
import {
	applyDiffusionFrame,
	type DiffusionFrame,
	diffusionFramesEnabled,
	observeDiffusionFrameChunk,
	runtimeStreamsDiffusionFrames,
} from "./diffusion-frames.js";
import { ensureLlamaCppResidency, listLlamaCppResidentModels } from "./llamacpp-residency.js";
import {
	ensureLmStudioResidency,
	ensureRoutedLmStudioResidency,
	listLmStudioResidentModels,
	listRoutedLmStudioResidentModels,
	routedLmStudioProfile,
} from "./lmstudio.js";
import {
	estimateReasoningTokens,
	outputBudgetShortfall,
	pancodeQuirks,
	remainingContextMaxTokens,
	thinkingLevelFromSimple,
} from "./output-budget.js";
import { withProxyConnectionNote } from "./proxy-connection-error.js";
import { residencyManagedFor } from "./residency.js";
import { modelRoute } from "./route.js";
import { pickSamplingProfile, samplingOverridesOverDefaults } from "./sampling-overrides.js";
import type { EngineApiProvider } from "./types.js";

declare module "@earendil-works/pi-ai" {
	interface Usage {
		/** Whether the wire response sent a cache-read count or omitted it; absent when the adapter does not check. */
		cacheReadField?: CacheReadField;
		/** Whether the wire response sent a cache-write count or omitted it; absent when the adapter does not check. */
		cacheWriteField?: CacheWriteField;
		/** Whether reasoning token usage was sent (including 0), omitted (missing != 0), or estimated from thinking text. */
		reasoningTokensField?: ReasoningTokensField;
	}
	interface AssistantMessage {
		/** Direct observation of model-id presence in an OpenAI-compatible response. */
		responseModelIdObservation?: ResponseModelIdObservation;
		/** Route, fallback, retry, and proxy timing facts reported by LiteLLM. */
		gatewayRouting?: ModelRoutingObservation;
		/** Backend-reported prefill and prediction timings when available. */
		backendTimings?: BackendCompletionTimings;
	}
}

const piOpenAICompletions = openAICompletionsApi();

function chatTemplateKwargsUnsupported(model: Model<Api>): boolean {
	return modelRoute(model)?.chatTemplateKwargsUnsupported === true;
}

interface ResponseModelIdCapture {
	reportedModelId: string | null;
	observed: boolean;
	modelIdDone: boolean;
	promptTokensObserved: boolean;
	localTimingsObserved: boolean;
	radianceFingerprintObserved: boolean;
	cacheReadField: CacheReadField;
	cacheWriteField: CacheWriteField;
	reasoningTokensField: ReasoningTokensField;
	reportedCompletionTokens: number;
	reportedReasoningTokens: number;
	backendTimings: BackendCompletionTimings | null;
	backendTimingsSource: BackendTimingsSource | null;
	gatewayRouting: ModelRoutingObservation | null;
	/** Latest non-2xx body, observed in flight before the SDK truncates its copy. */
	errorBody: string | null;
	/** Whole-response frames seen on the wire, in order; null when frames were not requested. */
	diffusionFrames: DiffusionFrame[] | null;
	/**
	 * An in-stream error frame said the provider's content filter stopped the
	 * response. The SDK throws on that frame with no HTTP status and keeps only
	 * its message, so this is the one place the code is still visible.
	 */
	contentFilter: boolean;
	finishReasonObserved: boolean;
	/** A 2xx answer to a streaming request whose body is not an event stream (captive portal, JSON error, plain completion). */
	nonStreamBody: { status: number; contentType: string; excerpt: string } | null;
}

function nonnegativeFiniteNumber(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * The operator's llama.cpp router reported build b226-2115b73d8. Its nonstream
 * response placed a `{ prompt_n, prompt_ms, predicted_n, predicted_ms, cache_n }`
 * timing object at the top level. Its stream placed the timing object on the
 * final SSE JSON event without `timings_per_token`. Setting
 * `timings_per_token: true` repeated cumulative timing objects for individual
 * tokens. LM Studio's OpenAI-compatible stream and nonstream responses omitted
 * timings both with and without that flag. Its native runtime reported
 * llama.cpp-win-x86_64-nvidia-cuda12-avx2 2.29.0.
 */
function backendCompletionTimings(value: unknown, source: BackendTimingsSource): BackendCompletionTimings | null {
	if (!isRecord(value)) return null;
	const promptN = nonnegativeFiniteNumber(value.prompt_n);
	const predictedN = nonnegativeFiniteNumber(value.predicted_n);
	const promptMs = nonnegativeFiniteNumber(value.prompt_ms);
	const predictedMs = nonnegativeFiniteNumber(value.predicted_ms);
	if (promptN === null || predictedN === null || promptMs === null || predictedMs === null) return null;
	const cacheN = nonnegativeFiniteNumber(value.cache_n);
	return {
		promptTokens: promptN + (cacheN ?? 0),
		cachedTokens: cacheN,
		predictedTokens: predictedN,
		promptMs,
		predictedMs,
		source,
	};
}

function backendTimingsSourceForModel(model: Model<Api>): BackendTimingsSource | null {
	const metadata = modelRoute(model);
	if (model.provider === "llamacpp" && metadata?.runtimeId === "llamacpp") return "llamacpp-timings";
	if (model.provider === "lmstudio" && metadata?.runtimeId === "lmstudio") return "lmstudio-timings";
	return null;
}

/**
 * Direct local runtimes with automatic prefix caching and no separately accounted
 * cache-write bucket. Gateways (`litellm`, `openrouter`, `openai-compat`) are
 * excluded because their served upstream can differ and carry chargeable writes.
 */
const NO_CACHE_WRITE_RUNTIMES: ReadonlySet<string> = new Set(["llamacpp", "lmstudio", "ollama", "vllm", "sglang"]);

function isNoCacheWriteRuntime(model: Model<Api>): boolean {
	const metadata = modelRoute(model);
	return (
		metadata?.modelRouter !== true && metadata?.runtimeId !== undefined && NO_CACHE_WRITE_RUNTIMES.has(metadata.runtimeId)
	);
}

function settledCacheWriteField(model: Model<Api>, capture: ResponseModelIdCapture): CacheWriteField {
	if (capture.cacheWriteField === "sent") return "sent";
	const runtimeId = modelRoute(model)?.runtimeId;
	if (
		(isNoCacheWriteRuntime(model) ||
			(capture.localTimingsObserved && runtimeId !== "litellm") ||
			capture.radianceFingerprintObserved) &&
		capture.promptTokensObserved &&
		capture.cacheReadField === "sent"
	) {
		return "not-applicable";
	}
	return "omitted";
}

/**
 * Read one parsed completion chunk. Pi hands each chunk to
 * `onProviderStreamEvent` before it normalizes it, so these facts need no
 * second decode of the transport bytes.
 */
function observeProviderChunk(payload: unknown, capture: ResponseModelIdCapture): void {
	if (!isRecord(payload)) return;
	const choice = Array.isArray(payload.choices) ? payload.choices[0] : undefined;
	if (isRecord(choice) && typeof choice.finish_reason === "string" && choice.finish_reason.length > 0) {
		capture.finishReasonObserved = true;
	}
	if (capture.diffusionFrames !== null) observeDiffusionFrameChunk(payload, capture.diffusionFrames);
	// Match Pi's replacement precedence (chunk.usage over choice.usage): replace
	// all three presence flags atomically whenever a chunk carries usage, and
	// leave them untouched on chunks without usage.
	const usage = isRecord(payload.usage)
		? payload.usage
		: isRecord(choice) && isRecord(choice.usage)
			? choice.usage
			: null;
	if (usage !== null) {
		const details = isRecord(usage.prompt_tokens_details) ? usage.prompt_tokens_details : {};
		capture.promptTokensObserved = nonnegativeFiniteNumber(usage.prompt_tokens) !== null;
		// The aliases mirror Pi's parseChunkUsage (pi-ai 1.5.2) and move with a Pi
		// upgrade: a count Pi reads is "sent", and a field it ignores is not.
		capture.cacheReadField =
			nonnegativeFiniteNumber(details.cached_tokens) !== null ||
			nonnegativeFiniteNumber(usage.prompt_cache_hit_tokens) !== null ||
			nonnegativeFiniteNumber(usage.cached_tokens) !== null
				? "sent"
				: "omitted";
		capture.cacheWriteField = nonnegativeFiniteNumber(details.cache_write_tokens) !== null ? "sent" : "omitted";
		const completionDetails = isRecord(usage.completion_tokens_details) ? usage.completion_tokens_details : {};
		const reportedReasoning =
			nonnegativeFiniteNumber(completionDetails.reasoning_tokens) ?? nonnegativeFiniteNumber(usage.reasoning_tokens);
		capture.reasoningTokensField = reportedReasoning !== null ? "sent" : "omitted";
		if (reportedReasoning !== null) {
			capture.reportedReasoningTokens = Math.max(capture.reportedReasoningTokens, reportedReasoning);
		}
		const reportedCompletion = nonnegativeFiniteNumber(usage.completion_tokens);
		if (reportedCompletion !== null) {
			capture.reportedCompletionTokens = Math.max(capture.reportedCompletionTokens, reportedCompletion);
		}
	}
	if (!capture.modelIdDone) {
		const model = payload.model;
		if (typeof model === "string" && model.trim().length > 0) {
			capture.reportedModelId = model.trim();
			capture.modelIdDone = true;
		}
	}
	if (
		!capture.radianceFingerprintObserved &&
		typeof payload.system_fingerprint === "string" &&
		payload.system_fingerprint.toLowerCase().startsWith("radiance")
	) {
		capture.radianceFingerprintObserved = true;
	}
	if (
		!capture.localTimingsObserved &&
		isRecord(payload.timings) &&
		(nonnegativeFiniteNumber(payload.timings.cache_n) !== null ||
			nonnegativeFiniteNumber(payload.timings.prompt_n) !== null)
	) {
		capture.localTimingsObserved = true;
	}
	if (capture.backendTimingsSource !== null) {
		const timings = backendCompletionTimings(payload.timings, capture.backendTimingsSource);
		if (timings !== null) {
			capture.backendTimings = timings;
			capture.reportedCompletionTokens = Math.max(capture.reportedCompletionTokens, timings.predictedTokens);
		}
	}
}

/**
 * Inception answers with HTTP 200 and one SSE frame,
 * `{"error": {"type": "content_filter_error", "code": "content_filter", ...}}`,
 * whose message is a refusal written as if the model were speaking.
 */
function isContentFilterErrorFrame(error: unknown): boolean {
	if (!isRecord(error)) return false;
	return [error.code, error.type].some((value) => typeof value === "string" && isProviderContentFilter(value));
}

const NON_STREAM_EXCERPT_BYTES = 2048;
/** A body that opens with an SSE field is a stream whatever its content type says. */
const SSE_BODY_START = /^\uFEFF?\s*(?:data|event|id|retry)?:/u;

function isStreamingRequest(init: RequestInit | undefined): boolean {
	return typeof init?.body === "string" && /"stream"\s*:\s*true/u.test(init.body);
}

/**
 * A 2xx streaming answer without an event-stream content type. A body that opens with SSE frames goes on as a stream;
 * anything else keeps a short excerpt and reaches the SDK empty, so the stream ends and is reported as this body.
 */
async function sniffNonEventStreamBody(response: Response, capture: ResponseModelIdCapture): Promise<Response> {
	const reader = (response.body as ReadableStream<Uint8Array>).getReader();
	const head: Uint8Array[] = [];
	const decoder = new TextDecoder();
	let text = "";
	let bytes = 0;
	let done = false;
	// Decide on the first non-blank characters so a headerless SSE stream is not held back.
	while (!done && bytes < NON_STREAM_EXCERPT_BYTES && text.trimStart().replace(/^\uFEFF/u, "").length < 6) {
		const next = await reader.read();
		if (next.done) done = true;
		else {
			head.push(next.value);
			bytes += next.value.byteLength;
			text += decoder.decode(next.value, { stream: true });
		}
	}
	const init = { status: response.status, statusText: response.statusText, headers: response.headers };
	if (SSE_BODY_START.test(text)) {
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				for (const chunk of head) controller.enqueue(chunk);
				if (done) controller.close();
			},
			async pull(controller) {
				const next = await reader.read();
				if (next.done) controller.close();
				else controller.enqueue(next.value);
			},
			cancel(reason) {
				return reader.cancel(reason);
			},
		});
		return observeEventStream(new Response(body, init), capture);
	}
	while (!done && bytes < NON_STREAM_EXCERPT_BYTES) {
		const next = await reader.read();
		if (next.done) done = true;
		else {
			bytes += next.value.byteLength;
			text += decoder.decode(next.value, { stream: true });
		}
	}
	if (!done) await reader.cancel().catch(() => {});
	const excerpt = (text + decoder.decode()).slice(0, NON_STREAM_EXCERPT_BYTES).replace(/\s+/gu, " ").trim();
	capture.nonStreamBody = {
		status: response.status,
		contentType: response.headers.get("content-type")?.trim() || "no content type",
		excerpt: redactSecretString(excerpt),
	};
	return new Response(null, init);
}

function nonStreamBodyMessage(body: NonNullable<ResponseModelIdCapture["nonStreamBody"]>): string {
	return (
		`Provider answered HTTP ${body.status} (${body.contentType}) instead of an event stream` +
		(body.excerpt ? `: ${body.excerpt}` : " with an empty body")
	);
}

async function captureResponseModelId(
	response: Response,
	capture: ResponseModelIdCapture,
	model: Model<Api>,
	streaming: boolean,
): Promise<Response> {
	if (modelRoute(model)?.runtimeId === "litellm") {
		capture.gatewayRouting = liteLLMRoutingFromHeaders(response.headers);
	}
	capture.nonStreamBody = null;
	capture.errorBody = null;
	if (!response.body) return response;
	// Observe non-2xx bodies through a non-blocking passthrough so fetch returns
	// immediately and capture.errorBody is populated before response.text() resolves.
	const observed = !response.ok
		? observeErrorBody(response, (body) => {
				capture.errorBody = body;
			})
		: response;
	if (!observed.headers.get("content-type")?.toLowerCase().includes("text/event-stream")) {
		return observed.ok && streaming ? sniffNonEventStreamBody(observed, capture) : observed;
	}
	return observeEventStream(observed, capture);
}

function adaptOutgoingToolArgumentsFormat(
	init: RequestInit | undefined,
	format: "json-string" | "object",
): RequestInit | undefined {
	if (format !== "object" || typeof init?.body !== "string" || !init.body.includes('"tool_calls"')) return init;
	try {
		const parsed = JSON.parse(init.body) as Record<string, unknown>;
		if (!Array.isArray(parsed.messages)) return init;
		let mutated = false;
		for (const msg of parsed.messages) {
			if (!isRecord(msg) || !Array.isArray(msg.tool_calls)) continue;
			for (const tc of msg.tool_calls) {
				if (!isRecord(tc) || !isRecord(tc.function) || typeof tc.function.arguments !== "string") continue;
				try {
					const obj = JSON.parse(tc.function.arguments) as unknown;
					if (isRecord(obj)) {
						tc.function.arguments = obj;
						mutated = true;
					}
				} catch {
					// Leave malformed or partial JSON arguments untouched as strings.
				}
			}
		}
		return mutated ? { ...init, body: JSON.stringify(parsed) } : init;
	} catch {
		return init;
	}
}

/**
 * Some OpenAI-compatible upstreams emit `tool_calls[].function.arguments` as a
 * JSON object instead of a JSON string. Normalize those chunks into JSON strings
 * before Pi's incremental string-delta parser sees them so object-format routes
 * never throw or drop arguments.
 */
function normalizeIncomingToolArgsPayload(payload: unknown): boolean {
	if (!isRecord(payload) || !Array.isArray(payload.choices)) return false;
	let changed = false;
	for (const choice of payload.choices) {
		if (!isRecord(choice)) continue;
		for (const container of [choice.delta, choice.message]) {
			if (!isRecord(container) || !Array.isArray(container.tool_calls)) continue;
			for (const tc of container.tool_calls) {
				if (!isRecord(tc) || !isRecord(tc.function)) continue;
				if (tc.function.arguments !== undefined && typeof tc.function.arguments !== "string") {
					tc.function.arguments = JSON.stringify(tc.function.arguments);
					changed = true;
				}
			}
		}
	}
	return changed;
}

function normalizeSseEvent(event: ServerSentEvent, capture: ResponseModelIdCapture): string {
	if (event.data.includes('"tool_calls"') || event.data.includes('"error"')) {
		try {
			const payload: unknown = JSON.parse(event.data);
			// The SDK throws before Pi's hook can see a refusal and drops the frame's code.
			if (isRecord(payload) && isContentFilterErrorFrame(payload.error)) capture.contentFilter = true;
			if (normalizeIncomingToolArgsPayload(payload))
				return `${event.event ? `event: ${event.event}\n` : ""}data: ${JSON.stringify(payload)}\n\n`;
		} catch {
			// Let Pi report malformed provider events.
		}
	}
	// A multiline event needs every data: prefix, not just the first one.
	return `${event.raw.join("\n")}\n\n`;
}

function observeEventStream(response: Response, capture: ResponseModelIdCapture): Response {
	// Each HTTP response owns its own decoder so a retry inside one capture starts clean.
	const sse = new SseDecoder();
	const encoder = new TextEncoder();
	const emit = (events: ServerSentEvent[], controller: TransformStreamDefaultController<Uint8Array>) => {
		capture.observed = true;
		if (events.length)
			controller.enqueue(encoder.encode(events.map((event) => normalizeSseEvent(event, capture)).join("")));
	};
	const body = (response.body as ReadableStream<Uint8Array>).pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			transform(chunk, controller) {
				emit(sse.push(chunk), controller);
			},
			flush(controller) {
				emit(sse.end(), controller);
			},
		}),
	);
	return new Response(body, {
		status: response.status,
		statusText: response.statusText,
		headers: response.headers,
	});
}

/** Whether this request asks the provider for whole-response diffusion frames. */
function diffusionFramesActive(model: Model<Api>): boolean {
	// Engine models carry the runtime id in their PanCode metadata; a model
	// synthesized straight from the descriptor carries only its provider name.
	return diffusionFramesEnabled() && runtimeStreamsDiffusionFrames(modelRoute(model)?.runtimeId ?? model.provider);
}

function responseModelIdObservation(capture: ResponseModelIdCapture): ResponseModelIdObservation {
	return capture.observed
		? capture.reportedModelId === null
			? { state: "not-reported" }
			: { state: "reported", reportedModelId: capture.reportedModelId }
		: { state: "not-observed" };
}

function modelIdCaptureStage(
	model: Model<Api>,
	toolCallArgumentsFormat: "json-string" | "object",
	diffusion: boolean,
	onReportedUsage?: (usage: { completionTokens?: number; reasoningTokens?: number }) => void,
): RelayStage {
	const capture: ResponseModelIdCapture = {
		reportedModelId: null,
		observed: false,
		modelIdDone: false,
		promptTokensObserved: false,
		localTimingsObserved: false,
		radianceFingerprintObserved: false,
		cacheReadField: "omitted",
		cacheWriteField: "omitted",
		reasoningTokensField: "omitted",
		reportedCompletionTokens: 0,
		reportedReasoningTokens: 0,
		backendTimings: null,
		backendTimingsSource: backendTimingsSourceForModel(model),
		gatewayRouting: null,
		errorBody: null,
		diffusionFrames: diffusion ? [] : null,
		contentFilter: false,
		finishReasonObserved: false,
		nonStreamBody: null,
	};
	const annotateBase = (message: AssistantMessage): void => {
		message.usage.cacheReadField = capture.cacheReadField;
		message.usage.cacheWriteField = capture.cacheWriteField;
		message.usage.reasoningTokensField = capture.reasoningTokensField;
		message.responseModelIdObservation = responseModelIdObservation(capture);
		if (capture.gatewayRouting !== null) message.gatewayRouting = capture.gatewayRouting;
		if (capture.backendTimings !== null) message.backendTimings = capture.backendTimings;
	};
	const annotateErrorMessage = (message: AssistantMessage): void => {
		if (capture.nonStreamBody !== null && message.stopReason === "error") {
			message.errorMessage = nonStreamBodyMessage(capture.nonStreamBody);
		}
		if (message.errorMessage !== undefined && capture.errorBody !== null) {
			message.errorMessage = restoreTruncatedErrorBody(message.errorMessage, capture.errorBody);
		}
		// A proxy refusal and an unreachable provider read the same in the SDK's wording.
		if (message.errorMessage !== undefined)
			message.errorMessage = withProxyConnectionNote(message.errorMessage, model.baseUrl);
		if (capture.contentFilter && message.stopReason === "error") {
			message.errorMessage = providerContentFilterMessage(message.errorMessage ?? "");
		}
		annotateBase(message);
	};
	return {
		name: "modelIdCapture",
		options(incoming) {
			const base = incoming ?? {};
			const fetchImpl: NonNullable<StreamOptions["fetch"]> =
				base.fetch ?? ((input, init) => globalThis.fetch(input, init));
			return {
				...base,
				fetch: async (input, init) => {
					const adapted = adaptOutgoingToolArgumentsFormat(init, toolCallArgumentsFormat);
					return captureResponseModelId(await fetchImpl(input, adapted), capture, model, isStreamingRequest(adapted));
				},
				onProviderStreamEvent: async (data: unknown, eventModel: Model<Api>) => {
					const prevCompletion = capture.reportedCompletionTokens;
					const prevReasoning = capture.reportedReasoningTokens;
					observeProviderChunk(data, capture);
					if (
						onReportedUsage &&
						(capture.reportedCompletionTokens > prevCompletion || capture.reportedReasoningTokens > prevReasoning)
					) {
						onReportedUsage({
							...(capture.reportedCompletionTokens > 0 ? { completionTokens: capture.reportedCompletionTokens } : {}),
							...(capture.reportedReasoningTokens > 0 ? { reasoningTokens: capture.reportedReasoningTokens } : {}),
						});
					}
					await base.onProviderStreamEvent?.(data, eventModel);
				},
			};
		},
		event(raw) {
			const event = capture.diffusionFrames !== null ? applyDiffusionFrame(raw, capture.diffusionFrames) : raw;
			if (event.type === "done") {
				annotateBase(event.message);
				if (capture.nonStreamBody !== null) {
					event.message.stopReason = "error";
					event.message.errorMessage = nonStreamBodyMessage(capture.nonStreamBody);
					return { type: "error", reason: "error", error: event.message };
				}
				// Pi defaults an EOF without a provider finish reason to a successful stop.
				// Keep the partial response, but never certify an interrupted stream as complete.
				if (capture.observed && !capture.finishReasonObserved) {
					event.message.stopReason = "error";
					event.message.errorMessage =
						"Provider stream ended before a finish reason was received; the response is incomplete.";
					return { type: "error", reason: "error", error: event.message };
				}
				if (event.message.stopReason !== "error" && event.message.stopReason !== "aborted") {
					event.message.usage.cacheWriteField = settledCacheWriteField(model, capture);
				}
				return event;
			}
			if (event.type === "error") {
				annotateErrorMessage(event.error);
			}
			return event;
		},
		terminal(message, via) {
			if (via !== "result") return undefined;
			if (message.stopReason === "error" || message.stopReason === "aborted") {
				annotateErrorMessage(message);
				return undefined;
			}
			annotateBase(message);
			message.usage.cacheWriteField = settledCacheWriteField(model, capture);
			return undefined;
		},
		thrown() {
			return undefined;
		},
	};
}

/** Make a failed physical gateway route final and useful to an operator. */
function litellmAdviceStage(model: Model<"openai-completions">): RelayStage | undefined {
	const metadata = modelRoute(model);
	if (metadata?.runtimeId !== "litellm") return undefined;
	const connectionId = metadata.connectionId ?? model.provider;
	let hasPartialResponse = false;
	return {
		name: "litellmAdvice",
		event(event) {
			if (event.type === "text_delta" || event.type === "thinking_delta" || event.type === "toolcall_delta") {
				hasPartialResponse = true;
			}
			if (event.type === "error" && event.reason !== "aborted" && event.error.stopReason !== "aborted") {
				event.error.errorMessage = liteLLMRouteFailureMessage(
					event.error.errorMessage,
					connectionId,
					model.id,
					hasPartialResponse || event.error.content.length > 0,
				);
			}
			return event;
		},
		terminal(message, via) {
			if (via === "result" && message.stopReason === "error") {
				message.errorMessage = liteLLMRouteFailureMessage(
					message.errorMessage,
					connectionId,
					model.id,
					hasPartialResponse || message.content.length > 0,
				);
			}
			return undefined;
		},
		thrown(base) {
			if (base.stopReason !== "aborted") {
				base.errorMessage = liteLLMRouteFailureMessage(base.errorMessage, connectionId, model.id, hasPartialResponse);
			}
			return base;
		},
	};
}

type StreamOptionsWithThinkingBudgets = StreamOptions & { thinkingBudgets?: ThinkingBudgets };

type UsageWithReasoningAliases = Usage & { reasoning?: number; reasoningTokens?: number; reasoning_tokens?: number };

function stripsThinking(resolved: ResolvedModelRuntimeCapabilities): boolean {
	return reasoningClassForMechanism(resolved.thinking.mechanism) === "never";
}

function hasReasoningToolMarkup(message: AssistantMessage): boolean {
	let thinking = "";
	for (const block of message.content) {
		if (block.type === "thinking") thinking += block.thinking;
	}
	return thinking.length > 0 && stripDeadToolCallMarkup(thinking) !== thinking;
}

function stripThinkingFromMessage(message: AssistantMessage, includeToolMarkupFlag = true): AssistantMessage {
	const content = message.content.filter((block) => block.type !== "thinking");
	const usage = { ...message.usage } as UsageWithReasoningAliases;
	delete usage.reasoning;
	delete usage.reasoningTokens;
	delete usage.reasoning_tokens;
	// The text leaves but the fact stays: a resumed transcript can then say reasoning happened and was not kept, and the
	// settlement can still tell a call the model only wrote out from a reply with nothing in it.
	return {
		...message,
		content,
		usage,
		...(content.length < message.content.length ? { pancodeReasoningNotRetained: true } : {}),
		...(includeToolMarkupFlag && hasReasoningToolMarkup(message) ? { pancodeReasoningToolMarkup: true } : {}),
	};
}

function stripThinkingFromContext(context: Context): Context {
	return {
		...context,
		messages: context.messages.map((message) => {
			if (message.role !== "assistant") return message;
			const content = message.content.filter((block) => block.type !== "thinking");
			return content.length === message.content.length ? message : { ...message, content };
		}),
	};
}

/**
 * Pi 0.85 drops assistant turns with neither text nor tools, even when it has
 * serialized their raw reasoning field. Give only an interrupted, same-model
 * raw-reasoning turn a request-local notice so a continuation retains its work.
 * Never turn private reasoning into answer text or modify the saved transcript.
 * Opaque signatures and cross-model conversion remain the provider's concern.
 */
function preserveInterruptedReasoning(
	context: Context,
	model: Model<"openai-completions">,
	resolved: ResolvedModelRuntimeCapabilities,
): Context {
	if (!resolved.thinking.thinkingActive || model.compat?.requiresThinkingAsText) return context;
	return {
		...context,
		messages: context.messages.map((message) => {
			if (
				message.role !== "assistant" ||
				message.stopReason !== "length" ||
				message.provider !== model.provider ||
				message.api !== model.api ||
				message.model !== model.id ||
				message.content.length === 0 ||
				!message.content.every(
					(block) =>
						block.type === "thinking" &&
						!block.redacted &&
						block.thinking.trim().length > 0 &&
						["reasoning", "reasoning_content", "reasoning_text"].includes(block.thinkingSignature ?? ""),
				)
			)
				return message;
			return {
				...message,
				content: [...message.content, { type: "text" as const, text: "Response interrupted before its answer." }],
			};
		}),
	};
}

/**
 * The gpt-oss chat template raises on an assistant turn that carries text,
 * reasoning and tool calls together ("Cannot pass both content and thinking in
 * an assistant message with tool calls"). Hosted endpoints report it as a bare
 * 400, so one such turn poisons every later request in the session. The
 * template renders either field of a tool turn on the analysis channel, so the
 * text joins the reasoning there: the chain of thought a running tool loop
 * depends on survives, and so do the model's own words. llama.cpp's gpt-oss
 * handler keeps the reasoning too (it erases `content`), so every server
 * renders the same analysis. Request only; the saved transcript never changes.
 */
function harmonyToolTurnsWithOneAnalysis(context: Context, resolved: ResolvedModelRuntimeCapabilities): Context {
	if (resolved.response.parser !== "harmony") return context;
	return {
		...context,
		messages: context.messages.map((message) => {
			if (message.role !== "assistant" || !message.content.some((block) => block.type === "toolCall")) return message;
			const reasoning = message.content.filter(
				(block): block is ThinkingContent => block.type === "thinking" && !block.redacted,
			);
			const text = message.content
				.filter((block): block is TextContent => block.type === "text")
				.map((block) => block.text.trim())
				.filter((part) => part.length > 0);
			const first = reasoning[0];
			if (first === undefined || text.length === 0) return message;
			const analysis: ThinkingContent = {
				...first,
				thinking: [...reasoning.map((block) => block.thinking.trim()).filter((part) => part.length > 0), ...text].join(
					"\n\n",
				),
			};
			return {
				...message,
				content: [
					analysis,
					...message.content.filter((block) => block.type !== "text" && !(block.type === "thinking" && !block.redacted)),
				],
			};
		}),
	};
}

/**
 * Some local checkpoints copy reasoning replayed on their own tool turns and so
 * re-emit the call that reasoning led to. A profile declares that with
 * `quirks.toolTurnReasoning: drop`; the tool call and its result carry the loop
 * forward, so only the thinking goes. Everything else keeps the replay: Harmony
 * and providers that require the field depend on it. Request only; the saved
 * transcript never changes (#66).
 */
function toolTurnsWithoutDeclaredReasoning(context: Context, resolved: ResolvedModelRuntimeCapabilities): Context {
	if (resolved.quirks?.toolTurnReasoning !== "drop") return context;
	return {
		...context,
		messages: context.messages.map((message) =>
			message.role === "assistant" && message.content.some((block) => block.type === "toolCall")
				? { ...message, content: message.content.filter((block) => block.type !== "thinking") }
				: message,
		),
	};
}

function withStrippedPartial<TEvent extends AssistantMessageEvent>(event: TEvent): TEvent {
	if (!("partial" in event)) return event;
	return { ...event, partial: stripThinkingFromMessage(event.partial as AssistantMessage, false) };
}

function isLmStudioModel(model: Model<Api>): boolean {
	const metadata = modelRoute(model);
	return model.provider === "lmstudio" && metadata?.runtimeId === "lmstudio";
}

/**
 * The `reasoning_effort` spelling LM Studio reads for this request, or
 * undefined to send none (binary models take an effort only to switch off).
 */
function lmStudioWireEffort(model: Model<Api>, resolved: ResolvedModelRuntimeCapabilities): string | undefined {
	const metadata = modelRoute(model);
	const options = metadata?.lmstudioReasoningOptions;
	const setting = metadata?.lmstudio?.request?.reasoning;
	const rejected = new Set(resolved.routeControl.probeEvidence?.rejectedEfforts ?? []);
	const allow = (value: string | undefined): string | undefined =>
		value !== undefined && !rejected.has(value) ? value : undefined;
	const probeOffEffort =
		resolved.routeControl.probeEvidence?.workingOffControl === "reasoning_effort_off"
			? "off"
			: resolved.routeControl.probeEvidence?.workingOffControl === "reasoning_effort_none"
				? "none"
				: undefined;
	switch (setting) {
		case "off":
			return resolved.routeControl.offReachable === "unattainable"
				? undefined
				: allow(probeOffEffort ?? lmStudioReasoningEffort("off", options));
		case "on":
			return allow(lmStudioReasoningEffort("low", options));
		case "low":
		case "medium":
		case "high":
			return allow(lmStudioReasoningEffort(setting, options));
		default:
			if (resolved.thinking.effectiveLevel === "off" && probeOffEffort !== undefined) {
				return allow(probeOffEffort);
			}
			return options
				? allow(lmStudioReasoningEffort(resolved.thinking.effectiveLevel, options))
				: allow(
						resolved.wireTranslation.wire.reasoningEffort ??
							resolved.request.reasoningEffort ??
							lmStudioReasoningEffort(resolved.thinking.effectiveLevel),
					);
	}
}

/**
 * Body fields the runtime reads for one request on a local runtime connection.
 * Only `synthLocalModel` sets `pancode.runtimeId`, and that id is the gate.
 * Pi merges `StreamOptions.samplingParams` into the request body after its own
 * fields, so these ride that public pass-through instead of a payload rewrite,
 * and a caller's samplingParams key replaces the value computed here. Pi's
 * compat chain cannot carry them: it emits `chat_template_kwargs` or
 * `reasoning_effort` but never both, gates the chat-template branch on
 * `model.reasoning` while PanCode's family kwargs apply regardless, and has no
 * field for `allowed_openai_params`, `cache_prompt`, `ttl` or `draft_model`.
 * `none` and `always-on` leave `reasoning_effort` to the backend or to
 * model.samplingParams (Mercury's pinned `instant`). A model without a runtime
 * id keeps Pi's thinking handling. That includes Pi catalog models and
 * catalog-backed connections, which can carry `pancode` cache metadata but never
 * a runtime id.
 */
function runtimeBodyFields(
	model: Model<"openai-completions">,
	resolved: ResolvedModelRuntimeCapabilities,
	options: (StreamOptions & { reasoning?: string; reasoningEffort?: string }) | undefined,
): Record<string, unknown> {
	const metadata = modelRoute(model);
	const fields: Record<string, unknown> = {};
	if (metadata?.runtimeId === undefined) return fields;
	const lmstudio = isLmStudioModel(model);
	const routeControl = resolved.routeControl;
	const translated = resolved.wireTranslation;
	const rejected = new Set(routeControl.probeEvidence?.rejectedEfforts ?? []);
	const { mechanism } = resolved.thinking;
	const controlled = mechanism !== "none" && mechanism !== "always-on";
	const rawEffort = controlled
		? lmstudio
			? lmStudioWireEffort(model, resolved)
			: translated.wire.reasoningEffort
		: undefined;
	const effort = rawEffort !== undefined && !rejected.has(rawEffort) ? rawEffort : undefined;
	const effortOmitted =
		!routeControl.reasoningEffortAllowed ||
		translated.omittedParameters.includes("reasoning_effort") ||
		translated.omittedParameters.includes("reasoning_effort:none") ||
		(rawEffort !== undefined && effort === undefined) ||
		(lmstudio && controlled && effort === undefined);
	if (effort !== undefined && routeControl.reasoningEffortAllowed) {
		fields.reasoning_effort = effort;
	} else if (effortOmitted) {
		// Explicit undefined removes any compat-emitted effort field Pi added.
		fields.reasoning_effort = undefined;
		const compatFormat = (model.compat as { thinkingFormat?: string } | undefined)?.thinkingFormat;
		if (compatFormat === "openrouter") fields.reasoning = undefined;
		else if (compatFormat === "string-thinking") fields.thinking = undefined;
		else if (compatFormat === "baseten" && rejected.size > 0) fields.chat_template_args = undefined;
	}
	// LiteLLM generic openai/<local model> routes otherwise drop this standard
	// parameter. Allow only the effort this route actually resolved and allows.
	if (resolved.runtimeId === "litellm" && controlled && effort !== undefined && routeControl.reasoningEffortAllowed) {
		fields.allowed_openai_params = translated.wire.allowedOpenAIParams ?? ["reasoning_effort"];
	}
	const kwargsAllowed = routeControl.chatTemplateKwargsAllowed && !chatTemplateKwargsUnsupported(model);
	if (!kwargsAllowed) {
		// LM Studio and routes that reject chat_template_kwargs drop or refuse
		// this field; undefined also removes Pi's own compat-emitted field.
		fields.chat_template_kwargs = undefined;
	} else {
		const kwargs: Record<string, boolean | string | number> = {
			...(translated.wire.chatTemplateKwargs ?? {}),
		};
		let strippedKwarg = false;
		if (typeof kwargs.reasoning_effort === "string" && rejected.has(kwargs.reasoning_effort)) {
			delete kwargs.reasoning_effort;
			strippedKwarg = true;
		}
		if (translated.omittedParameters.includes("chat_template_kwargs.enable_thinking")) {
			delete kwargs.enable_thinking;
			strippedKwarg = true;
		}
		if (routeControl.preserveThinking && translated.thinkingActive && kwargs.preserve_thinking === undefined) {
			kwargs.preserve_thinking = true;
		}
		if (Object.keys(kwargs).length > 0) fields.chat_template_kwargs = kwargs;
		else if (
			strippedKwarg ||
			(effortOmitted && rejected.size > 0) ||
			translated.omittedParameters.includes("chat_template_kwargs.enable_thinking") ||
			translated.omittedParameters.includes("chat_template_kwargs.reasoning_effort")
		) {
			// Clear Pi's compat-emitted chat_template_kwargs when thinking control is omitted.
			fields.chat_template_kwargs = undefined;
		}
	}
	if (model.provider === "llamacpp" && metadata.runtimeId === "llamacpp")
		fields.cache_prompt = options?.cacheRetention !== "none";
	if (lmstudio) {
		const request = metadata.lmstudio?.request;
		if (request?.ttlSeconds !== undefined) fields.ttl = request.ttlSeconds;
		if (request?.draftModel !== undefined) fields.draft_model = request.draftModel;
	}
	return fields;
}

function withSamplingOverrides<TOptions extends StreamOptions>(
	model: Model<"openai-completions">,
	options: TOptions | undefined,
	resolved: ResolvedModelRuntimeCapabilities,
	diffusion: boolean,
): TOptions {
	const quirks = pancodeQuirks(model);
	const routeControl = resolved.routeControl;
	const targetProfile =
		(resolved.thinking.thinkingActive
			? routeControl.sampling.recommendedThinking
			: routeControl.sampling.recommendedInstruct) ?? pickSamplingProfile(quirks, resolved.thinking.thinkingActive);
	// When served defaults are not explicitly published, treat the model's
	// thinking profile as the served baseline on non-thinking mode switches so
	// only mode-delta keys (not general sampler overwrites) travel on the wire.
	const baseline =
		routeControl.sampling.servedDefaults === undefined && !resolved.thinking.thinkingActive
			? (routeControl.sampling.recommendedThinking ?? quirks?.sampling?.thinking)
			: undefined;
	const samplingDelta = samplingOverridesOverDefaults({
		target: targetProfile,
		...(baseline !== undefined ? { baseline } : {}),
		servedDefaults: routeControl.sampling.servedDefaults,
		controlRuntime: routeControl.controlRuntime,
	});
	const vllmThinkingBudgets = resolved.runtimeId === "vllm" ? quirks?.thinking?.budgetByLevel : undefined;
	const merged: Record<string, unknown> = { ...(options ?? {}) };
	if (samplingDelta.temperature !== undefined && merged.temperature === undefined) {
		merged.temperature = samplingDelta.temperature;
	}
	merged.samplingParams = {
		...(diffusion ? { diffusing: true } : {}),
		...runtimeBodyFields(model, resolved, options),
		...samplingDelta.samplingParams,
		...options?.samplingParams,
	};
	if (vllmThinkingBudgets) {
		merged.thinkingBudgets = {
			...vllmThinkingBudgets,
			...(options as StreamOptionsWithThinkingBudgets | undefined)?.thinkingBudgets,
		};
	}
	return merged as TOptions;
}

/**
 * A never-reasoning model's replies stay out of its own history, which is why the settled message and every partial
 * lose their thinking. The deltas still pass: reasoning the provider streamed was observed whatever the connection
 * declared, and hiding it would present real work as silence.
 */
function stripNeverReasoningStage(resolved: ResolvedModelRuntimeCapabilities): RelayStage | undefined {
	if (!stripsThinking(resolved)) return undefined;
	return {
		name: "stripNeverReasoning",
		event(event) {
			return event.type === "done" || event.type === "error" ? event : withStrippedPartial(event);
		},
		terminal(message) {
			return stripThinkingFromMessage(message);
		},
		thrown() {
			return undefined;
		},
	};
}

function withRemainingContextBudget<TOptions extends StreamOptions>(
	model: Model<"openai-completions">,
	context: Context,
	options: TOptions | undefined,
): TOptions {
	return {
		...(options ?? {}),
		maxTokens: remainingContextMaxTokens(model, context, options),
	} as TOptions;
}

function hasHeader(headers: Readonly<Record<string, unknown>> | undefined, name: string): boolean {
	if (!headers) return false;
	const wanted = name.toLowerCase();
	return Object.keys(headers).some((key) => key.toLowerCase() === wanted);
}

/**
 * Apply LiteLLM's request-control headers at the final transport boundary.
 *
 * Pi's adapter already makes zero client attempts unless `maxRetries` is set, so
 * the only retry control left here is the optional `numRetries` header: it
 * configures the proxy router itself, where any attempts stay observable. A
 * physical-routing gateway should leave `numRetries` at zero.
 */
function withLiteLLMRequestOptions<TOptions extends StreamOptions>(
	model: Model<"openai-completions">,
	options: TOptions,
): TOptions {
	const metadata = modelRoute(model);
	if (metadata?.runtimeId !== "litellm") return options;
	const request = metadata.litellm?.request;
	const modelHeaders = model.headers as Readonly<Record<string, unknown>> | undefined;
	const optionHeaders = options.headers as Readonly<Record<string, unknown>> | undefined;
	const headers: Record<string, string | null> = { ...(options.headers ?? {}) };
	const setDefault = (name: string, value: string | undefined): void => {
		if (value === undefined || hasHeader(modelHeaders, name) || hasHeader(optionHeaders, name)) return;
		headers[name] = value;
	};
	setDefault("x-litellm-tags", ["pancode", ...(request?.tags ?? [])].join(","));
	if (request?.sendSessionId !== false) setDefault("x-litellm-session-id", options.sessionId);
	setDefault("x-litellm-timeout", request?.timeoutSeconds?.toString());
	setDefault("x-litellm-stream-timeout", request?.streamTimeoutSeconds?.toString());
	setDefault("x-litellm-num-retries", request?.numRetries?.toString());
	return { ...options, headers } as TOptions;
}

function requiredToolArguments(tool: Tool): ReadonlyArray<string> {
	const schema = tool.parameters as unknown;
	if (schema === null || typeof schema !== "object" || Array.isArray(schema)) return [];
	const required = (schema as Record<string, unknown>).required;
	if (!Array.isArray(required)) return [];
	return required.filter((entry): entry is string => typeof entry === "string" && entry.length > 0);
}

function hasEmptyArguments(args: Record<string, unknown>): boolean {
	return Object.keys(args).length === 0;
}

function emptyErrorMessage(model: Model<Api>, message: string): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: zeroUsage(),
		stopReason: "error",
		errorMessage: message,
		timestamp: Date.now(),
	};
}

function failStream(stream: AssistantMessageEventStream, model: Model<Api>, cause: unknown): void {
	const error = emptyErrorMessage(model, cause instanceof Error ? cause.message : String(cause));
	error.stopReason = cause instanceof Error && cause.name === "AbortError" ? "aborted" : "error";
	stream.push({ type: "error", reason: error.stopReason, error });
	stream.end(error);
}

function malformedToolArgsMessage(
	model: Model<"openai-completions">,
	toolName: string,
	requiredFields: ReadonlyArray<string>,
	argumentsError: string | undefined,
): string {
	const metadata = modelRoute(model);
	const connection = metadata?.connectionId ?? model.provider;
	const runtime = metadata?.runtimeId ?? model.provider;
	// Pi 1.3 empties the arguments of a call whose JSON did not parse and names the fault (upstream #10897). The
	// call still fails closed here, but as malformed JSON rather than as the empty-arguments template fault.
	if (argumentsError !== undefined)
		return `Tool-call arguments are not valid JSON for connection '${connection}' model '${model.id}' tool '${toolName}' on an OpenAI-compatible runtime: ${argumentsError.split("\n", 1)[0]}`;
	const required = requiredFields.length > 0 ? ` Required fields: ${requiredFields.join(", ")}.` : "";
	const workaround =
		model.provider === "llamacpp" || runtime === "llamacpp"
			? "For llama.cpp, verify --jinja, the model chat template, reasoning flags, and tool parser support for this model."
			: "For LM Studio, verify the model's tool-use capability and active chat template in LM Studio.";
	return `OpenAI-compatible runtime returned empty tool-call arguments for connection '${connection}' model '${model.id}' tool '${toolName}'.${required} ${workaround}`;
}

function finalErrorFromPartial(partial: AssistantMessage, message: string): AssistantMessage {
	return {
		...partial,
		stopReason: "error",
		errorMessage: message,
	};
}

function positiveNumber(value: unknown): boolean {
	return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function hasReportedReasoningUsage(usage: Usage): boolean {
	const aliases = usage as UsageWithReasoningAliases;
	return (
		positiveNumber(aliases.reasoning) ||
		positiveNumber(aliases.reasoningTokens) ||
		positiveNumber(aliases.reasoning_tokens)
	);
}

/**
 * pi-ai 0.80.x reports `completion_tokens_details.reasoning_tokens` as
 * `usage.reasoning`. Some local OpenAI-compatible servers still emit thinking
 * content without provider usage details, so pancode keeps a fallback estimate
 * from ThinkingContent blocks. The fallback must not add a second alias when
 * upstream already reported reasoning usage, because ACP consumers accept all
 * three field spellings for cross-agent compatibility.
 */
function applyOpenAICompatReasoningEstimate(message: AssistantMessage): void {
	// Never overwrite a provider-reported reasoning token count, including 0.
	if (message.usage.reasoningTokensField === "sent" || hasReportedReasoningUsage(message.usage)) return;
	const estimated = estimateReasoningTokens(message.content);
	const reportedOutput = message.usage.output;
	const reasoningTokens =
		typeof reportedOutput === "number" && Number.isFinite(reportedOutput)
			? Math.min(estimated, Math.max(0, reportedOutput))
			: estimated;
	if (reasoningTokens > 0) {
		(message.usage as UsageWithReasoningAliases).reasoningTokens = reasoningTokens;
		message.usage.reasoningTokensField = "estimated";
	}
}

function reasoningEstimateStage(): RelayStage {
	return {
		name: "reasoningEstimate",
		terminal(message) {
			applyOpenAICompatReasoningEstimate(message);
			return undefined;
		},
		thrown() {
			return undefined;
		},
	};
}

/**
 * Strip tokenizer special-token sentinels (e.g. `<|endoftext|>`,
 * `<|im_end|>`) from the streamed assistant text. Local inference servers
 * sometimes leak these when the chat template is misconfigured. Sanitizing
 * them at the engine adapter layer prevents the literal sentinel text from
 * reaching the agent loop, turn history, or the TUI renderer. Thinking and
 * tool-call events pass through unchanged. Harmony frames are not sentinels:
 * `harmonyStage` reads them off a gpt-oss stream before this runs (#435).
 */
function sentinelsStage(): RelayStage {
	const strippers = new Map<number, ReturnType<typeof createSentinelStripper>>();
	const safeText = new Map<number, string>();
	const ensureStripper = (idx: number): ReturnType<typeof createSentinelStripper> => {
		const existing = strippers.get(idx);
		if (existing) return existing;
		const created = createSentinelStripper();
		strippers.set(idx, created);
		safeText.set(idx, "");
		return created;
	};
	const rewritePartialText = (event: AssistantMessageEvent, idx: number, value: string): void => {
		if (!("partial" in event)) return;
		const block = event.partial.content[idx];
		if (block && block.type === "text") block.text = value;
	};
	const sanitizeChunk = (idx: number, chunk: string): string => ensureStripper(idx).push(chunk);
	const flushChunk = (idx: number): string => ensureStripper(idx).flush();
	return {
		name: "sentinels",
		event(event) {
			// A text block left open while a tool call or reasoning starts would
			// release its held tail only at the message's end, after the tool rows.
			if ((event.type === "toolcall_start" || event.type === "thinking_start") && strippers.size > 0) {
				const out: AssistantMessageEvent[] = [];
				for (const idx of strippers.keys()) {
					const tail = flushChunk(idx);
					if (tail.length === 0) continue;
					const accumulated = (safeText.get(idx) ?? "") + tail;
					safeText.set(idx, accumulated);
					rewritePartialText(event, idx, accumulated);
					out.push({ type: "text_delta", contentIndex: idx, delta: tail, partial: event.partial });
				}
				out.push(event);
				return out;
			}
			if (event.type === "text_delta") {
				const safeChunk = sanitizeChunk(event.contentIndex, event.delta);
				const accumulated = (safeText.get(event.contentIndex) ?? "") + safeChunk;
				safeText.set(event.contentIndex, accumulated);
				rewritePartialText(event, event.contentIndex, accumulated);
				if (safeChunk.length === 0) return null;
				return { ...event, delta: safeChunk };
			}
			if (event.type === "text_end") {
				const out: AssistantMessageEvent[] = [];
				const tail = flushChunk(event.contentIndex);
				let accumulated = safeText.get(event.contentIndex) ?? "";
				if (tail.length > 0) {
					accumulated += tail;
					safeText.set(event.contentIndex, accumulated);
					rewritePartialText(event, event.contentIndex, accumulated);
					out.push({
						type: "text_delta",
						contentIndex: event.contentIndex,
						delta: tail,
						partial: event.partial,
					});
				} else {
					rewritePartialText(event, event.contentIndex, accumulated);
				}
				out.push({ ...event, content: accumulated });
				strippers.delete(event.contentIndex);
				return out;
			}
			return event;
		},
		terminal(message) {
			for (const block of message.content) {
				if (block.type === "text") block.text = stripTokenizerSentinels(block.text);
			}
			return undefined;
		},
		thrown() {
			return undefined;
		},
	};
}

function malformedToolCallsStage(model: Model<"openai-completions">, context: Context): RelayStage | undefined {
	const requiredByTool = new Map<string, ReadonlyArray<string>>();
	for (const tool of context.tools ?? []) {
		const required = requiredToolArguments(tool);
		if (required.length > 0) requiredByTool.set(tool.name, required);
	}
	if (requiredByTool.size === 0) return undefined;
	return {
		name: "malformedToolCalls",
		event(event, ctl) {
			// The final stop reason distinguishes malformed output from a token
			// limit. pi rejects every call in a length-truncated message (even
			// salvage-parsed arguments) and continues with error tool results.
			// Turning that into an error here aborts the worker before recovery.
			if (event.type === "done" && event.message.stopReason !== "length") {
				const malformed = event.message.content.find(
					(block) => block.type === "toolCall" && requiredByTool.has(block.name) && hasEmptyArguments(block.arguments),
				);
				if (malformed?.type === "toolCall") {
					const message = malformedToolArgsMessage(
						model,
						malformed.name,
						requiredByTool.get(malformed.name) ?? [],
						malformed.argumentsError,
					);
					ctl.settle(finalErrorFromPartial(event.message, message));
					return null;
				}
			}
			return event;
		},
		thrown() {
			return undefined;
		},
	};
}

/**
 * Relay stages for one OpenAI-compatible completion attempt, outermost first:
 * option hooks run outer to inner before opening the stream and event, terminal
 * and throw hooks run inner to outer (#39).
 */
function completionsStages(
	model: Model<"openai-completions">,
	context: Context,
	resolved: ResolvedModelRuntimeCapabilities,
	diffusion: boolean,
	onReportedUsage?: (usage: { completionTokens?: number; reasoningTokens?: number }) => void,
): RelayStage[] {
	const candidates: Array<RelayStage | undefined> = [
		// The Harmony retry re-derived every done reason from the routed stop reason, first attempt included (#435).
		resolved.response.parser === "harmony"
			? {
					name: "harmonyDoneReason",
					event: (event) =>
						event.type === "done" ? { ...event, reason: doneReason(event.message.stopReason, event.reason) } : event,
				}
			: undefined,
		malformedToolCallsStage(model, resolvedRequestContext(context)),
		reasoningEstimateStage(),
		// The sentinel stripper accumulates deltas and rewrites the partial from
		// that sum, which is exactly wrong for a stream whose deltas are whole
		// frames. A diffusion provider is a cloud endpoint with no sentinel leak.
		diffusion ? undefined : sentinelsStage(),
		// Raw Harmony frames become thinking and tool calls before the sentinel
		// stripper sees the text. Recovered thinking replays under the field the
		// resolved runtime capability names (catalog `quirks.harmony`, default
		// `reasoning_content`); a reasoning field the server streamed keeps its
		// own signature (#435).
		resolved.response.parser === "harmony"
			? harmonyStage({ recoveredThinkingSignature: resolved.response.recoveredReasoningField ?? "reasoning_content" })
			: undefined,
		stripNeverReasoningStage(resolved),
		gemmaChannelStage(usesGemmaChannelMarkers(resolved.modelId)),
		litellmAdviceStage(model),
		modelIdCaptureStage(model, resolved.routeControl.toolCallArgumentsFormat, diffusion, onReportedUsage),
	];
	return candidates.filter((stage): stage is RelayStage => stage !== undefined);
}

/**
 * Give a Harmony model one more attempt on two deterministic vLLM failures,
 * then end with a terminal message that retry paths recognize by its code:
 * a `HarmonyError` 500 before any content (vllm#51977) and a stop that carried
 * neither text nor a tool call (vllm#45736). Its streamed thinking, if any,
 * was shown once and is not persisted, and its usage is summed into the final
 * message so both provider calls are accounted (#435).
 */
function retryHarmonyAttempt(
	model: Model<"openai-completions">,
	effort: string | undefined,
	attempt: () => AssistantMessageEventStream,
): AssistantMessageEventStream {
	let contentSeen = false;
	let openThinking: { contentIndex: number; content: string; partial: AssistantMessage } | null = null;
	let firstAttempt: { reason: HarmonyRetryReason; usage: Usage } | null = null;
	const annotate = (message: AssistantMessage): AssistantMessage =>
		firstAttempt === null ? message : annotateHarmonyRetry(message, firstAttempt);
	return retryOnce<HarmonyRetryReason>(
		attempt(),
		(event) => {
			if (event.type === "error" && !contentSeen && HARMONY_SERVER_ERROR_PATTERN.test(event.error.errorMessage ?? "")) {
				firstAttempt = { reason: "server-error", usage: event.error.usage };
				return "server-error";
			}
			if (event.type === "done" && isHarmonyIncompleteStop(event.message)) {
				firstAttempt = { reason: "incomplete", usage: event.message.usage };
				return "incomplete";
			}
			if (event.type === "thinking_start") {
				openThinking = { contentIndex: event.contentIndex, content: "", partial: event.partial };
			} else if (event.type === "thinking_delta" && openThinking !== null) {
				openThinking.content += event.delta;
				openThinking.partial = event.partial;
			} else if (event.type === "thinking_end") {
				openThinking = null;
			}
			if (isVisibleContent(event)) contentSeen = true;
			return null;
		},
		() => attempt(),
		{
			between() {
				contentSeen = false;
				if (openThinking === null) return [];
				const closing: AssistantMessageEvent = {
					type: "thinking_end",
					contentIndex: openThinking.contentIndex,
					content: openThinking.content,
					partial: openThinking.partial,
				};
				openThinking = null;
				return [closing];
			},
			second(event) {
				if (event.type === "error" && !contentSeen && HARMONY_SERVER_ERROR_PATTERN.test(event.error.errorMessage ?? "")) {
					const error = annotate({
						...event.error,
						errorMessage: harmonyServerErrorMessage(model.id, event.error.errorMessage ?? "", effort),
					});
					return { type: "error", reason: "error", error };
				}
				if (event.type === "done" && isHarmonyIncompleteStop(event.message)) {
					const error = annotate({
						...event.message,
						stopReason: "error",
						errorMessage: harmonyIncompleteMessage(model.id),
					});
					return { type: "error", reason: "error", error };
				}
				if (isVisibleContent(event)) contentSeen = true;
				if (event.type === "done") {
					const message = annotate(event.message);
					return { type: "done", reason: doneReason(message.stopReason, event.reason), message };
				}
				if (event.type === "error") {
					const error = annotate(event.error);
					return { type: "error", reason: event.reason, error };
				}
				return event;
			},
			failed(cause, phase) {
				if (phase === "unended") {
					return emptyErrorMessage(model, "Harmony stream ended without a done or error event");
				}
				const error = emptyErrorMessage(model, cause instanceof Error ? cause.message : String(cause));
				error.stopReason = cause instanceof Error && cause.name === "AbortError" ? "aborted" : "error";
				return error;
			},
		},
	);
}

function resolvedCapabilitiesForModel(
	model: Model<"openai-completions">,
	level: ThinkingLevel,
): ResolvedModelRuntimeCapabilities {
	return resolveModelRuntimeCapabilitiesForModel(model, level);
}

function isManagedLlamaCppModel(model: Model<"openai-completions">): boolean {
	const metadata = modelRoute(model);
	return model.provider === "llamacpp" && metadata?.runtimeId === "llamacpp" && typeof model.baseUrl === "string";
}

type LocalRequestOptions = Pick<StreamOptions, "apiKey" | "headers" | "signal">;

function localRequestHeaders(model: Model<Api>, options: LocalRequestOptions): Record<string, string> {
	const headers = new Headers(model.headers);
	for (const [name, value] of Object.entries(options.headers ?? {})) {
		if (value === null) headers.delete(name);
		else if (value !== undefined) headers.set(name, value);
	}
	if (options.apiKey && !headers.has("authorization")) headers.set("authorization", `Bearer ${options.apiKey}`);
	return Object.fromEntries(headers);
}

async function ensureResidencyForModel(
	model: Model<"openai-completions">,
	options: LocalRequestOptions,
): Promise<void> {
	const metadata = modelRoute(model);
	if (model.provider !== "llamacpp" || metadata?.runtimeId !== "llamacpp") return;
	if (typeof model.baseUrl !== "string" || model.baseUrl.length === 0) return;
	await ensureLlamaCppResidency({
		baseUrl: model.baseUrl,
		connectionId: metadata.connectionId ?? model.provider,
		runtimeId: metadata.runtimeId,
		keepModelId: model.id,
		managed: residencyManagedFor(metadata.lifecycle),
		headers: localRequestHeaders(model, options),
		...(options.signal ? { signal: options.signal } : {}),
		onAdmission: modelAdmissionReporter(options),
	});
}

interface LocalResidency {
	model: Model<"openai-completions">;
	/** Ends this stream's claim on the resident model; see lmstudio-ownership.ts. */
	release(): Promise<void>;
}

const NO_RELEASE = (): Promise<void> => Promise.resolve();

async function ensureLocalResidency(
	model: Model<"openai-completions">,
	options: LocalRequestOptions,
): Promise<LocalResidency> {
	if (isLmStudioModel(model)) {
		const requestModel = { ...model, headers: localRequestHeaders(model, options) };
		const { wireModelId, release } = await ensureLmStudioResidency(requestModel, {
			...options,
			onAdmission: modelAdmissionReporter(options),
		});
		// Residency may discover a smaller loaded window after turn preflight.
		if (model.contextWindow <= 0 || requestModel.contextWindow < model.contextWindow) {
			model.contextWindow = requestModel.contextWindow;
		}
		return { model: wireModelId === model.id ? model : { ...model, id: wireModelId }, release };
	}
	if (routedLmStudioProfile(model)) {
		// The gateway keeps the route; PanCode only fixes the load behind it.
		return {
			model,
			release: await ensureRoutedLmStudioResidency(model, { ...options, onAdmission: modelAdmissionReporter(options) }),
		};
	}
	await ensureResidencyForModel(model, options);
	return { model, release: NO_RELEASE };
}

function degradedWatchOptions(
	model: Model<"openai-completions">,
	options: LocalRequestOptions,
): WatchDegradedInferenceOptions {
	const metadata = modelRoute(model);
	const baseUrl = model.baseUrl;
	const listResident = isLmStudioModel(model)
		? () => listLmStudioResidentModels({ ...model, headers: localRequestHeaders(model, options) }, options)
		: routedLmStudioProfile(model)
			? () => listRoutedLmStudioResidentModels(model, options)
			: () =>
					listLlamaCppResidentModels(baseUrl, fetch, {
						headers: localRequestHeaders(model, options),
						...(options.signal ? { signal: options.signal } : {}),
					});
	return {
		connectionId: metadata?.connectionId ?? model.provider,
		runtimeId: metadata?.runtimeId ?? model.provider,
		model: model.id,
		...(options.signal !== undefined ? { signal: options.signal } : {}),
		listResident,
	};
}

// Local servers answer a CPU spill with a crawl rather than an error, so the
// streams reaching them run under the degraded-inference watchdog. The source
// is iterated here, inside this catch, so a throw mid-stream still ends the
// turn with an error event. Exported for the error-propagation contract.
function withLocalResidency(
	model: Model<"openai-completions">,
	options: LocalRequestOptions,
	sourceFactory: (
		requestModel: Model<"openai-completions">,
		reportReportedUsage?: (usage: { completionTokens?: number; reasoningTokens?: number }) => void,
	) => AssistantMessageEventStream,
): AssistantMessageEventStream {
	if (!isManagedLlamaCppModel(model) && !isLmStudioModel(model) && !routedLmStudioProfile(model)) {
		return sourceFactory(model);
	}
	const startResponseDeadline = deferResponseDeadline(options);
	const stream = createDegradedInferenceStream(degradedWatchOptions(model, options));
	const reportAdmission = modelAdmissionReporter(options);
	void (async () => {
		let release = NO_RELEASE;
		try {
			options.signal?.throwIfAborted();
			const residency = await ensureLocalResidency(model, options);
			release = residency.release;
			options.signal?.throwIfAborted();
			reportAdmission?.({ stage: "admitted" });
			startResponseDeadline();
			for await (const event of sourceFactory(residency.model, stream.reportReportedUsage)) {
				if (event.type === "error" && isLmStudioModel(model)) {
					invalidateLmStudioCatalog({
						id: modelRoute(model)?.connectionId ?? model.provider,
						runtime: "lmstudio",
						url: model.baseUrl,
					});
				}
				stream.push(event as AssistantMessageEvent);
			}
			stream.end();
		} catch (err) {
			reportAdmission?.({ stage: "abandoned" });
			const message = err instanceof Error ? err.message : String(err);
			const error = emptyErrorMessage(model, message);
			error.stopReason = options.signal?.aborted ? "aborted" : "error";
			stream.push({ type: "error", reason: error.stopReason, error });
			stream.end(error);
		} finally {
			await release();
		}
	})();
	return stream;
}

function streamCompletions<TOptions extends StreamOptions>(
	model: Model<"openai-completions">,
	context: Context,
	options: TOptions | undefined,
	level: ThinkingLevel,
	start: (
		model: Model<"openai-completions">,
		context: TranscriptContext,
		options: TOptions,
	) => AssistantMessageEventStream,
): AssistantMessageEventStream {
	const resolved = resolvedCapabilitiesForModel(model, level);
	const effectiveContext = stripsThinking(resolved)
		? stripThinkingFromContext(context)
		: toolTurnsWithoutDeclaredReasoning(harmonyToolTurnsWithOneAnalysis(context, resolved), resolved);
	// Pi's credential check reads request headers, while its HTTP client also
	// reads model headers. Forward both so header-authenticated connections pass both.
	const transportOptions = model.headers
		? ({
				...options,
				headers: Object.fromEntries(
					[...Object.entries(model.headers), ...Object.entries(options?.headers ?? {})].map(([name, value]) => [
						name.toLowerCase(),
						value,
					]),
				),
			} as TOptions)
		: options;
	const diffusion = diffusionFramesActive(model);
	const requestOptions = withLiteLLMRequestOptions(model, transportOptions ?? ({} as TOptions));
	const harmony = resolved.response.parser === "harmony";
	const attempt = (): AssistantMessageEventStream => {
		let watchdogUsageSink: ((usage: { completionTokens?: number; reasoningTokens?: number }) => void) | undefined;
		return relayStream(
			model,
			requestOptions,
			(capturedOptions) =>
				withLocalResidency(model, options ?? {}, (requestModel, reportReportedUsage) => {
					watchdogUsageSink = reportReportedUsage;
					const sampled = withSamplingOverrides(requestModel, capturedOptions, resolved, diffusion);
					const shortfall = outputBudgetShortfall(requestModel, effectiveContext, sampled);
					if (shortfall !== null) {
						const refused = createAssistantMessageEventStream();
						failStream(refused, requestModel, new Error(shortfall));
						return refused;
					}
					return start(
						requestModel,
						normalizeContext(preserveInterruptedReasoning(effectiveContext, requestModel, resolved)),
						withRemainingContextBudget(requestModel, effectiveContext, sampled),
					);
				}),
			completionsStages(model, context, resolved, diffusion, (usage) => watchdogUsageSink?.(usage)),
		);
	};
	// Two deterministic vLLM Harmony failures get one engine retry, then a
	// terminal message, instead of pi's three identical transient retries (#435).
	return harmony ? retryHarmonyAttempt(model, resolved.thinking.effort, attempt) : attempt();
}

export const openAICompletionsApiProvider: EngineApiProvider<"openai-completions", OpenAICompletionsOptions> = {
	api: "openai-completions",
	stream: (model, context, options) => {
		const level = isLmStudioModel(model) ? "off" : model.reasoning ? "medium" : "off";
		return streamCompletions(model, context, options, level, piOpenAICompletions.stream);
	},
	streamSimple: (model, context, options?: SimpleStreamOptions) =>
		streamCompletions(model, context, options, thinkingLevelFromSimple(options), piOpenAICompletions.streamSimple),
};
