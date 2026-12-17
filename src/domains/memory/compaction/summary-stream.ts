// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { performance } from "node:perf_hooks";
import { cutAfterAbort } from "../../../core/abort-stream.js";
import type { CallFailureRecord } from "../../../core/call-failure.js";
import { trackCallFetch } from "../../../core/call-failure.js";
import { isCopilotRefusal } from "../../../core/copilot-refusal.js";
import { rememberOAuthCallFailure, withOAuthRefresh } from "../../../core/oauth-retry.js";
import type { SurfaceId } from "../../../core/side-surfaces.js";
import { ceilChars, normalizeTokenUsage } from "../../../core/token-split.js";
import {
	digestEngineRequestStructure,
	hasAssistantGenerationDelta,
	isEngineContextOverflow,
	isProviderContentFilter,
	streamSimple,
} from "../../../engine/ai.js";
import type { Usage } from "../../../engine/types.js";
import {
	type CompactionUsage,
	DEFAULT_RESERVE_TOKENS,
	estimateAgentContextTokens,
	extractReasoningTokens,
	noteSummaryUsage,
} from "../../session/index.js";
import type { CallScope } from "../../telemetry/call-scope.js";
import { openCallScope } from "../../telemetry/index.js";
import { observationTracing, traceObservation } from "../observation-events.js";
import { markProviderOverflowFailure, tagCompactionFailure } from "./checkpoint-validation.js";
import type { CompactInput, CompactionCallObservation, LivePrefixSummary, SummaryStallWindow } from "./types.js";

export function buildUserMessage(text: string): {
	role: "user";
	content: Array<{ type: "text"; text: string }>;
	timestamp: number;
} {
	return {
		role: "user",
		content: [{ type: "text", text }],
		timestamp: Date.now(),
	};
}

