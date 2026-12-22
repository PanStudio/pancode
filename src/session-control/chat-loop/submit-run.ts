// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { ThinkingLevel } from "../../core/defaults.js";
import { requestFits } from "../../domains/context/budget/request-fit.js";
import { toContextOverflowError } from "../../domains/providers/errors.js";
import { AUTONOMOUS_CAP_REASON } from "../../domains/safety/autonomy-window.js";
import {
	classifyRecoveryFailure,
	isRetryableRecoveryFailure,
	recoveryAttemptHasOutput,
} from "../../domains/session/retry.js";
import { effortChangeKeepsCache } from "../../engine/apis/cache-family.js";
import {
	anchorContextAtInputTokens,
	establishesMainTurnWireCap,
	estimateInputTokensFromContext,
	knownRemainingContextTokens,
	outputBudgetShortfall,
	resolvedWireMaxTokens,
} from "../../engine/apis/output-budget.js";
import { isLockedSynthesisFallbackOnly, lockedSynthesisRepromptMessages } from "../../engine/loop-guard-synthesis.js";
import type { AgentMessage, ImageContent } from "../../engine/types.js";
import type { ChatSubmitOptions } from "../chat-loop.js";
import type { PathMessage } from "../message-path.js";
import { resolveFitOutputReserve } from "../output-reserve.js";
import {
	REPETITION_REPROMPT_NOTICE_KEY,
	repetitionRecoveryStage,
	repetitionRepromptMessages,
} from "../repetition-detector.js";
import {
	type LowerThinkingOptions,
	lowerThinkingLevel,
	planReasoningExhaustionRecovery,
	THINKING_LENGTH_RECOVERY_NOTICE_KEY,
	THINKING_LENGTH_STOP_NOTICE_KEY,
	thinkingLengthRecoveryMessages,
} from "../thinking-length-recovery.js";
import { reclassifyStallAbort } from "../turn-recovery.js";
import type { AgentRuntime, ChatLoopSubmitState } from "../turn-state.js";
import {
	detectOverflowFromState,
	detectTerminalFailureFromState,
	isThinkingOnlyLengthStop,
	THINKING_LENGTH_STOP_REASON,
} from "./messages.js";
import type { ChatLoopScope } from "./scope.js";
import type { SubmitCommit } from "./submit-commit.js";
import type { SubmitTurn } from "./submit-turn.js";

const ENGINE_ACTIVE_PROMPT_ERROR =
	"Agent is already processing a prompt. Use steer() or followUp() to queue messages, or wait for completion.";

const ACTIVE_PROMPT_NOTICE =
	"[PanCode] another response was already active, so this response could not start. Wait for it to finish, then submit again.";

function operatorFacingEngineError(message: string): string {
	return message.includes(ENGINE_ACTIVE_PROMPT_ERROR) ? ACTIVE_PROMPT_NOTICE : message;
}

/** Combine catalog `model.thinkingLevelMap`, route quirks, route control, and format/harmony for wire-distinct lowering. */
function recoveryLowerThinkingOptions(agentRuntime: AgentRuntime): LowerThinkingOptions {
	const modelMap = (
		agentRuntime.agent.state.model as {
			thinkingLevelMap?: Partial<Record<ThinkingLevel, string | null>>;
		}
	).thinkingLevelMap;
	const modelRuntime = agentRuntime.runtimeResolution.modelRuntime;
	const quirks = modelRuntime.quirks;
	const quirkMap = quirks?.thinking?.effortByLevel;
	const effortByLevel = modelMap || quirkMap ? { ...(modelMap ?? {}), ...(quirkMap ?? {}) } : undefined;
	const harmony = modelRuntime.response.parser === "harmony" || modelRuntime.capabilities.thinkingFormat === "harmony";
	const thinkingFormat = harmony ? "harmony" : modelRuntime.capabilities.thinkingFormat;
	return {
		...(effortByLevel ? { effortByLevel } : {}),
		routeControl: modelRuntime.routeControl,
		...(quirks ? { quirks } : {}),
		...(harmony ? { harmony: true } : {}),
		...(thinkingFormat ? { thinkingFormat } : {}),
	};
}

