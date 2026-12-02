// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * In-place recovery of a native worker's transient provider failure (GAP 2). A request that failed on a 502, a stalled
 * stream or a dropped connection goes out again on the chat's retry settings, so one transient failure no longer fails
 * the step. The failed answer is dropped and the round continues as the main chat's ladder continues it: confirmed
 * tool results stay, so a write is not repeated, and a call that never ran is asked for again. A retry is the same
 * run to the parent: the failed run's agent_end and the retry's agent_start stay off the NDJSON lane, so the step
 * shows one start and one end, and that end carries the whole run.
 */

import { setTimeout as delay } from "node:timers/promises";
import {
	classifyRecoveryFailure,
	isRetryableRecoveryFailure,
	type RecoveryFailure,
	recoveryAttemptHasOutput,
	recoveryRetryDelayMs,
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

/** The transient failure the run just ended on, when the worker sends that request again in place. */
function retryableWorkerFailure(scope: WorkerRunScope): RecoveryFailure | null {
	const retry = scope.workerSettings.chat.retry;
	if (!retry.enabled || scope.recoveryAttempts >= retry.maxRetries || stopped(scope)) return null;
	const messages = scope.agent.state.messages;
	const tail = messages.at(-1);
	if (tail?.role !== "assistant" || tail.stopReason !== "error" || !tail.errorMessage) return null;
	const failure = classifyRecoveryFailure({
		message: tail.errorMessage,
		runtimeId: scope.input.runtime.id,
		hasAttemptOutput: recoveryAttemptHasOutput(messages.slice(scope.recoveryAttemptFrom ?? scope.inheritedCount)),
		...(scope.lastProviderHttpStatus !== null ? { status: scope.lastProviderHttpStatus } : {}),
	});
	return isRetryableRecoveryFailure(failure) ? failure : null;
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
		scope.emit(event);
		return;
	}
	const failure = retryableWorkerFailure(scope);
	if (failure !== null) scope.heldRunEnd = { event, failure };
	else scope.emit(workerRunEnd(scope, event));
}

/** Sends a held failure's request again until it answers, the retries run out or the worker is stopped. */
export async function recoverWorkerRun(scope: WorkerRunScope): Promise<void> {
	const { agent, input } = scope;
	const retry = scope.workerSettings.chat.retry;
	for (let held = scope.heldRunEnd; held !== null; held = scope.heldRunEnd) {
		scope.heldRunEnd = null;
		scope.recoveryAttempts += 1;
		const delayMs = recoveryRetryDelayMs(scope.recoveryAttempts, retry, held.failure);
		process.stderr.write(
			`[worker] ${held.failure.message}; sending the request again in ${delayMs}ms (${scope.recoveryAttempts}/${retry.maxRetries})\n`,
		);
		await delay(delayMs, undefined, input.signal ? { signal: input.signal } : undefined).catch(() => undefined);
		if (stopped(scope)) {
			scope.emit(workerRunEnd(scope, held.event));
			return;
		}
		agent.state.messages = agent.state.messages.slice(0, -1);
		agent.state.errorMessage = undefined;
		scope.recoveryAttemptFrom = agent.state.messages.length;
		scope.recoveryResuming = true;
		try {
			await continueFailedRound(agent);
			await agent.waitForIdle();
		} finally {
			scope.recoveryResuming = false;
		}
	}
}
