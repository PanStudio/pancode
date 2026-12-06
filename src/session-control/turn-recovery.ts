// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Turn recovery: the transient retry chain, overflow compact-and-retry, and
 * the retry countdown. The interrupt/cancel semantics these paths respect
 * (`state.activeInterruptReason`) are owned by the loop's cancel entry point;
 * this module owns everything that happens after a run settles with a
 * terminal failure.
 */

import type { RetryStatusPhase } from "../core/telemetry/session-vocabulary.js";
import { toContextOverflowError } from "../domains/providers/errors.js";
import type { ProvidersContract } from "../domains/providers/index.js";
import type { RecoveryFailure, RetryCountdownHandle, RetrySettings } from "../domains/session/retry.js";
import {
	classifyRecoveryFailure,
	createRetryCountdown,
	isRateLimitErrorMessage,
	isRetryableRecoveryFailure,
	PROVIDER_WAIT_LIMIT,
	RATE_LIMIT_WAIT_BUDGET_MS,
	type RetryWaitCause,
	recoveryAttemptHasOutput,
	statedRetryWaitMs,
} from "../domains/session/retry.js";
import { LOCAL_CONTEXT_OVERFLOW_PREFIX } from "../engine/apis/output-budget.js";
import { isStreamStallMessage } from "../engine/stream-idle.js";
import { type AgentMessage, type EngineModel, type ImageContent, type Usage, zeroUsage } from "../engine/types.js";
import type { TerminalAssistantFailure } from "./chat-loop/messages.js";
import {
	CONTEXT_OVERFLOW_STOP_NOTICE_KEY,
	detectOverflowFromState,
	isEmptyAbortedAssistantMessage,
	pruneFailedAssistantFromContext,
	terminalFailureFromAssistantMessage,
} from "./chat-loop/messages.js";
import { boundRefusedPrompt, isBoundedReplayCopy, userMessageText } from "./session-replay-messages.js";
import type { TurnContext } from "./turn-context.js";
import type { TurnPersistence } from "./turn-persistence.js";
import type { RecoveryScope } from "./turn-recovery/ladder.js";
import { createRetryLadder, waitFacts } from "./turn-recovery/ladder.js";
import type { AgentRuntime, StallAbortReadState, StallAbortState, TurnRecoveryState } from "./turn-state.js";

export type { RetryStatusPhase };

/** One route as a status row names it. */
export interface MovedRoute {
	connectionId: string;
	modelId: string;
}

export interface RetryStatusPayload {
	phase: RetryStatusPhase;
	attempt: number;
	maxAttempts: number;
	errorMessage?: string;
	delayMs?: number;
	seconds?: number;
	/** The wait the provider itself named, which `delayMs` sits out in full. */
	retryAfterMs?: number;
	/** The chain stopped without another attempt, because `retryAfterMs` would take it past this much waiting. */
	waitBudgetMs?: number;
	/** What the chain had already waited when it stopped on `waitBudgetMs`. */
	waitedMs?: number;
	/** What the refusal this wait answers said the connection is waiting on. */
	cause?: RetryWaitCause;
	/** On `moved`: the route the request left, which may still bill the call it aborted. */
	movedFrom?: MovedRoute;
	/** On `moved`: the route the request is going to now. */
	movedTo?: MovedRoute;
	/** On `moved`: whether a call was out on the old route, as opposed to a wait between attempts. */
	movedAborted?: boolean;
	/** Of `attempt`, how many sat out a provider's wait and so spent no retry. Absent when none did. */
	providerWaits?: number;
	/** This attempt is one of `providerWaits`, so `maxAttempts` says nothing about it. */
	onProviderWait?: boolean;
}

/** The attempt that follows a failure the recovery ladder has already decided to retry. */
export interface RetryForecast {
	attempt: number;
	maxAttempts: number;
	providerWaits?: number;
	onProviderWait?: boolean;
	/** A harness recovery runs next (a re-prompt after a stopped repetition), not this request again: nothing waits. */
	recovery?: true;
}

export interface RetryStatusEvent {
	type: "retry_status";
	status: RetryStatusPayload;
}

