// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { isColdRouteFailure } from "../../core/call-failure.js";
import type { ThinkingLevel } from "../../core/defaults.js";
import type { SideCallAuth } from "../../core/oauth-retry.js";
import { mainRoute, routeOf, targetWithDefaultModel } from "../../core/route-layers.js";
import { pricingBasisFields } from "../../core/telemetry/pricing.js";
import { timeoutAbortReason } from "../../core/timeout-reason.js";
import type { EffectivePricing } from "../../domains/providers/catalog.js";
import { resolveEffectivePricing } from "../../domains/providers/catalog.js";
import {
	coldRouteDecision,
	modelEndpointKey,
	modelLoadAllowanceMs,
	refineRuntimeConnectionWithModelHints,
	refuseStoppedSlot,
	resolveRuntimeConnection,
} from "../../domains/providers/index.js";
import { resolveSideCallAuth } from "../../domains/providers/side-call-auth.js";
import type { AgentMessage, EngineModel } from "../../engine/types.js";
import { runOutOfTurnRound, type SideQuestionResult } from "../side-question.js";
import {
	hasBoundSystemOneEngine,
	parseTriageAnswer,
	runTriageRound,
	TRIAGE_RESPONSE_SCHEMA,
	TRIAGE_SCHEMA_NAME,
	TRIAGE_SYSTEM_PROMPT,
	type TriageEntry,
	type TriageVerdict,
	triageFloor,
	triageKindFor,
	triageLabelsFor,
	triageMaxTokens,
	triageMayInterrupt,
	triageSettingsView,
	triageSnapshotMatches,
	triageUserText,
} from "../steering-triage.js";
import type { QueuedChatMessage } from "../turn-queues.js";
import { queueContinuation } from "../turn-queues.js";
import type { AgentRuntime, ChatLoopSteeringState } from "../turn-state.js";
import type { ChatLoopScope } from "./scope.js";
import { LOCAL_SIDE_QUESTION_API_KEY } from "./state-machine.js";

/** The latest assistant text in a transcript, or empty: what a mid-run steer is reacting to. */
export function lastAssistantText(messages: ReadonlyArray<AgentMessage>): string {
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		const message = messages[index] as { role?: unknown; content?: unknown } | undefined;
		if (message?.role !== "assistant") continue;
		if (typeof message.content === "string") return message.content;
		if (!Array.isArray(message.content)) return "";
		return message.content
			.filter((block): block is { type: "text"; text: string } => {
				const candidate = block as { type?: unknown; text?: unknown };
				return candidate?.type === "text" && typeof candidate.text === "string";
			})
			.map((block) => block.text)
			.join("\n");
	}
	return "";
}

