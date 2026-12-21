// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * Building a turn runtime's agent: admitting the selected route, reusing a settled agent or constructing a new one with
 * its stream function, watchdog, tool gates, continuation and event handler, and installing it on the chat loop state.
 */

import { performance } from "node:perf_hooks";
import { modelRouteGuarded } from "../../core/response-model-id.js";
import { applyModelCapabilityPatch, refineRuntimeConnectionWithModelHints } from "../../domains/providers/index.js";
import { setGlobalDefaultMaxOutputTokens } from "../../engine/apis/index.js";
import { createRequestStructures } from "../../engine/request-structure.js";
import type { AgentMessage, EngineModel } from "../../engine/types.js";
import type { resolveAgentTools } from "../../tools/agent-tools.js";
import { fallbackIdentityPrompt } from "../chat-loop/messages.js";
import { stalledRequestEnd } from "../turn-recovery.js";
import type { AgentRuntime, ChatLoopConnection } from "../turn-state.js";
import { createStreamAdmission } from "./admission.js";
import { createCallTelemetry } from "./calls.js";
import { createContinuation } from "./continuation.js";
import { TurnAdmissionError } from "./errors.js";
import { createAgentEventHandler } from "./events.js";
import type { AgentBuildScope, TurnRuntimeScope } from "./scope.js";
import { createTranscriptStream } from "./stream.js";
import { createToolGates } from "./tool-gates.js";
import { createStallWatchdog } from "./watchdog.js";

/** How long an aborted provider stream has to close on its own before PanCode cuts it so cancel always ends. */
const ABORT_CUT_GRACE_MS = 5_000;

export function ensureRuntime(rt: TurnRuntimeScope, options?: { silent?: boolean }): AgentRuntime | null {
	const { deps, state, persistence } = rt;

	const connection = rt.readConnection();
	if (!connection) return null;
	const connectionSettings = JSON.stringify(connection.connection);
	const sameConnectionSettings = rt.runtimeConnectionSettings === connectionSettings;
	// Preflight and the wire budget share the session's effective settings,
	// including overrides that never reach the saved providers snapshot.
	setGlobalDefaultMaxOutputTokens(deps.getSettings().chat.maxOutputTokens);
	if (!deps.knownConnections().has(connection.connection.id)) {
		throw new TurnAdmissionError(
			`[PanCode] orchestrator connection=${connection.connection.id} unknown. Run \`pancode connections\` to see configured connections.`,
			"connection-unknown",
		);
	}
	const requestedThinkingLevel = connection.runtimeResolution.requestedThinkingLevel;
	persistence.appendThinkingLevelChangeEntry(
		requestedThinkingLevel,
		connection.runtimeResolution.effectiveThinkingLevel,
	);
	if (
		state.runtime &&
		state.runtime.connectionId === connection.connection.id &&
		state.runtime.runtimeId === connection.runtime.id &&
		sameConnectionSettings &&
		state.runtime.wireModelId === connection.wireModelId
	) {
		// Same connection+runtime+model. Settings may still have moved
		// thinkingLevel since the last call (the user invoked /thinking
		// or Shift+Tab); reconcile the clamped level so the next prompt
		// dispatches under the current intent without forcing a rebuild.
		rt.ensureReasoningProbe(connection);
		const runtimeResolution = refineRuntimeConnectionWithModelHints(
			connection.runtimeResolution,
			state.runtime.agent.state.model,
			deps.providers.knowledgeBase,
		);
		// The wire adapter reads the existing model, including route controls
		// that fresh metadata may have changed or removed for this same alias.
		applyModelCapabilityPatch(state.runtime.agent.state.model, runtimeResolution.capabilities);
		const desiredLevel = runtimeResolution.effectiveThinkingLevel;
		if (state.runtime.agent.state.thinkingLevel !== desiredLevel) {
			state.runtime.agent.state.thinkingLevel = desiredLevel;
		}
		state.runtime.runtimeResolution = runtimeResolution;
		if (!options?.silent) rt.emitThinkingClampNotice(runtimeResolution);
		return state.runtime;
	}

	// Same connection+runtime, new wireModelId: hot-swap the model in place on
	// the live agent. Mirrors the pi-coding-agent setModel pattern (mutate
	// `agent.state.model`, re-clamp thinking level, persist) so the runtime
	// keeps its conversation, subscribers, and pending tool calls.
	// Server-side residency for the new model is reconciled by the engine
	// adapters at the top of the next stream (engine/apis/residency.ts):
	// co-resident when capacity allows, swapping only when a slot must be
	// freed, never evicting protected models.
	if (
		state.runtime &&
		state.runtime.connectionId === connection.connection.id &&
		state.runtime.runtimeId === connection.runtime.id &&
		sameConnectionSettings &&
		state.runtime.wireModelId !== connection.wireModelId
	) {
		const nextModel = rt.synthesizeModel(connection);
		state.runtime.agent.state.model = nextModel;
		state.runtime.wireModelId = connection.wireModelId;
		const effectiveThinkingLevel = connection.runtimeResolution.effectiveThinkingLevel;
		state.runtime.agent.state.thinkingLevel = effectiveThinkingLevel;
		state.runtime.runtimeResolution = connection.runtimeResolution;
		if (!options?.silent) rt.emitThinkingClampNotice(connection.runtimeResolution);
		persistence.appendModelChangeEntry(connection);
		rt.ensureReasoningProbe(connection);
		return state.runtime;
	}

	const model = rt.synthesizeModel(connection);
	const initialThinkingLevel = connection.runtimeResolution.effectiveThinkingLevel;
	const tools: ReturnType<typeof resolveAgentTools> = [];
	// Seed the system prompt with the fallback identity text. The first
	// submit replaces it with the compiled session prompt; the fallback
	// only shows up when the prompts contract is absent (tests, degraded
	// boot).
	const hadPriorRuntime = state.runtime !== null;
	const priorMessages = state.runtime ? [...state.runtime.agent.state.messages] : [...state.replayedContextMessages];
	// Drop any in-flight stream on the prior agent before discarding it.
	if (state.runtime) {
		state.runtime.agent.abort();
		rt.cleanupSessionResources(state.runtime.agent.sessionId);
	}
	return buildAgentRuntime(rt, {
		connection,
		model,
		initialThinkingLevel,
		tools,
		priorMessages,
		connectionSettings,
		hadPriorRuntime,
		options,
	});
}

