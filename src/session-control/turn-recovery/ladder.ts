// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import type { toContextOverflowError } from "../../domains/providers/errors.js";
import type { RecoveryFailure } from "../../domains/session/retry.js";
import {
	classifyRecoveryFailure,
	failureRetryAfterMs,
	formatStatedWait,
	PROVIDER_WAIT_LIMIT,
	RATE_LIMIT_WAIT_BUDGET_MS,
	type RetryWaitCause,
	recoveryAttemptHasOutput,
	recoveryRetryDelayMs,
	retryWaitCause,
	statedRetryWaitMs,
} from "../../domains/session/retry.js";
import { isStreamStallMessage } from "../../engine/stream-idle.js";
import type { AgentMessage } from "../../engine/types.js";
import { zeroUsage } from "../../engine/types.js";
import { continueFailedRound } from "../../engine/unrecorded-tool-call.js";
import type { TerminalAssistantFailure } from "../chat-loop/messages.js";
import {
	detectOverflowFromState,
	detectTerminalFailureFromState,
	pruneFailedAssistantFromContext,
} from "../chat-loop/messages.js";
import type { RetryForecast, RetryStatusPayload, TurnRecoveryDeps } from "../turn-recovery.js";
import { reclassifyStallAbort } from "../turn-recovery.js";
import type { AgentRuntime } from "../turn-state.js";

/** The retry chain's counters, shared by the ladder and the recovery that forecasts and resets it. */
export interface RecoveryScope {
	/** Every request this chain has sent again, which the rail and the receipt count. */
	chainAttempt: number;
	/** Those PanCode chose to send on its own backoff, which `maxRetries` limits. A wait the provider stated spends none. */
	chainOwnRetries: number;
	/** Consecutive stream-stall retries sent unchanged on this chain, bounded separately from `maxRetries`. */
	chainStreamStalls: number;
	/** Those the provider's rate limit made PanCode sit out. No limit counts them, so nothing may show them against one. */
	chainProviderWaits: number;
	chainWaitedMs: number;
	refreshingAuth: boolean;
	inLadderWait: boolean;
}

const STREAM_STALL_STOP_NOTICE_KEY = "retry.stream_stall_stop";

/** The recovery's own steps the ladder calls. */
interface LadderSteps {
	ensureFailureVisibleAndPersisted: (failure: TerminalAssistantFailure) => void;
	recordRetryStatus: (status: RetryStatusPayload, durable?: boolean) => void;
	waitForRetryCountdown: (status: RetryStatusPayload) => Promise<"done" | "cancelled">;
	waitsOutRateLimitMessage: (errorMessage: string | null | undefined, runtimeId: string | undefined) => boolean;
	retryableFailure: (failure: RecoveryFailure, message?: unknown) => boolean;
	mayAttempt: (
		attempt: number,
		errorMessage: string | null | undefined,
		runtimeId: string | undefined,
		message?: unknown,
	) => boolean;
	pastWaitBudget: (statedMs: number) => boolean;
	isProviderWait: (message: unknown, errorMessage: string | null | undefined, runtimeId: string | undefined) => boolean;
	retryLimit: (attempt: number, waits: number, errorMessage?: string | null) => number;
	runCompactAndRetry: (
		agentRuntime: AgentRuntime,
		text: string,
		overflow: NonNullable<ReturnType<typeof toContextOverflowError>>,
	) => Promise<void>;
}

export const waitFacts = (waits: number, onWait: boolean): Pick<RetryForecast, "providerWaits" | "onProviderWait"> => ({
	...(waits > 0 ? { providerWaits: waits } : {}),
	...(onWait ? { onProviderWait: true } : {}),
});

