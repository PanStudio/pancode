// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { createRunCapCounter } from "../../core/turn-constraints.js";
import { AUTONOMOUS_CAP_REASON } from "../../domains/safety/autonomy-window.js";
import { cacheKeepalivePromptTokens } from "../../engine/cache-keepalive.js";
import type { MainRequestRecord } from "../../engine/in-prefix-summary.js";
import type { AgentEvent } from "../../engine/types.js";
import { requestCursorOf } from "../attempt-receipt.js";
import type { ContinuityController } from "../continuity-controller.js";
import type { HostInserts } from "../host-inserts.js";
import type { createMessagePath } from "../message-path.js";
import { continuityContextFromSession } from "../model-session-replay.js";
import type { TurnContext } from "../turn-context.js";
import type { TurnMiddleware } from "../turn-middleware.js";
import type { TurnOutcomeCollector } from "../turn-outcome-collector.js";
import type { TurnPersistence } from "../turn-persistence.js";
import type { createTurnQueues } from "../turn-queues.js";
import type { AssistantDeltaEvent, TurnRuntime } from "../turn-runtime/types.js";
import { createTurnRuntime } from "../turn-runtime.js";
import type { ChatLoopCompositionState } from "../turn-state.js";
import type { ChatLoopBase } from "./scope.js";

/** The chat loop's turn runtime, wired to the modules built before it, and the run cap counter it admits by. */
export function createChatLoopTurnRuntime(
	loop: ChatLoopBase,
	state: ChatLoopCompositionState,
	modules: {
		hostInserts: HostInserts;
		continuity: ContinuityController;
		queues: ReturnType<typeof createTurnQueues>;
		persistence: TurnPersistence;
		context: TurnContext;
		middleware: TurnMiddleware;
		messagePath: ReturnType<typeof createMessagePath>;
		outcomeCollector: TurnOutcomeCollector;
		emitRuntimeEvent: (event: AgentEvent | AssistantDeltaEvent) => void;
	},
): TurnRuntime {
	const {
		createAgent,
		deps,
		emitFooterNotice,
		emitNotice,
		middlewareToolChoice,
		missingOutputs,
		noteTurnControlCollection,
		retrySettings,
		toolStartTimes,
	} = loop;
	const {
		hostInserts,
		continuity,
		queues,
		persistence,
		context,
		middleware,
		messagePath,
		outcomeCollector,
		emitRuntimeEvent,
	} = modules;
	/** `run --max-requests`/`--max-tool-calls`: one count for the life of this loop, which is one headless run. */
	const runCapCounter = createRunCapCounter();
	return createTurnRuntime({
		hostInserts,
		onMemoryRequestSubmitted: deps.onMemoryRequestSubmitted,
		turnIdentity: () => state.submitGeneration,
		interactiveGuidance: deps.interactiveGuidance === true,
		expectCall: (tool, turnId) => {
			const sessionId = deps.session?.current()?.id;
			deps.toolRegistry?.expectCall(tool, {
				turnId,
				...(sessionId !== undefined ? { sessionId } : {}),
				...(state.currentTurnConstraints ? { turnConstraints: state.currentTurnConstraints } : {}),
			});
		},
		warmWorker: deps.outcomeDispatch?.warmWorker,
		state,
		gatewayCapabilityNames: () => deps.toolRegistry?.listGateway().map((spec) => spec.name) ?? [],
		getSettings: deps.getSettings,
		providers: deps.providers,
		knownConnections: deps.knownConnections,
		telemetry: deps.telemetry,
		scheduling: deps.scheduling,
		headless: deps.headless,
		missingOutputs,
		createAgent,
		noteMainRequest: (runtime, request, stream) => {
			loop.late.keepalive.noteRequest(runtime, request, stream);
			const record: MainRequestRecord = { request, sentAt: Date.now(), promptTokens: null, cachedTokens: null };
			state.lastMainRequest = { runtime, record };
			// The prompt size the provider reports is what a compaction inside this prefix reads from cache (T4); its
			// cache read is the only proof a slot cache (llama.cpp) is holding this prefix.
			stream.result().then(
				(message) => {
					if (message.stopReason !== "error" && message.stopReason !== "aborted") {
						record.promptTokens = cacheKeepalivePromptTokens(message);
						record.cachedTokens = message.usage?.cacheRead ?? 0;
					}
				},
				() => {
					// A failed request leaves no cache entry to read; promptTokens stays null and the prefix is refused.
				},
			);
		},
		continuity,
		hasQueuedSteering: () => queues.hasPendingSteer(),
		stopAtToolBoundary: (options) => {
			const stop = state.boundaryStop;
			if (stop === null) return false;
			if (options?.turnFinished === true && stop.abortReason === AUTONOMOUS_CAP_REASON) return false;
			state.boundaryStop = null;
			loop.late.api.cancel(stop);
			return true;
		},
		runCaps: {
			admitRequest: () => runCapCounter.admitRequest(state.currentTurnConstraints?.runCaps),
			admitToolCalls: (count) => runCapCounter.admitToolCalls(state.currentTurnConstraints?.runCaps, count),
		},
		queueHandOver: {
			atFinishTurn: (final) => {
				// Let settlement resubmit queued messages through normal admission: the operator reopens
				// the window, whereas an autonomous follow-up must not ride past a finished turn's cap.
				if (final && state.boundaryStop?.abortReason === AUTONOMOUS_CAP_REASON) return;
				queues.handOverAtFinishTurn(final);
			},
			afterPrepareNextTurn: () => queues.handOverAfterPrepareNextTurn(),
			takeHostMessages: () => queues.takeHostMessages(),
		},
		middlewareToolChoice,
		persistence,
		context,
		middleware,
		retrySettings,
		sessionId: () => deps.session?.current()?.id,
		sessionOrigin: () => deps.session?.current() ?? null,
		onModelRequestSent: (call) => {
			if (call !== null) messagePath.requestSent(call);
			// Journaled or not, this request carried exactly what the middleware held for it, and admits only that.
			outcomeCollector.requestSent(call?.callId ?? null, middleware.requestCarried());
		},
		onModelCallSettled: (facts) => messagePath.callSettled(facts),
		requestCursor: () =>
			requestCursorOf(deps.readSessionEntries?.() ?? [], state.lastTurnId ?? null, {
				...continuityContextFromSession(deps.session),
				...(state.continuityAtMs !== null ? { nowMs: state.continuityAtMs } : {}),
			}),
		...(deps.admitFlow !== undefined ? { admitFlow: deps.admitFlow } : {}),
		emit: emitRuntimeEvent,
		emitNotice,
		emitFooterNotice,
		toolStartTimes,
		prepareInRunContinuation: async (signal) => {
			const userTurnId = state.activeUserTurnId;
			if (!deps.turnControl || userTurnId === null) return null;
			const identity = state.submitGeneration;
			const preparing = AbortSignal.any([signal, state.submitOwner?.signal].filter((s) => s !== undefined));
			const result = await deps.turnControl.run({ userTurnId, signal: preparing });
			if (preparing.aborted || identity !== state.submitGeneration) return null;
			return {
				...result,
				committed() {
					noteTurnControlCollection(result);
					outcomeCollector.recordControl(userTurnId, result.runIds);
				},
			};
		},
	});
}
