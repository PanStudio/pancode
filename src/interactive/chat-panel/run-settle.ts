// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * The chat panel's run settlement: the retries and waits a run's receipt states, the entries an
 * ending run closes, and the receipt the run's last assistant entry carries.
 */

import {
	AUTONOMOUS_CAP_REASON,
	type AutonomyBoundaryAbortReason,
	BUDGET_ROLL_REASON,
	EXPLORATION_STALLED_REASON,
} from "../../domains/safety/index.js";
import type { AgentMessage } from "../../engine/types.js";
import {
	classifyTurnEnding,
	endedOnCancelledInterview,
	endedOnToolCallBudget,
	endedWithFailedChange,
} from "../../session-control/chat-loop/messages.js";
import type { RetryStatusPayload } from "../../session-control/chat-loop.js";
import type { WorkerEntryState } from "../../session-control/worker-stream.js";
import type { SealedCompletion } from "../../tools/finish.js";
import { closingCompletion } from "../../tools/finish.js";
import type { ReplayedRunFacts } from "../chat-panel.js";
import {
	lastAssistantIndex,
	reportsCall,
	runCallIds,
	runStartFallback,
	turnRetryRow,
} from "../chat-transcript-model.js";
import type { LoweredCompletion } from "../command-output.js";
import { isGenerationGuardAbort } from "../status/index.js";
import type { ChatPanelScope } from "./scope.js";

const ABORT_OUTCOME: Record<AutonomyBoundaryAbortReason, string> = {
	[AUTONOMOUS_CAP_REASON]: "Paused at YOLO cap",
	[EXPLORATION_STALLED_REASON]: "Paused: exploration stalled",
	[BUDGET_ROLL_REASON]: "Rolled over at turn budget",
};

function abortOutcome(reason: string | undefined): string | undefined {
	return reason !== undefined && Object.hasOwn(ABORT_OUTCOME, reason)
		? ABORT_OUTCOME[reason as AutonomyBoundaryAbortReason]
		: undefined;
}

/**
 * The state the host's seal lowered a declared `done` to, or null when the seal kept the claim. Only a `done` claim is
 * lowered, so a seal over any other claim lowers nothing.
 */
function loweredCompletion(sealed: SealedCompletion | null | undefined): LoweredCompletion | null {
	if (sealed?.declared !== true || sealed.claimed !== "done") return null;
	return sealed.assessed === "partly_done" || sealed.assessed === "not_done" ? sealed.assessed : null;
}

