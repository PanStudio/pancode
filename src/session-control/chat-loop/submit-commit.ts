// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import type { PendingSkillToolPolicy, SkillActivation } from "../../core/skill-activation.js";
import { mainAgent } from "../../core/telemetry/context.js";
import { selfSentHeading, WORKER_RESULT_ORIGIN } from "../../core/turn-origin.js";
import type { CompiledSessionPrompt } from "../../domains/prompts/compiler.js";
import {
	modelEndpointKey,
	registerForegroundStream,
	runtimeConnectionSnapshot,
} from "../../domains/providers/index.js";
import type { ContextSnapshot } from "../../domains/session/context-accounting.js";
import { replaceEngineMessages } from "../../engine/agent.js";
import { effortChangeKeepsCache } from "../../engine/apis/cache-family.js";
import type { AnthropicMessagesCompat } from "../../engine/types.js";
import type { AskUserToolPolicy } from "../../tools/registry/contract.js";
import type { ChatSubmitOptions } from "../chat-loop.js";
import type { SubmitEvidence } from "../run-evidence.js";
import { retireActiveUserContextForNextOperator } from "../session-replay-messages.js";
import type { TurnControlResult } from "../turn-control-runner.js";
import type { ChatLoopRunSnapshot, ChatLoopSubmitState } from "../turn-state.js";
import { type AgentRuntime, clearActiveInterrupt } from "../turn-state.js";
import type { ChatLoopScope } from "./scope.js";
import type { SubmitTurn } from "./submit-turn.js";

/** What `submit` hands its commit: the admitted request, fitted to the window, and the facts it compares against. */
interface SubmitCommitInput {
	options: ChatSubmitOptions;
	admissionCurrent: () => boolean;
	agentRuntime: AgentRuntime;
	interrupted: boolean;
	previousRunSnapshot: ChatLoopRunSnapshot | null;
	previousThinkingLevel: string | undefined;
	previousModel: { connectionId: string; modelId: string } | undefined;
	reservedUserTurnId: string;
	operatorText: string;
	referencedPaths: readonly string[];
	turnControl: TurnControlResult | null;
	pendingSkillPolicy: PendingSkillToolPolicy | undefined;
	toolSignature: string;
	askUserPolicy: AskUserToolPolicy | undefined;
	submittedText: string;
	hostSkills: Array<{ activation: SkillActivation; body: string }>;
	compiledPrompt: CompiledSessionPrompt | null;
	turnSnapshot: ContextSnapshot;
}

/** The committed turn: its ledger identity, the prompt it runs and the policies its settlement restores. */
export interface SubmitCommit {
	userTurnId: string | null;
	turnIndex: number;
	runtimePromptText: string;
	evidence: SubmitEvidence;
	priorPendingSkillPolicy: PendingSkillToolPolicy | undefined;
	priorAskUserPolicy: AskUserToolPolicy | undefined;
}

/**
 * An admitted turn ready to commit. `commit` is synchronous when the session already exists, so the prompt run calls
 * it with no yield between its admission check, the append, the transcript emit and `agent.prompt`: a turn whose
 * admission is lost is never recorded nor shown. Only a submit that creates its session awaits its writer, after
 * the append and before the rest of the commit (#434); such a first turn never carries a queued batch.
 */
export interface SubmitCommitter {
	commit(): SubmitCommit | Promise<SubmitCommit | null>;
}

/**
 * The async half before the commit: the machine turn's start, then the turn's telemetry lease when the session
 * already exists. Resolves null when the turn lost its admission first; `submit` then returns.
 */
