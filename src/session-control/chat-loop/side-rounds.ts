// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { stripDeadToolCallMarkup } from "../../core/tool-call-markup.js";
import { modelEndpointKey, resolveSideRoute, walkSideRouteChain } from "../../domains/providers/index.js";
import { engineLiveTurnRequest } from "../../engine/agent.js";
import type {
	ChatLoop,
	CommsRoundOutcome,
	CommsRoundRequest,
	DraftCandidate,
	DraftOptions,
	DraftOutcome,
	HandoffRoundOptions,
	SideQuestionOptions,
	SideQuestionOutcome,
} from "../chat-loop.js";
import {
	DRAFT_MAX_TOKENS,
	DRAFT_TEMPERATURES,
	draftCandidateFromText,
	draftTemperature,
	runDraftWithSamplerFallback,
} from "../drafts.js";
import { runHandoffRound } from "../handoff-round.js";
import { runOutOfTurnRound, type SideQuestionResult } from "../side-question.js";
import { firstTokenStallLimitMs } from "./policy.js";
import type { ChatLoopScope } from "./scope.js";
import { prepareSideTarget } from "./steering.js";

/**
 * The out-of-turn rounds the operator runs beside the session: a side question, candidate drafts and a handoff
 * extraction. Each runs on its own request and never enters the running turn.
 */