export interface TurnRecoveryDeps {
	auth?: ProvidersContract["auth"];
	turnSignal?: () => AbortSignal | undefined;
	turnIdentity?: () => unknown;
	state: TurnRecoveryState;
	persistence: TurnPersistence;
	context: TurnContext;
	retrySettings: () => RetrySettings;
	/** Put the agent on `state.routeMove` for its next call. Null when no move is pending or the turn stopped owning it. */
	applyRouteMove?: (agentRuntime: AgentRuntime) => Promise<{ from: MovedRoute; to: MovedRoute } | null>;
	/** Autonomy yolo waits out a rate limit, because nobody is there to send the turn again (#445). */
	isYolo?: () => boolean;
	/** Read-only check for retry forecasting: whether an autonomous cap will block another request. */
	isCapBlocked?: () => boolean;
	/** Land any pending autonomous-cap boundary stop before an automatic retry sends another request. */
	blockRetryForCap?: () => boolean;
	markPersistedUserEcho: (text: string, prompt: () => Promise<void>) => Promise<void>;
	emitRetryStatus: (status: RetryStatusPayload) => void;
	emitFailureMessage: (message: AgentMessage) => void;
	/** `key` marks a notice a headless reader keys on (overflow recovery's stop); the level stays the notice's own. */
	emitNotice: (text: string, level?: "info", key?: string) => void;
	/** The compaction command this surface takes, for a stop that cannot compact on its own. */
	compactCommand?: () => string;
}

interface TurnRecovery {
	runCompactAndRetry(
		agentRuntime: AgentRuntime,
		text: string,
		overflow: NonNullable<ReturnType<typeof toContextOverflowError>>,
		images?: ReadonlyArray<ImageContent>,
	): Promise<void>;
	runTransientRetryChain(
		agentRuntime: AgentRuntime,
		text: string,
		initialFailure: TerminalAssistantFailure,
		attemptMessages?: ReadonlyArray<AgentMessage>,
		classification?: RecoveryFailure,
	): Promise<boolean>;
	ensureFailureVisibleAndPersisted(failure: TerminalAssistantFailure): void;
	/**
	 * Whether the ladder will try again after this settled assistant message, decided before the message is published:
	 * an attempt that will be retried is not a settled turn, and surfaces must not read it as one.
	 */
	forecastRetry(agentRuntime: AgentRuntime, message: AgentMessage): RetryForecast | null;
	/** Close a forecast no ladder went on to settle, so nothing keeps waiting on a retry that never came. */
	settleOpenForecast(): void;
	cancelRetryCountdown(): void;
	/** Whether the ladder is sitting out a wait between attempts, when no request is live. */
	inRetryWait(): boolean;
	/** A rate limit litellm reads as terminal is still worth waiting for at yolo, however the failure arrived (#445). */
	waitsOutRateLimit(failure: RecoveryFailure): boolean;
	/** Sit out a failed turn's delay before its yolo continuation, in the countdown Esc already cancels (#445). */
	waitBeforeContinuation(
		delayMs: number,
		attempt: number,
		maxAttempts: number,
		reason: string,
	): Promise<"done" | "cancelled">;
}

/**
 * Rewrite an invoked stream stall as a transient error for provider recovery.
 * A pre-invocation timeout keeps its aborted stop reason and names the local
 * stage without consuming a transient retry (#424).
 *
 * `agent.abort()` always settles the run as `stopReason: "aborted"`, and both
 * gates below refuse that on purpose: an operator who pressed Esc must never
 * have the turn restarted under them. The stall watchdog in
 * `turn-runtime.ts` is the one caller that aborts with no operator behind it,
 * and `state.streamStallReason` is the flag that says so. An operator cancel
 * that landed in the same window wins: `activeInterruptReason` is set only by
 * `ChatLoop.cancel`, so the stall reason is dropped rather than retried.
 *
 * The runtime event seam calls `rewriteStallAbortMessage` before publishing or
 * persisting `message_end`, so the provider's one terminal message becomes the
 * corrected ledger row. This post-settlement pass covers engines that settle
 * without emitting that event and consumes the watchdog reason in either case.
 */
