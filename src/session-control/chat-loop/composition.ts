// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { stripPlanCloseOptions } from "../../core/plan-request.js";
import type { ToolName } from "../../core/tool-names.js";
import { followMainPeerData, normalizeLedgerId } from "../../domains/agentives/index.js";
import { requestFits } from "../../domains/context/budget/request-fit.js";
import { acceptsImageInput, runtimeConnectionSnapshot } from "../../domains/providers/index.js";
import { AUTONOMOUS_CAP_REASON, BUDGET_ROLL_REASON } from "../../domains/safety/index.js";
import { foldTaskBoard } from "../../domains/session/index.js";
import { countImageBlocks } from "../../engine/image-context.js";
import type { AgentEvent, AgentMessage, EngineModel } from "../../engine/types.js";
import type { TurnFailureRecord } from "../../lib/turn-control/outcome.js";
import { resolveSessionTools } from "../../tools/agent-tools.js";
import type { ChatLoopEvent, RouteMoveFit, RouteMoveWait } from "../chat-loop.js";
import { createHostInserts } from "../host-inserts.js";
import { createMailDelivery } from "../mail-delivery.js";
import { createMessagePath } from "../message-path.js";
import { createOperatorMemory } from "../operator-memory.js";
import { resolveFitOutputReserve } from "../output-reserve.js";
import { repetitionRecoveryForecast, repetitionRecoveryStage } from "../repetition-detector.js";
import { createSemanticSessionTitleController } from "../semantic-session-title.js";
import { hasBoundSystemOneEngine, triageSettingsView } from "../steering-triage.js";
import { compactCommandHint } from "../surface-hints.js";
import { createTurnMiddleware } from "../turn-middleware.js";
import { createTurnOutcomeCollector } from "../turn-outcome-collector.js";
import { createTurnPersistence } from "../turn-persistence.js";
import { createTurnQueues, heldQueueNotice } from "../turn-queues.js";
import { createTurnRecovery, type MovedRoute, type RetryForecast, rewriteStallAbortMessage } from "../turn-recovery.js";
import type { AssistantDeltaEvent } from "../turn-runtime/types.js";
import type { AgentRuntime, ChatLoopCompositionState, ChatLoopConnection } from "../turn-state.js";
import { createChatLoopTurnContext } from "./compose-context.js";
import { createChatLoopContinuity } from "./compose-continuity.js";
import { createChatLoopTurnRuntime } from "./compose-runtime.js";
import {
	explainInterruptedAssistant,
	isThinkingOnlyLengthStop,
	nameMissingCredentialRemedy,
	terminalFailureFromAssistantMessage,
	toolSignatureFromState,
} from "./messages.js";
import type { ChatLoopBase } from "./scope.js";