export function createChatLoopSideRounds(
	loop: ChatLoopScope,
): Pick<ChatLoop, "askSideQuestion" | "commsRound" | "draftCandidates" | "extractHandoff"> {
	const {
		deps,
		prepareOutOfTurnRound,
		sideCallAdmission,
		sideCallJournal,
		sideQuestionRound,
		withEndpointKeySlot,
		withEndpointSlot,
	} = loop;
	const streamIdle = ({ connectionId, runtimeId }: { connectionId: string; runtimeId: string }) => {
		const retry = loop.retrySettings();
		const tier = deps.providers.getRuntime(runtimeId)?.tier;
		return { ms: retry.streamStallMs, connectionId, firstTokenMs: firstTokenStallLimitMs(retry, tier) ?? 0 };
	};
	return {
		async askSideQuestion(question: string, options: SideQuestionOptions = {}): Promise<SideQuestionOutcome> {
			const text = question.trim();
			if (text.length === 0) {
				return { status: "refused", reason: "a side question needs a question" };
			}
			// Never queued and, since #415, never refused for a running turn. A side
			// question exists to be answered now, beside a run the operator is
			// watching; holding it until the run settles would deliver it after the
			// moment it was asked in had passed.
			const prepared = await prepareOutOfTurnRound(null, options.signal, false, false);
			if (!prepared.ok) return { status: "refused", reason: prepared.reason };
			const route = { connectionId: prepared.runtime.connectionId, wireModelId: prepared.runtime.wireModelId };
			options.onRoute?.(route);
			// A snapshot, taken now: a running turn keeps appending to the live list
			// while this round awaits admission and streams.
			const messages = [...prepared.runtime.agent.state.messages];
			let result: SideQuestionResult;
			try {
				result = await withEndpointSlot(prepared.runtime, (slot) =>
					sideQuestionRound({
						...sideCallJournal(prepared.runtime, "btw", prepared.origin),
						beforeRequest: sideCallAdmission(prepared.origin, slot, options.signal, undefined, {
							connectionId: prepared.runtime.connectionId,
							runtimeId: prepared.runtime.runtimeId,
							wireModelId: prepared.runtime.wireModelId,
							purpose: "side /btw",
							interaction: "foreground",
							connection: prepared.runtime.runtimeResolution.connection,
							runtime: prepared.runtime.runtimeResolution.runtime,
						}),
						admitFlow: () => deps.admitFlow?.(prepared.runtime) ?? null,
						model: { ...prepared.runtime.agent.state.model },
						// Read-only: the round appends its own message to this copy, so
						// the live agent's history is untouched.
						messages,
						question: text,
						midTurn: prepared.inFlight,
						// The turn's own prompt and tools, so the round reads the prefix the turn already cached (S12).
						livePrefix: (history, tail, signal) => engineLiveTurnRequest(prepared.runtime.agent, history, tail, signal),
						// Caller override when supplied (attach v2 `ask` runs with thinking off), else the session's own level.
						thinkingLevel: options.thinkingLevel ?? prepared.runtime.agent.state.thinkingLevel ?? "off",
						...(prepared.apiKey !== undefined ? { apiKey: prepared.apiKey } : {}),
						...(prepared.refreshApiKey ? { refreshApiKey: prepared.refreshApiKey } : {}),
						...(options.signal ? { signal: options.signal } : {}),
						streamIdle: streamIdle(prepared.runtime),
						...(options.onDelta ? { onDelta: options.onDelta } : {}),
					}),
				);
			} catch (err) {
				return { status: "failed", reason: err instanceof Error ? err.message : String(err) };
			}
			return result.aborted
				? { status: "aborted", text: result.text }
				: {
						status: "answered",
						text: result.text,
						route: { ...route, ...(result.reportedModel !== undefined ? { reportedModel: result.reportedModel } : {}) },
					};
		},

		async commsRound(request: CommsRoundRequest): Promise<CommsRoundOutcome> {
			const resolution = resolveSideRoute(deps.providers, deps.getSettings(), "comms");
			if (resolution.status !== "routed")
				return { status: "refused", reason: resolution.explanation[0] ?? "comms has no route" };
			const origin = deps.session?.current() ?? null;
			try {
				const result = await walkSideRouteChain({
					providers: deps.providers,
					role: "comms",
					resolution,
					sessionId: origin?.id ?? null,
					...(request.signal ? { signal: request.signal } : {}),
					run: async (entry) => {
						const resolved = await prepareSideTarget(deps.providers, "comms", entry, request.signal, request.thinkingLevel);
						const destination = {
							connectionId: resolved.connectionId,
							runtimeId: resolved.runtimeId,
							wireModelId: resolved.wireModelId,
						};
						return withEndpointKeySlot(modelEndpointKey(resolved.connection, resolved.wireModelId), (slot) =>
							runOutOfTurnRound({
								...sideCallJournal(resolved, "helper", origin),
								purpose: "comms",
								// Refused at the cost ceiling, never parked: a caller on the phone cannot raise it.
								beforeRequest: sideCallAdmission(origin, slot, request.signal, false, {
									connectionId: resolved.connectionId,
									runtimeId: resolved.runtimeId,
									wireModelId: resolved.wireModelId,
									purpose: "side comms",
									interaction: "background",
									connection: resolved.connection,
									runtime: resolved.runtime,
									pricing: resolved.pricing,
								}),
								// The prompt carries the session's recent transcript, so the send is judged as a turn's would be.
								admitFlow: () => deps.admitFlow?.(destination) ?? null,
								model: resolved.model,
								messages: [],
								systemPrompt: request.systemPrompt,
								userText: request.userText,
								thinkingLevel: resolved.thinkingLevel,
								...(request.tools ? { tools: request.tools } : {}),
								...(request.maxTokens !== undefined ? { maxTokens: request.maxTokens } : {}),
								...(resolved.apiKey !== undefined ? { apiKey: resolved.apiKey } : {}),
								...(resolved.refreshApiKey ? { refreshApiKey: resolved.refreshApiKey } : {}),
								...(request.signal ? { signal: request.signal } : {}),
								streamIdle: streamIdle(resolved),
								...(request.onDelta ? { onDelta: request.onDelta } : {}),
								...(request.onToolCallStart ? { onToolCallStart: request.onToolCallStart } : {}),
							}),
						);
					},
				});
				return {
					status: result.aborted ? "aborted" : "answered",
					text: stripDeadToolCallMarkup(result.text),
					toolCalls: result.toolCalls ?? [],
				};
			} catch (err) {
				return { status: "failed", reason: err instanceof Error ? err.message : String(err) };
			}
		},

		async draftCandidates(request: string, count: number, options: DraftOptions = {}): Promise<DraftOutcome> {
			const text = request.trim();
			if (text.length === 0) return { status: "refused", reason: "a draft needs a request" };
			if (!Number.isInteger(count) || count < 1 || count > DRAFT_TEMPERATURES.length) {
				return { status: "refused", reason: `draft count must be 1 to ${DRAFT_TEMPERATURES.length}` };
			}
			// Never queued, for the side question's reason, and run beside a turn in
			// flight the same way (#415): the drafts answer the session as it stands now.
			const prepared = await prepareOutOfTurnRound(null, options.signal, false, false);
			if (!prepared.ok) return { status: "refused", reason: prepared.reason };
			const route = { connectionId: prepared.runtime.connectionId, wireModelId: prepared.runtime.wireModelId };
			options.onRoute?.(route);
			const messages = [...prepared.runtime.agent.state.messages];
			const candidates = await Promise.all(
				DRAFT_TEMPERATURES.slice(0, count).map(async (temperature, index): Promise<DraftCandidate> => {
					const samplingTemperature = draftTemperature(prepared.runtime.agent.state.model, temperature);
					try {
						// One endpoint slot per round: each is a full request against the
						// same scheduler, and capacity has to count every one of them.
						const result = await withEndpointSlot(prepared.runtime, (slot) =>
							runDraftWithSamplerFallback(
								index,
								samplingTemperature,
								(sampling) =>
									runOutOfTurnRound({
										...sideCallJournal(prepared.runtime, "helper", prepared.origin),
										purpose: "draft",
										beforeRequest: sideCallAdmission(prepared.origin, slot, options.signal, undefined, {
											connectionId: prepared.runtime.connectionId,
											runtimeId: prepared.runtime.runtimeId,
											wireModelId: prepared.runtime.wireModelId,
											purpose: "side /draft",
											interaction: "foreground",
											connection: prepared.runtime.runtimeResolution.connection,
											runtime: prepared.runtime.runtimeResolution.runtime,
										}),
										admitFlow: () => deps.admitFlow?.(prepared.runtime) ?? null,
										model: { ...prepared.runtime.agent.state.model },
										// One snapshot for every candidate, read-only as the side question's is.
										messages,
										systemPrompt: sampling.systemPrompt,
										userText: text,
										midTurn: prepared.inFlight,
										maxTokens: DRAFT_MAX_TOKENS,
										thinkingLevel: prepared.runtime.agent.state.thinkingLevel ?? "off",
										...(sampling.temperature === undefined ? {} : { temperature: sampling.temperature }),
										...(prepared.apiKey !== undefined ? { apiKey: prepared.apiKey } : {}),
										...(prepared.refreshApiKey ? { refreshApiKey: prepared.refreshApiKey } : {}),
										...(options.signal ? { signal: options.signal } : {}),
										streamIdle: streamIdle(prepared.runtime),
										...(options.onCandidate ? { onDelta: (partial: string) => options.onCandidate?.(index, partial) } : {}),
									}),
								options.signal,
							),
						);
						return {
							...draftCandidateFromText(result.text),
							route: { ...route, ...(result.reportedModel !== undefined ? { reportedModel: result.reportedModel } : {}) },
						};
					} catch (err) {
						return { status: "failed", reason: err instanceof Error ? err.message : String(err), route };
					}
				}),
			);
			return { status: "drafted", candidates, aborted: options.signal?.aborted === true };
		},

		async extractHandoff(goal: string, options: HandoffRoundOptions = {}): Promise<SideQuestionOutcome> {
			const text = goal.trim();
			if (text.length === 0) {
				return { status: "refused", reason: "a handoff needs a goal" };
			}
			// Refused, never queued: a handoff describes a session that has stopped
			// working, and a turn still in flight is about to change what the
			// document would say.
			const prepared = await prepareOutOfTurnRound(
				`${loop.late.api.turnInFlight()}; /handoff cannot summarize a session that is still moving`,
				options.signal,
				false,
				false,
			);
			if (!prepared.ok) return { status: "refused", reason: prepared.reason };
			options.onRoute?.({ connectionId: prepared.runtime.connectionId, wireModelId: prepared.runtime.wireModelId });
			let result: SideQuestionResult;
			try {
				result = await withEndpointSlot(prepared.runtime, (slot) =>
					runHandoffRound({
						...sideCallJournal(prepared.runtime, "handoff", prepared.origin),
						beforeRequest: sideCallAdmission(prepared.origin, slot, options.signal, undefined, {
							connectionId: prepared.runtime.connectionId,
							runtimeId: prepared.runtime.runtimeId,
							wireModelId: prepared.runtime.wireModelId,
							purpose: "side /handoff",
							interaction: "foreground",
							connection: prepared.runtime.runtimeResolution.connection,
							runtime: prepared.runtime.runtimeResolution.runtime,
						}),
						admitFlow: () => deps.admitFlow?.(prepared.runtime) ?? null,
						model: { ...prepared.runtime.agent.state.model },
						// Read-only, exactly as the side-question round treats it.
						messages: prepared.runtime.agent.state.messages,
						goal: text,
						// The runtime id is what decides whether the schema can be bound
						// on the wire rather than only stated in the prompt.
						runtimeId: prepared.runtime.runtimeResolution.runtime.id,
						...(prepared.apiKey !== undefined ? { apiKey: prepared.apiKey } : {}),
						...(prepared.refreshApiKey ? { refreshApiKey: prepared.refreshApiKey } : {}),
						...(options.signal ? { signal: options.signal } : {}),
						streamIdle: streamIdle(prepared.runtime),
						...(options.repair ? { repair: options.repair } : {}),
					}),
				);
			} catch (err) {
				return { status: "failed", reason: err instanceof Error ? err.message : String(err) };
			}
			return result.aborted ? { status: "aborted", text: result.text } : { status: "answered", text: result.text };
		},
	};
}