/** The chat loop's steering triage over the queued entries. */
export function createChatLoopSteering(loop: ChatLoopScope, state: ChatLoopSteeringState) {
	const {
		deps,
		emitNotice,
		interruptRefusalReason,
		outcomeCollector,
		queues,
		sideCallAdmission,
		sideCallJournal,
		withEndpointKeySlot,
	} = loop;

	// --- steering triage ----------------------------------------------------
	//
	// Off by default (chat.steering.triage). Once the queue has settled for a
	// moment with enough entries, one detached round reads it, typed picks from a
	// bound route or else the side model, and relabels entries: an unrelated task moves to the end of the turn, a
	// confident stop may interrupt the run when the operator allowed it. The
	// round never holds the engine; a verdict that lands after the queue changed
	// is dropped, and the operator's own toggles pin an entry against it.
	const TRIAGE_DEBOUNCE_LLM_MS = 1200;
	const TRIAGE_DEBOUNCE_SYSTEM_ONE_MS = 400;
	let triageTimer: ReturnType<typeof setTimeout> | null = null;
	let triageInFlight = false;
	let triagePendingRerun = false;

	const cancelTriage = (): void => {
		if (triageTimer !== null) clearTimeout(triageTimer);
		triageTimer = null;
		triagePendingRerun = false;
	};

	const scheduleTriage = (): void => {
		const triage = triageSettingsView(deps.getSettings());
		if (!triage.enabled || queues.entries().length < triageFloor(triage, deps.systemOne)) return;
		if (triageInFlight) {
			triagePendingRerun = true;
			return;
		}
		cancelTriage();
		const boundSystemOne = hasBoundSystemOneEngine(triage, deps.systemOne);
		const delayMs = boundSystemOne
			? queues.hasActiveWaiter()
				? 0
				: TRIAGE_DEBOUNCE_SYSTEM_ONE_MS
			: TRIAGE_DEBOUNCE_LLM_MS;
		if (delayMs === 0) {
			void runTriage();
			return;
		}
		triageTimer = setTimeout(() => {
			triageTimer = null;
			void runTriage();
		}, delayMs);
		triageTimer.unref?.();
	};

	/** Every surface that queues a steer or follow-up (TUI, headless steer channel, ACP) starts the same round. */
	const queuedForTriage = (entry: QueuedChatMessage | null): boolean => {
		if (entry === null) return false;
		scheduleTriage();
		return true;
	};

	type TriageModel = Omit<SideCallAuth, "apiKey"> & {
		model: EngineModel;
		connection: AgentRuntime["runtimeResolution"]["connection"];
		connectionId: string;
		runtimeId: string;
		wireModelId: string;
		pricedBy: AgentRuntime["runtimeResolution"]["pricedBy"];
		freeRule?: AgentRuntime["runtimeResolution"]["freeRule"];
		rates: EffectivePricing["rates"];
		apiKey: string | undefined;
		thinkingLevel: ThinkingLevel;
	};

	/**
	 * The level the triage round asks for, resolved through the route the way the chat route's level does, so a model
	 * without that level, off included, gets its nearest supported one. A route that no longer resolves keeps the
	 * round at off.
	 */
	const triageThinkingLevel = (
		level: ThinkingLevel,
		connectionId: string,
		wireModelId: string,
		model: EngineModel,
	): ThinkingLevel => {
		const resolved = resolveRuntimeConnection(deps.providers, {
			connectionId,
			wireModelId,
			requestedThinkingLevel: level,
			requireTools: false,
			requireStreaming: false,
			requireOutputBudget: false,
		});
		if (!resolved.ok) return "off";
		return refineRuntimeConnectionWithModelHints(resolved.connection, model, deps.providers.knowledgeBase)
			.effectiveThinkingLevel;
	};

	/**
	 * Triage runs beside the main turn, so a cold slot stops it there without moving it to the chat route; the stop is
	 * raised once and lifts when a residency probe sees the model loaded (cold-route.ts).
	 */
	const stopsOnColdSlot = (connectionId: string, modelId: string, error: unknown): boolean =>
		isColdRouteFailure(error) &&
		coldRouteDecision({ providers: deps.providers, role: "triage", connectionId, modelId, error }) === "stop";

	/** The active preset's triage slot, or the session's active runtime when the slot is unset; null when none can run. */
	const resolveTriageModel = async (signal: AbortSignal): Promise<TriageModel | null> => {
		const settings = deps.getSettings();
		const triageFirst = routeOf(settings, "triage").targets[0];
		const triageTarget = triageFirst ? targetWithDefaultModel(settings, triageFirst) : null;
		const main = mainRoute(settings);
		const slot = triageTarget
			? {
					connection: triageTarget.connection,
					model: triageTarget.model,
					thinkingLevel: triageTarget.thinkingLevel,
					source: "slot" as const,
				}
			: {
					connection: main?.connection ?? null,
					model: main?.model ?? null,
					thinkingLevel: null,
					source: "chat" as const,
				};
		const level = slot.thinkingLevel ?? "off";
		const runtime = state.runtime;
		if (!runtime) return null;
		const targetConnection = slot.source === "slot" ? slot.connection : runtime.connectionId;
		const targetModel = slot.source === "slot" ? slot.model : runtime.wireModelId;
		if (targetModel !== null) {
			try {
				refuseStoppedSlot(deps.providers, targetConnection, targetModel);
			} catch (error) {
				if (stopsOnColdSlot(targetConnection, targetModel, error)) return null;
				throw error;
			}
		}
		if (slot.source === "chat") {
			const resolution = runtime.runtimeResolution;
			const sideAuth = await resolveSideCallAuth(
				deps.providers.auth,
				resolution.connection,
				resolution.runtime,
				LOCAL_SIDE_QUESTION_API_KEY,
				signal,
			);
			return {
				model: runtime.agent.state.model,
				connection: resolution.connection,
				connectionId: runtime.connectionId,
				runtimeId: resolution.runtime.id,
				wireModelId: runtime.wireModelId,
				...pricingBasisFields(resolution),
				rates: resolveEffectivePricing(resolution.connection, resolution.runtime, resolution.wireModelId).rates,
				apiKey: sideAuth.apiKey,
				...sideAuth,
				thinkingLevel: triageThinkingLevel(level, runtime.connectionId, runtime.wireModelId, runtime.agent.state.model),
			};
		}
		const resolved = resolveRuntimeConnection(deps.providers, {
			connectionId: slot.connection,
			wireModelId: slot.model,
			requestedThinkingLevel: "off",
			requireTools: false,
			requireStreaming: false,
			requireOutputBudget: false,
		});
		if (!resolved.ok) return null;
		const route = resolved.connection;
		const kbHit = deps.providers.knowledgeBase?.lookup(route.wireModelId, route.runtime.id) ?? null;
		const model = route.runtime.synthesizeModel(route.connection, route.wireModelId, kbHit);
		const sideAuth = await resolveSideCallAuth(
			deps.providers.auth,
			route.connection,
			route.runtime,
			LOCAL_SIDE_QUESTION_API_KEY,
			signal,
		);
		return {
			model,
			connection: route.connection,
			connectionId: route.connectionId,
			runtimeId: route.runtimeId,
			wireModelId: route.wireModelId,
			...pricingBasisFields(route),
			rates: resolveEffectivePricing(route.connection, route.runtime, route.wireModelId).rates,
			apiKey: sideAuth.apiKey,
			...sideAuth,
			thinkingLevel: triageThinkingLevel(level, route.connectionId, route.wireModelId, model),
		};
	};

	const runTriage = async (): Promise<void> => {
		if (triageInFlight || !state.streaming || !state.runtime) return;
		const triage = triageSettingsView(deps.getSettings());
		const asked: TriageEntry[] = queues.entries().map((entry) => ({ id: entry.id, text: entry.text, kind: entry.kind }));
		if (asked.length < triageFloor(triage, deps.systemOne)) {
			queues.notifyTriageSettled();
			return;
		}
		triageInFlight = true;
		const sessionId = deps.session?.current()?.id;
		try {
			await runTriageRound({
				triage,
				systemOne: deps.systemOne,
				asked,
				task: () => deps.currentOperatorTask?.() ?? "",
				previous: () => (state.runtime ? lastAssistantText(state.runtime.agent.state.messages) : ""),
				current: () => state.streaming && triageSnapshotMatches(asked, queues.entries()),
				apply: (verdicts) =>
					outcomeCollector.settleTriage(sessionId, verdicts, applyTriage(verdicts, triage.autoInterrupt)),
				expired: (verdicts) => outcomeCollector.settleTriage(sessionId, verdicts, null),
				side: () => runSideTriage(asked),
			});
		} catch {
			// A failed round leaves the queue exactly as the operator left it.
		} finally {
			triageInFlight = false;
			if (triagePendingRerun) {
				triagePendingRerun = false;
				if (state.streaming && state.runtime) scheduleTriage();
				else queues.notifyTriageSettled();
			} else {
				queues.notifyTriageSettled();
			}
		}
	};

	/** The side-model round. It has its own deadline, so an ask that spent its bound before falling back does not end it. */
	const runSideTriage = async (asked: ReadonlyArray<TriageEntry>): Promise<void> => {
		if (!state.runtime) return;
		const settings = deps.getSettings();
		const triage = settings.chat.steering.triage;
		const triageFirst = routeOf(settings, "triage").targets[0];
		const triageTarget = triageFirst ? targetWithDefaultModel(settings, triageFirst) : null;
		const targetConnection = triageTarget ? triageTarget.connection : state.runtime.connectionId;
		const targetModel = triageTarget ? triageTarget.model : state.runtime.wireModelId;
		// A model the gateway may load for this round gets that time on top of the round's own budget.
		const timeoutMs =
			triage.timeoutMs + (targetModel !== null ? modelLoadAllowanceMs(deps.providers, targetConnection, targetModel) : 0);
		const controller = new AbortController();
		const deadline = setTimeout(() => controller.abort(timeoutAbortReason("steering triage", timeoutMs)), timeoutMs);
		deadline.unref?.();
		const origin = deps.session?.current() ?? null;
		const ask = async (resolved: TriageModel): Promise<SideQuestionResult | null> => {
			const destination = {
				connectionId: resolved.connectionId,
				runtimeId: resolved.runtimeId,
				wireModelId: resolved.wireModelId,
			};
			// The queued texts carry whatever the operator inlined into them, so the
			// round is admitted under the session's flow restrictions like any side round.
			if ((deps.admitFlow?.(destination) ?? null) !== null) return null;
			// Each attempt passes the session cost ceiling as `/btw` does, and is refused there rather than parked: an
			// automatic round never waits on the operator, and a refused one leaves the queue as they left it.
			return withEndpointKeySlot(modelEndpointKey(resolved.connection, resolved.wireModelId), (slot) =>
				runOutOfTurnRound({
					...sideCallJournal(resolved, "helper", origin),
					purpose: "triage",
					beforeRequest: sideCallAdmission(origin, slot, controller.signal, false),
					admitFlow: () => deps.admitFlow?.(destination) ?? null,
					model: resolved.model,
					messages: [],
					systemPrompt: TRIAGE_SYSTEM_PROMPT,
					userText: triageUserText({
						task: deps.currentOperatorTask?.() ?? "",
						previous: state.runtime ? lastAssistantText(state.runtime.agent.state.messages) : "",
						entries: asked,
					}),
					maxTokens: triageMaxTokens(resolved.model.api, resolved.thinkingLevel),
					// A schema-bound classification; reasoning only spends the output budget, so a triage slot
					// without a `:thinking` suffix asks for off, and a raised level gets its own room.
					thinkingLevel: resolved.thinkingLevel,
					responseSchema: { name: TRIAGE_SCHEMA_NAME, schema: TRIAGE_RESPONSE_SCHEMA },
					runtimeId: resolved.runtimeId,
					signal: controller.signal,
					streamIdle: { ms: loop.retrySettings().streamStallMs, connectionId: resolved.connectionId },
					...(resolved.apiKey !== undefined ? { apiKey: resolved.apiKey } : {}),
					...(resolved.refreshApiKey ? { refreshApiKey: resolved.refreshApiKey } : {}),
				}),
			);
		};
		try {
			const resolved = await resolveTriageModel(controller.signal);
			if (resolved === null) return;
			let result: SideQuestionResult | null;
			try {
				result = await ask(resolved);
			} catch (error) {
				if (!controller.signal.aborted && stopsOnColdSlot(resolved.connectionId, resolved.wireModelId, error)) return;
				throw error;
			}
			if (result === null || result.aborted) return;
			const verdicts = parseTriageAnswer(
				result.text,
				asked.map((entry) => entry.id),
			);
			if (!triageSnapshotMatches(asked, queues.entries())) {
				outcomeCollector.settleTriage(origin?.id, verdicts, null);
				return;
			}
			outcomeCollector.settleTriage(origin?.id, verdicts, applyTriage(verdicts, triage.autoInterrupt));
		} finally {
			clearTimeout(deadline);
		}
	};

	/** Applies each verdict once; returns the first queued message it applied to, or null when none was left. */
	const applyTriage = (verdicts: ReadonlyArray<TriageVerdict>, autoInterrupt: boolean): string | null => {
		let applied: string | null = null;
		for (const verdict of verdicts) {
			const entry = queues.entries().find((candidate) => candidate.id === verdict.id);
			if (entry === undefined) continue;
			if (
				autoInterrupt &&
				state.streaming &&
				triageMayInterrupt(verdict, entry, Date.now()) &&
				interruptRefusalReason() === null
			) {
				const taken = queues.removeEntry(entry.id, "sent-now");
				if (taken === null) continue;
				const preview = taken.text.replace(/\s+/g, " ").slice(0, 60);
				emitNotice(`[PanCode] triage read "${preview}" as a stop; interrupting the run to deliver it now.`, "warning");
				void loop
					.submitTracked(taken.text, {
						steering: "interrupt",
						triageInterrupt: true,
						continuesMessage: queueContinuation(taken),
						...(taken.display ? { display: taken.display } : {}),
						...(taken.referencedPaths && taken.referencedPaths.length > 0
							? { workingContextPaths: taken.referencedPaths }
							: {}),
					})
					.catch(() => {
						// The interrupt path reports its own refusals; nothing else to do here.
					});
				// One interrupt per round: the rest of the queue is held for the new run.
				return applied ?? taken.id;
			}
			queues.relabel(entry.id, triageLabelsFor(verdict), triageKindFor(verdict));
			applied ??= entry.id;
		}
		return applied;
	};
	return { cancelTriage, queuedForTriage };
}