/** What `submit` hands its prompt run: the admitted turn's runtime, the prompt it sends and the commit that records it. */
interface SubmitRunInput {
	options: ChatSubmitOptions;
	admissionCurrent: () => boolean;
	pathMessage: PathMessage | null;
	agentRuntime: AgentRuntime;
	runtimePromptText: string;
	images: ImageContent[] | undefined;
	/** Appends and draws the turn; synchronous unless the append created the session (see `SubmitCommitter`). */
	commit: () => SubmitCommit | null | Promise<SubmitCommit | null>;
}

/**
 * Runs one admitted turn's prompt and its in-turn recoveries: the locked-synthesis answer, the repetition and
 * thinking-length re-prompts, compact-and-retry on overflow and the transient retry chain, whether the engine
 * settled on a failure or threw. Every exit returns into `submit`'s settlement.
 */
export async function runSubmittedTurn(
	loop: ChatLoopScope,
	state: ChatLoopSubmitState,
	turn: SubmitTurn,
	input: SubmitRunInput,
): Promise<void> {
	const { context, deps, emitNotice, messagePath, queues, recordRecovery, recovery } = loop;
	const { options, admissionCurrent, pathMessage, agentRuntime, runtimePromptText, images } = input;
	// A recovery sends another request without passing through submit's autonomy admission.
	const capBlocksRecovery = (): boolean => {
		const stop = state.boundaryStop;
		if (stop?.abortReason === AUTONOMOUS_CAP_REASON) {
			state.boundaryStop = null;
			loop.late.api.cancel(stop);
			return true;
		}
		return (deps.autonomy?.halted() ?? null) !== null;
	};
	// A failure before the turn is committed is the submit's own, not an engine failure for recovery to read.
	let committed = false;
	const startPrompt = (userTurnId: string | null): Promise<void> => {
		// A held queue waits for the prompt's first slot; a framed batch is this prompt itself.
		turn.promptStarted = true;
		state.queueSessionId = loop.late.api.getSessionId();
		if (pathMessage) messagePath.prompted(pathMessage);
		else if (options.queuedBatch !== undefined)
			for (const entry of options.queuedBatch.entries)
				messagePath.prompted({ id: entry.id, submittedAt: entry.enqueuedAt });
		queues.handOverBeforePrompt(agentRuntime.agent, {
			keepOperatorHold:
				options.machineTurn !== undefined ||
				(options.origin !== undefined && options.operatorAuthored !== true) ||
				options.requestContinuation === true,
			// A separately submitted prompt takes the unheld steers along; queued mail sent as a prompt is its own batch.
			deliverPendingSteers: options.queuedBatch === undefined && options.queued === undefined,
		});
		if (userTurnId) context.commitSessionPosture(agentRuntime, userTurnId);
		try {
			options.onAdmitted?.();
		} catch {
			// Admission observers are bookkeeping only and cannot affect the turn.
		}
		// `onAdmitted` runs synchronously and may itself cancel this turn (a machine turn's owner retiring it), so
		// admission is read again before the prompt starts, still with no yield in between.
		if (!admissionCurrent()) return Promise.resolve();
		state.routeMoveSeat = true;
		return agentRuntime.agent.prompt(runtimePromptText, images);
	};
	try {
		if (!admissionCurrent()) return;
		// The admission check, the append, the transcript emit, `promptStarted` and `agent.prompt` run with no yield
		// between them, so a turn whose admission is lost (a stop, a session change) is never recorded nor shown.
		await queues.markPersistedUserEcho(runtimePromptText, () => {
			if (!admissionCurrent()) return Promise.resolve();
			const commit = input.commit();
			if (commit instanceof Promise)
				// Only a submit whose append created the session waits here, for that session's writer (#434).
				return commit.then((landed) => {
					if (landed === null) return undefined;
					committed = true;
					return admissionCurrent() ? startPrompt(landed.userTurnId) : undefined;
				});
			if (commit === null) return Promise.resolve();
			committed = true;
			return startPrompt(commit.userTurnId);
		});
		if (!committed) return;
		state.routeMoveSeat = false;
		if (
			admissionCurrent() &&
			state.synthesisToolLock &&
			state.activeInterruptReason === null &&
			isLockedSynthesisFallbackOnly(agentRuntime.agent.state.messages.at(-1)) &&
			!capBlocksRecovery()
		) {
			// Deliver the pair atomically. The normal follow-up queue drains one
			// message at a time; queuing these separately creates an extra round
			// with an unanswered synthetic tool call.
			emitNotice("[PanCode] Recovering a final answer once; tools remain disabled.");
			const model = agentRuntime.agent.state.model;
			await agentRuntime.agent.prompt(
				recordRecovery(
					"synthesis-recovery",
					lockedSynthesisRepromptMessages(1, {
						provider: model.provider,
						api: model.api,
						model: model.id,
					}),
				),
			);
		}
		// The repetition check stopped a looping stream. The stopped reply is replaced by a nudge and the model
		// runs again, at most twice per operator turn (`repetitionRecoveryStage`): a plain nudge that keeps the
		// request, then, when that run is stopped too, a changed request with a firmer instruction and thinking one
		// step lower (SC-5). An operator's Esc in the same window wins. The stopped reply already carries the
		// reason (turn-runtime), so a stop with no recovery left ends the turn on it.
		for (
			let stage = repetitionRecoveryStage(state);
			stage !== null && admissionCurrent();
			stage = repetitionRecoveryStage(state)
		) {
			const turnId = state.activeUserTurnId;
			const stoppedFor = state.repetitionAbortReason;
			if (turnId === null || stoppedFor === null || capBlocksRecovery()) break;
			state.repetitionRepromptStages = stage;
			state.repetitionRepromptTurnId = turnId;
			state.repetitionAbortReason = null;
			const last = agentRuntime.agent.state.messages.at(-1);
			// The looping reply is in the ledger; replaying it would resend the loop.
			const stopped =
				last?.role === "assistant" && (last as { stopReason?: unknown }).stopReason === "aborted" ? last : undefined;
			if (stopped) agentRuntime.agent.state.messages = agentRuntime.agent.state.messages.slice(0, -1);
			const priorLevel = agentRuntime.agent.state.thinkingLevel;
			const recoveryLevel =
				stage === 1
					? priorLevel
					: lowerThinkingLevel(
							priorLevel,
							agentRuntime.runtimeResolution.modelRuntime.thinking,
							recoveryLowerThinkingOptions(agentRuntime),
						);
			emitNotice(
				stage === 1
					? "[PanCode] Asking the model to act or answer instead of repeating."
					: recoveryLevel === priorLevel
						? "[PanCode] The model repeated itself again; asking once more with a firmer instruction."
						: // The operator's level, not the route's clamp of it, as the thinking-length recovery says.
							`[PanCode] The model repeated itself again; asking once more with a firmer instruction, with thinking ${recoveryLevel} instead of ${agentRuntime.runtimeResolution.requestedThinkingLevel}.`,
				"warning",
				REPETITION_REPROMPT_NOTICE_KEY,
			);
			const model = agentRuntime.agent.state.model;
			if (recoveryLevel !== priorLevel && !effortChangeKeepsCache(model)) context.noteColdReason("thinking_change");
			agentRuntime.agent.state.thinkingLevel = recoveryLevel;
			try {
				await agentRuntime.agent.prompt(
					recordRecovery(
						"repetition-recovery",
						repetitionRepromptMessages({ provider: model.provider, api: model.api, model: model.id }, stoppedFor, stage),
						stopped,
					),
				);
			} finally {
				agentRuntime.agent.state.thinkingLevel = priorLevel;
			}
		}
		// The output cap ran out while the model was still thinking. Once per
		// operator turn the cut-off reply is dropped and replaced by a concise
		// reminder, lowering effort or raising the per-request output cap when
		// headroom allows (or issuing one bounded reprompt at route bounds).
		// A second exhaustion in the same turn escalates without another retry.
		if (
			admissionCurrent() &&
			state.activeInterruptReason === null &&
			isThinkingOnlyLengthStop(agentRuntime.agent.state.messages.at(-1))
		) {
			const turnId = state.activeUserTurnId;
			let escalatedDirectly = false;
			if (turnId !== null) {
				const priorRetries = state.thinkingLengthRecoveryTurnId === turnId ? 1 : 0;
				const model = agentRuntime.agent.state.model;
				const priorLevel = agentRuntime.agent.state.thinkingLevel;
				const origin = { provider: model.provider, api: model.api, model: model.id };
				// Size headroom on the actual reminder-bearing retry request after dropping
				// the cut-off reply, using the provider-measured input pin when present.
				const priorMessages = agentRuntime.agent.state.messages;
				const retryMessages = priorMessages.slice(0, -1);
				const raiseCapReminder = thinkingLengthRecoveryMessages(origin, "raise-cap");
				const retryMessagesWithReminder = [...retryMessages, ...raiseCapReminder];
				let anchoredBase: number | null = null;
				let anchoredRetry: number | null = null;
				if (context.anchoredInputTokens) {
					try {
						agentRuntime.agent.state.messages = retryMessages;
						anchoredBase = context.anchoredInputTokens(agentRuntime);
						agentRuntime.agent.state.messages = retryMessagesWithReminder;
						anchoredRetry = context.anchoredInputTokens(agentRuntime);
					} finally {
						agentRuntime.agent.state.messages = priorMessages;
					}
				}
				const baseContext = {
					systemPrompt: agentRuntime.agent.state.systemPrompt,
					messages: retryMessages,
					tools: agentRuntime.agent.state.tools,
				};
				const retryContext = {
					...baseContext,
					messages: retryMessagesWithReminder,
				};
				const effectiveWindow =
					agentRuntime.runtimeResolution.contextWindowDetails.effectiveContextWindow > 0
						? agentRuntime.runtimeResolution.contextWindowDetails.effectiveContextWindow
						: model.contextWindow;
				const capabilityMaxTokens = agentRuntime.runtimeResolution.capabilityDecisions?.maxTokens;
				const effectiveModelMaxTokens =
					typeof capabilityMaxTokens === "number" && Number.isFinite(capabilityMaxTokens) && capabilityMaxTokens > 0
						? model.maxTokens > 0
							? Math.min(model.maxTokens, capabilityMaxTokens)
							: capabilityMaxTokens
						: model.maxTokens;
				const sizingModel = {
					...model,
					...(effectiveWindow > 0 && effectiveWindow !== model.contextWindow ? { contextWindow: effectiveWindow } : {}),
					...(effectiveModelMaxTokens > 0 && effectiveModelMaxTokens !== model.maxTokens
						? { maxTokens: effectiveModelMaxTokens }
						: {}),
				};
				const pinnedBaseInput = anchoredBase ?? estimateInputTokensFromContext(baseContext);
				const pinnedRetryInput = anchoredRetry ?? estimateInputTokensFromContext(retryContext);
				const pinnedBaseOptions = anchoredBase !== null ? { pancodeInputTokens: anchoredBase } : undefined;
				const pinnedRetryOptions = anchoredRetry !== null ? { pancodeInputTokens: anchoredRetry } : undefined;
				const anchoredBaseContext = anchorContextAtInputTokens(baseContext, pinnedBaseInput);
				const anchoredRetryContext = anchorContextAtInputTokens(retryContext, pinnedRetryInput);
				// Pi omits max_output_tokens on ChatGPT sign-in (any non-sk- token on public
				// openai-responses), and APIs outside establishesMainTurnWireCap use Pi's
				// model.maxTokens default rather than PanCode's chat cap. Conservatively decline
				// raise-cap whenever the prior wire cap cannot be established.
				const lastAuth = agentRuntime.lastAuthResolution;
				const chatGptOAuthOmitsCap =
					model.api === "openai-responses" &&
					model.provider === "openai" &&
					model.baseUrl === "https://api.openai.com/v1" &&
					(lastAuth?.source === "stored-oauth" || lastAuth?.apiKey === undefined || !lastAuth.apiKey.startsWith("sk-"));
				const canEstablishPriorCap = establishesMainTurnWireCap(sizingModel) && !chatGptOAuthOmitsCap;
				const actualSentCap = canEstablishPriorCap
					? Math.max(
							resolvedWireMaxTokens(model, anchoredBaseContext, pinnedBaseOptions),
							resolvedWireMaxTokens(sizingModel, anchoredBaseContext, pinnedBaseOptions),
						)
					: null;
				const boundWindow =
					model.contextWindow > 0 && effectiveWindow > 0
						? Math.min(model.contextWindow, effectiveWindow)
						: effectiveWindow > 0
							? effectiveWindow
							: model.contextWindow;
				// A hosted model's unknown window is no bound; a local server's unreported one may already be full.
				const unboundedWindow = !(boundWindow > 0) && agentRuntime.runtimeResolution.runtimeTier === "cloud";
				const remainingContext = !canEstablishPriorCap
					? 0
					: unboundedWindow
						? effectiveModelMaxTokens
						: knownRemainingContextTokens(sizingModel, retryContext, pinnedRetryOptions, boundWindow);
				const lowerOptions = recoveryLowerThinkingOptions(agentRuntime);
				let plan = planReasoningExhaustionRecovery({
					currentLevel: priorLevel,
					thinking: agentRuntime.runtimeResolution.modelRuntime.thinking,
					...lowerOptions,
					currentCap: actualSentCap,
					modelMaxTokens: effectiveModelMaxTokens,
					remainingContextTokens: remainingContext,
					priorRetries,
				});
				if (plan.action === "raise-cap" && actualSentCap !== null) {
					const candidateOptions = {
						...(pinnedRetryOptions ?? {}),
						pancodeMaxOutputTokens: plan.nextCap,
					};
					const wireCap = Math.min(
						resolvedWireMaxTokens(model, anchoredRetryContext, candidateOptions),
						resolvedWireMaxTokens(sizingModel, anchoredRetryContext, candidateOptions),
					);
					const finalOptions = {
						...(pinnedRetryOptions ?? {}),
						pancodeMaxOutputTokens: wireCap,
					};
					const shortfall =
						outputBudgetShortfall(model, anchoredRetryContext, finalOptions) ??
						outputBudgetShortfall(sizingModel, anchoredRetryContext, finalOptions);
					const fitsAdmission =
						unboundedWindow ||
						requestFits(pinnedRetryInput, resolveFitOutputReserve(agentRuntime, pinnedRetryInput, wireCap), boundWindow);
					if (wireCap > actualSentCap && shortfall === null && fitsAdmission) {
						plan = { ...plan, nextCap: wireCap };
					} else {
						plan = {
							action: "reprompt",
							reason:
								"raised output cap would not fit remaining context after reminder; asking once to act or answer concisely",
						};
					}
				}
				if (plan.action === "escalate") {
					escalatedDirectly = true;
					emitNotice(THINKING_LENGTH_STOP_REASON, "error", THINKING_LENGTH_STOP_NOTICE_KEY);
				} else {
					if (capBlocksRecovery()) return;
					state.thinkingLengthRecoveryTurnId = turnId;
					// The cut-off reply is in the ledger; replaying it would resend the deliberation.
					const stopped = priorMessages.at(-1);
					agentRuntime.agent.state.messages = retryMessages;
					if (plan.action === "lower-effort") {
						emitNotice(
							`[PanCode] The model ran out of output while thinking; retrying once with thinking ${plan.nextLevel} instead of ${agentRuntime.runtimeResolution.requestedThinkingLevel}.`,
							"warning",
							THINKING_LENGTH_RECOVERY_NOTICE_KEY,
						);
						if (!effortChangeKeepsCache(model)) context.noteColdReason("thinking_change");
						agentRuntime.agent.state.thinkingLevel = plan.nextLevel;
						try {
							await agentRuntime.agent.prompt(
								recordRecovery("thinking-length-recovery", thinkingLengthRecoveryMessages(origin, "lower-effort"), stopped),
							);
						} finally {
							agentRuntime.agent.state.thinkingLevel = priorLevel;
						}
					} else if (plan.action === "raise-cap") {
						emitNotice(
							`[PanCode] The model ran out of output while thinking; retrying once with output cap raised to ${plan.nextCap} tokens.`,
							"warning",
							THINKING_LENGTH_RECOVERY_NOTICE_KEY,
						);
						state.thinkingLengthRecoveryMaxOutputTokens = plan.nextCap;
						try {
							await agentRuntime.agent.prompt(recordRecovery("thinking-length-recovery", raiseCapReminder, stopped));
						} finally {
							state.thinkingLengthRecoveryMaxOutputTokens = null;
						}
					} else {
						emitNotice(
							"[PanCode] The model ran out of output while thinking; asking it once to act or answer.",
							"warning",
							THINKING_LENGTH_RECOVERY_NOTICE_KEY,
						);
						await agentRuntime.agent.prompt(
							recordRecovery("thinking-length-recovery", thinkingLengthRecoveryMessages(origin, "reprompt"), stopped),
						);
					}
				}
			}
			if (
				!escalatedDirectly &&
				admissionCurrent() &&
				state.activeInterruptReason === null &&
				isThinkingOnlyLengthStop(agentRuntime.agent.state.messages.at(-1))
			)
				emitNotice(THINKING_LENGTH_STOP_REASON, "error", THINKING_LENGTH_STOP_NOTICE_KEY);
		}
		// The engine loop does NOT throw on provider failures:
		// it pushes an assistant message with stopReason="error" and
		// errorMessage="<provider text>" onto state.messages, sets
		// state.errorMessage, emits agent_end, and resolves normally.
		// The overflow-recovery heuristic must inspect the state after
		// a resolve, not only the catch arm.
		if (!admissionCurrent()) return;
		const overflowPostResolve = detectOverflowFromState(agentRuntime.agent);
		if (overflowPostResolve) {
			await recovery.runCompactAndRetry(agentRuntime, runtimePromptText, overflowPostResolve, images);
		} else {
			const settled = detectTerminalFailureFromState(agentRuntime.agent);
			if (settled) {
				if (state.toolProseAbortReason && settled.message) {
					(settled.message as { errorMessage?: string }).errorMessage = state.toolProseAbortReason;
				}
				// A stalled stream settles here, not in the catch arm: the engine's
				// runWithLifecycle swallows the abort and resolves with an aborted
				// assistant message. Reclassify before the ladder's gate so the
				// watchdog's abort retries and an operator cancel still does not.
				const failure = reclassifyStallAbort(state, settled);
				recovery.ensureFailureVisibleAndPersisted(failure);
				await recovery.runTransientRetryChain(agentRuntime, runtimePromptText, failure, state.runEvidence.attempt());
			}
		}
	} catch (err) {
		if (!committed) throw err;
		if (!admissionCurrent()) return;
		// Genuine throws (network, abort, pre-stream bugs) still land
		// here. The heuristic is the same so a thrown overflow still
		// routes through compact-retry.
		const overflow = toContextOverflowError(err);
		if (!overflow) {
			const message = state.toolProseAbortReason ?? (err instanceof Error ? err.message : String(err));
			const classification = classifyRecoveryFailure({
				message,
				runtimeId: agentRuntime.runtimeId,
				contextOverflow: false,
				hasAttemptOutput: recoveryAttemptHasOutput(state.runEvidence.attempt()),
				cause: err,
				...(typeof err === "object" && err !== null && "status" in err ? { status: err.status } : {}),
			});
			if (
				isRetryableRecoveryFailure(classification) ||
				classification.kind === "auth" ||
				recovery.waitsOutRateLimit(classification)
			) {
				const failureMessage = {
					role: "assistant",
					content: [{ type: "text", text: "" }],
					stopReason: "error",
					errorMessage: message,
					timestamp: Date.now(),
				} as AgentMessage;
				const handled = await recovery.runTransientRetryChain(
					agentRuntime,
					runtimePromptText,
					{
						stopReason: "error",
						errorMessage: message,
						message: failureMessage,
					},
					undefined,
					classification,
				);
				if (handled) return;
			}
			emitNotice(operatorFacingEngineError(message));
			return;
		}
		await recovery.runCompactAndRetry(agentRuntime, runtimePromptText, overflow, images);
	}
}
