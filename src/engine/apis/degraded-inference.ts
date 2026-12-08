// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Degraded-inference watchdog for local runtimes.
 *
 * A local server whose weights or KV cache spilled to CPU does not fail: it
 * answers, at roughly a hundredth of the speed, and the operator sees only a
 * spinner. The observed case was 2m18s of streaming for 25 tokens with no
 * indication that anything was wrong. This watchdog turns that silence into a
 * notice: once a prediction has run past a grace period, a sustained token rate
 * below the floor is reported once per turn, along with what is resident on the
 * connection so the cause is visible in the same line.
 *
 * Token accounting uses provider-reported completion and reasoning counts
 * whenever the stream supplies them, never double-counting reported totals and
 * delta estimates. When only streamed delta characters are available, counts
 * are explicitly labeled as estimated. No hidden stream logs are written, and
 * cancellation stops the timer and suppresses any pending notice.
 *
 * The watchdog observes; it never cancels a turn. A slow model is still a
 * working model, and the operator decides whether to abort.
 */

import {
	type AssistantMessage,
	type AssistantMessageEvent,
	type AssistantMessageEventStream,
	createAssistantMessageEventStream,
} from "@earendil-works/pi-ai";
import { rawDurationMs } from "../../core/timers.js";
import { ceilChars } from "../../domains/session/context-accounting.js";
import { declareRuntimeNoticeProducer } from "./residency.js";
import type { ResidentModelInfo } from "./resident-models.js";

/** Time a prediction gets before its rate is judged. */
const DEGRADED_GRACE_MS = 30_000;
/** Sustained output tokens per second below which inference is reported as degraded. */
const DEGRADED_FLOOR_TOKENS_PER_SECOND = 2;

const emitDegradedNotice = declareRuntimeNoticeProducer("degraded-inference", ["degraded"]);

export type WatchdogTokenSource = "reported" | "estimated";

interface DegradedInferenceReport {
	elapsedMs: number;
	tokens: number;
	tokensPerSecond: number;
	tokenSource: WatchdogTokenSource;
	reasoningTokens: number;
	reasoningSource: WatchdogTokenSource | "none";
}

interface DegradedInferenceTiming {
	graceMs?: number;
	floorTokensPerSecond?: number;
	/** Sampling interval; the watchdog checks the rate this often. */
	pollMs?: number;
	/**
	 * Monotonic clock for the turn's span, defaulting to `performance.now`. A
	 * stepped wall clock would fake a collapse on a forward step and hide one on
	 * a backward step.
	 */
	monotonicNow?: () => number;
	setTimer?: (fn: () => void, ms: number) => { cancel: () => void };
}

interface DegradedInferenceOptions extends DegradedInferenceTiming {
	/** Called at most once, when the observed rate stays under the floor past the grace period. */
	onDegraded: (report: DegradedInferenceReport) => void;
}

interface DegradedInferenceWatchdog {
	/** Record streamed text/tool/reasoning delta characters for fallback estimation and staleness tracking. */
	recordDelta: (chars: number, isReasoning: boolean) => void;
	/** Record cumulative provider-reported completion/reasoning counts (replaces estimates without double-counting). */
	setReportedUsage: (usage: { completionTokens?: number; reasoningTokens?: number }) => void;
	stop: () => void;
}

function defaultTimer(fn: () => void, ms: number): { cancel: () => void } {
	const handle = setInterval(fn, ms);
	handle.unref?.();
	return { cancel: () => clearInterval(handle) };
}

function finiteNonNegative(value: number | undefined): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function finiteNonNegativeOrUndefined(value: number | undefined): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined;
}

/**
 * In OpenAI-compatible SSE streaming, `onProviderStreamEvent` observes a chunk's
 * usage right before that same chunk's small delta pushes onto the stream. A
 * single small trailing delta belongs to that reported chunk; multiple deltas or
 * a large burst without a usage increase means the reported count has gone stale.
 */
const SINGLE_CHUNK_PAIRED_DELTA_MAX_CHARS = 64;