export async function openSubmitCommit(
	loop: ChatLoopScope,
	state: ChatLoopSubmitState,
	turn: SubmitTurn,
	input: SubmitCommitInput,
): Promise<SubmitCommitter | null> {
	const { deps } = loop;
	const { options, admissionCurrent } = input;
	if (!admissionCurrent()) return null;

	if (options.machineTurn !== undefined) {
		if (!options.machineTurn.onStarting() || !admissionCurrent() || state.phase.kind === "streaming") return null;
	}

	// The writer opens before the append, so a submit that already has a session commits with no await after it
	// (#434); a failed or refused acquisition is not retried after the append. The first submit creates its session
	// in the append and opens its writer after it, in the commit.
	const sessionBeforeAppend = deps.session?.current();
	const leaseAttempted = sessionBeforeAppend !== undefined && sessionBeforeAppend !== null;
	if (!turn.turnLease && sessionBeforeAppend && deps.telemetry?.acquireTelemetrySession) {
		try {
			turn.turnLease = await deps.telemetry.acquireTelemetrySession(
				sessionBeforeAppend,
				mainAgent(sessionBeforeAppend.id),
			);
		} catch {
			// The writer reports its own failure; telemetry cannot abort a submitted turn (#434).
		}
	}
	if (!admissionCurrent()) return null;
	return { commit: () => commitSubmittedTurn(loop, state, turn, input, leaseAttempted) };
}

/** The synchronous commit; it awaits only the writer of a session its own append created. */
function commitSubmittedTurn(
	loop: ChatLoopScope,
	state: ChatLoopSubmitState,
	turn: SubmitTurn,
	input: SubmitCommitInput,
	leaseAttempted: boolean,
): SubmitCommit | Promise<SubmitCommit | null> {
	const { deps } = loop;
	const appended = appendSubmittedTurn(loop, state, input);
	// The first submit creates its session after capture; open its writer before session events land (#434).
	const landedSession = leaseAttempted ? undefined : deps.session?.current();
	const telemetry = deps.telemetry;
	if (!turn.turnLease && landedSession && telemetry?.acquireTelemetrySession) {
		return (async () => {
			try {
				turn.turnLease = await telemetry.acquireTelemetrySession?.(landedSession, mainAgent(landedSession.id));
			} catch {
				// The writer reports its own failure; telemetry cannot abort a submitted turn (#434).
			}
			if (!input.admissionCurrent()) {
				try {
					await turn.turnLease?.release();
				} finally {
					turn.turnLease = undefined;
				}
				return null;
			}
			return finishSubmittedTurn(loop, state, turn, input, appended);
		})();
	}
	return finishSubmittedTurn(loop, state, turn, input, appended);
}

