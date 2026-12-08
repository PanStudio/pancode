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
	/** Record estimated tokens from streamed text/tool/reasoning deltas when no provider count is reported. */
	setEstimatedCounts: (totalTokens: number, reasoningTokens: number) => void;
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

/**
 * Start watching a prediction's token rate. Call {@link
 * DegradedInferenceWatchdog.setReportedUsage} whenever provider usage arrives
 * and {@link DegradedInferenceWatchdog.setEstimatedCounts} as deltas arrive;
 * call `stop()` when the turn ends, in a `finally`, so a failed turn never
 * leaves a timer behind.
 */
function startDegradedInferenceWatchdog(options: DegradedInferenceOptions): DegradedInferenceWatchdog {
	const monotonicNow = options.monotonicNow ?? (() => performance.now());
	const graceMs = options.graceMs ?? DEGRADED_GRACE_MS;
	const floor = options.floorTokensPerSecond ?? DEGRADED_FLOOR_TOKENS_PER_SECOND;
	const pollMs = options.pollMs ?? 5_000;
	const startedAt = monotonicNow();
	let estimatedTotalTokens = 0;
	let estimatedReasoningTokens = 0;
	let reportedCompletionTokens = 0;
	let reportedReasoningTokens = 0;
	let hasReportedCompletion = false;
	let hasReportedReasoning = false;
	let reported = false;
	let stopped = false;

	const currentTotals = (): {
		tokens: number;
		tokenSource: WatchdogTokenSource;
		reasoningTokens: number;
		reasoningSource: WatchdogTokenSource | "none";
	} => {
		const useReported = hasReportedCompletion || hasReportedReasoning;
		const tokens = useReported ? Math.max(reportedCompletionTokens, reportedReasoningTokens) : estimatedTotalTokens;
		const reasoningTokens = hasReportedReasoning ? reportedReasoningTokens : estimatedReasoningTokens;
		const reasoningSource: WatchdogTokenSource | "none" = hasReportedReasoning
			? "reported"
			: estimatedReasoningTokens > 0
				? "estimated"
				: "none";
		return {
			tokens,
			tokenSource: useReported ? "reported" : "estimated",
			reasoningTokens,
			reasoningSource,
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
		setEstimatedCounts: (totalTokens, reasoningTokens) => {
			estimatedTotalTokens = Math.max(estimatedTotalTokens, finiteNonNegative(totalTokens));
			estimatedReasoningTokens = Math.max(estimatedReasoningTokens, finiteNonNegative(reasoningTokens));
		},
		setReportedUsage: (usage) => {
			if (usage.completionTokens !== undefined && Number.isFinite(usage.completionTokens) && usage.completionTokens >= 0) {
				hasReportedCompletion = true;
				reportedCompletionTokens = Math.max(reportedCompletionTokens, Math.floor(usage.completionTokens));
			}
			if (usage.reasoningTokens !== undefined && Number.isFinite(usage.reasoningTokens) && usage.reasoningTokens >= 0) {
				hasReportedReasoning = true;
				reportedReasoningTokens = Math.max(reportedReasoningTokens, Math.floor(usage.reasoningTokens));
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
	let generatedCharsTotal = 0;
	let reasoningCharsTotal = 0;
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
				report.reasoningSource === "reported"
					? `, including ${report.reasoningTokens} reported reasoning tokens`
					: report.reasoningSource === "estimated"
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
		if (watchdog !== null) {
			watchdog.setReportedUsage(usage);
		} else {
			pendingReportedUsage = {
				...(pendingReportedUsage ?? {}),
				...(usage.completionTokens !== undefined
					? { completionTokens: Math.max(pendingReportedUsage?.completionTokens ?? 0, usage.completionTokens) }
					: {}),
				...(usage.reasoningTokens !== undefined
					? { reasoningTokens: Math.max(pendingReportedUsage?.reasoningTokens ?? 0, usage.reasoningTokens) }
					: {}),
			};
		}
	};
	stream.push = (event: AssistantMessageEvent): void => {
		if (event.type === "start" && watchdog === null && !stopped && !aborted()) {
			watchdog = startDegradedInferenceWatchdog({ ...options.timing, onDegraded });
			runningWatchdogs.add(watchdog);
			if (pendingReportedUsage !== null) {
				watchdog.setReportedUsage(pendingReportedUsage);
				pendingReportedUsage = null;
			}
		}
		if (event.type === "text_delta" || event.type === "toolcall_delta") {
			generatedCharsTotal += event.delta.length;
			watchdog?.setEstimatedCounts(ceilChars(generatedCharsTotal), ceilChars(reasoningCharsTotal));
		} else if (event.type === "thinking_delta") {
			generatedCharsTotal += event.delta.length;
			reasoningCharsTotal += event.delta.length;
			watchdog?.setEstimatedCounts(ceilChars(generatedCharsTotal), ceilChars(reasoningCharsTotal));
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
