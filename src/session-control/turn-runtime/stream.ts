// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * An agent build's transcript stream: each provider request of a turn, from tool-round control and call tracking
 * through the attempt's receipt and send stages to the stream the engine reads, with its settlement on the way back.
 */

import { performance } from "node:perf_hooks";

import { trackCallFetch } from "../../core/call-failure.js";
import { applyModelAdmission, type ModelAdmissionEvent } from "../../core/model-admission.js";
import { telemetryHub } from "../../core/telemetry/hub.js";
import { telemetryCaptures } from "../../core/telemetry/producer.js";
import { normalizeTokenUsage } from "../../core/token-split.js";
import { ToolNames } from "../../core/tool-names.js";
import type { MiddlewareToolChoiceControl } from "../../domains/middleware/index.js";
import { resolveEffectivePricing } from "../../domains/providers/catalog.js";
import { findLastEntry } from "../../domains/session/tree/active-path.js";
import { callSettlementFromMessage, reportedModelFromMessage } from "../../domains/telemetry/call-facts.js";
import { enginePinnedPrefix, providerFallbackOf } from "../../engine/agent.js";
import { engineMainStreamSimple } from "../../engine/api-registry.js";
import { anchorContextAtInputTokens } from "../../engine/apis/output-budget.js";
import { withLockedSynthesisDirective } from "../../engine/loop-guard-synthesis.js";
import { MODEL_ADMISSION } from "../../engine/model-admission.js";
import {
	applyToolRounds,
	type ControlledRequest,
	firstToolRoundAttempt,
	streamToolRound,
	type ToolRound,
} from "../../engine/provider-payload.js";
import { isStreamProgressEvent } from "../../engine/stream-idle.js";
import type { AgentMessage } from "../../engine/types.js";
import { terminalFailureFromAssistantMessage } from "../chat-loop/messages.js";
import { prefixBlocksOf, prefixSince } from "../prefix-blocks.js";
import type { ModelRequestFacts } from "../status-types.js";
import type { CallTelemetry } from "./calls.js";
import type { AgentBuildScope } from "./scope.js";
import type { TurnRuntimeDeps } from "./types.js";
import { MODEL_SLOTS_SAMPLE_MS, modelRequestSlots } from "./wait.js";
import type { StallWatchdog } from "./watchdog.js";

type MiddlewareChoice = ReturnType<MiddlewareToolChoiceControl["current"]>;

/**
 * An attempt's tool rounds. A locked round has no named tool to require; it is text-only. The unattended finish
 * round's reminder names `finish`, so its first round, which follows a reply that called no tool, is announced and a
 * route that cannot name the tool keeps the full list. A round that answers with another tool narrows the next one, so
 * a model that ignores the reminder runs at most one stray round.
 */
export function attemptToolRounds(
	synthesisLock: boolean,
	choice: MiddlewareChoice,
	finishRoundSpent: boolean,
	messages: readonly AgentMessage[],
): (ToolRound | undefined)[] {
	const lastReply = findLastEntry(
		messages,
		(message): message is Extract<AgentMessage, { role: "assistant" }> => message.role === "assistant",
	);
	const announced =
		finishRoundSpent &&
		choice.kind === "required" &&
		choice.toolName === ToolNames.Finish &&
		!lastReply?.content.some((block) => block.type === "toolCall");
	return [
		synthesisLock || choice.kind === "none" ? { kind: "text-only" } : undefined,
		choice.kind === "required" && !synthesisLock
			? { kind: "required", toolName: choice.toolName, ...(announced ? { announced: true } : {}) }
			: undefined,
	];
}

/**
 * `finalize` (SPEC §2.1): the request tail of one invocation, the context it sends. Admission prices it and the send
 * path sends it, so the two cannot disagree (F15). The directive rides the tail, so the prompt prefix never changes. A
 * middleware text lock sent as "none" needs no words and keeps its tail too: a note there would cost the next turn the
 * cached copy of the last tool batch on a block-cached route. Only the "auto" form of that lock carries it.
 */