/** Appends the user turn and its host-skill rows, and draws a delivery no caller drew. */
function appendSubmittedTurn(
	loop: ChatLoopScope,
	state: ChatLoopSubmitState,
	input: SubmitCommitInput,
): { userTurnId: string | null; turnIndex: number } {
	const { context, deps, emit, middlewareToolChoice, operatorTurnIndex, persistence, queues } = loop;
	const { options, agentRuntime, interrupted, reservedUserTurnId, operatorText, referencedPaths, submittedText } = input;
	const origin = options.workerResult === true ? WORKER_RESULT_ORIGIN : options.origin;
	// 5. Append the user turn, then stamp and persist the snapshot.
	// PendingSkillRequest is intent only; SkillActivation ledger entries
	// are recorded on skill-load success.
	const userTurnId = persistence.appendSubmittedUserTurn(
		agentRuntime,
		submittedText,
		options.images?.length ? options.images : undefined,
		options.requestContinuation === true,
		operatorText,
		options.display?.text,
		reservedUserTurnId,
		origin,
		options.operatorAuthored === true,
		options.queuedBatch?.members,
		input.turnControl?.delivery,
	);
	if (userTurnId !== null) {
		void input.turnControl?.acknowledge?.();
		for (const { activation, body } of input.hostSkills)
			deps.session?.recordHostSkillActivation(activation, userTurnId, body);
	}
	// A turn that may only answer and call no tool (`run --output-schema`'s repair) goes out text-only, tool_choice
	// none, with its tool list unchanged so the cached prefix holds (D8, #423). The append above reset the choice.
	if (state.currentTurnConstraints?.mode === "answer" && state.currentTurnConstraints.allowedTools?.length === 0)
		middlewareToolChoice.apply([{ kind: "lock_tools" }]);
	if (referencedPaths.length > 0) deps.labelReferencedPaths?.(referencedPaths);
	const turnIndex = operatorTurnIndex(userTurnId ?? undefined);
	// A continuation is a synthetic user turn, which the count skips.
	if (options.requestContinuation !== true) {
		state.operatorTurnsBefore = turnIndex + 1;
		try {
			// A person's words or a mail's subject title the session. Any other turn PanCode sent (a loop, a receipt, ended
			// background work) leaves the title and any call in flight alone.
			const title = options.titleText ?? (selfSentHeading(options.origin) === undefined ? operatorText : undefined);
			if (title !== undefined && options.titleText !== "") loop.semanticTitle.onOperatorTurn(title);
		} catch {
			// Best-effort semantic titler never costs the submit.
		}
	}
	context.installMemoryRestoration(agentRuntime, submittedText, userTurnId ?? undefined);
	context.commitMemoryTurn(agentRuntime);
	// An interrupt was submitted while a run was active, so no caller drew
	// it in the transcript; render it here, after the cancel notice and the
	// cancelled run's leftovers, which is the order the ledger has. A queued
	// entry sent from idle (or stranded constrained template) has no caller to
	// draw it either. Retire detached preview IDs synchronously right before
	// emitting so the delivery paint replaces the preview without a duplicate or
	// blank frame.
	const batch = options.queuedBatch;
	if (batch !== undefined) {
		queues.finishPendingDelivery(batch.members.map((member) => member.id));
		emit({
			type: "queued_user_turn",
			text: batch.renderedText,
			kind: interrupted || options.steering === "interrupt" ? "interrupt" : batch.kind,
			members: [...batch.members],
			display: { text: batch.displayText },
			clientOwnedPrompt: false,
		});
	} else {
		const pendingId = options.queued?.id ?? options.continuesMessage?.id;
		if (pendingId !== undefined) queues.finishPendingDelivery([pendingId]);
		if (options.queued !== undefined && options.origin === undefined) {
			const display = options.display ?? options.queued.display;
			emit({
				type: "queued_user_turn",
				text: operatorText,
				kind: interrupted ? "interrupt" : options.queued.kind,
				...(display !== undefined ? { display } : {}),
				...(origin !== undefined ? { origin } : {}),
				clientOwnedPrompt: false,
			});
		} else if (interrupted || (options.steering === "interrupt" && options.continuesMessage !== undefined)) {
			emit({
				type: "queued_user_turn",
				text: operatorText,
				kind: "interrupt",
				...(options.display ? { display: options.display } : {}),
				...(origin !== undefined ? { origin } : {}),
				// A server-assembled replacement (a send-now or a triage interrupt continuing a queued message) is mail the
				// client never held; only a prompt the client submitted itself is already on its side.
				clientOwnedPrompt: options.queued === undefined && options.continuesMessage === undefined,
			});
		}
	}
	return { userTurnId, turnIndex };
}