export function reclassifyStallAbort(
	state: StallAbortState,
	failure: TerminalAssistantFailure,
): TerminalAssistantFailure {
	const reason = state.streamStallReason;
	const stage = state.streamStallStage;
	state.streamStallReason = null;
	state.streamStallStage = null;
	if (reason === null || failure.stopReason !== "aborted" || state.activeInterruptReason !== null) return failure;
	if (failure.message) rewriteStallAbortMessage(state, failure.message, reason, stage);
	// Local preparation timeouts must not consume provider retries (#424).
	return {
		...failure,
		stopReason: stage !== null ? "aborted" : "error",
		errorMessage: reason,
	};
}

/** Rewrite the provider's terminal abort object before its event is emitted and persisted. */
export function rewriteStallAbortMessage(
	state: StallAbortReadState,
	message: AgentMessage,
	reason = state.streamStallReason,
	stage = state.streamStallStage,
): boolean {
	if (
		reason === null ||
		state.activeInterruptReason !== null ||
		message.role !== "assistant" ||
		(message as { stopReason?: unknown }).stopReason !== "aborted"
	) {
		return false;
	}
	const failure = message as { stopReason?: unknown; errorMessage?: unknown };
	failure.stopReason = stage !== null ? "aborted" : "error";
	failure.errorMessage = reason;
	return true;
}

/**
 * The terminal event the first-token watchdog pushes into a request it gives up on, before it aborts the run. The
 * request's stream settles on it at once, whether or not the provider honours the abort, so the retry starts at the
 * limit; the stream takes nothing after a terminal event, so whatever the original request sends later, a late
 * completion included, is dropped and one logical result reaches the turn (MD11).
 */
export function stalledRequestEnd(model: Pick<EngineModel, "api" | "provider" | "id">, reason: string) {
	const usage: Usage = zeroUsage();
	return {
		type: "error" as const,
		reason: "aborted" as const,
		error: {
			role: "assistant" as const,
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage,
			stopReason: "aborted" as const,
			errorMessage: reason,
			timestamp: Date.now(),
		},
	};
}

/**
 * Shared compact-and-retry worker used by both the post-resolve
 * (state-based) and catch (throw-based) overflow paths in `submit`.
 * Emits the "context overflow" notice when compaction is a no-op,
 * the "compact-on-overflow failed" notice when compaction itself
 * throws, and a "persisted" notice when the retry still surfaces an
 * overflow.
 */
