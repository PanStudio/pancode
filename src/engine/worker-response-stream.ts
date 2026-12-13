// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { Api, AssistantMessage, Context, Model, StreamOptions } from "@earendil-works/pi-ai";
import { calculateCost } from "@earendil-works/pi-ai";
import { classifyReasoningOutcome } from "../core/reasoning-outcome.js";
import type { CallUsage } from "../core/token-split.js";
import { normalizeCallUsage, tokenUsageCounts } from "../core/token-split.js";
import type { PinnedInputTokens } from "./apis/output-budget.js";
import { remainingContextMaxTokens } from "./apis/output-budget.js";
import { RESPONSE_DEADLINE } from "./response-deadline.js";
import type { RelayControl, RelayStage } from "./stream-relay.js";
import { zeroUsage } from "./types.js";

type WorkerResponseLimitCode = "worker_turn_timeout" | "worker_output_cap_exhausted";

/** A native worker must settle locally even when its provider ignores cancellation. */
export function workerResponseStage(
	model: Model<Api>,
	context: Context,
	limits: {
		locked: boolean;
		responseSeconds: number;
		round: number;
		onLimit: (code: WorkerResponseLimitCode, detail: string) => void;
	},
	monotonicNow: () => number = () => performance.now(),
): RelayStage {
	const seconds = limits.responseSeconds;
	let maxTokens = model.maxTokens;
	let pinnedInputTokens: number | undefined;
	let control: RelayControl | undefined;
	let cancelListener: (() => void) | undefined;
	let partial: AssistantMessage | undefined;
	let reportedUsage: CallUsage | undefined;
	let observedStreamReasoningTokens = 0;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let deadline = Number.POSITIVE_INFINITY;

	const outputLimitDetail = (message?: AssistantMessage): string => {
		// The same pinned input count admission sized, so a fitted request's label names the window it ran into.
		const contextLimit = remainingContextMaxTokens(model, context, {
			maxTokens: Number.POSITIVE_INFINITY,
			...(pinnedInputTokens === undefined ? {} : { pancodeInputTokens: pinnedInputTokens }),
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

	const buildStopMessage = (
		detail: string,
		code?: WorkerResponseLimitCode,
		reason: "aborted" | "error" = "aborted",
	): AssistantMessage => {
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
		return message;
	};

	const stop = (
		ctl: RelayControl,
		detail: string,
		code?: WorkerResponseLimitCode,
		reason: "aborted" | "error" = "aborted",
	): void => {
		if (ctl.settled) return;
		clearTimeout(timer);
		const message = buildStopMessage(detail, code, reason);
		if (code) limits.onLimit(code, detail);
		// An aborted terminal message bypasses Pi tool execution and transient retries.
		ctl.settle(message);
	};

	const expire = (): void => {
		if (!control || control.settled) return;
		const remaining = deadline - monotonicNow();
		if (remaining > 0) {
			timer = setTimeout(expire, Math.min(remaining, 2_147_483_647));
			return;
		}
		stop(
			control,
			`worker_turn_timeout: round ${limits.round} exceeded the ${seconds} second response limit`,
			"worker_turn_timeout",
		);
	};

	const startDeadline = (): void => {
		if (control?.settled) return;
		clearTimeout(timer);
		deadline = monotonicNow() + seconds * 1000;
		timer = setTimeout(expire, Math.min(seconds * 1000, 2_147_483_647));
	};

	const deferDeadline = (): (() => void) => {
		clearTimeout(timer);
		deadline = Number.POSITIVE_INFINITY;
		return startDeadline;
	};

	return {
		name: "worker-response",
		options(options, ctl) {
			control = ctl;
			maxTokens = remainingContextMaxTokens(model, context, options);
			pinnedInputTokens = (options as PinnedInputTokens | undefined)?.pancodeInputTokens;
			if (ctl.signal.aborted) {
				stop(ctl, "Worker response aborted.");
				return options;
			}
			// Listen on callerSignal so ctl.settle's own abort does not re-enter cancellation.
			if (ctl.callerSignal) {
				cancelListener = () => stop(ctl, "Worker response aborted.");
				ctl.callerSignal.addEventListener("abort", cancelListener, { once: true });
			}
			startDeadline();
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
			const bounded = {
				...options,
				maxTokens,
				signal: ctl.signal,
				onProviderStreamEvent,
				[RESPONSE_DEADLINE]: deferDeadline,
			};
			return bounded;
		},
		event(event, ctl) {
			if ("partial" in event) partial = event.partial;
			if (event.type === "done" || event.type === "error")
				partial = event.type === "done" ? event.message : event.error;
			if (monotonicNow() >= deadline) {
				expire();
				return null;
			}
			if (event.type === "done" || event.type === "error") {
				const terminalMessage = event.type === "done" ? event.message : event.error;
				if (limits.locked && terminalMessage.stopReason === "length") {
					stop(ctl, outputLimitDetail(terminalMessage), "worker_output_cap_exhausted");
					return null;
				}
				if (event.type === "error") settleUsage(event.error);
			}
			return event;
		},
		terminal(message, via, ctl) {
			if (via !== "result") return undefined;
			partial = message;
			if (monotonicNow() >= deadline) {
				expire();
				return undefined;
			}
			if (limits.locked && message.stopReason === "length") {
				stop(ctl, outputLimitDetail(message), "worker_output_cap_exhausted");
				return undefined;
			}
			return undefined;
		},
		thrown(base) {
			return buildStopMessage(base.errorMessage ?? "", undefined, control?.signal.aborted ? "aborted" : "error");
		},
		dispose() {
			clearTimeout(timer);
			timer = undefined;
			if (cancelListener) {
				control?.callerSignal?.removeEventListener("abort", cancelListener);
				cancelListener = undefined;
			}
		},
	};
}
