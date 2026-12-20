// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { markColdRouteFailure } from "../../core/call-failure.js";
import type { ThinkingLevel } from "../../core/defaults.js";
import type { SideCallAuth } from "../../core/oauth-retry.js";
import { pricingBasisFields } from "../../core/telemetry/pricing.js";
import type { CallRouteOrigin } from "../../core/telemetry/schemas.js";
import { timeoutAbortReason } from "../../core/timeout-reason.js";
import type { EffectivePricing } from "../../domains/providers/catalog.js";
import { resolveEffectivePricing } from "../../domains/providers/catalog.js";
import {
	applyModelCapabilityPatch,
	assertSideTargetAvailable,
	modelEndpointKey,
	modelLoadAllowanceMs,
	type ResolvedSideTarget,
	refineRuntimeConnectionWithModelHints,
	resolveRuntimeConnection,
	resolveSideRoute,
	walkSideRouteChain,
} from "../../domains/providers/index.js";
import { resolveSideCallAuth } from "../../domains/providers/side-call-auth.js";
import { resolveDecideRoutes } from "../../domains/system-one/index.js";
import type { AgentMessage, EngineModel } from "../../engine/types.js";
import type { CreateChatLoopDeps } from "../chat-loop.js";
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
import type { ChatLoopAfterStateMachine } from "./scope.js";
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

/** One target of a side role, ready to send to: its model, its credential, its pricing and its level. */
type SideRoundModel = Omit<SideCallAuth, "apiKey"> & {
	model: EngineModel;
	connection: AgentRuntime["runtimeResolution"]["connection"];
	runtime: AgentRuntime["runtimeResolution"]["runtime"];
	connectionId: string;
	runtimeId: string;
	wireModelId: string;
	pricedBy: AgentRuntime["runtimeResolution"]["pricedBy"];
	freeRule?: AgentRuntime["runtimeResolution"]["freeRule"];
	pricing: EffectivePricing;
	rates: EffectivePricing["rates"];
	apiKey: string | undefined;
	thinkingLevel: ThinkingLevel;
	routeOrigin: CallRouteOrigin;
};

/**
 * Prepare one chat target of side role `role` (triage, comms); never falls back to the live main runtime. The level
 * is the target's own, off when it names none, resolved through the route the way the chat route's level is, so a
 * model without that level gets its nearest supported one.
 */
export async function prepareSideTarget(
	providers: CreateChatLoopDeps["providers"],
	role: string,
	entry: ResolvedSideTarget,
	signal?: AbortSignal,
	forcedThinkingLevel?: ThinkingLevel,
): Promise<SideRoundModel> {
	const connectionId = entry.target.connection;
	const wireModelId = entry.model;
	if (!wireModelId) {
		throw markColdRouteFailure(new Error(`${role} connection '${connectionId}' names no model`));
	}
	assertSideTargetAvailable(providers, connectionId, wireModelId);
	const resolve = (requestedThinkingLevel: ThinkingLevel) =>
		resolveRuntimeConnection(providers, {
			connectionId,
			wireModelId,
			requestedThinkingLevel,
			requireTools: false,
			requireStreaming: false,
			requireOutputBudget: false,
		});
	const resolved = resolve("off");
	if (!resolved.ok) {
		throw markColdRouteFailure(new Error(`${role} target '${connectionId}/${wireModelId}' cannot resolve`));
	}
	const route = resolved.connection;
	const kbHit = providers.knowledgeBase?.lookup(route.wireModelId, route.runtime.id) ?? null;
	const model = route.runtime.synthesizeModel(route.connection, route.wireModelId, kbHit);
	const sideAuth = await resolveSideCallAuth(
		providers.auth,
		route.connection,
		route.runtime,
		LOCAL_SIDE_QUESTION_API_KEY,
		signal,
	);
	const levelled = resolve(forcedThinkingLevel ?? entry.target.thinkingLevel ?? "off");
	const refined = refineRuntimeConnectionWithModelHints(
		levelled.ok ? levelled.connection : route,
		model,
		providers.knowledgeBase,
	);
	// Patch live probe capabilities (such as thinkingControlRuntime and allowedOpenAIParams) onto the synthesized model
	// so side calls translate forced thinking levels identically to the main loop.
	applyModelCapabilityPatch(model, refined.capabilities);
	const pricing = resolveEffectivePricing(route.connection, route.runtime, route.wireModelId);
	return {
		model,
		connection: route.connection,
		runtime: route.runtime,
		connectionId: route.connectionId,
		runtimeId: route.runtimeId,
		wireModelId: route.wireModelId,
		...pricingBasisFields(route),
		pricing,
		rates: pricing.rates,
		apiKey: sideAuth.apiKey,
		...sideAuth,
		thinkingLevel: levelled.ok ? refined.effectiveThinkingLevel : "off",
		routeOrigin: entry.origin,
	};
}