async function compactAndRetry(
	deps: TurnRecoveryDeps,
	agentRuntime: AgentRuntime,
	text: string,
	overflow: NonNullable<ReturnType<typeof toContextOverflowError>>,
	images?: ReadonlyArray<ImageContent>,
): Promise<void> {
	const { state, context } = deps;
	const signal = deps.turnSignal?.();
	const identity = deps.turnIdentity?.();
	const cancelled = (): boolean => signal?.aborted === true || identity !== deps.turnIdentity?.();
	// Set only once the server has taken the request's size. Every other way out, cancel included, must not leave the
	// refused prompt to be resent whole on the next turn.
	let sizeAccepted = false;
	try {
		if (cancelled()) return;
		if (deps.blockRetryForCap?.() === true) return;
		const windowUnknown = agentRuntime.runtimeResolution.contextWindowDetails.effectiveContextWindow <= 0;
		const refusedLocally = overflow.message.startsWith(LOCAL_CONTEXT_OVERFLOW_PREFIX);
		deps.emitNotice(
			refusedLocally
				? "[PanCode] PanCode refused this request before sending it: it would leave too little of the context window for a reply; compacting and retrying once."
				: windowUnknown
					? "[PanCode] Server rejected this request for exceeding its context window. The serving limit is unknown; compacting and retrying once. Probe the connection or configure its deployment limit to enable proactive compaction."
					: "[PanCode] Server rejected this request for exceeding its context window; compacting and retrying once.",
		);
		let compacted = false;
		try {
			pruneFailedAssistantFromContext(agentRuntime.agent);
			agentRuntime.agent.state.errorMessage = undefined;
			compacted = await context.runAutoCompact(agentRuntime, true, undefined, "overflow");
		} catch (compactErr) {
			if (cancelled()) return;
			state.continuation.recordStop({
				cause: "compaction",
				reason: compactErr instanceof Error ? compactErr.message : String(compactErr),
			});
			deps.emitNotice(
				`[PanCode] compact-on-overflow failed: ${compactErr instanceof Error ? compactErr.message : String(compactErr)}`,
			);
		}
		if (cancelled() || deps.blockRetryForCap?.() === true) return;
		if (!compacted) {
			deps.emitNotice(
				`[PanCode] context overflow could not be compacted: ${overflow.message}. Use ${deps.compactCommand?.() ?? "/context compact"} or reduce the request.`,
				"info",
				CONTEXT_OVERFLOW_STOP_NOTICE_KEY,
			);
			return;
		}
		try {
			// The rebuild from the ledger already carries a committed request (and any tool batch it started), so the
			// retry continues it rather than sending the request a second time. A refused prompt is rebuilt as a
			// bounded copy, though; continuing that would send a truncated request, so the copy is dropped and the
			// full request goes out once.
			const messages = agentRuntime.agent.state.messages;
			const tail = messages.at(-1);
			const committed = context.activeTurnCommitted?.() === true;
			const boundedCopy = isBoundedReplayCopy(tail) && userMessageText(tail) !== text;
			const replayed = committed && (tail?.role === "toolResult" || (tail?.role === "user" && !boundedCopy));
			if (committed && boundedCopy) agentRuntime.agent.state.messages = messages.slice(0, -1);
			if (replayed) {
				if (!cancelled()) await agentRuntime.agent.continue();
			} else {
				await deps.markPersistedUserEcho(text, () =>
					cancelled() ? Promise.resolve() : agentRuntime.agent.prompt(text, images ? [...images] : undefined),
				);
			}
			if (cancelled()) return;
			const stillOverflowed = detectOverflowFromState(agentRuntime.agent);
			if (stillOverflowed) {
				deps.emitNotice(
					`[PanCode] context overflow persisted after compaction: ${stillOverflowed.message}`,
					"info",
					CONTEXT_OVERFLOW_STOP_NOTICE_KEY,
				);
			} else {
				sizeAccepted = true;
			}
		} catch (retryErr) {
			if (cancelled()) return;
			sizeAccepted = toContextOverflowError(retryErr) === null;
			deps.emitNotice(
				`[PanCode] context overflow persisted after compaction: ${retryErr instanceof Error ? retryErr.message : String(retryErr)}`,
				"info",
				// Only a retry the window refused again is the overflow's stop; any other failure keeps its own cause.
				sizeAccepted ? undefined : CONTEXT_OVERFLOW_STOP_NOTICE_KEY,
			);
		}
	} finally {
		// A reset swaps in another session's messages, and those are not this refusal's to bound.
		if (!sizeAccepted && identity === deps.turnIdentity?.()) boundRefusedPrompt(agentRuntime.agent);
	}
}

/** At most this many identical retries after consecutive stream-stall aborts before stopping for the operator. */
const STREAM_STALL_MAX_RETRIES = 1;

