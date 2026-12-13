// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { ownerTelemetryContext } from "../../core/telemetry/context.js";
import { AUTONOMOUS_CAP_REASON, BUDGET_ROLL_REASON } from "../../domains/safety/index.js";
import type { ChatCancelOptions, ChatLoop } from "../chat-loop.js";
import type { ChatLoopCancelState } from "../turn-state.js";
import { isOperatorCancelReason, OPERATOR_CANCEL_REASON } from "./messages.js";
import type { ChatLoopScope } from "./scope.js";
import { isRedirectReason } from "./submit-turn.js";

/**
 * Precedence among stops deferred to the tool boundary: a rollover handoff
 * cannot resume once an autonomous cap has latched, and hard boundary stops
 * (permission fail, unscripted answer, exploration stall) outrank both.
 */
function boundaryStopRank(stop: ChatCancelOptions): number {
	if (stop.abortReason === BUDGET_ROLL_REASON) return 0;
	if (stop.abortReason === AUTONOMOUS_CAP_REASON) return 1;
	return 2;
}

/**
 * The operator's, a guard's or a machine's stop of the running turn: at the tool boundary when asked, otherwise
 * now, with the interrupt cause recorded so the settling turn reports who stopped it.
 */
export function createChatLoopCancel(
	loop: Pick<
		ChatLoopScope,
		| "api"
		| "boundaryStop"
		| "context"
		| "continuity"
		| "deps"
		| "disposed"
		| "emitFooterNotice"
		| "emitNotice"
		| "guardStoppedOwner"
		| "keepalive"
		| "machineTurnRunning"
		| "operatorStopSerial"
		| "pendingCompactionPaint"
		| "pendingMachineCancellation"
		| "pendingPreTurnRead"
		| "pendingVisionSidecar"
		| "queues"
		| "recovery"
		| "submitOwner"
		| "turnRuntime"
	>,
	state: ChatLoopCancelState,
): Pick<ChatLoop, "cancel"> {
	const { context, continuity, deps, emitFooterNotice, emitNotice, queues, recovery, turnRuntime } = loop;
	return {
		cancel(options?: ChatCancelOptions): void {
			if (options?.atToolBoundary === true) {
				const { atToolBoundary: _deferred, ...stop } = options;
				// Mid-run the stop waits for the round's tool batch; finishTurn lands it
				// before the next model request. Between runs nothing is in flight.
				if (state.streaming && state.runtime?.agent.signal?.aborted !== true) {
					if (loop.boundaryStop === null || boundaryStopRank(stop) > boundaryStopRank(loop.boundaryStop))
						loop.boundaryStop = stop;
					return;
				}
				// The window stays latched for the next autonomous run; there is no turn left to cancel.
				if (!state.streaming && stop.abortReason === AUTONOMOUS_CAP_REASON) return;
				loop.api.cancel(stop);
				return;
			}
			// A stop now supersedes one still waiting for the tool boundary.
			loop.boundaryStop = null;
			// A submit admitted before this stop (an interrupt still waiting for the prior run) must not start after it.
			if (!isRedirectReason(options?.reason)) loop.operatorStopSerial += 1;
			const machineCancellation = loop.pendingMachineCancellation;
			loop.pendingMachineCancellation = null;
			const preserveQueue = machineCancellation !== null && machineCancellation === loop.machineTurnRunning;
			// An operator who already stopped this turn keeps it stopped: a guard
			// stop racing in after the Esc must not read as the guard's, or yolo
			// would continue the turn (R2-safety-secrets-20). A turn-budget roll is the guard's boundary stop too:
			// settle continues the owner it aborted in a fresh turn.
			const wasCanceledByOperator =
				state.activeInterruptReason !== null && state.activeInterruptSource === "stream_cancel";
			const guardSource = options?.source === "loop_guard" || options?.source === "tool_budget";
			loop.guardStoppedOwner = guardSource && !wasCanceledByOperator ? loop.submitOwner : null;
			loop.submitOwner?.abort();
			deps.loopGuard?.setOperatorRepeatTurn(null);
			turnRuntime.cancelRunWatchdog();
			continuity.cancel();
			// The cancelled run's request is no longer the prefix anything extends. An interrupt keeps the loop's turn active
			// while its replacement prepares, so the keepalive must stop here rather than when the last submit settles.
			loop.keepalive.cancel();
			loop.pendingPreTurnRead?.abort();
			loop.pendingVisionSidecar?.abort();
			loop.pendingCompactionPaint?.abort();
			const wasStreaming = state.streaming;
			context.cancelCompaction();
			recovery.cancelRetryCountdown();
			// Settle the queue before the abort settles the in-flight prompt: a
			// cancelled run must not deliver queued messages on its own. An
			// interrupt holds them for the prompt it is about to send, and an operator
			// stop holds them until the operator acts (#447). A guard stop was not the
			// operator's choice, and a job cancellation has successors to protect
			// (#411), so both leave the entries to the ordinary settlement path.
			queues.onRunCancelled({
				hold: isRedirectReason(options?.reason),
				preserve: preserveQueue,
				settle: guardSource || options?.source === "autonomy",
			});
			const requestedReason = options?.reason?.trim();
			if (wasStreaming && !wasCanceledByOperator) {
				// Keep immediate feedback in the footer. A transcript notice here
				// would split the streamed entry before message_end can finalize it.
				// The reason is carried by the provider's aborted assistant, or by
				// one synthetic closing record after an empty abort settles.
				state.activeInterruptReason =
					requestedReason && requestedReason.length > 0 ? requestedReason : OPERATOR_CANCEL_REASON;
				state.activeInterruptSource = options?.source ?? "stream_cancel";
				state.activeInterruptAbortReason = options?.abortReason ?? null;
				// An Esc is reported once, by the turn's Cancelled outcome. The footer
				// carries only an interruption the operator did not ask for.
				if (!isOperatorCancelReason(state.activeInterruptReason))
					emitFooterNotice("warning", state.activeInterruptReason, "turn.interrupted");
			}
			state.runtime?.agent.abort();
			if (wasStreaming && !wasCanceledByOperator && (options?.source ?? "stream_cancel") === "stream_cancel") {
				const sessionId = loop.api.getSessionId();
				const settled = loop.api.whenSettled();
				// #425: publish after stream closure so the notice cannot split the aborted assistant entry.
				void import("../../domains/dispatch/detached-batches.js")
					.then(async ({ listDetachedBatches }) => {
						await settled;
						if (loop.disposed || loop.api.getSessionId() !== sessionId) return;
						const batches = listDetachedBatches().filter(
							(batch) => batch.sessionId === sessionId && (sessionId !== null || batch.cwd === process.cwd()),
						);
						const shells = (deps.backgroundWork?.list() ?? []).filter((shell) => shell.state === "running");
						const parts: string[] = [];
						if (batches.length > 0) {
							parts.push(
								`Detached batches continue independently: ${batches.map((batch) => batch.id).join(", ")}. ` +
									'Collect with monitor(mode="collect", batch_id="<batch-id>"); abort a worker with steer(action="cancel", run_id="<run-id>"). ' +
									"Collect existing results or explicitly re-run failed assignments before replacing their work.",
							);
						}
						if (shells.length > 0) {
							parts.push(`Background commands continue: ${shells.map((shell) => shell.id).join(", ")}.`);
						}
						if (parts.length === 0) return;
						emitNotice(`Main turn cancelled. ${parts.join(" ")}`, "info", "dispatch.detached-continues");
					})
					.catch((error: unknown) => {
						process.stderr.write(
							`[dispatch] cancel notice failed: ${error instanceof Error ? error.message : String(error)}\n`,
						);
					});
			}
			if (wasStreaming && deps.bus) {
				// A keypress cancels outside the turn's async context, so the record names its session itself (#434).
				deps.bus.emit(
					"turn.aborted",
					{
						source: options?.source ?? "stream_cancel",
						at: Date.now(),
						reason: options?.auditReason ?? (requestedReason ? "loop guard stopped a runaway turn" : "user cancelled stream"),
					},
					ownerTelemetryContext({ sessionId: loop.api.getSessionId(), turnId: state.activeUserTurnId ?? undefined }),
				);
			}
		},
	};
}