/** The rest of the commit: the turn's control row, cache notes, snapshot, streaming state and policies. */
function finishSubmittedTurn(
	loop: ChatLoopScope,
	state: ChatLoopSubmitState,
	turn: SubmitTurn,
	input: SubmitCommitInput,
	appended: { userTurnId: string | null; turnIndex: number },
): SubmitCommit {
	const { context, deps, outcomeCollector, retrySettings } = loop;
	const {
		options,
		agentRuntime,
		previousRunSnapshot,
		previousThinkingLevel,
		previousModel,
		turnControl,
		pendingSkillPolicy,
		toolSignature,
		askUserPolicy,
		submittedText,
		compiledPrompt,
	} = input;
	const { userTurnId, turnIndex } = appended;
	let { turnSnapshot } = input;
	context.logPromptCompileIfPending();
	if (turnControl !== null) {
		loop.noteTurnControlCollection(turnControl);
		outcomeCollector.recordControl(userTurnId ?? input.reservedUserTurnId, turnControl.runIds);
	}
	// #423: Pi's native effort and tool updates preserve the cached prefix on capable models.
	const cacheModel = agentRuntime.agent.state.model;
	const cacheCompat =
		cacheModel.api === "anthropic-messages" ? (cacheModel.compat as AnthropicMessagesCompat | undefined) : undefined;
	if (
		previousThinkingLevel !== undefined &&
		previousThinkingLevel !== agentRuntime.runtimeResolution.effectiveThinkingLevel &&
		!effortChangeKeepsCache(cacheModel)
	) {
		context.noteColdReason("thinking_change");
	}
	if (
		typeof previousRunSnapshot?.toolSignature === "string" &&
		previousRunSnapshot.toolSignature !== toolSignature &&
		!(cacheCompat?.supportsMidConvoToolChanges === true && cacheCompat.supportsMidConvoSystemMessages === true)
	) {
		context.noteColdReason("tool_surface_change");
	}
	// A request on another connection or wire model shares no cached prefix with the previous call's (#434).
	if (
		previousModel !== undefined &&
		(previousModel.connectionId !== agentRuntime.connectionId || previousModel.modelId !== agentRuntime.wireModelId)
	) {
		context.noteColdReason("model_changed");
	}
	turnSnapshot = { ...turnSnapshot, turnId: userTurnId ?? "unknown" };
	context.setCurrentSnapshot(turnSnapshot);
	context.persistContextSnapshot(turnSnapshot);
	const promptHash = compiledPrompt?.systemPromptHash ?? null;
	state.lastRunSnapshot = {
		connectionId: agentRuntime.connectionId,
		connectionUrl: agentRuntime.runtimeResolution.connection.url ?? null,
		runtimeId: agentRuntime.runtimeId,
		runtimeKind: agentRuntime.runtimeResolution.runtimeKind,
		wireModelId: agentRuntime.wireModelId,
		autonomy: deps.getSettings().safety.autonomy,
		pricedBy: agentRuntime.runtimeResolution.pricedBy,
		compiledPromptHash: promptHash,
		staticCompositionHash: promptHash,
		promptSignature: promptHash,
		toolSignature,
		runtimeResolution: runtimeConnectionSnapshot(agentRuntime.runtimeResolution),
		sessionId: deps.session?.current()?.id ?? null,
		cwd: process.cwd(),
	};

	agentRuntime.agent.maxRetryDelayMs = retrySettings().maxDelayMs;
	state.toolProseAbortReason = null;
	state.toolProseAssessedChars = 0;
	state.repetitionAbortReason = null;
	clearActiveInterrupt(state);
	state.interruptedAssistantMessage = null;
	state.interruptedCall = null;

	// 6. Cache-disturbance honesty (T3.3)
	context.consumeExpectedColdReasons(agentRuntime.runtimeId);

	// 7. Run the prompt, then route the settled state through recovery.
	state.boundaryStop = null;
	state.budgetRoll = null;
	loop.moveTurn(
		options.requestContinuation === true || options.yoloContinuation === true ? "run_continued" : "run_started",
	);
	deps.autonomy?.turnStarted();
	const foregroundOn = (runtime: AgentRuntime): (() => void) => {
		const endpointKey = modelEndpointKey(runtime.runtimeResolution.connection, runtime.wireModelId);
		return endpointKey === null ? () => {} : registerForegroundStream(endpointKey);
	};
	turn.releaseForeground = foregroundOn(agentRuntime);
	state.moveForeground = (runtime) => {
		turn.releaseForeground();
		turn.releaseForeground = foregroundOn(runtime);
	};
	const runtimePromptText = submittedText;
	if (options.requestContinuation !== true && deps.readSessionEntries) {
		const prior = agentRuntime.agent.state.messages;
		const retired = retireActiveUserContextForNextOperator(prior, deps.readSessionEntries(), {
			...(state.lastTurnId ? { activeLeafTurnId: state.lastTurnId } : {}),
		});
		// Only an unsent block retires, so no request's history is rewritten (bt-40).
		if (retired.length < prior.length) replaceEngineMessages(agentRuntime.agent, retired);
	}
	state.terminalTurnFailure = undefined;
	state.turnRetryAttempts = 0;
	state.providerRetryAttempts = 0;
	const evidence = state.runEvidence.beginSubmit();
	state.stepTurnScope = { evidence, continuation: options.yoloContinuation === true };
	const priorPendingSkillPolicy = state.currentPendingSkillPolicy;
	const priorAskUserPolicy = state.currentAskUserPolicy;
	state.currentPendingSkillPolicy = pendingSkillPolicy;
	state.currentAskUserPolicy = askUserPolicy;
	return { userTurnId, turnIndex, runtimePromptText, evidence, priorPendingSkillPolicy, priorAskUserPolicy };
}