/** What ensureRuntime settled before it builds a new agent for the selected route. */
interface AgentBuildInputs {
	readonly connection: ChatLoopConnection;
	readonly model: EngineModel;
	readonly initialThinkingLevel: ChatLoopConnection["runtimeResolution"]["effectiveThinkingLevel"];
	readonly tools: ReturnType<typeof resolveAgentTools>;
	readonly priorMessages: AgentMessage[];
	readonly connectionSettings: string;
	readonly hadPriorRuntime: boolean;
	readonly options: { silent?: boolean } | undefined;
}

function buildAgentRuntime(rt: TurnRuntimeScope, inputs: AgentBuildInputs): AgentRuntime | null {
	const { deps, state, persistence } = rt;
	const { connection, model, initialThinkingLevel, tools, priorMessages, connectionSettings, hadPriorRuntime, options } =
		inputs;

	const gatewaySessionId = connection.runtime.id === "litellm" ? deps.sessionId?.() : undefined;
	const scope: AgentBuildScope = {
		rt,
		modelCall: undefined,
		journalLease: undefined,
		settledAttempts: [],
		attemptRequest: undefined,
		guardStopCause: null,
		runTurnId: null,
		apiCallStartedAt: null,
		apiCallFirstDeltaAt: null,
		cutStalledRequest: null,
		requestSerial: 0,
		retiredThrough: 0,
		outputHeld: false,
		preInvocationStage: "transform",
		lastActivityAt: 0,
		toolsInFlight: 0,
		stallSuspendDepth: 0,
		stallTimer: null,
		callTracking: null,
		admittedCursor: null,
		pinnedInputTokens: null,
		placeholderKeySent: false,
		unsettledSpendUsd: 0,
		admittedMessages: [],
		admittedSystemPrompt: "",
		getCurrentAgentSignal: () => undefined,
		runIdentity: undefined,
		runFirstCallVerdict: null,
		requiredToolReminder: null,
		turnEndFiredFor: null,
		pendingTerminalToolResult: null,
		get requestStructure() {
			return requestStructure;
		},
		get currentRun() {
			return currentRun;
		},
		get localRuntime() {
			return localRuntime;
		},
	};
	const requestStructure = createRequestStructures();
	const calls = createCallTelemetry(scope);
	const watchdog = createStallWatchdog(scope);
	const { clearStallTimer, callWait } = watchdog;
	const toolGates = createToolGates(scope);
	rt.clearCurrentWatchdog();
	scope.runIdentity = deps.turnIdentity?.();
	const currentRun = (): boolean => scope.runIdentity === deps.turnIdentity?.();
	const streamAdmission = createStreamAdmission(scope, watchdog);
	// Everything below reads the route when it is used: a hot swap or a moved request changes it under this agent.
	const handle = deps.createAgent({
		// Row 384 backstop: a provider that accepts the id and serves another model is refused at its first response.
		refuseServedModelMismatch: () => modelRouteGuarded(localRuntime.runtimeResolution.runtime),
		transcriptStreamFn: createTranscriptStream(scope, calls, watchdog),
		// Every request goes out through engineMainStreamSimple, whose guards see the admitted input count.
		delegateGuardsStream: true,
		initialState: {
			systemPrompt: fallbackIdentityPrompt(),
			model,
			thinkingLevel: initialThinkingLevel,
			tools,
			messages: priorMessages,
		},
		maxRetryDelayMs: deps.retrySettings().maxDelayMs,
		...(gatewaySessionId ? { sessionId: gatewaySessionId } : {}),
		beforeToolBatch: toolGates.beforeToolBatch,
		beforeToolCall: toolGates.beforeToolCall,
		beforeStreamRequest: streamAdmission.beforeStreamRequest,
		onStreamInvocation: streamAdmission.onStreamInvocation,
		authResolvedByHost: true,
		getApiKey: streamAdmission.getApiKey,
	});
	scope.getCurrentAgentSignal = () => handle.agent.signal;
	// The stream the engine loop reads for each request of a run. Only a request under the run's own signal can be cut: a
	// prewarm sends through the same function without it (MD11).
	const runStream = handle.agent.streamFunction;
	let detachAbortCut: (() => void) | null = null;
	handle.agent.streamFunction = async (requestModel, requestContext, requestOptions) => {
		const stream = await runStream(requestModel, requestContext, requestOptions);
		const runSignal = handle.agent.signal;
		if (runSignal !== undefined && requestOptions?.signal === runSignal) {
			detachAbortCut?.();
			const serial = scope.requestSerial;
			let graceTimer: ReturnType<typeof setTimeout> | null = null;
			const detach = (): void => {
				if (graceTimer !== null) {
					clearTimeout(graceTimer);
					graceTimer = null;
				}
				runSignal.removeEventListener("abort", armAbortCut);
				if (detachAbortCut === detach) detachAbortCut = null;
			};
			const cut = (reason: string): void => {
				detach();
				scope.retiredThrough = Math.max(scope.retiredThrough, serial);
				stream.push(stalledRequestEnd(requestModel, reason));
			};
			const armAbortCut = (): void => {
				if (rt.disposed || scope.cutStalledRequest !== cut || graceTimer !== null) return;
				const retry = deps.retrySettings();
				// Wait briefly so a cooperative provider settles with its partial output; cut an unresponsive one so Esc/interrupt always ends.
				const graceMs = retry.streamStallMs > 0 ? Math.min(retry.streamStallMs, ABORT_CUT_GRACE_MS) : ABORT_CUT_GRACE_MS;
				graceTimer = setTimeout(() => {
					graceTimer = null;
					if (rt.disposed || scope.cutStalledRequest !== cut) return;
					scope.cutStalledRequest = null;
					cut(state.activeInterruptReason ?? state.streamStallReason ?? "Request aborted");
				}, graceMs);
				graceTimer.unref?.();
			};
			detachAbortCut = detach;
			scope.cutStalledRequest = cut;
			if (typeof (stream as { result?: unknown }).result === "function") {
				void (stream as { result: () => Promise<unknown> }).result().then(detach, detach);
			}
			if (runSignal.aborted) armAbortCut();
			else runSignal.addEventListener("abort", armAbortCut, { once: true });
		}
		return stream;
	};

	// Build the runtime object before subscribing so the callback closes
	// over the same heap object the hot-swap path mutates. Reading
	// `localRuntime.connectionId` / `localRuntime.wireModelId` at event time
	// instead of the captured `connection` guarantees per-turn observability
	// rows are tagged with whatever model is active right now, not the
	// model this agent was originally built with.
	const localRuntime: AgentRuntime = {
		agent: handle.agent,
		connectionId: connection.connection.id,
		runtimeId: connection.runtime.id,
		wireModelId: connection.wireModelId,
		runtimeResolution: connection.runtimeResolution,
	};
	if (!options?.silent) rt.emitThinkingClampNotice(connection.runtimeResolution);

	// The stall watchdog measures idle from here.
	scope.lastActivityAt = performance.now();
	rt.clearCurrentWatchdog = clearStallTimer;
	rt.callWait = callWait;

	const continuation = createContinuation(scope);
	handle.agent.prepareNextTurnWithContext = continuation.prepareNextTurnWithContext;
	handle.agent.finishTurn = continuation.finishTurn;

	const onAgentEvent = createAgentEventHandler(scope, calls, watchdog, handle);
	handle.agent.subscribe((event) => {
		const settled = onAgentEvent(event);
		// Pi awaits this promise and fails the prompt on a rejection, which the
		// chat loop reports. An emitter that drops it must not turn the same
		// fault into an unhandled rejection that kills a headless run before
		// its receipt and events are written (#428).
		settled.catch(() => {});
		return settled;
	});

	state.runtime = localRuntime;
	rt.runtimeConnectionSettings = connectionSettings;
	// Append a modelChange marker only when this rebuild replaces a prior
	// runtime, which is the cross-connection swap case (mid-session change of
	// connection or runtime id). On the initial build, the session header's
	// `meta.model` (written by `session.create()` in submit()) captures
	// the first model and a marker would be redundant.
	if (hadPriorRuntime) persistence.appendModelChangeEntry(connection);
	rt.ensureReasoningProbe(connection);
	return state.runtime;
}