/** The chat loop's module composition: builds the turn modules over the shared state and returns them. */
export function createChatLoopComposition(loop: ChatLoopBase, state: ChatLoopCompositionState) {
	const {
		currentToolInvokeOptions,
		deps,
		emit,
		emitFooterNotice,
		emitNotice,
		headlessObservation,
		middlewareToolChoice,
		missingOutputs,
		retrySettings,
	} = loop;
	// --- module composition -------------------------------------------------

	const messagePath = createMessagePath({
		sessionId: () => deps.session?.current()?.id ?? null,
		turnId: () => state.activeUserTurnId ?? state.lastTurnId ?? null,
	});
	const queues = createTurnQueues({
		state,
		emitQueueUpdateEvent: (messages) => emit({ type: "queue_update", messages }),
		emitQueueHeld: (count) =>
			emit({ type: "notice", level: "info", surface: "transcript", text: heldQueueNotice(count), heldQueue: { count } }),
		emitQueueDropped: (texts) =>
			emit({
				type: "notice",
				level: "warning",
				surface: "transcript",
				text: `[PanCode] the session changed; not sent: ${texts.join(" | ")}`,
				queueDropped: { texts },
			}),
		emitQueuedUserTurn: (delivery) =>
			emit({
				type: "queued_user_turn",
				text: delivery.text,
				kind: delivery.kind,
				clientOwnedPrompt: false,
				...(delivery.display ? { display: delivery.display } : {}),
				...(delivery.origin !== undefined ? { origin: delivery.origin } : {}),
				...(delivery.members !== undefined && delivery.members.length > 0 ? { members: [...delivery.members] } : {}),
			}),
		emitNotice,
		currentSessionId: () => deps.session?.current()?.id ?? null,
		shouldDelayMailWake: () =>
			hasBoundSystemOneEngine(triageSettingsView(deps.getSettings(), deps.providers), deps.systemOne),
		// The loop's own resubmits (stranded steers, continuation requests) run
		// from submit's finally and bypass the admission gate: an interrupt that
		// holds the gate while awaiting that same run would otherwise deadlock.
		submit: (text, options) => loop.late.submitTracked(text, options),
		onEvent: (event) => {
			if (event.type === "delivered") state.operatorSpokeAt = Date.now();
			messagePath.queueEvent(event);
		},
	});

	const hostInserts = createHostInserts({
		session: deps.session,
		readSessionEntries: deps.readSessionEntries,
		leaf: () => state.lastTurnId,
	});
	const middleware = createTurnMiddleware({
		memoryContentGuard: deps.memoryCommitBridge?.isContentCurrent,
		hostInserts,
		state,
		middleware: deps.middleware,
		toolRegistry: deps.toolRegistry,
		session: deps.session,
		middlewareToolChoice,
		emitNotice: (text, level, source) => emitNotice(text, level, undefined, undefined, source),
		emitFooterNotice,
		bus: deps.bus,
		stepTurnEnd: () => loop.late.stepTurnEnd(),
		hostCompletionFacts: () => [
			...(headlessObservation?.stopped() === true ? (["observation_budget"] as const) : []),
			...(deps.hostCompletionFacts?.() ?? []),
		],
		missingOutputs,
		suppressFirings: (firingIds) => outcomeCollector.suppressFirings(firingIds),
		queueHostMessage: (text, source, rule) => queues.queueHostMessage(text, source, rule),
	});
	// Messages agents address to main on this session's ledger wait for the running turn's next boundary (bind c).
	const detachLedgerPeerData = followMainPeerData(
		() => {
			const sessionId = deps.session?.current()?.id;
			return sessionId === undefined ? null : normalizeLedgerId(sessionId);
		},
		(deliveries) => {
			queues.queuePeerData(deliveries);
		},
	);
	// Mail other sessions send this one: a fresh turn when idle, the follow-up or steering queue when busy. Only what
	// this seam steers wakes a waiting tool as the operator's own steer does; its follow-ups never do.
	const detachMail = createMailDelivery({
		teamRoutes: deps.teamRoutes,
		sessionId: () => deps.session?.current()?.id ?? null,
		sessionCreatedAt: () => deps.session?.current()?.createdAt ?? null,
		sessionFresh: () => {
			const meta = deps.session?.current();
			return meta !== null && meta !== undefined && meta.hasModelTurn !== true && (meta.messageCount ?? 0) === 0;
		},
		readEntries: () => deps.session?.readEntries() ?? [],
		api: () => loop.late.api,
		isStreaming: () => state.phase.kind === "streaming",
		isTurnActive: () => state.phase.kind === "streaming" || state.phase.kind === "preparing",
		isCancelling: () => state.submitOwner?.signal.aborted === true || state.activeInterruptReason !== null,
		queueFollowUp: (text, origin) => queues.queueFollowUp(text, undefined, { origin })?.id ?? null,
		steer: (text, origin, interruptCommand) =>
			queues.steer(text, undefined, {
				origin,
				wakesWaits: true,
				...(interruptCommand === true ? { interruptCommand: true } : {}),
			})?.id ?? null,
		headless: deps.headless === true,
		emitNotice: (text) => emitNotice(text, "warning"),
	});
	const detachPeerData = (): void => {
		detachLedgerPeerData();
		detachMail();
	};
	// A reminder an after_tool rule emits for this session's call rides the next tool-batch boundary (X6).
	const detachBoundaryReminders = deps.toolRegistry?.onToolBoundaryReminders?.((reminders, input) => {
		if (input.sessionId === undefined || input.sessionId === deps.session?.current()?.id)
			middleware.applyToolBoundaryReminders(reminders);
	});

	try {
		// The one deferred reminder producer is task memory, and the one deferred notice producer is the watchdog.
		deps.registerDeferredReminderSink?.((message, isCurrent) =>
			middleware.injectDeferredReminder(message, "advisory", isCurrent, "memory"),
		);
		deps.registerDeferredNoticeSink?.(middleware.emitDeferredNotice);
	} catch {
		// A background observer losing its delivery path must not stop the loop
		// from starting; it simply stays silent.
	}
	const operatorMemory = createOperatorMemory({
		store: deps.operatorMemory,
		session: deps.session,
		parentTurnId: () => state.lastTurnId,
		headless: deps.headless === true,
		emit: (report) =>
			emit({
				type: "notice",
				level: report.level,
				surface: "transcript",
				text: report.text,
				...(report.chip ? { memory: report.chip } : {}),
			}),
	});
	const readTitleSnapshot = (): { activeTasks: readonly string[]; recentTools: readonly string[] } => {
		try {
			// Read the current session file directly (no reconciliation) once per title attempt,
			// and scan backward over at most the last 80 entries for the newest taskLedger snapshot + 3 recent tools.
			const entries = deps.session?.readEntries() ?? [];
			const start = Math.max(0, entries.length - 80);
			let activeTasks: readonly string[] = [];
			let foundBoard = false;
			const recentTools: string[] = [];
			for (let index = entries.length - 1; index >= start; index -= 1) {
				const entry = entries[index];
				if (!entry) continue;
				if (!foundBoard && entry.kind === "taskLedger") {
					const board = foldTaskBoard([entry]);
					if (board && board.tasks.length > 0) {
						activeTasks = board.tasks
							.filter((task) => task.status !== "completed")
							.slice(0, 3)
							.map((task) => task.title);
					}
					foundBoard = true;
				} else if (recentTools.length < 3) {
					if (entry.kind === "message" && entry.role === "tool_result") {
						const name = (entry.payload as { toolName?: unknown } | null)?.toolName;
						if (typeof name === "string" && name.length > 0) recentTools.push(name);
					} else if (entry.kind === "bashExecution") {
						recentTools.push("bash");
					}
				}
				if (foundBoard && recentTools.length >= 3) break;
			}
			return { activeTasks, recentTools };
		} catch {
			return { activeTasks: [], recentTools: [] };
		}
	};
	const semanticTitle = createSemanticSessionTitleController({
		store: deps.operatorMemory,
		session: deps.session,
		bus: deps.bus,
		headless: deps.headless === true,
		getTitleSnapshot: readTitleSnapshot,
	});
	const context = createChatLoopTurnContext(loop, state, { hostInserts, operatorMemory, middleware });

	const continuity = createChatLoopContinuity(loop, state, context);

	const persistence = createTurnPersistence({
		hostInserts,
		getToolOwner: (name) => deps.toolRegistry?.get(name as ToolName)?.sourceInfo?.owner,
		state,
		session: deps.session,
		...(deps.beforeTurnRecorded ? { beforeTurnRecorded: deps.beforeTurnRecorded } : {}),
		readSessionEntries: deps.readSessionEntries,
		getSettings: deps.getSettings,
		middlewareToolChoice,
		consumePersistedEcho: (text) => queues.consumePersistedEcho(text),
		removeQueuedMirrorEntry: (message, text) => {
			const batch = queues.acknowledgeInjected(message, text);
			if (batch === null) return undefined;
			const entry = batch.peer ? batch.entries[0] : undefined;
			const origin = entry?.origin;
			const operatorAuthored = origin !== undefined && entry?.operatorAuthored === true;
			return {
				kind: batch.kind,
				...(origin !== undefined ? { origin } : {}),
				...(operatorAuthored ? { operatorAuthored: true } : {}),
				...(batch.peer
					? entry?.display?.text !== undefined
						? { displayText: entry.display.text }
						: {}
					: { displayText: batch.displayText, queuedMembers: batch.members }),
			};
		},
		promptCachePayloadForAssistant: (...args) => context.promptCachePayloadForAssistant(...args),
		emitNotice: (text, level, key) => emitNotice(text, level, key),
		telemetry: deps.telemetry,
	});
	const outcomeCollector = deps.turnOutcomeCollector ?? createTurnOutcomeCollector();
	if (deps.turnOutcomeCollector === undefined) deps.middlewareRegistrar?.registerHook(outcomeCollector);
	/** Settles every firing that costs a round, against the requests and typed facts that follow it (memory design 4.1). */
	const detachOutcomeLedger = deps.bus
		? outcomeCollector.attachLedger(
				deps.bus,
				() => deps.session?.current()?.id,
				() => middleware.heldFirings(),
			)
		: null;

	/**
	 * A recovery exchange is a durable insert (F13): the record holds the exact pair, stands for the stopped reply
	 * the live history drops and for the row the event path writes for the host-authored call, so a rebuild sends
	 * what the recovery request sent. Pi pushes the pair itself, so this only writes.
	 */
	const recordRecovery = (
		source: "repetition-recovery" | "thinking-length-recovery" | "synthesis-recovery",
		messages: ReadonlyArray<AgentMessage>,
		stopped?: AgentMessage,
	): AgentMessage[] => {
		const stoppedRow = stopped !== undefined ? persistence.rowIdOf(stopped) : undefined;
		const replaces = [
			...(stoppedRow !== undefined ? [stoppedRow] : []),
			...messages.filter((message) => message.role === "assistant").map((message) => hostInserts.reserveRowId(message)),
		];
		hostInserts.record(source, messages, { replaces, ...(stoppedRow !== undefined ? { exclude: [stoppedRow] } : {}) });
		return [...messages];
	};
	const currentTurnFailure = (): TurnFailureRecord | undefined => state.terminalTurnFailure;
	// An automatic retry sends another request without passing through submit's autonomy admission.
	const isAutonomyCapBlocked = (): boolean =>
		state.boundaryStop?.abortReason === AUTONOMOUS_CAP_REASON || (deps.autonomy?.halted() ?? null) !== null;
	const blockRecoveryForCap = (): boolean => {
		const stop = state.boundaryStop;
		if (stop?.abortReason === AUTONOMOUS_CAP_REASON) {
			state.boundaryStop = null;
			loop.late.api.cancel(stop);
			return true;
		}
		return (deps.autonomy?.halted() ?? null) !== null;
	};
	const recovery = createTurnRecovery({
		auth: deps.providers.auth,
		isYolo: () => (deps.getAutonomy?.() ?? deps.getSettings().safety.autonomy) === "yolo",
		isCapBlocked: isAutonomyCapBlocked,
		blockRetryForCap: blockRecoveryForCap,
		turnSignal: () => state.submitOwner?.signal,
		turnIdentity: () => state.submitGeneration,
		state,
		persistence,
		context,
		retrySettings,
		applyRouteMove: (runtime) => applyRouteMove(runtime),
		markPersistedUserEcho: (text, prompt) => queues.markPersistedUserEcho(text, prompt),
		emitRetryStatus: (status) => {
			if (status.phase === "retrying") state.turnRetryAttempts += 1;
			emit({ type: "retry_status", status });
		},
		emitFailureMessage: (message) => {
			const forecast = state.runtime ? recovery.forecastRetry(state.runtime, message) : null;
			emit({ type: "message_end", message, ...(forecast ? { retryPending: forecast } : {}) });
		},
		emitNotice,
		compactCommand: () => compactCommandHint(deps.headless === true, deps.session?.current()?.id),
	});
	const movedRoute = (route: { connectionId: string; wireModelId: string }): MovedRoute => ({
		connectionId: route.connectionId,
		modelId: route.wireModelId,
	});
	/**
	 * Everything a submit binds to its route before the first call, done again for the next one: a next-turn switch
	 * recompiles for the new route on its way out, and a moved request has to arrive with what that route was told.
	 */
	const applyRouteMove = async (runtime: AgentRuntime): Promise<{ from: MovedRoute; to: MovedRoute } | null> => {
		const connection = state.routeMove;
		state.routeMove = null;
		if (connection === null) return null;
		const from = movedRoute(runtime);
		turnRuntime.rebindRoute(connection);
		runtime.agent.state.tools = resolveSessionTools(
			runtime,
			deps.toolRegistry,
			currentToolInvokeOptions,
			turnRuntime.toolTelemetry,
			state.sessionToolLimits,
		);
		const compiled = await context.ensureSessionPrompt(runtime);
		context.logPromptCompileIfPending();
		// A request on another connection or wire model shares no cached prefix with the previous call's (#434).
		context.noteColdReason("model_changed");
		state.moveForeground?.(runtime);
		if (state.lastRunSnapshot) {
			const promptHash = compiled?.systemPromptHash ?? state.lastRunSnapshot.compiledPromptHash;
			Object.assign(state.lastRunSnapshot, {
				connectionId: runtime.connectionId,
				connectionUrl: runtime.runtimeResolution.connection.url ?? null,
				runtimeId: runtime.runtimeId,
				runtimeKind: runtime.runtimeResolution.runtimeKind,
				wireModelId: runtime.wireModelId,
				pricedBy: runtime.runtimeResolution.pricedBy,
				compiledPromptHash: promptHash,
				staticCompositionHash: promptHash,
				promptSignature: promptHash,
				toolSignature: toolSignatureFromState(runtime.agent.state.tools),
				runtimeResolution: runtimeConnectionSnapshot(runtime.runtimeResolution),
			});
		}
		return { from, to: movedRoute(runtime) };
	};
	const routeMoveWait = (): RouteMoveWait => {
		if (state.phase.kind !== "streaming") return "idle";
		// A pick already aborted the call, and this pick replaces where it goes.
		if (state.routeMove !== null) return "first-output";
		if (recovery.inRetryWait()) return "retry-wait";
		const wait = turnRuntime.callWait();
		return wait === "first-output" && !state.routeMoveSeat ? "elsewhere" : wait;
	};
	const routeFit = (candidate: { connection: ChatLoopConnection; model: EngineModel }): RouteMoveFit => {
		const runtime = state.runtime;
		if (!runtime) return { kind: "unresolved", reason: "the turn has no runtime yet" };
		const resolution = candidate.connection.runtimeResolution;
		if (
			state.routeMove === null &&
			runtime.connectionId === candidate.connection.connection.id &&
			runtime.runtimeId === candidate.connection.runtime.id &&
			runtime.wireModelId === candidate.connection.wireModelId
		)
			return { kind: "same" };
		const prompt = [...runtime.agent.state.messages].reverse().find((message) => message.role === "user");
		if (
			prompt !== undefined &&
			countImageBlocks([prompt]) > 0 &&
			!acceptsImageInput({ runtimeId: candidate.connection.runtime.id, vision: resolution.capabilityDecisions.vision })
		)
			return { kind: "images" };
		const inputTokens = context.refreshLiveBudget().inputTokens ?? 0;
		const window = resolution.contextWindowDetails.effectiveContextWindow;
		const outputTokens = resolveFitOutputReserve(
			{ runtimeResolution: resolution, agent: { state: { model: candidate.model } } },
			inputTokens,
		);
		// An unknown window is nothing to check against, and an overflow there still compacts and retries once.
		if (window > 0 && !requestFits(inputTokens, outputTokens, window))
			return { kind: "too-large", neededTokens: inputTokens + outputTokens, window };
		return { kind: "fits" };
	};
	/** Set between a retried attempt's `message_end` and the `agent_end` that closes that attempt. */
	let attemptRetryForecast: RetryForecast | null = null;
	const emitRuntimeEvent = (event: AgentEvent | AssistantDeltaEvent): void => {
		if (event.type === "agent_end" && attemptRetryForecast !== null) {
			Object.assign(event, { retryPending: attemptRetryForecast });
			attemptRetryForecast = null;
		}
		if (event.type === "message_end") {
			nameMissingCredentialRemedy(event.message, state.runtime?.runtimeResolution.connection);
			if (event.message.role === "assistant") {
				const terminal = terminalFailureFromAssistantMessage(event.message);
				if (terminal?.failure) {
					state.terminalTurnFailure = terminal.failure;
					state.providerRetryAttempts += terminal.failure.retryAttempts ?? 0;
				} else if (!terminal) state.terminalTurnFailure = undefined;
			}
			rewriteStallAbortMessage(state, event.message);
			explainInterruptedAssistant(event.message, state.activeInterruptReason);
			if (event.message.role === "assistant") {
				attemptRetryForecast = state.runtime ? recovery.forecastRetry(state.runtime, event.message) : null;
				// A reply the repetition check stopped, when a recovery follows, closes an attempt and not the turn (bt-48-1).
				const repetitionStage =
					attemptRetryForecast === null &&
					!isAutonomyCapBlocked() &&
					(event.message as { stopReason?: unknown }).stopReason === "aborted"
						? repetitionRecoveryStage(state)
						: null;
				if (repetitionStage !== null) attemptRetryForecast = repetitionRecoveryForecast(repetitionStage);
				// A thinking-only output-limit stop whose one recovery follows closes an attempt too, so the footer does not
				// read "Output limit" before the recovered turn's own outcome (f-repeat).
				else if (
					attemptRetryForecast === null &&
					!isAutonomyCapBlocked() &&
					state.activeInterruptReason === null &&
					state.activeUserTurnId !== null &&
					state.thinkingLengthRecoveryTurnId !== state.activeUserTurnId &&
					isThinkingOnlyLengthStop(event.message)
				)
					attemptRetryForecast = { attempt: 1, maxAttempts: 1, recovery: true };
				if (attemptRetryForecast !== null) Object.assign(event, { retryPending: attemptRetryForecast });
			}
			if (state.currentAskUserPolicy?.planOnly && event.message.role === "assistant") {
				for (const block of event.message.content) {
					if (block.type !== "text") continue;
					const clean = stripPlanCloseOptions(block.text);
					if (clean !== block.text) {
						block.text = clean;
						Object.assign(event, { lockedSynthesisSanitized: true });
					}
				}
			}
		}
		emit(event as ChatLoopEvent);
	};
	const requestBudgetRoll = (budget: "calls" | "observation"): void => {
		if (state.budgetRoll !== null || state.phase.kind !== "streaming") return;
		state.budgetRoll = budget;
		state.toolBudgetLock = true;
		const what = budget === "calls" ? "tool-call" : "observation";
		loop.late.api.cancel({
			reason: `[PanCode] Turn budget rolled: this turn reached its per-turn ${what} budget, and the work continues in a fresh turn because autonomy is yolo.`,
			source: "tool_budget",
			abortReason: BUDGET_ROLL_REASON,
			auditReason: `turn budget roll: ${what}`,
			atToolBoundary: true,
		});
	};
	const turnRuntime = createChatLoopTurnRuntime(loop, state, {
		hostInserts,
		continuity,
		queues,
		persistence,
		context,
		middleware,
		messagePath,
		outcomeCollector,
		emitRuntimeEvent,
	});
	// A fresh ledger and footer render before the first submit. Start the same
	// live capability probe that submit and resume use so those boot surfaces
	// refresh to the probed model window as soon as provider discovery lands.
	// The turn runtime coalesces the first submit onto this request, then its
	// connection and model TTL keeps later submits from repeating it.
	void turnRuntime.ensureLiveCapabilitiesForSelectedModel().catch(() => {});
	return {
		context,
		continuity,
		currentTurnFailure,
		detachBoundaryReminders,
		detachOutcomeLedger,
		detachPeerData,
		messagePath,
		middleware,
		operatorMemory,
		outcomeCollector,
		persistence,
		queues,
		recordRecovery,
		recovery,
		requestBudgetRoll,
		routeFit,
		routeMoveWait,
		semanticTitle,
		turnRuntime,
	};
}