/** The transient retry ladder: re-sends a failed request, refreshes a rejected OAuth credential, follows a route move. */
export function createRetryLadder(deps: TurnRecoveryDeps, scope: RecoveryScope, steps: LadderSteps) {
	const { state } = deps;
	const {
		ensureFailureVisibleAndPersisted,
		recordRetryStatus,
		waitForRetryCountdown,
		waitsOutRateLimitMessage,
		retryableFailure,
		mayAttempt,
		pastWaitBudget,
		isProviderWait,
		retryLimit,
		runCompactAndRetry,
	} = steps;
	const runLadder = async (
		agentRuntime: AgentRuntime,
		text: string,
		initialFailure: TerminalAssistantFailure,
		attemptMessages?: ReadonlyArray<AgentMessage>,
		classification?: RecoveryFailure,
	): Promise<boolean> => {
		const signal = deps.turnSignal?.();
		const identity = deps.turnIdentity?.();
		const cancelled = (): boolean => signal?.aborted === true || identity !== deps.turnIdentity?.();
		if (cancelled()) return true;
		// Retry only a client connection failure before output on this exact
		// route. Keep HTTP gateway/backend failures terminal and never substitute
		// a model. The SDK itself still performs no hidden gateway retries.
		const classify = (failure: TerminalAssistantFailure, messages: ReadonlyArray<AgentMessage>): RecoveryFailure =>
			classifyRecoveryFailure({
				message: failure.errorMessage,
				runtimeId: agentRuntime.runtimeId,
				...(agentRuntime.lastProviderStatus !== undefined ? { status: agentRuntime.lastProviderStatus } : {}),
				cancelled: cancelled() || state.activeInterruptReason !== null || failure.stopReason === "aborted",
				hasAttemptOutput: recoveryAttemptHasOutput(messages),
			});
		let classified =
			classification ??
			classify(initialFailure, attemptMessages ?? (initialFailure.message ? [initialFailure.message] : []));
		const retryAuth = async (failure: TerminalAssistantFailure): Promise<boolean> => {
			const rejected = agentRuntime.lastAuthResolution;
			if (!deps.auth || rejected?.source !== "stored-oauth" || rejected.apiKey === undefined) return false;
			ensureFailureVisibleAndPersisted(failure);
			if (deps.blockRetryForCap?.() === true) return true;
			scope.refreshingAuth = true;
			const { connection, runtime } = agentRuntime.runtimeResolution;
			const persistFailure = (errorMessage: string): void => {
				const model = agentRuntime.agent.state.model;
				const message = {
					role: "assistant",
					content: [],
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: {
						callInvoked: false,
						...zeroUsage(),
					},
					stopReason: "error",
					errorMessage,
					timestamp: Date.now(),
				} as AgentMessage;
				agentRuntime.agent.state.errorMessage = errorMessage;
				agentRuntime.agent.state.messages.push(message);
				ensureFailureVisibleAndPersisted({ stopReason: "error", errorMessage, message });
				recordRetryStatus({ phase: "exhausted", attempt: 1, maxAttempts: 1, errorMessage }, false);
			};
			recordRetryStatus({
				phase: "retrying",
				attempt: 1,
				maxAttempts: 1,
				errorMessage: `Refreshing OAuth authentication for connection '${connection.id}' and retrying once.`,
			});
			pruneFailedAssistantFromContext(agentRuntime.agent);
			let refusal: string | null = null;
			try {
				const refreshed = await deps.auth.resolveForConnection(connection, runtime, {
					rejectedApiKey: rejected.apiKey,
					...(signal ? { signal } : {}),
				});
				if (cancelled()) return true;
				if (refreshed.refused) refusal = refreshed.detail ?? `credential refused for connection '${connection.id}'`;
				if (refusal !== null || !refreshed.available || refreshed.apiKey === undefined) {
					throw new Error(refreshed.detail ?? "OAuth credential could not be refreshed.");
				}
			} catch {
				if (cancelled()) return true;
				// Reuse the CLI login syntax, and keep refresh-provider diagnostics out of the remedy (#427).
				// A refusal is not fixed by logging in, so it keeps its own reason.
				const errorMessage =
					refusal ??
					`OAuth credential for connection '${connection.id}' could not be refreshed. Run pancode auth login ${rejected.providerId} again.`;
				persistFailure(errorMessage);
				return true;
			}
			if (cancelled() || deps.blockRetryForCap?.() === true) {
				scope.refreshingAuth = false;
				return true;
			}
			agentRuntime.agent.state.errorMessage = undefined;
			try {
				// Continue the failed round with its existing user and tool messages (#427).
				await continueFailedRound(agentRuntime.agent);
			} catch (error) {
				if (!cancelled()) persistFailure(error instanceof Error ? error.message : String(error));
				return true;
			} finally {
				scope.refreshingAuth = false;
			}
			if (cancelled()) return true;
			const settled = detectTerminalFailureFromState(agentRuntime.agent);
			if (settled) ensureFailureVisibleAndPersisted(settled);
			recordRetryStatus(
				{
					phase: settled ? "exhausted" : "recovered",
					attempt: 1,
					maxAttempts: 1,
					...(settled ? { errorMessage: settled.errorMessage } : {}),
				},
				false,
			);
			return true;
		};
		const moving = (): boolean => state.routeMove != null;
		// Auth recovery has its own one-shot budget even when transient retries are disabled (#427).
		if (!moving() && classified.kind === "auth") return retryAuth(initialFailure);
		const retryable = retryableFailure;
		const recordRetriesExhausted = (errorMessage: string | null | undefined, message?: unknown): void => {
			if (isStreamStallMessage(errorMessage)) {
				const attempts = scope.chainStreamStalls + 1;
				const thinking = agentRuntime.agent.state.thinkingLevel;
				const thinkingLabel = thinking && thinking !== "off" ? ` (thinking: ${thinking})` : "";
				state.continuation.recordStop({
					cause: "stream_stall",
					reason: errorMessage ?? "stream stalled repeatedly",
				});
				deps.emitNotice(
					`[PanCode] Stopped after ${attempts} consecutive stream-stall ${attempts === 1 ? "timeout" : "timeouts"} on ${agentRuntime.connectionId}/${agentRuntime.wireModelId}${thinkingLabel} (${errorMessage}). Switch models (/model) or lower thinking (/thinking) before retrying.`,
					"info",
					STREAM_STALL_STOP_NOTICE_KEY,
				);
				return;
			}
			const retryAfterMs = failureRetryAfterMs(message, errorMessage);
			state.continuation.recordStop({
				cause: "retries_exhausted",
				reason: errorMessage ?? "provider retries ran out",
				...(retryAfterMs === null ? {} : { retryAfterMs }),
			});
		};
		if (!moving() && agentRuntime.runtimeId === "litellm" && !retryable(classified, initialFailure.message)) {
			ensureFailureVisibleAndPersisted(initialFailure);
			return true;
		}
		const settings = deps.retrySettings();
		// A stated wait spends no retry, so it is sat out even when `maxRetries` is 0.
		const noOwnRetries =
			settings.maxRetries <= 0 &&
			statedRetryWaitMs(initialFailure.message, initialFailure.errorMessage, agentRuntime.runtimeId) === null;
		if (!moving() && (!settings.enabled || noOwnRetries)) {
			if (isStreamStallMessage(initialFailure.errorMessage)) {
				recordRetriesExhausted(initialFailure.errorMessage, initialFailure.message);
			}
			return false;
		}
		if (!moving() && !retryable(classified, initialFailure.message)) return false;

		let failure = initialFailure;
		scope.chainWaitedMs = 0;
		scope.chainAttempt = 0;
		scope.chainOwnRetries = 0;
		scope.chainStreamStalls = 0;
		scope.chainProviderWaits = 0;
		while (
			moving() ||
			mayAttempt(scope.chainOwnRetries + 1, failure.errorMessage, agentRuntime.runtimeId, failure.message)
		) {
			ensureFailureVisibleAndPersisted(failure);

			let attempt = 0;
			let maxAttempts = 0;
			let onWait = false;
			let cause: RetryWaitCause | null = null;
			const movedAborted = moving();
			if (!moving()) {
				const statedMs = statedRetryWaitMs(failure.message, failure.errorMessage, agentRuntime.runtimeId);
				const pastWaitLimit = statedMs !== null && scope.chainProviderWaits >= PROVIDER_WAIT_LIMIT;
				if (statedMs !== null && (pastWaitBudget(statedMs) || pastWaitLimit)) {
					pruneFailedAssistantFromContext(agentRuntime.agent);
					recordRetryStatus({
						phase: "exhausted",
						attempt: scope.chainAttempt,
						maxAttempts: retryLimit(scope.chainAttempt, scope.chainProviderWaits, failure.errorMessage),
						...waitFacts(scope.chainProviderWaits, false),
						errorMessage: failure.errorMessage,
						retryAfterMs: statedMs,
						waitBudgetMs: RATE_LIMIT_WAIT_BUDGET_MS,
						waitedMs: scope.chainWaitedMs,
					});
					state.continuation.recordStop({
						cause: "wait_past_budget",
						reason: pastWaitLimit
							? `the provider asked to wait ${scope.chainProviderWaits + 1} times, past the ${PROVIDER_WAIT_LIMIT} waits PanCode sits out on one request`
							: `the provider asked to wait ${formatStatedWait(statedMs)}, past the ${formatStatedWait(RATE_LIMIT_WAIT_BUDGET_MS)} PanCode waits on one request`,
						retryAfterMs: statedMs,
					});
					return true;
				}
				if (deps.blockRetryForCap?.() === true) return true;
				pruneFailedAssistantFromContext(agentRuntime.agent);
				scope.chainAttempt += 1;
				attempt = scope.chainAttempt;
				// Every attempt in the chain grows the backoff, so short stated waits back off too.
				const backoffMs = recoveryRetryDelayMs(scope.chainAttempt, settings, classified);
				// Going back when told to is not the retry a count limits.
				if (statedMs === null) scope.chainOwnRetries += 1;
				scope.chainStreamStalls = isStreamStallMessage(failure.errorMessage) ? scope.chainStreamStalls + 1 : 0;
				onWait = isProviderWait(failure.message, failure.errorMessage, agentRuntime.runtimeId);
				if (onWait) scope.chainProviderWaits += 1;
				const retryAfterMs = failureRetryAfterMs(failure.message, failure.errorMessage);
				// `chat.retry.maxDelayMs` limits PanCode's own backoff. It has no say over a wait the provider stated.
				const delayMs =
					statedMs !== null
						? Math.max(backoffMs, statedMs)
						: waitsOutRateLimitMessage(failure.errorMessage, agentRuntime.runtimeId)
							? Math.min(backoffMs, RATE_LIMIT_WAIT_BUDGET_MS - scope.chainWaitedMs)
							: backoffMs;
				scope.chainWaitedMs += delayMs;
				maxAttempts = retryLimit(attempt, scope.chainProviderWaits, failure.errorMessage);
				cause = retryWaitCause(classified);
				const scheduled: RetryStatusPayload = {
					phase: "scheduled",
					attempt,
					maxAttempts,
					delayMs,
					...waitFacts(scope.chainProviderWaits, onWait),
					errorMessage: failure.errorMessage,
					...(retryAfterMs === null ? {} : { retryAfterMs }),
					...(cause === null ? {} : { cause }),
				};
				recordRetryStatus(scheduled);
				scope.inLadderWait = true;
				const countdown = await waitForRetryCountdown(scheduled).finally(() => {
					scope.inLadderWait = false;
				});
				if (identity !== deps.turnIdentity?.()) return true;
				// A pick ends the countdown the way Esc does, but only Esc aborts the turn.
				if ((countdown === "cancelled" && !moving()) || cancelled()) {
					recordRetryStatus({
						phase: "cancelled",
						attempt,
						maxAttempts,
						...waitFacts(scope.chainProviderWaits, onWait),
						errorMessage: failure.errorMessage,
					});
					pruneFailedAssistantFromContext(agentRuntime.agent);
					return true;
				}
			} else {
				pruneFailedAssistantFromContext(agentRuntime.agent);
			}

			const movingNow = moving();
			if (movingNow) {
				if (cancelled()) return true;
				// What the old route said about waiting, and what it used of the retries, is not the new route's to inherit.
				scope.chainAttempt = 0;
				scope.chainOwnRetries = 0;
				scope.chainStreamStalls = 0;
				scope.chainProviderWaits = 0;
				scope.chainWaitedMs = 0;
				attempt = 1;
				maxAttempts = Math.max(1, settings.maxRetries);
				const moved = await deps.applyRouteMove?.(agentRuntime);
				state.routeMove = null;
				if (identity !== deps.turnIdentity?.()) return true;
				if (cancelled()) return true;
				if (moved) {
					recordRetryStatus({
						phase: "moved",
						attempt: 1,
						maxAttempts: 1,
						movedFrom: moved.from,
						movedTo: moved.to,
						movedAborted,
					});
				}
			} else {
				if (deps.blockRetryForCap?.() === true) {
					recordRetryStatus({
						phase: "cancelled",
						attempt,
						maxAttempts,
						...waitFacts(scope.chainProviderWaits, onWait),
						errorMessage: failure.errorMessage,
					});
					return true;
				}
				recordRetryStatus(
					{
						phase: "retrying",
						attempt,
						maxAttempts,
						...waitFacts(scope.chainProviderWaits, onWait),
						errorMessage: failure.errorMessage,
						...(cause === null ? {} : { cause }),
					},
					false,
				);
			}

			if (cancelled()) return true;
			// A continue that throws before its run starts still classifies against an attempt of its own.
			state.runEvidence.beginAttempt();
			// The retried request answering is the recovery; the rest of the turn runs on inside this continue, and a
			// later failure in it starts a ladder of its own rather than inheriting this one's spent rungs (C-26). An agent
			// without an event stream is read once the continue ends, below.
			let recovered = false;
			const unsubscribe = movingNow
				? undefined
				: agentRuntime.agent.subscribe?.((event) => {
						if (recovered || event.type !== "message_end" || event.message.role !== "assistant") return;
						if (event.message.stopReason === "error" || event.message.stopReason === "aborted") return;
						// A late answer after Esc, /new or /resume belongs to a turn nobody owns now.
						if (cancelled()) return;
						recovered = true;
						recordRetryStatus({ phase: "recovered", attempt, maxAttempts, ...waitFacts(scope.chainProviderWaits, false) });
						attempt = 0;
						maxAttempts = 0;
						scope.chainAttempt = 0;
						scope.chainOwnRetries = 0;
						scope.chainStreamStalls = 0;
						scope.chainProviderWaits = 0;
						scope.chainWaitedMs = 0;
					});
			try {
				state.routeMoveSeat = true;
				await continueFailedRound(agentRuntime.agent);
			} catch (err) {
				if (cancelled()) return true;
				const message = err instanceof Error ? err.message : String(err);
				classified = classifyRecoveryFailure({
					message,
					runtimeId: agentRuntime.runtimeId,
					hasAttemptOutput: recoveryAttemptHasOutput(state.runEvidence.attempt()),
					cause: err,
					...(typeof err === "object" && err !== null && "status" in err ? { status: err.status } : {}),
				});
				if (classified.kind === "auth") {
					if (await retryAuth({ stopReason: "error", errorMessage: message })) return true;
				}
				if (!retryable(classified) || !mayAttempt(scope.chainOwnRetries + 1, message, agentRuntime.runtimeId)) {
					if (recovered) {
						// A fresh failure after this ladder recovered entered no ladder: it shows as a failure, not as an exhaustion.
						ensureFailureVisibleAndPersisted({
							stopReason: "error",
							errorMessage: message,
							message: {
								role: "assistant",
								content: [{ type: "text", text: "" }],
								stopReason: "error",
								errorMessage: message,
								timestamp: Date.now(),
							} as AgentMessage,
						});
						pruneFailedAssistantFromContext(agentRuntime.agent);
						return true;
					}
					recordRetryStatus({
						phase: "exhausted",
						attempt,
						maxAttempts,
						...waitFacts(scope.chainProviderWaits, false),
						errorMessage: message,
					});
					if (retryable(classified)) recordRetriesExhausted(message);
					// The exhausted status already exposes this failure and retains its full
					// diagnostic. A second raw notice bypasses bounded error presentation.
					pruneFailedAssistantFromContext(agentRuntime.agent);
					return true;
				}
				failure = { stopReason: "error", errorMessage: message };
				continue;
			} finally {
				state.routeMoveSeat = false;
				unsubscribe?.();
			}

			if (cancelled()) return true;
			const overflow = detectOverflowFromState(agentRuntime.agent);
			if (overflow) {
				await runCompactAndRetry(agentRuntime, text, overflow);
				return true;
			}

			const settled = detectTerminalFailureFromState(agentRuntime.agent);
			if (!settled) {
				// A moved request answering is no recovery of anything: the row that moved it already said what happened.
				if (!movingNow && !recovered) {
					recordRetryStatus({
						phase: "recovered",
						attempt,
						maxAttempts,
						...waitFacts(scope.chainProviderWaits, false),
					});
				}
				return true;
			}
			// This attempt can stall exactly like the first one did, so the same
			// reclassification runs here; otherwise the ladder would read the
			// watchdog's abort as an operator cancel and stop one rung in.
			const nextFailure = reclassifyStallAbort(state, settled);
			ensureFailureVisibleAndPersisted(nextFailure);
			classified = classify(nextFailure, state.runEvidence.attempt());
			if (moving()) {
				failure = nextFailure;
				continue;
			}
			if (classified.kind === "auth" && (await retryAuth(nextFailure))) return true;
			if (!retryable(classified, nextFailure.message)) {
				pruneFailedAssistantFromContext(agentRuntime.agent);
				return true;
			}
			// After a recovery the counters are fresh, so a failure that may not retry never entered a ladder to exhaust.
			if (
				recovered &&
				!mayAttempt(scope.chainOwnRetries + 1, nextFailure.errorMessage, agentRuntime.runtimeId, nextFailure.message)
			) {
				pruneFailedAssistantFromContext(agentRuntime.agent);
				return true;
			}
			failure = nextFailure;
		}

		recordRetryStatus({
			phase: "exhausted",
			attempt: scope.chainAttempt,
			maxAttempts: retryLimit(scope.chainAttempt, scope.chainProviderWaits, failure.errorMessage),
			...waitFacts(scope.chainProviderWaits, false),
			errorMessage: failure.errorMessage,
		});
		recordRetriesExhausted(failure.errorMessage, failure.message);
		pruneFailedAssistantFromContext(agentRuntime.agent);
		return true;
	};
	return runLadder;
}