function staleCharsAfterReport(deltas: number, totalCharsAfter: number, pairedDeltaChars: number): number {
	if (deltas >= 2) return Math.max(0, totalCharsAfter - pairedDeltaChars);
	if (deltas === 1 && totalCharsAfter > SINGLE_CHUNK_PAIRED_DELTA_MAX_CHARS) return totalCharsAfter;
	return 0;
}

/**
 * Start watching a prediction's token rate. Call {@link
 * DegradedInferenceWatchdog.setReportedUsage} whenever provider usage arrives
 * and {@link DegradedInferenceWatchdog.recordDelta} as deltas arrive; call
 * `stop()` when the turn ends, in a `finally`, so a failed turn never leaves a
 * timer behind.
 */
function startDegradedInferenceWatchdog(options: DegradedInferenceOptions): DegradedInferenceWatchdog {
	const monotonicNow = options.monotonicNow ?? (() => performance.now());
	const graceMs = options.graceMs ?? DEGRADED_GRACE_MS;
	const floor = options.floorTokensPerSecond ?? DEGRADED_FLOOR_TOKENS_PER_SECOND;
	const pollMs = options.pollMs ?? 5_000;
	const startedAt = monotonicNow();
	let totalChars = 0;
	let reasoningChars = 0;
	let nonReasoningChars = 0;
	let reportedCompletionTokens = 0;
	let reportedReasoningTokens = 0;
	let hasReportedCompletion = false;
	let hasReportedReasoning = false;
	let completionDeltasSinceIncrease = 0;
	let charsAfterCompletionIncrease = 0;
	let completionPairedDeltaChars = 0;
	let reasoningDeltasSinceIncrease = 0;
	let reasoningCharsAfterIncrease = 0;
	let reasoningPairedDeltaChars = 0;
	let reported = false;
	let stopped = false;

	const currentReasoning = (): {
		tokens: number;
		source: WatchdogTokenSource | "none";
		fromReported: boolean;
	} => {
		if (reportedReasoningTokens > 0) {
			const stale = staleCharsAfterReport(
				reasoningDeltasSinceIncrease,
				reasoningCharsAfterIncrease,
				reasoningPairedDeltaChars,
			);
			if (stale > 0) {
				return {
					tokens: reportedReasoningTokens + ceilChars(stale),
					source: "estimated",
					fromReported: true,
				};
			}
			return { tokens: reportedReasoningTokens, source: "reported", fromReported: true };
		}
		if (reasoningChars > 0) {
			return { tokens: ceilChars(reasoningChars), source: "estimated", fromReported: false };
		}
		return { tokens: 0, source: "none", fromReported: false };
	};

	const currentTotals = (): {
		tokens: number;
		tokenSource: WatchdogTokenSource;
		reasoningTokens: number;
		reasoningSource: WatchdogTokenSource | "none";
	} => {
		const reasoning = currentReasoning();
		if (reportedCompletionTokens > 0) {
			const staleCompletion = staleCharsAfterReport(
				completionDeltasSinceIncrease,
				charsAfterCompletionIncrease,
				completionPairedDeltaChars,
			);
			const baseTotal =
				staleCompletion > 0 ? reportedCompletionTokens + ceilChars(staleCompletion) : reportedCompletionTokens;
			if (reasoning.fromReported) {
				const tokens = Math.max(baseTotal, reasoning.tokens);
				return {
					tokens,
					tokenSource: staleCompletion > 0 || reasoning.source === "estimated" ? "estimated" : "reported",
					reasoningTokens: reasoning.tokens,
					reasoningSource: reasoning.source,
				};
			}
			const clampedReasoning = Math.min(reasoning.tokens, baseTotal);
			return {
				tokens: baseTotal,
				tokenSource: staleCompletion > 0 ? "estimated" : "reported",
				reasoningTokens: clampedReasoning,
				reasoningSource: clampedReasoning > 0 ? reasoning.source : "none",
			};
		}
		if (reportedReasoningTokens > 0) {
			const nonReasoningTokens = ceilChars(nonReasoningChars);
			const tokens = reasoning.tokens + nonReasoningTokens;
			return {
				tokens,
				tokenSource: reasoning.source === "reported" && nonReasoningTokens === 0 ? "reported" : "estimated",
				reasoningTokens: reasoning.tokens,
				reasoningSource: reasoning.source,
			};
		}
		if (totalChars > 0) {
			const estimatedTotal = ceilChars(totalChars);
			const clampedReasoning = Math.min(ceilChars(reasoningChars), estimatedTotal);
			return {
				tokens: estimatedTotal,
				tokenSource: "estimated",
				reasoningTokens: clampedReasoning,
				reasoningSource: clampedReasoning > 0 ? "estimated" : "none",
			};
		}
		return {
			tokens: 0,
			tokenSource: hasReportedCompletion || hasReportedReasoning ? "reported" : "estimated",
			reasoningTokens: 0,
			reasoningSource: "none",
		};
	};

	const check = (): void => {
		if (reported || stopped) return;
		const elapsedMs = rawDurationMs(startedAt, monotonicNow());
		if (elapsedMs < graceMs) return;
		const snapshot = currentTotals();
		const tokensPerSecond = snapshot.tokens / (elapsedMs / 1000);
		if (tokensPerSecond >= floor) return;
		reported = true;
		timer.cancel();
		try {
			options.onDegraded({
				elapsedMs,
				tokens: snapshot.tokens,
				tokensPerSecond,
				tokenSource: snapshot.tokenSource,
				reasoningTokens: snapshot.reasoningTokens,
				reasoningSource: snapshot.reasoningSource,
			});
		} catch {
			// A notice sink failure must never escape into the turn it describes.
		}
	};

	const timer = (options.setTimer ?? defaultTimer)(check, pollMs);

	return {
		recordDelta: (chars, isReasoning) => {
			const n = finiteNonNegative(chars);
			if (n === 0) return;
			totalChars += n;
			if (isReasoning) {
				reasoningChars += n;
				if (reportedReasoningTokens > 0) {
					reasoningDeltasSinceIncrease += 1;
					reasoningCharsAfterIncrease += n;
					if (reasoningDeltasSinceIncrease === 1 && n <= SINGLE_CHUNK_PAIRED_DELTA_MAX_CHARS) {
						reasoningPairedDeltaChars = n;
					}
				}
			} else {
				nonReasoningChars += n;
			}
			if (reportedCompletionTokens > 0) {
				completionDeltasSinceIncrease += 1;
				charsAfterCompletionIncrease += n;
				if (completionDeltasSinceIncrease === 1 && n <= SINGLE_CHUNK_PAIRED_DELTA_MAX_CHARS) {
					completionPairedDeltaChars = n;
				}
			}
		},
		setReportedUsage: (usage) => {
			const completion = finiteNonNegativeOrUndefined(usage.completionTokens);
			if (completion !== undefined) {
				hasReportedCompletion = true;
				if (completion > reportedCompletionTokens) {
					reportedCompletionTokens = completion;
					completionDeltasSinceIncrease = 0;
					charsAfterCompletionIncrease = 0;
					completionPairedDeltaChars = 0;
				}
			}
			const reasoning = finiteNonNegativeOrUndefined(usage.reasoningTokens);
			if (reasoning !== undefined) {
				hasReportedReasoning = true;
				if (reasoning > reportedReasoningTokens) {
					reportedReasoningTokens = reasoning;
					reasoningDeltasSinceIncrease = 0;
					reasoningCharsAfterIncrease = 0;
					reasoningPairedDeltaChars = 0;
				}
			}
		},
		stop: () => {
			if (stopped) return;
			stopped = true;
			timer.cancel();
		},
	};
}

