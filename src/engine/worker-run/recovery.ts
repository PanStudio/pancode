// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * In-place recovery of a native worker's transient provider failure (GAP 2). A request that failed on a 502, a stalled
 * stream or a dropped connection goes out again on the chat's retry settings, so one transient failure no longer fails
 * the step. A wait the provider stated is sat out, within the same wait budget the chat ladder keeps. The failed answer is dropped and the round continues as the main chat's ladder continues it: confirmed
 * tool results stay, so a write is not repeated, and a call that never ran is asked for again. A retry is the same
 * run to the parent: the failed run's agent_end and the retry's agent_start stay off the NDJSON lane, so the step
 * shows one start and one end, and that end carries the whole run.
 */

import { setTimeout as delay } from "node:timers/promises";
import {
	classifyRecoveryFailure,
	failureRetryAfterMs,
	isRetryableRecoveryFailure,
	RATE_LIMIT_WAIT_BUDGET_MS,
	recoveryAttemptHasOutput,
	recoveryRetryDelayMs,
	statedRetryWaitMs,
} from "../../domains/session/retry.js";
import type { AgentEvent } from "../types.js";
import { continueFailedRound } from "../unrecorded-tool-call.js";
import type { WorkerRunScope } from "./scope.js";

/** Whether the worker was stopped, bounded or sealed: nothing it ends on then is retried. */
const stopped = (scope: WorkerRunScope): boolean =>
	scope.input.signal?.aborted === true ||
	scope.workerStopCause !== undefined ||
	scope.workerBoundAborted ||
	scope.phase.sealedBy !== null ||
	scope.permissionFailure;

/**
 * The transient failure the run just ended on and how long to wait before sending that request again in place, or null
 * when it is not sent again. The wait is the backoff, or the provider's stated wait when that is longer; a stated wait
 * past the chain's wait budget ends the run on its failure, as the chat ladder's does.
 */
function retryableWorkerFailure(scope: WorkerRunScope): { message: string; delayMs: number } | null {
	const retry = scope.workerSettings.chat.retry;
	if (!retry.enabled || scope.recoveryAttempts >= retry.maxRetries || stopped(scope)) return null;
	const messages = scope.agent.state.messages;
	const tail = messages.at(-1);
	if (tail?.role !== "assistant" || tail.stopReason !== "error" || !tail.errorMessage) return null;
	const failure = classifyRecoveryFailure({
		message: tail.errorMessage,
		runtimeId: scope.input.runtime.id,
		hasAttemptOutput: recoveryAttemptHasOutput(messages.slice(scope.recoveryAttemptFrom ?? messages.length - 1)),
		status: scope.callTracking?.httpStatus(),
	});
	if (!isRetryableRecoveryFailure(failure)) return null;
	const statedMs = scope.callTracking?.retryAfterMs() ?? statedRetryWaitMs(tail, failure);
	const backoffMs = recoveryRetryDelayMs(scope.recoveryAttempts + 1, retry, failure);
	const delayMs = Math.max(backoffMs, statedMs ?? 0);
	const timeLimits = scope.input.limits?.time;
	const exceedsDeadline =
		timeLimits === undefined
			? false
			: scope.input.remoteClock === true
				? performance.now() - scope.startedMono + delayMs >= timeLimits.wallMs
				: Date.now() + delayMs >= timeLimits.deadlineAt;
	if (scope.recoveryWaitedMs + delayMs > RATE_LIMIT_WAIT_BUDGET_MS || exceedsDeadline) return null;
	return { message: failure.message, delayMs };
}

type AgentEnd = Extract<AgentEvent, { type: "agent_end" }>;

/** The agent_end the parent reads: after a retry it carries the whole run, not the last continue's share. */
function workerRunEnd(scope: WorkerRunScope, event: AgentEnd): AgentEnd {
	return scope.recoveryAttempts > 0
		? { type: "agent_end", messages: scope.agent.state.messages.slice(scope.inheritedCount) }
		: event;
}

/** Forwards an event to the run's output, holding a retried run's boundary off it. */
export function emitWorkerEvent(scope: WorkerRunScope, event: AgentEvent): void {
	if (event.type === "agent_start" && scope.recoveryResuming) {
		scope.recoveryResuming = false;
		return;
	}
	if (event.type !== "agent_end") {
		if (event.type === "message_end" && event.message.role === "assistant" && event.message.stopReason === "error") {
			const retryAfterMs =
				scope.callTracking?.retryAfterMs() ?? failureRetryAfterMs(event.message, event.message.errorMessage);
			if (retryAfterMs !== null && retryAfterMs > 0) {
				Object.assign(event.message, {
					retryAfterMs,
					retryWaitRemainingMs: RATE_LIMIT_WAIT_BUDGET_MS - scope.recoveryWaitedMs,
				});
			}
		}
		scope.emit(event);
		return;
	}
	const resend = retryableWorkerFailure(scope);
	if (resend !== null) scope.heldRunEnd = { event, ...resend };
	else scope.emit(workerRunEnd(scope, event));
}

/** Waits out a retry delay, waking immediately when the parent signal or any worker bound/stop fires. */
async function waitForRetry(scope: WorkerRunScope, delayMs: number): Promise<void> {
	if (stopped(scope)) return;
	const controller = new AbortController();
	const wake = () => controller.abort();
	const parent = scope.input.signal;
	parent?.addEventListener("abort", wake, { once: true });
	scope.wakeRecoveryWait = wake;
	try {
		if (!stopped(scope)) await delay(delayMs, undefined, { signal: controller.signal }).catch(() => undefined);
	} finally {
		if (scope.wakeRecoveryWait === wake) scope.wakeRecoveryWait = null;
		parent?.removeEventListener("abort", wake);
	}
}

/** Sends a held failure's request again until it answers, the retries run out or the worker is stopped. */
export async function recoverWorkerRun(scope: WorkerRunScope): Promise<void> {
	const { agent } = scope;
	const retry = scope.workerSettings.chat.retry;
	for (let held = scope.heldRunEnd; held !== null; held = scope.heldRunEnd) {
		scope.heldRunEnd = null;
		scope.recoveryAttempts += 1;
		scope.recoveryWaitedMs += held.delayMs;
		process.stderr.write(
			`[worker] ${held.message}; sending the request again in ${held.delayMs}ms (${scope.recoveryAttempts}/${retry.maxRetries})\n`,
		);
		await waitForRetry(scope, held.delayMs);
		if (stopped(scope)) {
			scope.emit(workerRunEnd(scope, held.event));
			return;
		}
		const ended = agent.state.messages;
		const errorMessage = agent.state.errorMessage;
		agent.state.messages = ended.slice(0, -1);
		agent.state.errorMessage = undefined;
		scope.recoveryResuming = true;
		try {
			const resumed = continueFailedRound(agent);
			// After the answers it wrote for calls that never ran, which are no output of this attempt.
			scope.recoveryAttemptFrom = agent.state.messages.length;
			await resumed;
			await agent.waitForIdle();
		} catch (error) {
			// The loop refuses before its run starts, so nothing went out: the run ends on the failure it held.
			agent.state.messages = ended;
			agent.state.errorMessage = errorMessage;
			process.stderr.write(
				`[worker] the request could not go out again: ${error instanceof Error ? error.message : String(error)}\n`,
			);
			scope.emit(workerRunEnd(scope, held.event));
			return;
		} finally {
			scope.recoveryResuming = false;
		}
	}
}