export function finalizeAttempt(
	request: ControlledRequest,
	synthesisLock: boolean,
	choice: MiddlewareChoice,
): ControlledRequest["context"] {
	return synthesisLock || (choice.kind === "none" && request.options?.toolChoice === "auto")
		? withLockedSynthesisDirective(request.context)
		: request.context;
}

/** The send takes a few milliseconds and several turns of the event loop; no model answers sooner than this. */
const PREFIX_CAPTURE_DELAY_MS = 25;

type TranscriptStreamFn = NonNullable<NonNullable<Parameters<TurnRuntimeDeps["createAgent"]>[0]>["transcriptStreamFn"]>;

export function createTranscriptStream(
	scope: AgentBuildScope,
	calls: CallTelemetry,
	watchdog: StallWatchdog,
): TranscriptStreamFn {
	const { deps, state, context, middlewareToolChoice } = scope.rt;
	const { withCachePhysics, carryRelabelledReasons, recordSettledCall } = calls;
	const { clearStallTimer, armStallTimer } = watchdog;

	return (currentModel, currentContext, options) => {
		// Consume a one-shot raise-cap recovery override on the single intended retry
		// so subsequent tool rounds never inherit the elevated output cap.
		const recoveryMaxTokens = state.thinkingLengthRecoveryMaxOutputTokens;
		if (recoveryMaxTokens !== null) state.thinkingLengthRecoveryMaxOutputTokens = null;
		const middlewareChoice = middlewareToolChoice.current();
		const controlled = applyToolRounds(
			currentModel,
			currentContext,
			options,
			attemptToolRounds(state.synthesisToolLock, middlewareChoice, state.finishRoundSpent, currentContext.messages),
			scope.localRuntime.connectionId,
		);
		delete scope.localRuntime.lastProviderStatus;
		let invokedAttempt = false;
		const pinnedPrefix = enginePinnedPrefix(scope.localRuntime.agent);
		// The payload layer's own decision, read before it acts on it: a compliance-first round is held until done.
		scope.outputHeld = firstToolRoundAttempt(currentModel, controlled, scope.localRuntime.connectionId) !== controlled;
		if (scope.outputHeld && scope.stallTimer !== null) {
			const stallMs = deps.retrySettings().streamStallMs;
			clearStallTimer();
			if (stallMs > 0) armStallTimer(stallMs);
		}
		return streamToolRound(
			currentModel,
			controlled,
			(request) => {
				const serial = ++scope.requestSerial;
				const tracking = trackCallFetch(request.options?.fetch);
				scope.callTracking = tracking;
				tracking.start(currentModel.api, request.options?.transport);
				const retry = invokedAttempt;
				if (retry && scope.modelCall)
					scope.modelCall =
						scope.modelCall.nextAttempt({ toolChoice: request.options?.toolChoice === "none" ? "none" : "auto" }) ??
						scope.modelCall;
				invokedAttempt = true;
				const attempt = scope.modelCall;
				// The first attempt's send opened at onStreamInvocation; a #426 retry opens its own here.
				attempt?.stage("send", "start");
				deps.onModelRequestSent?.(
					attempt && scope.journalLease
						? {
								callId: attempt.callId,
								attemptId: attempt.attemptId,
								attempt: attempt.attempt,
								context: scope.journalLease.context,
							}
						: null,
				);
				const facts: ModelRequestFacts = {
					sentAt: Date.now(),
					modelId: currentModel.id,
					firstByteAt: null,
					bytesObservable: tracking.observesResponses(),
				};
				if (
					scope.rt.coldAtProbe?.modelId === currentModel.id &&
					scope.rt.coldAtProbe.connectionId === scope.localRuntime.connectionId
				) {
					facts.probedResidency = scope.rt.coldAtProbe.state;
				}
				state.modelRequest = facts;
				let slotsReadAt = Number.NEGATIVE_INFINITY;
				state.refreshModelRequest = () => {
					if (state.modelRequest !== facts || facts.firstByteAt !== null || facts.admission) return;
					if (performance.now() - slotsReadAt < MODEL_SLOTS_SAMPLE_MS) return;
					slotsReadAt = performance.now();
					facts.slots = modelRequestSlots(scope.localRuntime.runtimeResolution, deps.providers);
				};
				// #423: fingerprint the control this attempt sends, including a #426 recovery retry.
				context.noteCacheRequestToolChoice?.(JSON.stringify(request.options?.toolChoice ?? "auto"), retry);
				context.noteCacheRequestSystemPrompt?.(retry);
				delete scope.localRuntime.lastProviderStatus;
				// False for a request the first-token watchdog retired: it answers no one, and its late status and first
				// byte would otherwise land on the retry's classification and facts (MD11).
				const observeResponse = (status: number): boolean => {
					if (serial <= scope.retiredThrough) return false;
					// Pi can discard HTTP 401 when rendering the body's friendly message (#427).
					scope.localRuntime.lastProviderStatus = status;
					// Pi retries a retryable status inside one attempt; the first byte is the response that
					// opens the stream. Transports that never report a response leave it unobserved (#434).
					if (status >= 200 && status < 300) {
						attempt?.mark("firstByte");
						if (state.modelRequest === facts) facts.firstByteAt ??= Date.now();
						scope.rt.coldAtProbe = null;
					}
					return true;
				};
				const { pancodeCopilotBillable: requestedBillable, ...baseOptions } = (request.options ?? {}) as NonNullable<
					typeof request.options
				> & { pancodeCopilotBillable?: boolean };
				const requestOptions = {
					...baseOptions,
					// Only the first attempt of a proven post-fold reseed opts out; a #426 compliance retry stays billable.
					...(!retry && requestedBillable === false ? { pancodeCopilotBillable: false as const } : {}),
					// Pi's Google adapters call onResponse only on retried errors, not 2xx responses, so observe status here too.
					fetch: async (...args: Parameters<typeof tracking.fetch>) => {
						if (serial > scope.retiredThrough) delete scope.localRuntime.lastProviderStatus;
						const response = await tracking.fetch(...args);
						observeResponse(response.status);
						return response;
					},
					...(pinnedPrefix ? { pancodePinnedPrefix: pinnedPrefix } : {}),
					// A load is this request's own wait, so its report lands on these facts and no other's.
					[MODEL_ADMISSION]: (event: ModelAdmissionEvent) => applyModelAdmission(facts, event, Date.now()),
					onResponse: async (...args: Parameters<NonNullable<NonNullable<typeof request.options>["onResponse"]>>) => {
						if (observeResponse(args[0].status)) await request.options?.onResponse?.(...args);
					},
					onProviderStreamEvent: async (
						...args: Parameters<NonNullable<NonNullable<typeof request.options>["onProviderStreamEvent"]>>
					) => {
						if (serial > scope.retiredThrough && isStreamProgressEvent(args[0])) {
							scope.lastActivityAt = performance.now();
						}
						await request.options?.onProviderStreamEvent?.(...args);
					},
				};
				const sent = finalizeAttempt(request, state.synthesisToolLock, middlewareChoice);
				if (attempt) {
					const generation = context.cacheGeneration?.() ?? 0;
					// Settlement owns baseline invalidation; send only needs to exclude reasons from the old generation.
					const carried = generation === scope.rt.cacheBaselineGeneration ? scope.rt.carriedColdReasons : [];
					const fallback = providerFallbackOf(request.options);
					const compiled = context.compiledSessionPrompt?.() ?? null;
					scope.attemptRequest = {
						// A portable fallback wrote its record after admission; the request renders through it.
						cursor: fallback !== undefined ? (deps.requestCursor?.() ?? scope.admittedCursor) : scope.admittedCursor,
						receipt: {
							toolChoice: JSON.stringify(request.options?.toolChoice ?? "auto"),
							tail: sent === request.context ? "none" : "synthesis_directive",
							...(fallback !== undefined ? { fallback } : {}),
						},
						model: currentModel,
						context: sent,
						compiled,
						coldReasons: [...new Set([...carried, ...(context.takeCallColdReasons?.() ?? [])])],
						generation,
					};
					scope.rt.carriedColdReasons = [];
					// Research capture: the prefix exactly as this attempt sends it, hashed once the request is out (#423, #434).
					const prefix = { ...sent, messages: [...sent.messages] };
					const sessionId = scope.journalLease?.context.sessionId ?? null;
					const capture = (): void => {
						const captured = prefixBlocksOf(compiled, prefix);
						if (!captured) return;
						const last = scope.rt.capturedPrefix?.sessionId === sessionId ? scope.rt.capturedPrefix : null;
						const record = prefixSince(captured, last);
						telemetryHub().emit("prompt.prefix_captured", record);
						scope.rt.capturedPrefix = {
							sessionId,
							attemptId: attempt.attemptId,
							blocks: captured.blocks,
							links: record.base && last ? last.links + 1 : 1,
						};
					};
					attempt.withContext(() => {
						if (telemetryCaptures("prompt.prefix_captured")) setTimeout(capture, PREFIX_CAPTURE_DELAY_MS);
					});
				}
				// This attempt carries the host inserts that render on its session's branch; none needs re-issuing after a later cut.
				deps.hostInserts?.dispatched();
				// The provider stream runs inside the attempt's context, so the engine seam and every observer below it
				// find this call; the seam's marks agree with the ones taken here because each keeps its first (#434).
				// Only the provider-bound copy carries the pin; telemetry and the keepalive replay keep the request as built.
				const pin = scope.pinnedInputTokens;
				const providerContext = pin === null ? sent : anchorContextAtInputTokens(sent, pin);
				const providerOptions = {
					...requestOptions,
					...(pin !== null ? { pancodeInputTokens: pin } : {}),
					...(recoveryMaxTokens !== null && requestOptions.maxTokens === undefined
						? { pancodeMaxOutputTokens: recoveryMaxTokens }
						: {}),
				};
				const stream = attempt
					? attempt.withContext(() => engineMainStreamSimple(currentModel, providerContext, providerOptions))
					: engineMainStreamSimple(currentModel, providerContext, providerOptions);
				// send.end is the handoff to Pi's provider, which owns serialization and the socket under
				// transport option B. The journal's TTFT is firstToken minus this mark (#434).
				attempt?.stage("send", "end");
				// #423: a cache keepalive replays exactly this request, without this turn's call tracker or status hook.
				const {
					fetch: _tracked,
					onResponse: _status,
					onProviderStreamEvent: _progress,
					[MODEL_ADMISSION]: _admission,
					pancodeCopilotBillable: _billable,
					...replayed
				} = requestOptions;
				deps.noteMainRequest?.(
					scope.localRuntime,
					{
						model: currentModel,
						context: sent,
						options: {
							...replayed,
							...(request.options?.fetch ? { fetch: request.options.fetch } : {}),
							...(request.options?.onResponse ? { onResponse: request.options.onResponse } : {}),
							...(request.options?.onProviderStreamEvent
								? { onProviderStreamEvent: request.options.onProviderStreamEvent }
								: {}),
						},
					},
					stream,
				);
				return stream;
			},
			scope.localRuntime.connectionId,
			(message) => {
				if (!scope.modelCall) return;
				const terminal = terminalFailureFromAssistantMessage(message);
				const reported = normalizeTokenUsage((message.usage ?? {}) as unknown as Record<string, unknown>).observed;
				const failure = terminal
					? scope.callTracking?.failure(terminal.errorMessage, terminal.stopReason === "aborted", reported)
					: undefined;
				const resolution = scope.localRuntime.runtimeResolution;
				const { rates } = resolveEffectivePricing(resolution.connection, resolution.runtime, resolution.wireModelId);
				const { settlement, commit } = withCachePhysics(
					callSettlementFromMessage({ ...message, ...(failure ? { failure } : {}) }, { ...resolution, rates }),
					message,
					scope.modelCall.attemptId,
				);
				const facts = scope.modelCall.settle(settlement, reportedModelFromMessage(message));
				if (facts && facts.disposition !== "never_sent") commit();
				carryRelabelledReasons(settlement, facts);
				recordSettledCall(facts, scope.journalLease?.context);
			},
		);
	};
}