export interface WatchDegradedInferenceOptions {
	connectionId: string;
	runtimeId: string;
	model: string;
	signal?: AbortSignal;
	/** Lists what is resident on the connection when the notice fires. */
	listResident?: () => Promise<ResidentModelInfo[]>;
	timing?: DegradedInferenceTiming;
}

export type DegradedInferenceStream = AssistantMessageEventStream & {
	/** Feed cumulative provider-reported completion/reasoning token counts without double-counting delta estimates. */
	reportReportedUsage: (usage: { completionTokens?: number; reasoningTokens?: number }) => void;
};

function describeResident(entry: ResidentModelInfo): string {
	const { sizeBytes, sizeVramBytes } = entry;
	if (sizeBytes === undefined || sizeVramBytes === undefined || sizeBytes <= 0 || sizeVramBytes >= sizeBytes) {
		return entry.modelId;
	}
	return `${entry.modelId} (${Math.round((sizeVramBytes / sizeBytes) * 100)}% on GPU)`;
}

// A server crawling on CPU can answer its listing slowly too; the notice must
// not wait on it indefinitely.
const RESIDENT_LISTING_TIMEOUT_MS = 3_000;

async function residentSummary(options: WatchDegradedInferenceOptions): Promise<string | undefined> {
	const listResident = options.listResident;
	if (!listResident) return undefined;
	let timeout: ReturnType<typeof setTimeout> | undefined;
	try {
		const resident = await Promise.race([
			listResident(),
			new Promise<never>((_, reject) => {
				timeout = setTimeout(() => reject(new Error("resident listing timed out")), RESIDENT_LISTING_TIMEOUT_MS);
				timeout.unref?.();
			}),
		]);
		return resident.length > 0 ? resident.map(describeResident).join(", ") : "none reported";
	} catch {
		return undefined;
	} finally {
		if (timeout !== undefined) clearTimeout(timeout);
	}
}

