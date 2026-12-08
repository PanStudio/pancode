// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type {
	Api,
	AssistantMessage,
	AssistantMessageEventStream,
	Context,
	Model,
	StreamOptions,
} from "@earendil-works/pi-ai";
import { calculateCost, createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { classifyReasoningOutcome } from "../core/reasoning-outcome.js";
import type { CallUsage } from "../core/token-split.js";
import { normalizeCallUsage, tokenUsageCounts } from "../core/token-split.js";
import { type PinnedInputTokens, remainingContextMaxTokens } from "./apis/output-budget.js";
import { RESPONSE_DEADLINE } from "./response-deadline.js";
import { zeroUsage } from "./types.js";

type WorkerResponseLimitCode = "worker_turn_timeout" | "worker_output_cap_exhausted";

/** A native worker must settle locally even when its provider ignores cancellation. */
export function boundWorkerResponse<T extends StreamOptions>(
	model: Model<Api>,
	context: Context,
	options: T | undefined,
	limits: {
		locked: boolean;
		responseSeconds: number;
		round: number;
		onLimit: (code: WorkerResponseLimitCode, detail: string) => void;
	},
	invoke: (options: T) => AssistantMessageEventStream | Promise<AssistantMessageEventStream>,
	monotonicNow: () => number = () => performance.now(),
): AssistantMessageEventStream {
	const output = createAssistantMessageEventStream();
	const controller = new AbortController();
	const signal = options?.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
	const seconds = limits.responseSeconds;
	const maxTokens = remainingContextMaxTokens(model, context, options);
	const outputLimitDetail = (message?: AssistantMessage): string => {
		// The same pinned input count admission sized, so a fitted request's label names the window it ran into.
		const pinned = (options as PinnedInputTokens | undefined)?.pancodeInputTokens;
		const contextLimit = remainingContextMaxTokens(model, context, {
			maxTokens: Number.POSITIVE_INFINITY,
			...(pinned === undefined ? {} : { pancodeInputTokens: pinned }),
		});
		const source =
			maxTokens === model.maxTokens
				? "model output limit"
				: maxTokens === contextLimit
					? "remaining context"
					: "requested output budget";
		const forClassification = (() => {
			if (!message) return undefined;
			const base =
				!normalizeCallUsage({ ...message.usage }).observed && reportedUsage
					? { ...message, usage: reportedUsage }
					: message;
			// Retain streamed provider reasoning evidence for classification even when
			// final observed usage omits reasoning, without mutating message.usage or
			// inventing billed tokens.
			const baseReasoning = tokenUsageCounts(base.usage as unknown as Record<string, unknown>).reasoning ?? 0;
			if (baseReasoning > 0 || observedStreamReasoningTokens <= 0) return base;
			return { ...base, usage: { ...base.usage, reasoning: observedStreamReasoningTokens } };
		})();
		const thinkingOnly = classifyReasoningOutcome(forClassification).kind === "reasoning_exhaustion";
		const cause = thinkingOnly ? "; reasoning exhausted output cap before answering" : "";
		return `worker_output_cap_exhausted: round ${limits.round} exhausted the ${maxTokens} token output limit (${source}${cause})`;
	};
	let settled = false;
	let partial: AssistantMessage | undefined;
	let reportedUsage: CallUsage | undefined;
	let observedStreamReasoningTokens = 0;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const cleanup = (): void => {
		clearTimeout(timer);
		signal.removeEventListener("abort", cancel);
	};
	// A failed call keeps the usage its provider streamed, or says it is unknown;
	// the stream's initial zeros read as a free call (#423).
	const settleUsage = (message: AssistantMessage): void => {
		if (normalizeCallUsage({ ...message.usage }).observed) return;
		if (reportedUsage) {
			message.usage = { ...reportedUsage, cost: message.usage.cost };
			calculateCost(model, message.usage);
		} else {
			message.usage = { ...message.usage, observed: false } as AssistantMessage["usage"];
		}
	};
	const stop = (detail: string, code?: WorkerResponseLimitCode, reason: "aborted" | "error" = "aborted"): void => {
		if (settled) return;
		settled = true;
		cleanup();
		const message = {
			...(partial
				? structuredClone(partial)
				: {
						role: "assistant" as const,
						content: [],
						api: model.api,
						provider: model.provider,
						model: model.id,
						timestamp: Date.now(),
						usage: zeroUsage(),
					}),
			stopReason: reason,
			...(code ? { pancodeAbortReason: code } : {}),
			errorMessage: detail,
		};
		settleUsage(message);
		if (code) limits.onLimit(code, detail);
		// An aborted terminal message bypasses Pi tool execution and transient retries.
		output.push({ type: "error", reason, error: message });
		output.end(message);
		controller.abort(detail);
	};
	const cancel = (): void => stop("Worker response aborted.");
	signal.addEventListener("abort", cancel, { once: true });
	let deadline = Number.POSITIVE_INFINITY;
	const expire = (): void => {
		const remaining = deadline - monotonicNow();
		if (remaining > 0) {
			timer = setTimeout(expire, Math.min(remaining, 2_147_483_647));
			return;
		}
		stop(
			`worker_turn_timeout: round ${limits.round} exceeded the ${seconds} second response limit`,
			"worker_turn_timeout",
		);
	};
	const startDeadline = (): void => {
		if (settled) return;
		clearTimeout(timer);
		deadline = monotonicNow() + seconds * 1000;
		timer = setTimeout(expire, Math.min(seconds * 1000, 2_147_483_647));
	};
	const deferDeadline = (): (() => void) => {
		clearTimeout(timer);
		deadline = Number.POSITIVE_INFINITY;
		return startDeadline;
	};
	startDeadline();
	void (async () => {
		try {
			if (signal.aborted) {
				cancel();
				return;
			}
			const onProviderStreamEvent: NonNullable<StreamOptions["onProviderStreamEvent"]> = async (data, eventModel) => {
				if (
					data !== null &&
					typeof data === "object" &&
					"usage" in data &&
					data.usage !== null &&
					typeof data.usage === "object"
				) {
					const rawUsage = data.usage as Record<string, unknown>;
					const counts = tokenUsageCounts(rawUsage);
					if (counts.reasoning !== undefined && counts.reasoning > observedStreamReasoningTokens) {
						observedStreamReasoningTokens = counts.reasoning;
					}
					const usage = normalizeCallUsage(rawUsage);
					if (usage.observed) reportedUsage = usage;
				}
				await options?.onProviderStreamEvent?.(data, eventModel);
			};
			const boundedOptions = { ...options, maxTokens, signal, onProviderStreamEvent } as T;
			const source = await invoke({ ...boundedOptions, [RESPONSE_DEADLINE]: deferDeadline });
			for await (const event of source) {
				if (settled) return;
				if ("partial" in event) partial = event.partial;
				if (event.type === "done" || event.type === "error") partial = event.type === "done" ? event.message : event.error;
				if (monotonicNow() >= deadline) {
					expire();
					return;
				}
				if (event.type === "done" || event.type === "error") {
					partial = event.type === "done" ? event.message : event.error;
					if (limits.locked && partial.stopReason === "length") {
						stop(outputLimitDetail(partial), "worker_output_cap_exhausted");
						return;
					}
					if (event.type === "error") settleUsage(event.error);
					settled = true;
					cleanup();
					output.push(event);
					output.end(partial);
					return;
				}
				output.push(event);
			}
			const message = await source.result();
			if (settled) return;
			partial = message;
			if (monotonicNow() >= deadline) {
				expire();
				return;
			}
			if (limits.locked && message.stopReason === "length") {
				stop(outputLimitDetail(message), "worker_output_cap_exhausted");
				return;
			}
			settled = true;
			cleanup();
			output.end(message);
		} catch (error) {
			stop(error instanceof Error ? error.message : String(error), undefined, signal.aborted ? "aborted" : "error");
		}
	})();
	return output;
}