export function createTurnRecovery(deps: TurnRecoveryDeps): TurnRecovery {
	const { state, persistence } = deps;
	let retryCountdown: RetryCountdownHandle | null = null;
	let openForecast: RetryForecast | null = null;
	const scope: RecoveryScope = {
		chainAttempt: 0,
		chainOwnRetries: 0,
		chainStreamStalls: 0,
		chainProviderWaits: 0,
		chainWaitedMs: 0,
		refreshingAuth: false,
		inLadderWait: false,
	};

	const appendRetryStatusSafe = (status: RetryStatusPayload): void => {
		persistence.appendRetryStatus(status);
	};

	const recordRetryStatus = (status: RetryStatusPayload, durable = true): void => {
		if (
			status.phase === "cancelled" ||
			status.phase === "exhausted" ||
			status.phase === "recovered" ||
			status.phase === "moved"
		)
			openForecast = null;
		if (durable) appendRetryStatusSafe(status);
		deps.emitRetryStatus(status);
	};

	const ensureFailureVisibleAndPersisted = (failure: TerminalAssistantFailure): void => {
		const message = failure.message;
		if (!message || typeof message !== "object" || persistence.wasPersisted(message)) return;
		// After a loop-guard interrupt the closing turn already says why the run
		// stopped; the empty aborted failure message the abort leaves behind
		// would only add "[aborted] Request was aborted." noise on top of it.
		if (state.activeInterruptReason !== null && isEmptyAbortedAssistantMessage(message)) return;
		persistence.appendAssistantTurn(message);
		deps.emitFailureMessage(message);
	};

	const waitForRetryCountdown = async (status: RetryStatusPayload): Promise<"done" | "cancelled"> => {
		const signal = deps.turnSignal?.();
		if (signal?.aborted) return "cancelled";
		return new Promise((resolve) => {
			const onAbort = (): void => {
				currentHandle?.cancel();
			};
			const finish = (result: "done" | "cancelled"): void => {
				signal?.removeEventListener("abort", onAbort);
				resolve(result);
			};
			let settled = false;
			let currentHandle: RetryCountdownHandle | null = null;
			const handle = createRetryCountdown({
				attempt: status.attempt,
				maxAttempts: status.maxAttempts,
				delayMs: status.delayMs ?? 0,
				onTick: (tickState) => {
					deps.emitRetryStatus({
						...status,
						phase: "waiting",
						seconds: tickState.seconds,
					});
				},
				onDone: () => {
					settled = true;
					if (retryCountdown === currentHandle) retryCountdown = null;
					finish("done");
				},
				onCancel: () => {
					settled = true;
					if (retryCountdown === currentHandle) retryCountdown = null;
					finish("cancelled");
				},
			});
			currentHandle = handle;
			retryCountdown = settled ? null : handle;
			if (!settled) {
				signal?.addEventListener("abort", onAbort, { once: true });
				if (signal?.aborted) handle.cancel();
			}
		});
	};

	const waitsOutRateLimitMessage = (errorMessage: string | null | undefined, runtimeId: string | undefined): boolean =>
		deps.isYolo?.() === true && isRateLimitErrorMessage(errorMessage, runtimeId);
	const waitsOutRateLimit = (failure: RecoveryFailure): boolean =>
		failure.kind === "terminal-provider" && waitsOutRateLimitMessage(failure.message, failure.runtimeId);
	// A stated wait is worth sitting out in every mode, whatever the failure's own class would have said about retrying.
	const retryableFailure = (failure: RecoveryFailure, message?: unknown): boolean =>
		isRetryableRecoveryFailure(failure) ||
		waitsOutRateLimit(failure) ||
		(failure.kind === "terminal-provider" && statedRetryWaitMs(message, failure.message, failure.runtimeId) !== null);
	const streamStallLimit = (): number => Math.min(deps.retrySettings().maxRetries, STREAM_STALL_MAX_RETRIES);
	/** Whether the next attempt can happen at all: a stated wait spends the chain's time, anything else its attempts. */
	const mayAttempt = (
		attempt: number,
		errorMessage: string | null | undefined,
		runtimeId: string | undefined,
		message?: unknown,
	): boolean => {
		if (statedRetryWaitMs(message, errorMessage, runtimeId) !== null) return true;
		if (isStreamStallMessage(errorMessage)) {
			return scope.chainStreamStalls < streamStallLimit() && attempt <= deps.retrySettings().maxRetries;
		}
		return waitsOutRateLimitMessage(errorMessage, runtimeId)
			? scope.chainWaitedMs < RATE_LIMIT_WAIT_BUDGET_MS
			: attempt <= deps.retrySettings().maxRetries;
	};
	const pastWaitBudget = (statedMs: number): boolean => scope.chainWaitedMs + statedMs > RATE_LIMIT_WAIT_BUDGET_MS;
	/** Whether this failure's retry sits out a provider's wait instead of spending one of `maxRetries`. */
	const isProviderWait = (
		message: unknown,
		errorMessage: string | null | undefined,
		runtimeId: string | undefined,
	): boolean =>
		statedRetryWaitMs(message, errorMessage, runtimeId) !== null || waitsOutRateLimitMessage(errorMessage, runtimeId);
	/** The chain's retry limit as a status states it: never below what PanCode has spent of its own. */
	const retryLimit = (attempt: number, waits: number, errorMessage?: string | null): number =>
		Math.max(attempt - waits, isStreamStallMessage(errorMessage) ? streamStallLimit() : deps.retrySettings().maxRetries);
	const refreshesAuth = (agentRuntime: AgentRuntime): boolean => {
		const rejected = agentRuntime.lastAuthResolution;
		return deps.auth !== undefined && rejected?.source === "stored-oauth" && rejected.apiKey !== undefined;
	};

	const forecastRetry = (agentRuntime: AgentRuntime, message: AgentMessage): RetryForecast | null => {
		openForecast = null;
		const failure = terminalFailureFromAssistantMessage(message);
		if (!failure || scope.refreshingAuth) return null;
		// A moved request goes out again at once and owes nothing to the retry settings. An operator's cancel still wins.
		if (state.routeMove != null) {
			if (deps.turnSignal?.()?.aborted === true || state.activeInterruptReason !== null) return null;
			openForecast = { attempt: 1, maxAttempts: 1 };
			return openForecast;
		}
		if (deps.isCapBlocked?.() === true) return null;
		const attempted = state.runEvidence.attempt();
		const classified = classifyRecoveryFailure({
			message: failure.errorMessage,
			runtimeId: agentRuntime.runtimeId,
			...(agentRuntime.lastProviderStatus !== undefined ? { status: agentRuntime.lastProviderStatus } : {}),
			cancelled:
				deps.turnSignal?.()?.aborted === true || state.activeInterruptReason !== null || failure.stopReason === "aborted",
			hasAttemptOutput: recoveryAttemptHasOutput(attempted.includes(message) ? attempted : [...attempted, message]),
		});
		if (classified.kind === "auth") {
			openForecast = refreshesAuth(agentRuntime) ? { attempt: 1, maxAttempts: 1 } : null;
			return openForecast;
		}
		const settings = deps.retrySettings();
		const statedMs = statedRetryWaitMs(message, failure.errorMessage, agentRuntime.runtimeId);
		if (!settings.enabled || (settings.maxRetries <= 0 && statedMs === null) || !retryableFailure(classified, message))
			return null;
		if (statedMs !== null && (pastWaitBudget(statedMs) || scope.chainProviderWaits >= PROVIDER_WAIT_LIMIT)) return null;
		if (!mayAttempt(scope.chainOwnRetries + 1, failure.errorMessage, agentRuntime.runtimeId, message)) return null;
		const onWait = isProviderWait(message, failure.errorMessage, agentRuntime.runtimeId);
		const waits = scope.chainProviderWaits + (onWait ? 1 : 0);
		openForecast = {
			attempt: scope.chainAttempt + 1,
			maxAttempts: retryLimit(scope.chainAttempt + 1, waits, failure.errorMessage),
			...waitFacts(waits, onWait),
		};
		return openForecast;
	};

	const runCompactAndRetry: TurnRecovery["runCompactAndRetry"] = (agentRuntime, text, overflow, images) =>
		compactAndRetry(deps, agentRuntime, text, overflow, images);

	const runLadder = createRetryLadder(deps, scope, {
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
	});

	const runTransientRetryChain: TurnRecovery["runTransientRetryChain"] = async (...args) => {
		try {
			return await runLadder(...args);
		} finally {
			scope.chainAttempt = 0;
			scope.chainOwnRetries = 0;
			scope.chainStreamStalls = 0;
			scope.chainProviderWaits = 0;
			scope.chainWaitedMs = 0;
			scope.refreshingAuth = false;
		}
	};

	return {
		runCompactAndRetry,
		runTransientRetryChain,
		ensureFailureVisibleAndPersisted,
		forecastRetry,
		settleOpenForecast(): void {
			if (openForecast === null) return;
			recordRetryStatus({ phase: "cancelled", ...openForecast }, false);
		},
		cancelRetryCountdown(): void {
			retryCountdown?.cancel();
		},
		inRetryWait: () => scope.inLadderWait && retryCountdown !== null,
		waitsOutRateLimit,
		waitBeforeContinuation(delayMs, attempt, maxAttempts, reason) {
			const status: RetryStatusPayload = { phase: "scheduled", attempt, maxAttempts, delayMs, errorMessage: reason };
			recordRetryStatus(status);
			return waitForRetryCountdown(status).then((outcome) => {
				recordRetryStatus({ ...status, phase: outcome === "cancelled" ? "cancelled" : "retrying" }, false);
				return outcome;
			});
		},
	};
}