export function createChatRunSettle(scope: ChatPanelScope) {
	const { options, transcript, entryRenderCache, runs, dispatchGroups, liveReceipts, now } = scope;
	const { invalidateEntryCache } = scope.cache;
	const { settleUnfinishedToolSegment, closeOpenThinking, canonicalizeMessageText } = scope.segments;
	const { trackReceipt, followWorkers } = scope.receipts;
	/** The attempts a retry status says went out again. A live run hears of its recovery after its receipt, a replay before. */
	const noteRunRetries = (status: RetryStatusPayload): void => {
		const whole = status.phase === "retrying" || status.phase === "recovered" || status.phase === "exhausted";
		if (whole || status.phase === "cancelled") {
			// A cancel stopped one attempt before it went out, and that attempt is a wait or a retry by what it answered.
			const waits = status.providerWaits ?? 0;
			const unsentWait = status.phase === "cancelled" && status.onProviderWait === true ? 1 : 0;
			const unsentRetry = status.phase === "cancelled" && status.onProviderWait !== true ? 1 : 0;
			scope.runProviderWaits = Math.max(scope.runProviderWaits, waits - unsentWait);
			scope.runRetries = Math.max(scope.runRetries, status.attempt - waits - unsentRetry);
		}
		const receipt = scope.lastSettledReceipt;
		const usage = receipt?.turnUsage;
		if (
			receipt &&
			usage &&
			(scope.runRetries > (usage.retries ?? 0) || scope.runProviderWaits > (usage.providerWaits ?? 0))
		) {
			invalidateEntryCache(receipt);
			receipt.turnUsage = {
				...usage,
				...(scope.runRetries > 0 ? { retries: scope.runRetries } : {}),
				...(scope.runProviderWaits > 0 ? { providerWaits: scope.runProviderWaits } : {}),
			};
		}
	};

	/**
	 * Nothing the run left open keeps counting: no tool can still be executing anywhere in the transcript, not just in
	 * the tail entry (a mid-turn notice splits entries). Settle any tool segment whose `tool_execution_end` never arrived
	 * (blocked at admission, or cut off by an abort) so the ledger never leaves a running line counting past the turn's
	 * end, and clear `pending` everywhere so no earlier entry keeps rendering live thinking or status.
	 */
	const closeRunEntries = (aborted: boolean): void => {
		for (const entry of transcript) {
			if (entry.role !== "assistant") continue;
			for (const seg of entry.segments) {
				if (seg.kind === "tool" && !seg.finished) {
					invalidateEntryCache(entry);
					settleUnfinishedToolSegment(seg, aborted ? "aborted" : "orphaned");
				}
			}
			if (entry.pending) {
				invalidateEntryCache(entry);
				// A message that settled closed its own segments, so anything still open never got a stop reason.
				closeOpenThinking(entry, false);
				canonicalizeMessageText(entry, undefined, false);
				entry.pending = false;
				entry.messageStartSegmentIndex = undefined;
			}
		}
		// An entry opened for a message that never showed anything renders no rows, yet it would still draw a separator.
		for (let tail = transcript.at(-1); tail?.role === "assistant"; tail = transcript.at(-1)) {
			if (tail.turnUsage !== undefined || tail.models?.length) break;
			if (tail.segments.some((segment) => segment.kind !== "text" || segment.text.trim().length > 0)) break;
			transcript.pop();
			entryRenderCache.delete(tail);
			runs.truncate(transcript.length);
		}
	};

	/**
	 * Give the run its one receipt and close it. It touches many entries, but it names every one it touches: the usage
	 * caption's target, the later entries whose caption it removes, and any entry it settles or un-pends. Each is
	 * invalidated at the point of mutation instead of dropping the whole cache and re-rendering settled history.
	 */
	const settleRun = (run: {
		messages: ReadonlyArray<unknown>;
		turnId: string | undefined;
		replayed?: ReplayedRunFacts | undefined;
		/** The outcome when no message states it: the ladder ended between attempts. */
		outcome?: string;
		/** Harness abort cause carried on `agent_end` (e.g. `AUTONOMOUS_CAP_REASON`, item 238). */
		abortReason?: string | undefined;
		always?: boolean;
	}): void => {
		scope.lastSettledReceipt = null;
		scope.runAwaitingRetry = false;
		const { messages, turnId, replayed } = run;
		const ending = run.outcome === undefined ? classifyTurnEnding(messages as ReadonlyArray<AgentMessage>) : null;
		// A provider that reports no usage still owes the operator the news that nothing answered.
		if (
			run.always === true ||
			messages.some(reportsCall) ||
			ending?.kind === "no_answer" ||
			ending?.kind === "call_not_run"
		) {
			// The usage line is a caption on rendered output, so it goes on the
			// last entry that rendered any. A mid-turn notice splits entries, and
			// a turn that stops after one leaves an empty tail entry behind: the
			// run total landed there while the entry above kept its own
			// message_end line, so one turn printed the identical line twice, once
			// on each side of the notice. Entries after the caption rendered
			// nothing and must not carry a second copy.
			// Only this run's rows can carry its receipt. A run cut off before any output has none, and the previous
			// turn's receipt is not this turn's to overwrite: it closes under its own prompt, after any retry row.
			const row = turnRetryRow(transcript);
			const from = Math.max(
				scope.runStartIndex ?? runStartFallback(transcript, transcript.length),
				row === null ? 0 : transcript.lastIndexOf(row) + 1,
			);
			const last = lastAssistantIndex(transcript, { withOutput: true, from }) ?? lastAssistantIndex(transcript, { from });
			// A worker's card hangs under the call that spawned it, so a run stopped there closes under the card, not between
			// the two.
			const found = last !== null && transcript[last + 1]?.role === "worker" ? null : last;
			if (found === null) {
				transcript.push({ role: "assistant", segments: [], pending: false, isError: false });
			}
			const index = found ?? transcript.length - 1;
			const target = transcript[index];
			const firstRunEntry = scope.runStartIndex ?? runStartFallback(transcript, index);
			if (target?.role === "assistant") {
				invalidateEntryCache(target);
				scope.lastSettledReceipt = target;
				const stop = messages.filter((message) => (message as { role?: unknown }).role === "assistant").at(-1) as
					| { stopReason?: string; pancodeAbortReason?: string }
					| undefined;
				const abortReason = run.abortReason ?? stop?.pancodeAbortReason;
				// A replayed run end brings the duration and cold reasons the
				// ledger recorded; a live one measures its own.
				const elapsedMs =
					replayed !== undefined
						? replayed.elapsedMs
						: scope.runStartedAt === undefined
							? undefined
							: Math.max(0, now() - scope.runStartedAt);
				const endedAtMs = replayed !== undefined ? replayed.endedAtMs : now();
				const coldReasons = replayed !== undefined ? (replayed.coldReasons ?? []) : scope.runColdReasons;
				const callIds = runCallIds(messages);
				const humanWaitMs = replayed === undefined ? (options.getHumanWaitMs?.() ?? 0) : (replayed.humanWaitMs ?? 0);
				// A done the host's seal lowered reads as what it assessed, as the footer says it (FX-38). The seal is live only:
				// a live settle takes it and journals what it lowered beside the timing, and a replay reads that journal, never
				// the seal, so a resumed receipt states the end state the live one did.
				const lowered =
					replayed === undefined ? loweredCompletion(options.getTurnCompletion?.()) : (replayed.assessed ?? null);
				const commandsLeft =
					replayed !== undefined
						? (replayed.commandsLeft ?? 0)
						: messages.filter((message) => {
								const id = (message as { details?: { backgroundId?: unknown } } | null)?.details?.backgroundId;
								return typeof id === "string" && options.isCommandRunning?.(id) === true;
							}).length;
				if (replayed === undefined && elapsedMs !== undefined && turnId !== undefined) {
					options.recordTurnTiming?.({
						turnId,
						elapsedMs,
						...(humanWaitMs > 0 ? { humanWaitMs } : {}),
						...(lowered === null ? {} : { assessed: lowered }),
						...(commandsLeft > 0 ? { commandsLeft } : {}),
					});
				}
				const closing = closingCompletion(messages.at(-1), messages.at(-2))?.state;
				// What the host lowered stands over the claim, live and on replay.
				const declared = lowered ?? closing;
				target.turnUsage = {
					...(turnId === undefined ? {} : { turnId }),
					...(callIds.length > 0 ? { callIds } : {}),
					...(elapsedMs === undefined ? {} : { elapsedMs }),
					...(endedAtMs === undefined ? {} : { endedAtMs }),
					...(replayed !== undefined ? { replayed: true as const } : {}),
					...(humanWaitMs > 0 ? { humanWaitMs } : {}),
					...(coldReasons.length > 0 ? { coldReasons: [...coldReasons] } : {}),
					...(scope.runRetries > 0 ? { retries: scope.runRetries } : {}),
					...(scope.runProviderWaits > 0 ? { providerWaits: scope.runProviderWaits } : {}),
					...(scope.runMovedTo !== undefined ? { movedTo: scope.runMovedTo } : {}),
					...(ending === null ? {} : { ending }),
					...(commandsLeft > 0 ? { commandsLeft } : {}),
					outcome:
						run.outcome ??
						abortOutcome(abortReason) ??
						(stop?.stopReason === "error"
							? "Failed"
							: stop?.stopReason === "aborted"
								? isGenerationGuardAbort(stop.pancodeAbortReason)
									? "Generation stopped"
									: "Cancelled"
								: stop?.stopReason === "length"
									? "Output limit"
									: ending?.kind === "no_answer"
										? "No answer"
										: endedOnCancelledInterview(messages)
											? "Cancelled"
											: endedOnToolCallBudget(messages)
												? "Stopped at call budget"
												: declared === "not_done"
													? "Not done"
													: declared === "partly_done"
														? "Partly done"
														: endedWithFailedChange(messages)
															? "Done, last change failed"
															: "Done"),
				};
				// Only the newest failure is one ↑ away; a later turn's prompt sits in front of an older one.
				if (scope.promptRecallReceipt?.turnUsage) {
					delete scope.promptRecallReceipt.turnUsage.promptRecall;
					invalidateEntryCache(scope.promptRecallReceipt);
				}
				scope.promptRecallReceipt = null;
				if (replayed === undefined && target.turnUsage.outcome === "Failed") {
					target.turnUsage.promptRecall = true;
					scope.promptRecallReceipt = target;
				}
				const workerCalls = transcript
					.slice(firstRunEntry)
					.flatMap((entry) => (entry.role === "assistant" ? entry.segments : []))
					.flatMap((segment) =>
						segment.kind === "tool" && (segment.name === "dispatch" || dispatchGroups.has(segment.id)) ? [segment.id] : [],
					);
				// A replay reads which workers ran past the turn's end from their recorded spans.
				const outlived = (state: WorkerEntryState): boolean =>
					replayed === undefined ? state.pending : replayed.workersOutlived?.has(state.runId) === true;
				followWorkers(
					target,
					workerCalls,
					workerCalls.some((id) => dispatchGroups.get(id)?.some((card) => outlived(card.state))),
				);
				trackReceipt(target);
			}
			for (let other = firstRunEntry; other < transcript.length; other += 1) {
				if (other === index) continue;
				const sibling = transcript[other];
				if (sibling?.role !== "assistant") continue;
				if (sibling.turnUsage !== undefined) invalidateEntryCache(sibling);
				delete sibling.turnUsage;
				liveReceipts.delete(sibling);
			}
		}
		scope.runStartIndex = undefined;
		scope.runColdReasons = [];
		scope.runTurnId = undefined;
		scope.runRetries = 0;
		scope.runProviderWaits = 0;
		scope.runMovedTo = undefined;
		const runWasAborted = messages.some(
			(message) =>
				message && typeof message === "object" && (message as { stopReason?: unknown }).stopReason === "aborted",
		);
		closeRunEntries(runWasAborted);
		// An attempt cut off by the cancel leaves its row reading as still underway.
		const row = turnRetryRow(transcript);
		if (row && (row.status.phase === "scheduled" || row.status.phase === "waiting" || row.status.phase === "retrying")) {
			if (runWasAborted) {
				invalidateEntryCache(row);
				row.status = { ...row.status, phase: "cancelled" };
			}
		}
	};

	return { noteRunRetries, closeRunEntries, settleRun };
}