/** The chat loop's steering triage over the queued entries. */
export function createChatLoopSteering(loop: ChatLoopAfterStateMachine, state: ChatLoopSteeringState) {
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
		const triage = triageSettingsView(deps.getSettings(), deps.providers);
		if (!triage.enabled || triage.wire === "none" || queues.entries().length < triageFloor(triage, deps.systemOne))
			return;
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

	const runTriage = async (): Promise<void> => {
		if (triageInFlight || !state.streaming || !state.runtime) return;
		const settings = deps.getSettings();
		const triage = triageSettingsView(settings, deps.providers);
		if (triage.wire === "none") {
			if (triage.enabled) resolveSideRoute(deps.providers, settings, "triage", { announce: true });
			queues.notifyTriageSettled();
			return;
		}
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

	/** The side-model round. Walks role `triage`'s chat targets through `walkSideRouteChain` with no main fallback. */
	const runSideTriage = async (asked: ReadonlyArray<TriageEntry>): Promise<void> => {
		if (!state.runtime) return;
		const settings = deps.getSettings();
		const triage = settings.chat.steering.triage;
		const { resolution, engines } = resolveDecideRoutes(settings, deps.providers, "triage", { announce: true });
		if (resolution.status !== "routed" || resolution.targets.length === 0) return;
		const llmModelByIndex = new Map<number, string | undefined>();
		for (const resolved of engines) {
			if (resolved.engine.kind === "llm") llmModelByIndex.set(resolved.origin.index, resolved.engine.model);
		}
		const chatTargets = resolution.targets.flatMap((entry) => {
			if (!llmModelByIndex.has(entry.index)) return [];
			const declaredModel = llmModelByIndex.get(entry.index);
			return entry.model === null && declaredModel !== undefined ? [{ ...entry, model: declaredModel }] : [entry];
		});
		if (chatTargets.length === 0) return;
		const chatResolution = { ...resolution, targets: chatTargets };
		const first = chatTargets[0] as ResolvedSideTarget;
		// A model the gateway may load for this round gets that time on top of the round's own budget.
		const timeoutMs =
			triage.timeoutMs +
			(first.model !== null ? modelLoadAllowanceMs(deps.providers, first.target.connection, first.model) : 0);
		const controller = new AbortController();
		const deadline = setTimeout(() => controller.abort(timeoutAbortReason("steering triage", timeoutMs)), timeoutMs);
		deadline.unref?.();
		const origin = deps.session?.current() ?? null;
		const ask = async (resolved: SideRoundModel): Promise<SideQuestionResult | null> => {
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
					beforeRequest: sideCallAdmission(origin, slot, controller.signal, false, {
						connectionId: resolved.connectionId,
						runtimeId: resolved.runtimeId,
						wireModelId: resolved.wireModelId,
						purpose: "steering triage",
						interaction: "background",
						connection: resolved.connection,
						runtime: resolved.runtime,
						pricing: resolved.pricing,
					}),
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
			const result = await walkSideRouteChain({
				providers: deps.providers,
				role: "triage",
				resolution: chatResolution,
				sessionId: origin?.id ?? null,
				signal: controller.signal,
				run: async (entry) => {
					return ask(await prepareSideTarget(deps.providers, "triage", entry, controller.signal));
				},
			});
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
				void loop.late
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