const runningWatchdogs = new Set<DegradedInferenceWatchdog>();

/**
 * The event stream a local runtime pushes into, watched for its token rate as
 * events go through. The producer keeps its own loop and its own `try/catch`,
 * so a failure mid-stream reaches the consumer exactly as it did unwatched;
 * there is no second loop between them that could swallow a throw.
 *
 * The clock starts at the `start` event, which both local paths push once the
 * server has answered the request, so a model load is never judged as slow
 * generation. Text, reasoning, and tool-call fragments all count, with actual
 * provider-reported reasoning/completion counts preferred over character-based
 * estimates and estimates labeled explicitly. The watch ends at `done`,
 * `error`, `end()`, or abort, and an abort suppresses any pending notice.
 */
export function createDegradedInferenceStream(options: WatchDegradedInferenceOptions): DegradedInferenceStream {
	const stream = createAssistantMessageEventStream() as DegradedInferenceStream;
	const push = stream.push.bind(stream);
	const end = stream.end.bind(stream);
	let watchdog: DegradedInferenceWatchdog | null = null;
	let stopped = false;
	let preUsageNonReasoningChars = 0;
	let preUsageReasoningChars = 0;
	let postUsageNonReasoningChars = 0;
	let postUsageReasoningChars = 0;
	let pendingReportedUsage: { completionTokens?: number; reasoningTokens?: number } | null = null;
	const aborted = (): boolean => options.signal?.aborted === true;
	const stop = (): void => {
		stopped = true;
		options.signal?.removeEventListener("abort", stop);
		if (watchdog === null) return;
		watchdog.stop();
		runningWatchdogs.delete(watchdog);
	};
	options.signal?.addEventListener("abort", stop, { once: true });
	const onDegraded = (report: DegradedInferenceReport): void => {
		void residentSummary(options).then((residents) => {
			if (stopped || aborted()) return;
			const seconds = Math.round(report.elapsedMs / 1000);
			const rate = report.tokensPerSecond.toFixed(2);
			const residentLine =
				residents === undefined
					? "The resident models on the connection could not be listed."
					: `Resident there: ${residents}.`;
			const countText =
				report.tokenSource === "reported" ? `${report.tokens} reported tokens` : `~${report.tokens} estimated tokens`;
			const rateText = report.tokenSource === "reported" ? `${rate} tok/s` : `~${rate} est. tok/s`;
			const reasoningNote =
				report.reasoningTokens > 0 && report.reasoningSource === "reported"
					? `, including ${report.reasoningTokens} reported reasoning tokens`
					: report.reasoningTokens > 0 && report.reasoningSource === "estimated"
						? `, including ~${report.reasoningTokens} estimated reasoning tokens`
						: "";
			emitDegradedNotice({
				kind: "degraded",
				level: "warning",
				connectionId: options.connectionId,
				runtimeId: options.runtimeId,
				model: options.model,
				message: `'${options.model}' on '${options.connectionId}' has generated ${countText}${reasoningNote} in ${seconds}s (${rateText}); inference is running far below GPU speed, which is what a spill to CPU looks like. ${residentLine} Unload a co-resident model or lower the context window.`,
				detail: {
					tokens: report.tokens,
					tokenSource: report.tokenSource,
					reasoningTokens: report.reasoningTokens,
					reasoningSource: report.reasoningSource,
					elapsedMs: report.elapsedMs,
					tokensPerSecond: Number(rate),
					...(residents !== undefined ? { residents } : {}),
				},
			});
		});
	};
	stream.reportReportedUsage = (usage) => {
		if (stopped || aborted()) return;
		const completion = finiteNonNegativeOrUndefined(usage.completionTokens);
		const reasoning = finiteNonNegativeOrUndefined(usage.reasoningTokens);
		if (completion === undefined && reasoning === undefined) return;
		const sanitized = {
			...(completion !== undefined ? { completionTokens: completion } : {}),
			...(reasoning !== undefined ? { reasoningTokens: reasoning } : {}),
		};
		if (watchdog !== null) {
			watchdog.setReportedUsage(sanitized);
		} else {
			preUsageNonReasoningChars += postUsageNonReasoningChars;
			preUsageReasoningChars += postUsageReasoningChars;
			postUsageNonReasoningChars = 0;
			postUsageReasoningChars = 0;
			pendingReportedUsage = {
				...(pendingReportedUsage ?? {}),
				...(completion !== undefined
					? { completionTokens: Math.max(pendingReportedUsage?.completionTokens ?? 0, completion) }
					: {}),
				...(reasoning !== undefined
					? { reasoningTokens: Math.max(pendingReportedUsage?.reasoningTokens ?? 0, reasoning) }
					: {}),
			};
		}
	};
	stream.push = (event: AssistantMessageEvent): void => {
		if (event.type === "start" && watchdog === null && !stopped && !aborted()) {
			watchdog = startDegradedInferenceWatchdog({ ...options.timing, onDegraded });
			runningWatchdogs.add(watchdog);
			if (preUsageNonReasoningChars > 0) watchdog.recordDelta(preUsageNonReasoningChars, false);
			if (preUsageReasoningChars > 0) watchdog.recordDelta(preUsageReasoningChars, true);
			preUsageNonReasoningChars = 0;
			preUsageReasoningChars = 0;
			if (pendingReportedUsage !== null) {
				watchdog.setReportedUsage(pendingReportedUsage);
				pendingReportedUsage = null;
			}
			if (postUsageNonReasoningChars > 0) watchdog.recordDelta(postUsageNonReasoningChars, false);
			if (postUsageReasoningChars > 0) watchdog.recordDelta(postUsageReasoningChars, true);
			postUsageNonReasoningChars = 0;
			postUsageReasoningChars = 0;
		}
		if (event.type === "text_delta" || event.type === "toolcall_delta") {
			if (watchdog !== null) {
				watchdog.recordDelta(event.delta.length, false);
			} else if (pendingReportedUsage !== null) {
				postUsageNonReasoningChars += event.delta.length;
			} else {
				preUsageNonReasoningChars += event.delta.length;
			}
		} else if (event.type === "thinking_delta") {
			if (watchdog !== null) {
				watchdog.recordDelta(event.delta.length, true);
			} else if (pendingReportedUsage !== null) {
				postUsageReasoningChars += event.delta.length;
			} else {
				preUsageReasoningChars += event.delta.length;
			}
		}
		if (event.type === "done" || event.type === "error") stop();
		push(event);
	};
	stream.end = (result?: AssistantMessage): void => {
		stop();
		end(result);
	};
	return stream;
}