function numberOrZero(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * Fold one summarization call's provider report into the checkpoint's raw report. A split turn runs two calls; both
 * are reported. The calls' journal facts are the accounting (#434).
 */
export function addCompactionUsage(total: CompactionUsage | undefined, raw: unknown): CompactionUsage {
	const usage = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Partial<Usage> & {
		reasoning?: number;
	};
	const { input, output, cacheRead, cacheWrite, reasoning, totalTokens } = normalizeTokenUsage(
		usage as Record<string, unknown>,
	);
	const base = total ?? {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		reasoning: 0,
		totalTokens: 0,
		cost: { total: 0 },
		apiCalls: 0,
	};
	return {
		input: base.input + input,
		output: base.output + output,
		cacheRead: base.cacheRead + cacheRead,
		cacheWrite: base.cacheWrite + cacheWrite,
		...(base.cacheWrite1h === undefined && usage.cacheWrite1h === undefined
			? {}
			: { cacheWrite1h: (base.cacheWrite1h ?? 0) + numberOrZero(usage.cacheWrite1h) }),
		reasoning: base.reasoning + reasoning,
		totalTokens: base.totalTokens + totalTokens,
		cost: { total: base.cost.total + numberOrZero(usage.cost?.total) },
		apiCalls: base.apiCalls + 1,
	};
}

/** Keep attributable partial facts if a failed terminal object resets missing fields to zero. */
function retainReportedUsage(previous: Record<string, unknown>, raw: unknown): Record<string, unknown> {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return previous;
	const usage = raw as Record<string, unknown>;
	const known = { ...previous };
	for (const field of ["input", "output", "cacheRead", "cacheWrite", "cacheWrite1h", "totalTokens"]) {
		const value = numberOrZero(usage[field]);
		if (value > 0) known[field] = value;
	}
	const reasoning = extractReasoningTokens({ ...usage, reasoningTokens: undefined });
	if (reasoning !== null && reasoning > 0) known.reasoning = reasoning;
	if (usage.cost && typeof usage.cost === "object" && "total" in usage.cost) {
		const cost = numberOrZero(usage.cost.total);
		if (cost > 0) known.cost = { total: cost };
	}
	return known;
}

/**
 * The provider reported a context overflow. Read on the provider's own message, before any prefix, so anchored
 * exclusions still apply; Copilot refusals and content-filter refusals stay terminal and never retry across routes.
 */
function isProviderOverflowMessage(rawMessage: string): boolean {
	return !isCopilotRefusal(rawMessage) && !isProviderContentFilter(rawMessage) && isEngineContextOverflow(rawMessage);
}

/** A strict host-delta live summary was cleanly refused before any RPC check or send; safe to fall back to portable. */
export class LivePrefixPreSendRefusalError extends Error {}

/** The watchdog stopped a silent summary stream; the call journals it as a harness stall, the compaction as `provider`. */
export class SummaryStallError extends Error {
	constructor(
		readonly awaitingFirstToken: boolean,
		idleMs: number,
	) {
		super(
			`compaction summary stream stalled: no ${awaitingFirstToken ? "first token" : "output"} for ${Math.round(idleMs / 1000)}s, aborting (stream timeout); incomplete checkpoint was not saved`,
		);
	}
}

/**
 * Yield `events` until they go silent past the stall window, then stop the request through `bound` and throw a
 * `provider` failure, which the checkpoint retry never repeats (CLI-P9). Every event is progress; the first generated
 * delta ends the first-token window, as on the main turn. The caller's own stop is left to its signal, so it still
 * reads as aborted. `next()` is raced, so a transport that ignores the abort cannot hold the summary open.
 */
async function* stallWatched<T>(
	events: AsyncIterable<T>,
	window: SummaryStallWindow | undefined,
	bound: AbortController,
	callerSignal: AbortSignal | undefined,
): AsyncGenerator<T> {
	if (window === undefined || window.streamMs <= 0) {
		yield* events;
		return;
	}
	const iterator = events[Symbol.asyncIterator]();
	let lastActivityAt = performance.now();
	let started = false;
	let stall: SummaryStallError | undefined;
	let onStall: ((error: SummaryStallError) => void) | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const arm = (delayMs: number): void => {
		timer = setTimeout(
			() => {
				timer = undefined;
				if (callerSignal?.aborted) return;
				const limitMs = started ? window.streamMs : window.firstTokenMs;
				if (limitMs === null) return arm(window.streamMs);
				const idleMs = performance.now() - lastActivityAt;
				if (idleMs < limitMs) return arm(limitMs - idleMs);
				stall = tagCompactionFailure(new SummaryStallError(!started, idleMs), "provider");
				bound.abort();
				onStall?.(stall);
			},
			Math.max(1, delayMs),
		);
	};
	arm(window.firstTokenMs ?? window.streamMs);
	let done = false;
	try {
		while (true) {
			if (stall) throw stall;
			const next = await new Promise<IteratorResult<T>>((resolve, reject) => {
				onStall = reject;
				iterator.next().then(resolve, reject);
			});
			onStall = undefined;
			if (next.done) {
				done = true;
				return;
			}
			lastActivityAt = performance.now();
			if (hasAssistantGenerationDelta(next.value)) started = true;
			yield next.value;
		}
	} finally {
		if (timer !== undefined) clearTimeout(timer);
		// A stalled transport may never answer `return()`; `bound` already ended its request.
		if (!done && stall === undefined) await iterator.return?.();
	}
}

export async function runSummaryStream(
	input: CompactInput,
	purpose: Extract<SurfaceId, `compaction.${string}`>,
	userText: string,
	systemPrompt: string,
	maxTokens: number | undefined,
	prefix?: LivePrefixSummary,
): Promise<{ text: string; usage: unknown }> {
	const scope = await openCallScope(
		input.telemetry && {
			...input.telemetry,
			purpose,
			cacheTrackerMode: prefix ? "conversational" : "stateless-head",
		},
		input.model,
	);
	try {
		return await withOAuthRefresh(input, (auth) =>
			runSummaryAttempt({ ...input, ...auth }, userText, systemPrompt, maxTokens, scope, prefix),
		);
	} finally {
		await scope.close();
	}
}

async function runSummaryAttempt(
	input: CompactInput,
	userText: string,
	systemPrompt: string,
	maxTokens: number | undefined,
	scope: CallScope,
	prefix?: LivePrefixSummary,
): Promise<{ text: string; usage: unknown }> {
	// The live prefix keeps the turn's tool declarations and auto choice; the portable request sends no tools.
	scope.startAttempt(prefix ? { roundKind: "normal", toolChoice: "auto" } : undefined);
	try {
		return await scope.withContext(() => runSummaryRequest(input, userText, systemPrompt, maxTokens, scope, prefix));
	} catch (error) {
		// The request settles its own transport failures; this covers admission and fit checks (#434).
		scope.settle({ stopReason: input.signal?.aborted ? "aborted" : "error", callInvoked: false });
		throw error;
	}
}

async function runSummaryRequest(
	input: CompactInput,
	userText: string,
	systemPrompt: string,
	maxTokens: number | undefined,
	scope: CallScope,
	prefix?: LivePrefixSummary,
): Promise<{ text: string; usage: unknown }> {
	const options: Record<string, unknown> = {};
	if (input.apiKey !== undefined) options.apiKey = input.apiKey;
	if (input.headers !== undefined) options.headers = input.headers;
	if (input.signal !== undefined) options.signal = input.signal;
	// A portable summary request is never repeated, so a cache write on it is paid for and never read (T4).
	options.cacheRetention = "none";
	// Host-owned compaction summary carries no new operator prompt; opt out of Copilot PRU billing on the portable path.
	options.pancodeCopilotBillable = false;
	// A compaction slot's `:thinking` suffix; without one the summary requests thinking off.
	if (input.summaryReasoning !== undefined && input.summaryReasoning !== "off")
		options.reasoning = input.summaryReasoning;

	const context = {
		systemPrompt,
		messages: [buildUserMessage(userText)],
	};
	// Price the complete serialized request, including templates, previous
	// context, custom instructions and message overhead. This is the shared
	// estimate, not provider-exact tokenization; never truncate constraints to
	// make an oversized projected conversation fit.
	const estimatedInput = prefix ? prefix.inputTokens(userText) : estimateAgentContextTokens(context);
	const contextWindow = input.model.contextWindow;
	if (!Number.isFinite(contextWindow) || contextWindow < 0) {
		throw new Error("compaction requires a non-negative finite model context window");
	}
	// An unreported serving window is 0, not a zero-token window. The reactive
	// overflow retry compacts on exactly such routes, so the server judges the
	// summary request and the fit check applies only to a known window.
	if (contextWindow > 0) {
		// The output budget is a ceiling. A small window keeps whatever the request
		// leaves it, down to the 1024-token floor compact() sets; a summary that
		// needs more stops at the length check below and is never saved.
		const minOutput = Math.min(maxTokens ?? 1024, 1024);
		if (estimatedInput + minOutput > contextWindow) {
			throw tagCompactionFailure(
				new Error(
					`compaction estimated input ${estimatedInput} tokens plus output ${minOutput} tokens exceeds model context window ${contextWindow}; use a larger compaction model or reduce the working set`,
				),
				"window",
			);
		}
		if (maxTokens !== undefined) maxTokens = Math.min(maxTokens, contextWindow - estimatedInput);
	}
	// An unknown output limit sends no explicit cap; the server decides.
	if (maxTokens !== undefined) options.maxTokens = maxTokens;

	input.signal?.throwIfAborted();
	// The call's own signal, so a split fold's sibling failure wakes a call parked in admission (MD10).
	await scope.admit((hold) => input.beforeSummaryCall?.(hold, input.signal));
	const timestamp = new Date().toISOString();
	if (observationTracing())
		traceObservation("compaction-input", {
			mode: prefix ? "live-prefix" : "portable",
			systemPrompt: prefix ? null : systemPrompt,
			userText,
			maxTokens: maxTokens ?? null,
			estimatedInput,
			contextWindow,
		});
	let usage: unknown;
	let reported: Record<string, unknown> = {};
	let outcome: CompactionCallObservation["outcome"] = "error";
	let failure: CallFailureRecord | undefined;
	const tracking = trackCallFetch();
	options.fetch = tracking.fetch;
	// A terminal error this request classified itself; the catch below leaves its overflow mark alone.
	let terminalErrorClassified = false;
	try {
		input.signal?.throwIfAborted();
		tracking.start(input.summarize ? undefined : input.model.api);
		if (input.summarize) {
			const response = await input.summarize({
				systemPrompt,
				userText,
				...(maxTokens !== undefined ? { maxTokens } : {}),
			});
			usage = response.usage;
			scope.settle({ stopReason: "stop", usage });
			reported = retainReportedUsage(reported, usage);
			input.signal?.throwIfAborted();
			outcome = "success";
			return { text: response.text.trim(), usage };
		}
		// The stream is bounded by its summary budget: a route that ignores the output cap, or reasons without end, is
		// stopped at twice what the summary may write instead of streaming unbounded. A summary under it is untouched.
		const outputBound = 2 * (maxTokens ?? input.reserveTokens ?? DEFAULT_RESERVE_TOKENS);
		const bound = new AbortController();
		const streamSignal = input.signal ? AbortSignal.any([input.signal, bound.signal]) : bound.signal;
		options.signal = streamSignal;
		// Summarization requests thinking off unless its slot names a level, as its resolver does. Bare stream
		// infers an active level from model.reasoning and would undo that choice.
		// The live prefix instead keeps the turn's own thinking: a change there
		// drops Anthropic's cached messages.
		if (prefix) {
			if (prefix.requestStructure) {
				const requestStructure = prefix.requestStructure;
				scope.noteRequestStructure(() => requestStructure(userText));
			}
		} else {
			scope.noteRequestStructure(() =>
				digestEngineRequestStructure(input.model, context as unknown as Parameters<typeof digestEngineRequestStructure>[1]),
			);
		}
		const events = prefix
			? prefix.stream(userText, {
					...(maxTokens !== undefined ? { maxTokens } : {}),
					signal: streamSignal,
					fetch: tracking.fetch,
				})
			: streamSimple(
					input.model,
					context as unknown as Parameters<typeof streamSimple>[1],
					options as unknown as Parameters<typeof streamSimple>[2],
				);
		let writtenChars = 0;
		for await (const event of stallWatched(
			cutAfterAbort(events, input.signal),
			input.summaryStall,
			bound,
			input.signal,
		)) {
			if (event.type === "text_delta" || event.type === "thinking_delta") {
				writtenChars += event.delta.length;
				input.onSummaryOutput?.({
					tokens: ceilChars(writtenChars),
					...(maxTokens !== undefined ? { limit: maxTokens } : {}),
				});
				if (ceilChars(writtenChars) > outputBound) {
					bound.abort();
					throw tagCompactionFailure(
						new Error(
							`compaction summary passed its output bound of ${outputBound} tokens; incomplete checkpoint was not saved`,
						),
						"output_cap",
					);
				}
			}
			// Some transports throw after yielding a partial response. Retain the
			// last reported usage even without a terminal error message.
			if ("partial" in event) {
				usage = event.partial.usage ?? usage;
				reported = retainReportedUsage(reported, usage);
			}
			if (event.type === "done") {
				scope.settle(event.message);
				usage = event.message.usage ?? usage;
				reported = retainReportedUsage(reported, usage);
				input.signal?.throwIfAborted();
				if (event.reason === "length" || event.message.stopReason === "length") {
					terminalErrorClassified = true;
					throw tagCompactionFailure(
						new Error("compaction summary reached the model output limit; incomplete checkpoint was not saved"),
						"output_cap",
					);
				}
				// The live prefix keeps the turn's tools declared; a model that calls one wrote no checkpoint.
				if (prefix && event.message.content.some((block) => block.type === "toolCall")) {
					terminalErrorClassified = true;
					throw tagCompactionFailure(
						new Error("compaction summarizer called a tool instead of writing the checkpoint"),
						"checkpoint_format",
						"tool_call",
					);
				}
				outcome = "success";
				return { text: textFromAssistant(event.message).trim(), usage };
			}
			if (event.type === "error") {
				scope.settle({ ...event.error, failure: tracking.failure(event.error, event.error.stopReason === "aborted") });
				usage = event.error.usage ?? usage;
				reported = retainReportedUsage(reported, usage);
				outcome = event.error.stopReason === "aborted" ? "aborted" : "error";
				const rawMessage = event.error.errorMessage ?? "unknown error";
				const message = `compaction stream failed: ${rawMessage}`;
				if ((event.error as { copilotHostDeltaPreSendRefused?: boolean }).copilotHostDeltaPreSendRefused === true) {
					terminalErrorClassified = true;
					throw new LivePrefixPreSendRefusalError(message);
				}
				const streamError = new Error(message);
				terminalErrorClassified = true;
				if (event.error.stopReason === "aborted") throw tagCompactionFailure(streamError, "aborted");
				// Judged on the provider's own message, before the prefix above, so anchored exclusions hold.
				if (isProviderOverflowMessage(rawMessage)) markProviderOverflowFailure(streamError);
				throw tagCompactionFailure(streamError, "provider");
			}
		}
		throw new Error("compaction stream ended without a terminal response");
	} catch (error) {
		const aborted = input.signal?.aborted === true || outcome === "aborted";
		// A transport that throws instead of yielding an error event may still report an overflow.
		if (
			!terminalErrorClassified &&
			!aborted &&
			!(error instanceof LivePrefixPreSendRefusalError) &&
			!(error instanceof SummaryStallError)
		) {
			const rawMessage = error instanceof Error ? error.message : String(error);
			if (isProviderOverflowMessage(rawMessage)) markProviderOverflowFailure(error);
		}
		// Whatever the request did not mark itself failed on the provider's side: the stream, its end, or the summarizer.
		tagCompactionFailure(error, aborted ? "aborted" : "provider");
		failure = tracking.failure(error, aborted, Object.keys(reported).length > 0);
		// The watchdog's stop is PanCode's own, named by where the stream went silent (CLI-P9).
		if (error instanceof SummaryStallError)
			failure = {
				...failure,
				stage: "harness",
				errorClass: error.awaitingFirstToken ? "stall_first_token" : "stall_mid_stream",
			};
		scope.settle({ stopReason: input.signal?.aborted || outcome === "aborted" ? "aborted" : "error", failure });
		rememberOAuthCallFailure(error, failure);
		throw error;
	} finally {
		// A summary stopped at the cap reports the reasoning that filled it; the next cap learns from it.
		noteSummaryUsage(input.model, outcome === "success" ? usage : reported);
		input.onCall?.({
			...scope.identity(),
			...(failure === undefined ? {} : { failure }),
			outcome: outcome === "error" && input.signal?.aborted ? "aborted" : outcome,
			usage: outcome === "success" ? usage : reported,
			timestamp,
		});
	}
}

interface TextBlock {
	type: "text";
	text: string;
}

function textFromAssistant(message: unknown): string {
	if (!message || typeof message !== "object" || !("content" in message)) return "";
	const content = (message as { content: unknown }).content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter(
			(c): c is TextBlock =>
				!!c &&
				typeof c === "object" &&
				(c as { type?: unknown }).type === "text" &&
				typeof (c as { text?: unknown }).text === "string",
		)
		.map((c) => c.text)
		.join("\n");
}
