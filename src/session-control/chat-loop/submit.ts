// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { randomUUID } from "node:crypto";
import { operatorRequestsCommandRepeat } from "../../core/operator-repeat.js";
import { requestProse } from "../../core/request-prose.js";
import type { ChatLoop, ChatSubmitOptions } from "../chat-loop.js";
import type { ChatLoopSubmitState } from "../turn-state.js";
import { isWorkerShareNote } from "../worker-share.js";
import type { ChatLoopScope } from "./scope.js";
import { openSubmitCommit, type SubmitCommit } from "./submit-commit.js";
import { fitSubmittedTurn } from "./submit-fit.js";
import { prepareSubmittedTurn } from "./submit-prepare.js";
import { runSubmittedTurn } from "./submit-run.js";
import { settleSubmittedTurn } from "./submit-settle.js";
import { submitWhileStreaming } from "./submit-streaming.js";
import type { SubmitTurn } from "./submit-turn.js";

/** The chat loop's `submit`: runs one submitted turn from admission to settlement. */
export function createChatLoopSubmit(loop: ChatLoopScope, state: ChatLoopSubmitState): ChatLoop["submit"] {
	const { deps, messagePath, middleware, operatorMemory, queues } = loop;
	return async function submit(text: string, options: ChatSubmitOptions = {}): Promise<void> {
		// An operator stop that lands while this submit waits (behind the public FIFO gate, or an interrupt awaiting the
		// prior run) refuses it: the serial is the one read when the public submit took its ticket.
		const stopSerialAtStart = options.operatorStopSerialAtTicket ?? state.operatorStopSerial;
		const ticketSeq = options.ticketSeq;
		const submitGenerationAtTicket = options.submitGenerationAtTicket;
		const pendingCreate = deps.session?.pendingCreate();
		if (
			pendingCreate &&
			(submitGenerationAtTicket === undefined || submitGenerationAtTicket === state.submitGeneration)
		) {
			await pendingCreate.catch(() => undefined);
		}
		let owner: AbortController | null = null;
		// Until the prompt runs there is no foreground stream to release.
		const turn: SubmitTurn = { promptStarted: false, releaseForeground: () => {}, turnLease: undefined };
		const generation = submitGenerationAtTicket ?? state.submitGeneration;
		// A queued batch belongs to the session it was typed in: another session never admits its mail or its files.
		// The generation alone cannot say so, since a same-session tree move bumps it too.
		const batch = options.queuedBatch;
		const batchSessionCurrent = (): boolean =>
			batch === undefined || (deps.session?.current()?.id ?? null) === batch.originSessionId;
		const admissionCurrent = (): boolean =>
			!state.disposed &&
			generation === state.submitGeneration &&
			state.operatorStopSerial === stopSerialAtStart &&
			batchSessionCurrent() &&
			!owner?.signal.aborted &&
			options.isAdmissionCurrent?.() !== false;
		// It runs at every early exit and again in the finally, so it returns a batch at most once.
		let returned = false;
		const returnUnstarted = (): void => {
			if (returned || turn.promptStarted || state.disposed) return;
			if (batch !== undefined) {
				returned = true;
				if (batchSessionCurrent())
					queues.requeueUnstartedBatch(batch, { holdOperator: state.operatorStopSerial !== stopSerialAtStart });
				else queues.reportDropped(batch.entries);
				return;
			}
			if (options.queued !== undefined) {
				returned = true;
				if (generation === state.submitGeneration)
					queues.requeueUnstarted(options.queued, { holdOperator: state.operatorStopSerial !== stopSerialAtStart });
				else queues.reportDropped([options.queued]);
				return;
			}
			if (options.continuesMessage !== undefined) {
				returned = true;
				queues.finishPendingDelivery([options.continuesMessage.id], { notify: true });
			}
		};
		if (!admissionCurrent()) {
			returnUnstarted();
			return;
		}
		const submittedAt = performance.now();
		const submittedWallAt = Date.now();
		const continuedMessage = options.queued ?? options.continuesMessage;
		// Memory hot keywords read only words the operator typed: never a continuation, a machine or peer turn, a
		// queued resubmit (read when it was first submitted), a worker's shared answer, or file and skill bodies
		// an expansion inlined without keeping the typed line.
		const typedWords =
			options.origin !== undefined ||
			options.machineTurn !== undefined ||
			options.requestContinuation === true ||
			options.yoloContinuation === true ||
			continuedMessage !== undefined ||
			options.queuedBatch !== undefined ||
			isWorkerShareNote(text)
				? null
				: (options.display?.text ??
					((options.workingContextPaths?.length ?? 0) + (options.pendingSkillRequests?.length ?? 0) > 0 ? null : text));
		const memoryCapture = typedWords === null ? null : operatorMemory.handleTyped(typedWords);
		if (memoryCapture !== null) {
			const { captureOnly } = await memoryCapture;
			if (captureOnly) {
				// The statement was the whole submission: it is stored, and no model turn follows.
				options.onAdmitted?.();
				return;
			}
			if (!admissionCurrent()) {
				returnUnstarted();
				return;
			}
		}
		let interrupted = false;
		if (state.phase.kind === "streaming") {
			interrupted = await submitWhileStreaming(loop, state, {
				options,
				text,
				continuedMessage,
				admissionCurrent,
				returnUnstarted,
			});
			if (!interrupted) return;
		}

		const automatic =
			options.requestContinuation === true || options.yoloContinuation === true || options.machineTurn !== undefined;
		if (deps.autonomy !== undefined) {
			// A turn PanCode sends itself waits while yolo is paused; the operator's own prompt reopens the window.
			if (!automatic && options.origin === undefined) deps.autonomy.operatorSpoke();
			else if (deps.autonomy.halted() !== null) {
				returnUnstarted();
				return;
			}
		}

		owner = new AbortController();
		state.submitOwner?.abort();
		deps.loopGuard?.setOperatorRepeatTurn(null);
		state.submitOwner = owner;
		// A continuation or a machine turn is PanCode's own and no message anyone sent; a batch's members step one by one.
		const pathMessage =
			automatic || options.queuedBatch !== undefined
				? null
				: {
						id: continuedMessage?.id ?? `prompt_${randomUUID().slice(0, 8)}`,
						submittedAt: continuedMessage?.enqueuedAt ?? submittedWallAt,
					};
		if (pathMessage && !continuedMessage)
			messagePath.submitted(pathMessage, {
				chars: text.length,
				by: options.origin === undefined ? "operator" : "machine",
				wallMs: submittedWallAt,
				mono: submittedAt,
			});
		/**
		 * What this submit holds for its requests (the taken buffer, an armed tool choice, a flushed continuation, the
		 * awaited gate's effects); a return before a request carries them suppresses their firings.
		 */
		const turnHolds = middleware.beginTurnHolds();
		try {
			const prepared = await prepareSubmittedTurn(loop, state, turn, {
				options,
				text,
				owner,
				generation,
				ticketSeq,
				admissionCurrent,
				submittedAt,
			});
			if (prepared === null) return;
			const {
				previousRunSnapshot,
				previousThinkingLevel,
				previousModel,
				agentRuntime,
				reservedUserTurnId,
				operatorText,
				images,
				referencedPaths,
				turnControl,
				pendingSkillPolicy,
				hostSkills,
				skillsLoadedBeforeTurn,
				toolSignature,
				askUserPolicy,
				composeSubmittedText,
			} = prepared;
			let { submittedText } = prepared;

			const fitted = await fitSubmittedTurn(loop, state, {
				options,
				owner,
				generation,
				admissionCurrent,
				submittedAt,
				agentRuntime,
				reservedUserTurnId,
				images,
				turnControlRunIds: turnControl?.delivery ? null : (turnControl?.runIds ?? null),
				pendingSkillPolicy,
				toolSignature,
				composeSubmittedText,
				submittedText,
			});
			if (fitted === null) return;
			submittedText = fitted.submittedText;
			const { compiledPrompt, turnSnapshot } = fitted;

			const committer = await openSubmitCommit(loop, state, turn, {
				options,
				admissionCurrent,
				agentRuntime,
				interrupted,
				previousRunSnapshot,
				previousThinkingLevel,
				previousModel,
				reservedUserTurnId,
				operatorText,
				referencedPaths,
				turnControl,
				pendingSkillPolicy,
				toolSignature,
				askUserPolicy,
				hostSkills,
				submittedText,
				compiledPrompt,
				turnSnapshot,
			});
			if (committer === null) return;
			// The commit runs inside the prompt run's echo callback, with no yield before `agent.prompt` (#434).
			const landed: { commit: SubmitCommit | null; startTurnId: string | null } = { commit: null, startTurnId: null };
			const recordCommit = (committed: SubmitCommit): SubmitCommit => {
				landed.commit = committed;
				// Capture the turn id stamped onto parked calls when this run begins, before assistant entries advance state.lastTurnId.
				landed.startTurnId = committed.userTurnId ?? state.lastTurnId;
				// Strip fenced examples and any framed <file>/<stdin> tail so piped or pasted payloads cannot arm the guard.
				const operatorRepeatText =
					typedWords === null || options.constraints?.mode === "answer"
						? null
						: requestProse(typedWords.split(/<file\b|<stdin>/iu)[0] ?? "");
				const armOperatorRepeat =
					admissionCurrent() &&
					state.submitOwner === owner &&
					committed.userTurnId !== null &&
					operatorRepeatText !== null &&
					operatorRequestsCommandRepeat(operatorRepeatText);
				if (state.submitOwner === owner)
					deps.loopGuard?.setOperatorRepeatTurn(armOperatorRepeat ? committed.userTurnId : null);
				return committed;
			};
			try {
				await runSubmittedTurn(loop, state, turn, {
					options,
					admissionCurrent,
					pathMessage,
					agentRuntime,
					runtimePromptText: submittedText,
					images,
					commit: () => {
						const committed = committer.commit();
						return committed instanceof Promise
							? committed.then((value) => (value === null ? null : recordCommit(value)))
							: recordCommit(committed);
					},
				});
			} finally {
				const committed = landed.commit;
				if (committed !== null) {
					if (state.submitOwner === owner) deps.loopGuard?.setOperatorRepeatTurn(null);
					const superseded = await settleSubmittedTurn(loop, state, turn, {
						options,
						owner,
						generation,
						admissionCurrent,
						submittedAt,
						agentRuntime,
						askUserPolicy,
						userTurnId: committed.userTurnId,
						startTurnId: landed.startTurnId,
						turnIndex: committed.turnIndex,
						priorPendingSkillPolicy: committed.priorPendingSkillPolicy,
						priorAskUserPolicy: committed.priorAskUserPolicy,
						pendingSkillPolicy,
						skillsLoadedBeforeTurn,
						evidence: committed.evidence,
					});
					// biome-ignore lint/correctness/noUnsafeFinally: a superseded submit must not settle into the new generation; its error belongs to a turn nobody owns now.
					if (superseded) return;
				}
			}
		} finally {
			await middleware.endTurn(turnHolds);
			// Settlements land before the lease release flushes, and possibly seals, the session's journal.
			turn.collection?.abort();
			middleware.releaseTurnHolds(turnHolds);
			await turn.turnLease?.release();
			if (turn.promptStarted && !automatic && (options.origin === undefined || options.operatorAuthored === true))
				state.personTurnsEnded += 1;
			returnUnstarted();
			if (pathMessage && !turn.promptStarted && options.queued === undefined) messagePath.neverStarted(pathMessage);
			if (state.submitOwner === owner) {
				state.submitOwner = null;
				// Template bounds end with their turn; prewarm and jobs see only
				// the host's remaining prompt or session ceiling (#423).
				state.currentTurnConstraints = state.promptToolLimits;
				if (!state.disposed) queues.settleSubmit(turn.promptStarted);
			}
		}
	};
}
