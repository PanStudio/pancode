// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The compaction flow: resolve the summarizer route, admit and run the summary
 * call, and publish the checkpoint onto the live session ledger. The composition
 * root only binds the session-control replay through `CompactionReplay`, since a
 * domain may not reach session-control.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { isColdRouteFailure, markColdRouteFailure } from "../../../core/call-failure.js";
import type { PancodeSettings } from "../../../core/config.js";
import type { ThinkingLevel } from "../../../core/defaults.js";
import type { SideCallAuth } from "../../../core/oauth-retry.js";
import { pruneProviderCheckpoints } from "../../../core/provider-checkpoint.js";
import { providerCheckpointFromMessage } from "../../../core/provider-checkpoint-handle.js";
import { mainRoute, routeOf, targetWithDefaultModel } from "../../../core/route-layers.js";
import type { EventPayload } from "../../../core/telemetry/events.js";
import { telemetryHub } from "../../../core/telemetry/hub.js";
import { pricingBasisFields } from "../../../core/telemetry/pricing.js";
import { sessionPaths } from "../../../engine/session.js";
import type { AgentMessage, EngineModel } from "../../../engine/types.js";
import type { EffectivePricing } from "../../providers/catalog.js";
import type { ProvidersContract, ResolvedRuntimeConnection, RuntimeTier } from "../../providers/index.js";
import {
	applyModelCapabilityPatch,
	coldRouteDecision,
	connectionRequiresAuth,
	endpointCapacitiesForStatuses,
	endpointCapacityFor,
	LOCAL_API_KEY_FALLBACK,
	modelEndpointKey,
	modelLoadAllowanceMs,
	prepareBackgroundModelMetadata,
	refineRuntimeConnectionWithModelHints,
	refuseStoppedSlot,
	registerForegroundStream,
	resolveEffectivePricing,
	resolveRuntimeConnection,
	resolveSideCallAuth,
	routerEndpointKey,
} from "../../providers/index.js";
import type { SchedulingContract } from "../../scheduling/contract.js";
import type { SessionContract } from "../../session/contract.js";
import type { CompactionSummaryEntry, CompactionTrigger, SessionEntry } from "../../session/entries.js";
import {
	continuityProjectionTokens,
	estimateAgentContextBreakdown,
	filterEntriesToActivePath,
	firstTokenStallLimitMs,
	observationCheckpoint,
	observationSourceUnits,
	readCompactionSystemPrompt,
	resolveContinuityProjection,
	withProviderCheckpointMeasurements,
} from "../../session/index.js";
import type { AdmissionHold } from "../../telemetry/call-scope.js";
import type { TelemetryContract } from "../../telemetry/index.js";
import type { MemoryRuntime } from "../runtime.js";
import { compactionFailureOf, isProviderOverflowFailure, tagCompactionFailure } from "./checkpoint-validation.js";
import { compact } from "./compact.js";
import { checkpointContinuityCarry } from "./ledger-extract.js";
import type { CompactInput, CompactResult } from "./types.js";

/** The live budget a caller threads into one compaction. */
export type CompactionFlowBudget = Pick<
	CompactInput,
	| "providerCompaction"
	| "livePrefix"
	| "providerFallbackReason"
	| "providerReplayFallback"
	| "keepRecentTokens"
	| "summaryOutputCap"
	| "retainedTargetTokens"
	| "requireFit"
	| "preserveUserTurnId"
	| "chargeTurnId"
	| "pendingOperatorTurn"
	| "skillContextState"
	| "signal"
	| "beforeSummaryCall"
	| "onSummaryOutput"
	| "checkpointForSummary"
	| "checkpointTokenFigures"
	| "skipSummaryDigest"
> & {
	/** The small-window output cap the summary takes if a compaction slot's attempt falls back to the chat route. */
	chatRouteSummaryOutputCap?: number;
	/** Told before the chat-route fallback attempt, so the live rail names the route the summary now runs on. */
	onRouteFallback?: (route: { connectionId: string; modelId: string }) => void;
};

/** How the summarizer request is admitted and what memory it may offer. */
export interface CompactionFlowAdmission {
	scheduling?: SchedulingContract;
	headless?: boolean;
	getCeilingUsd?: () => number;
	/** Information-flow admission of the summarizer request; the block reason or null. */
	admitFlow?: (destination: { connectionId: string; runtimeId: string; wireModelId: string }) => string | null;
	memory?: MemoryRuntime;
}

/** Replays a branch of the session as the model would see it; session-control owns the replay rules. */
export type CompactionReplay = (
	session: SessionContract,
	history: ReadonlyArray<SessionEntry>,
	activeLeafTurnId: string | undefined,
) => AgentMessage[];

interface CompactionResolution extends SideCallAuth {
	model: EngineModel;
	pricedBy: ResolvedRuntimeConnection["pricedBy"];
	freeRule?: ResolvedRuntimeConnection["freeRule"];
	/** The summarizer route's rates, so its connection-rates calls are priced from their settled counts (#434). */
	rates?: EffectivePricing["rates"];
	connectionId: string;
	runtimeId: string;
	/** The summarizer route's tier, which sets its first-token stall window (CLI-P9). */
	runtimeTier?: RuntimeTier;
	endpointKey: string | null;
	/**
	 * The route's concurrent request bound, null only when nothing bounds its endpoint: no declared, live-discovered,
	 * persisted or runtime-default limit on this connection, and none on another connection sharing the endpoint.
	 */
	endpointLimit: number | null;
	wireModelId: string;
	/** What the summarizer route resolves for the summary's requested level; above off on an always-on model. */
	effectiveThinkingLevel: ResolvedRuntimeConnection["effectiveThinkingLevel"];
	/** The compaction slot's `:thinking` suffix, off without one or on the chat route. */
	requestedThinkingLevel: ThinkingLevel;
	headers?: Record<string, string>;
	apiKey?: string;
}

async function resolveCompactionModel(
	settings: PancodeSettings,
	providers: ProvidersContract,
	signal?: AbortSignal,
	ignoreOverride = false,
): Promise<CompactionResolution | null> {
	const main = mainRoute(settings);
	const compFirst = ignoreOverride ? undefined : routeOf(settings, "compaction").targets[0];
	const slot = compFirst ? targetWithDefaultModel(settings, compFirst) : null;
	const connectionId = slot?.connection ?? main?.connection ?? null;
	const wireModelId = slot?.model ?? main?.model ?? null;
	const requestedThinkingLevel = slot?.thinkingLevel ?? "off";
	if (!connectionId || !wireModelId) return null;
	await prepareBackgroundModelMetadata(providers, connectionId, signal);
	const status = providers.list().find((entry) => entry.connection.id === connectionId);
	const onSlot = slot !== null;
	if (!status?.available) {
		// An unavailable slot connection falls back like a failed load: the summary runs on the chat route instead.
		const error = new Error("the compaction route's connection is unavailable; check it with pancode connections");
		throw onSlot ? markColdRouteFailure(error) : error;
	}
	if (onSlot) refuseStoppedSlot(providers, connectionId, wireModelId);
	const resolved = resolveRuntimeConnection(providers, {
		connectionId,
		wireModelId,
		use: "orchestrator",
		requestedThinkingLevel,
		requireTools: false,
		requireStreaming: true,
	});
	if (!resolved.ok) {
		// Configured identifiers and provider diagnostics can contain terminal controls.
		// Keep the failure actionable without echoing arbitrary provider/config text.
		throw new Error("the compaction route cannot run as a summarizer; select an available HTTP chat model");
	}
	const route = resolved.connection;
	let model: EngineModel;
	try {
		model = route.runtime.synthesizeModel(
			route.connection,
			route.wireModelId,
			providers.knowledgeBase?.lookup(route.wireModelId, route.runtime.id) ?? null,
		);
	} catch {
		throw new Error("the compaction route could not be prepared; check the selected connection/model configuration");
	}
	const refined = refineRuntimeConnectionWithModelHints(route, model, providers.knowledgeBase);
	applyModelCapabilityPatch(model, refined.capabilities);
	const sideAuth = await resolveSideCallAuth(
		providers.auth,
		route.connection,
		route.runtime,
		LOCAL_API_KEY_FALLBACK,
		signal,
	);
	if (connectionRequiresAuth(route.connection, route.runtime) && !sideAuth.apiKey) {
		throw new Error(
			"the compaction route's authentication is unavailable; authenticate the selected connection with pancode auth",
		);
	}
	const endpointKey = modelEndpointKey(route.connection, route.wireModelId);
	// Discovered slots from this process's probe outrank a persisted prior, and a bound any connection sets on the same
	// gateway binds every model behind it (MD10).
	const endpointBound =
		endpointCapacityFor({
			connection: route.connection,
			runtime: route.runtime,
			discoveredSlots: status.probeCapabilities?.parallelSlots,
		}) ??
		(endpointKey === null ? undefined : endpointCapacitiesForStatuses(providers.list())[routerEndpointKey(endpointKey)]);
	return {
		model,
		...pricingBasisFields(route),
		rates: resolveEffectivePricing(route.connection, route.runtime, route.wireModelId).rates,
		connectionId: route.connectionId,
		runtimeId: route.runtime.id,
		...(route.runtime.tier !== undefined ? { runtimeTier: route.runtime.tier } : {}),
		wireModelId: route.wireModelId,
		effectiveThinkingLevel: refined.effectiveThinkingLevel,
		requestedThinkingLevel,
		endpointKey,
		endpointLimit: endpointBound?.limit ?? null,
		...sideAuth,
		...(route.connection.auth?.headers ? { headers: route.connection.auth.headers } : {}),
	};
}

/** What a compaction needs of telemetry: its session's journal. */
/**
 * Checks one summary call against the session cost ceiling. An unpriced route
 * projects nothing, but the session's settled spend may already be at the
 * ceiling, so the check runs whatever the route's pricing.
 */
export async function admitCompactionSummaryCall(
	admission: CompactionFlowAdmission | undefined,
	hold: AdmissionHold,
	signal?: AbortSignal,
): Promise<void> {
	await admission?.scheduling?.admitPaidRequest?.({
		waitForRaise: admission.headless !== true,
		...(admission.getCeilingUsd ? { getCeilingUsd: admission.getCeilingUsd } : {}),
		// The ceiling held this summary call, so its admission stage reads as a budget wait (#424, #434).
		onBlocked: () => {
			hold.waitedOn = "budget";
		},
		...(signal ? { signal } : {}),
	});
}

export type CompactionTelemetry = Pick<TelemetryContract, "acquireTelemetrySession">;

export async function runCompactionFlow(
	replay: CompactionReplay,
	session: SessionContract,
	settings: PancodeSettings,
	providers: ProvidersContract,
	instructions?: string,
	trigger?: CompactionTrigger,
	telemetry?: CompactionTelemetry,
	budget?: CompactionFlowBudget,
	summarize?: CompactInput["summarize"],
	admission?: CompactionFlowAdmission & { summaryAdmitted?: boolean },
): Promise<CompactResult | null> {
	const meta = session.current();
	if (!meta) {
		throw new Error("no current session to compact; start one with /new or /resume first");
	}
	const activeLeafTurnId = session.leafId(meta.id) ?? undefined;
	const isOriginCurrent = () =>
		session.current()?.id === meta.id && (session.leafId(meta.id) ?? undefined) === activeLeafTurnId;
	const entries = withProviderCheckpointMeasurements(filterEntriesToActivePath(session.readEntries(), activeLeafTurnId));
	if (entries.length === 0) return null;
	// Keep this owner alive through checkpoint publication, after individual streams close (#434).
	const lease = await telemetry?.acquireTelemetrySession?.(
		meta,
		{ role: "compaction", id: meta.id },
		budget?.chargeTurnId,
	);
	const started = performance.now();
	const callIds = new Set<string>();
	const closure: EventPayload<"compaction.settled"> = { callIds: [], outcome: "failed", checkpointTurnId: null };
	try {
		// Folded over the full applicable ledger before this compaction cuts it, so
		// the carry written below reflects every durable transition, including ones
		// older than the cut. Resolved once and used for three things: the payload
		// the summary carries, the note's one-time price on both sides of the
		// before/after comparison, and nothing else. Inspection never executes the
		// action it proposes.
		const continuity = resolveContinuityProjection({
			entries,
			sessionId: meta.id,
			...(meta.parentSessionId && meta.parentTurnId
				? { fork: { parentSessionId: meta.parentSessionId, parentTurnId: meta.parentTurnId } }
				: {}),
		});
		// Only this session's own validated fold is carried forward. An inherited
		// note is recall: writing it into this session's summary would republish
		// another branch's transaction under this one's compaction.
		const continuityNote = {
			tokens: continuityProjectionTokens(continuity),
			anchorTurnId: continuity.noteAnchorTurnId,
		};
		budget?.signal?.throwIfAborted();
		const systemPrompt = await readCompactionSystemPrompt(settings.context.compaction.systemPrompt, meta.cwd);
		budget?.signal?.throwIfAborted();
		let resolved: CompactionResolution | null;
		// A cold compaction slot hands the summary to the chat route once, before a byte goes to the slot.
		let resolvedOnChat = false;
		try {
			resolved = await resolveCompactionModel(settings, providers, budget?.signal);
		} catch (error) {
			if (!isColdRouteFailure(error) || budget?.signal?.aborted) throw error;
			const chat = await resolveCompactionModel(settings, providers, budget?.signal, true).catch(() => null);
			const compFirst = routeOf(settings, "compaction").targets[0];
			const slot = compFirst ? targetWithDefaultModel(settings, compFirst) : null;
			const main = mainRoute(settings);
			if (chat === null || (chat.connectionId === slot?.connection && chat.wireModelId === slot?.model)) throw error;
			const decision = coldRouteDecision({
				providers,
				role: "compaction",
				connectionId: slot?.connection ?? chat.connectionId,
				modelId: slot?.model ?? main?.model ?? chat.wireModelId,
				error,
				sessionId: meta.id,
				fallbackTo: `${chat.connectionId}/${chat.wireModelId}`,
			});
			if (decision !== "fallback") throw error;
			budget?.onRouteFallback?.({ connectionId: chat.connectionId, modelId: chat.wireModelId });
			resolved = chat;
			resolvedOnChat = true;
		}
		budget?.signal?.throwIfAborted();
		if (!resolved) {
			throw new Error("no model configured; set routes.main");
		}
		// Summarize only the active branch: after a /tree switch the raw file
		// still holds abandoned sibling turns, and a summary that folds them in
		// would persist abandoned content back into the active context. The full
		// file read stays in place for protected artifacts and the masking
		// rewrite, which are session-global. The task board is not: it used to
		// read the full file too (last taskLedger entry in file order, with no
		// branch filter at all), which was a second, independent instance of this
		// same bug. See the taskBoard wiring below for the fix.
		if (!isOriginCurrent()) throw new Error("compaction session or branch changed before summarization");
		// The summary calls of the current route attempt; `callIds` stays operation-wide across attempts.
		let attemptCalls = 0;
		const {
			providerCompaction,
			livePrefix,
			summaryOutputCap,
			chatRouteSummaryOutputCap,
			onRouteFallback,
			...compactionBudget
		} = budget ?? {};
		const hasOverride = !resolvedOnChat && routeOf(settings, "compaction").status === "routed";
		// A call's own signal wakes it when parked in admission, a split fold's sibling failure included (MD10).
		const admitSummary = async (hold: AdmissionHold, signal?: AbortSignal): Promise<void> => {
			if (admission?.summaryAdmitted) return;
			await budget?.beforeSummaryCall?.(hold, signal);
			await admitCompactionSummaryCall(admission, hold, signal ?? budget?.signal);
		};
		// Two summaries admitted together both read the same settled spend, so under a cost ceiling a split fold's pair
		// runs in sequence and the second is admitted against what the first spent (MD2, MD10).
		const costCeilingActive = (): boolean => {
			const scheduling = admission?.scheduling;
			if (!admission || admission.summaryAdmitted || !scheduling?.admitPaidRequest) return false;
			return (admission.getCeilingUsd?.() ?? scheduling.ceilingUsd()) > 0 || (scheduling.runCostCap?.() ?? null) !== null;
		};

		// One summary attempt on one route; every route-dependent setting comes from `route`.
		const runOnRoute = async (
			route: CompactionResolution,
			allowNative: boolean,
			isFallback: boolean,
		): Promise<CompactResult> => {
			attemptCalls = 0;
			// A compaction summary is a full streamed request against its resolved connection.
			// The whole transcript goes to it, so the session's restrictions decide first.
			const flowViolation = admission?.admitFlow?.({
				connectionId: route.connectionId,
				runtimeId: route.runtimeId,
				wireModelId: route.wireModelId,
			});
			const nativeEnabled =
				allowNative &&
				settings.context.compaction.provider === "native" &&
				!hasOverride &&
				route.runtimeId === "openai-codex";
			let nativeAdmission: Promise<void> | undefined;
			let nativeAdmissionShared = false;
			// The live prefix is the chat route's cached request; another connection never rides it.
			const main = mainRoute(settings);
			const onChatRoute =
				!hasOverride || isFallback || (route.connectionId === main?.connection && route.wireModelId === main?.model);
			// A summary that fell back to the chat route shares its small window with the history it reads (bt-18).
			const routeSummaryOutputCap = isFallback ? (summaryOutputCap ?? chatRouteSummaryOutputCap) : summaryOutputCap;
			// Hold the same canonical endpoint slot as an ordinary turn, /btw round, or
			// pre-warm so dispatch admission and background memory see its real usage.
			const releaseEndpointSlot = route.endpointKey === null ? () => {} : registerForegroundStream(route.endpointKey);
			try {
				return await compact({
					...(telemetry?.acquireTelemetrySession
						? {
								telemetry: {
									origin: meta,
									acquire: telemetry.acquireTelemetrySession,
									role: "compaction",
									...(budget?.chargeTurnId !== undefined ? { turnId: budget.chargeTurnId } : {}),
									connectionId: route.connectionId,
									runtimeId: route.runtimeId,
									...pricingBasisFields(route),
									...(route.rates !== undefined ? { rates: route.rates } : {}),
									onSettled: (facts) => {
										callIds.add(facts.callId);
									},
								},
							}
						: {}),
					entries,
					cwd: meta.cwd,
					offerMemory: (slice, ordinary, serializeRefs) => {
						const scope = admission?.memory?.observationStatus().scope;
						if (!scope) return null;
						// Units come from the raw ledger slice, the material the batches were
						// prepared from; an uncovered unit is serialized from the projected
						// entries under the ordinary text's caps, so it costs and carries what
						// the ordinary summary would have.
						return (
							admission?.memory?.offerCompaction({
								source: { ...scope, checkpoint: observationCheckpoint(entries), units: observationSourceUnits(slice) },
								ordinary,
								serialize: serializeRefs,
							}) ?? null
						);
					},
					continuityNote,
					// MD10: a split fold's second summary runs beside the first only on a route nothing bounds and with no cost
					// ceiling. A bounded route stays serial: the turn's own slot, background holds, other models on the gateway
					// and other processes' worker leases all compete for it, and this hook cannot count them exactly.
					holdSecondSummarySlot: () => {
						if (route.endpointLimit !== null || costCeilingActive()) return null;
						return route.endpointKey === null ? () => {} : registerForegroundStream(route.endpointKey);
					},
					// The summary's output cap reserves reasoning room only when its request still thinks (CTX-3).
					summaryThinkingLevel: route.effectiveThinkingLevel,
					...(route.requestedThinkingLevel !== "off" ? { summaryReasoning: route.effectiveThinkingLevel } : {}),
					...compactionBudget,
					...(onChatRoute && livePrefix ? { livePrefix } : {}),
					...(routeSummaryOutputCap !== undefined ? { summaryOutputCap: routeSummaryOutputCap } : {}),
					...(nativeEnabled && providerCompaction ? { providerCompaction } : {}),
					...(nativeEnabled
						? { providerCheckpointSource: { sessionId: meta.id, archive: sessionPaths(meta).current } }
						: {}),
					...(trigger === "auto" ? { automatic: true } : {}),
					...(settings.context.compaction.provider === "native" && !nativeEnabled
						? { providerFallbackReason: "non-codex-or-compaction-override" }
						: {}),
					// Native rejection and its first portable retry share one transaction admission (#423); a split fold's second
					// portable summary is a new request and is admitted on its own.
					beforeSummaryCall: (hold, signal) => {
						if (flowViolation !== undefined && flowViolation !== null)
							throw tagCompactionFailure(new Error(`compaction refused: ${flowViolation}`), "refused");
						if (!nativeEnabled || !providerCompaction) return admitSummary(hold, signal);
						if (nativeAdmission === undefined) {
							nativeAdmission = admitSummary(hold, signal);
							return nativeAdmission;
						}
						if (nativeAdmissionShared) return admitSummary(hold, signal);
						nativeAdmissionShared = true;
						return nativeAdmission;
					},
					...(summarize ? { summarize } : {}),
					onCall: () => {
						attemptCalls += 1;
					},
					// The main turn's stall rule, on the summarizer's own route (CLI-P9), plus load time if the probe saw the
					// model unloaded.
					summaryStall: {
						streamMs: settings.chat.retry.streamStallMs,
						firstTokenMs: (() => {
							const base = firstTokenStallLimitMs(settings.chat.retry, route.runtimeTier);
							return base === null ? null : base + modelLoadAllowanceMs(providers, route.connectionId, route.wireModelId);
						})(),
					},
					model: route.model,
					...(systemPrompt !== undefined ? { systemPrompt } : {}),
					...(route.headers !== undefined ? { headers: route.headers } : {}),
					...(route.apiKey !== undefined ? { apiKey: route.apiKey } : {}),
					...(route.refreshApiKey ? { refreshApiKey: route.refreshApiKey } : {}),
					...(instructions !== undefined ? { instructions } : {}),
				});
			} finally {
				releaseEndpointSlot();
			}
		};

		let activeRoute = resolved;
		let result: CompactResult;
		try {
			result = await runOnRoute(activeRoute, !hasOverride, resolvedOnChat);
		} catch (error) {
			// A summary too large for the compaction slot's window, by the local fit check or the
			// provider's own overflow, runs once more on the chat route unless both routes report known windows and the
			// chat route's window is no larger than the override's (an unreported 0 window lets the server decide).
			// A cold slot (the residency guard's 409 or 503) runs once on the chat route whatever its window.
			const cold = isColdRouteFailure(error);
			const isWindowFallbackCause =
				compactionFailureOf(error, false).cause === "window" || isProviderOverflowFailure(error);
			if (!hasOverride || budget?.signal?.aborted || !(isWindowFallbackCause || cold)) throw error;
			let fallback: CompactionResolution | null;
			try {
				fallback = await resolveCompactionModel(settings, providers, budget?.signal, true);
			} catch {
				// An unresolvable chat route leaves the override's own failure to report.
				budget?.signal?.throwIfAborted();
				throw error;
			}
			budget?.signal?.throwIfAborted();
			if (!isOriginCurrent()) {
				throw tagCompactionFailure(
					new Error("compaction session or branch changed; summary discarded and originating usage retained"),
					"superseded",
				);
			}
			const sameRoute =
				fallback === null ||
				(fallback.connectionId === activeRoute.connectionId && fallback.wireModelId === activeRoute.wireModelId);
			const smallerOrEqualWindow =
				fallback !== null &&
				fallback.model.contextWindow > 0 &&
				activeRoute.model.contextWindow > 0 &&
				fallback.model.contextWindow <= activeRoute.model.contextWindow;
			if (sameRoute || (!cold && smallerOrEqualWindow) || fallback === null) throw error;
			if (
				cold &&
				coldRouteDecision({
					providers,
					role: "compaction",
					connectionId: activeRoute.connectionId,
					modelId: activeRoute.wireModelId,
					error,
					sessionId: meta.id,
					fallbackTo: `${fallback.connectionId}/${fallback.wireModelId}`,
				}) !== "fallback"
			)
				throw error;
			onRouteFallback?.({ connectionId: fallback.connectionId, modelId: fallback.wireModelId });
			activeRoute = fallback;
			result = await runOnRoute(activeRoute, false, true);
		}
		// What the summary request was sent with, journaled whatever the outcome (CTX-2).
		if (result.summaryMaxTokens !== undefined) closure.summaryOutputCap = Math.round(result.summaryMaxTokens);
		if (result.summaryRoomTokens !== undefined) closure.summaryRoomTokens = Math.round(result.summaryRoomTokens);
		if (budget?.signal?.aborted) {
			budget.signal.throwIfAborted();
		}
		if (!isOriginCurrent()) {
			throw tagCompactionFailure(
				new Error("compaction session or branch changed; summary discarded and originating usage retained"),
				"superseded",
			);
		}
		if (result.messagesSummarized === 0 || result.summary.length === 0) {
			closure.outcome = "discarded";
			if (attemptCalls > 0)
				throw new Error("compaction returned no summary; reported usage retained without a checkpoint");
			// The empty result carries why nothing was summarized, which the
			// operation's conclusion names (#422).
			return result;
		}
		if (result.usage) {
			result.usage = { ...result.usage, connectionId: activeRoute.connectionId, modelId: activeRoute.wireModelId };
		}

		// Refold before publishing the carry. The projection above was resolved
		// before prompt loading, route resolution and the summary stream, and a
		// transition appended during any of those awaits leaves the message leaf
		// untouched, so the origin check just above passes while the carry in hand
		// still says `ready`. §3 requires the summary to embed the *current*
		// validated fold, so the ledger is re-read and refolded here. Only the carry
		// is re-derived: `result` indexes the entry array the cut was computed
		// against, which must not move under it.
		const continuityCarry = checkpointContinuityCarry({
			entries: filterEntriesToActivePath(session.readEntries(), activeLeafTurnId),
			sessionId: meta.id,
			...(meta.parentSessionId && meta.parentTurnId
				? { fork: { parentSessionId: meta.parentSessionId, parentTurnId: meta.parentTurnId } }
				: {}),
		});

		const entry: Omit<CompactionSummaryEntry, "timestamp"> = {
			kind: "compactionSummary",
			...(callIds.size > 0 ? { callIds: [...callIds] } : result.callIds === undefined ? {} : { callIds: result.callIds }),
			turnId: randomUUID(),
			// A checkpoint hangs from the path's newest message, as native and step checkpoints do, so /tree shows it
			// after the suffix it kept rather than as a sibling branch of that suffix (CTX-12). Which path replays it
			// keys on firstKeptTurnId, never on this parent.
			parentTurnId:
				result.checkpointParentTurnId ??
				[...entries].reverse().find((candidate) => candidate.kind === "message")?.turnId ??
				null,
			summary: result.summary,
			...(result.providerCheckpoint ? { providerCheckpoint: result.providerCheckpoint } : {}),
			...(result.providerFallbackReason ? { providerFallbackReason: result.providerFallbackReason } : {}),
			...(result.skillContext ? { skillContext: result.skillContext } : {}),
			...(result.userContext ? { userContext: result.userContext } : {}),
			...(result.memoryReceipt ? { memoryReceipt: result.memoryReceipt } : {}),
			tokensBefore: result.tokensBefore,
			firstKeptTurnId: result.firstKeptTurnId ?? "",
			messagesSummarized: result.messagesSummarized,
			isSplitTurn: result.isSplitTurn,
			// The latest validated fold, carried so the transaction survives the cut
			// that is about to remove its earlier records from replay. It preserves
			// the immutable identity, accepted note, original policy and commit; it
			// never manufactures a commit and never turns an eviction-only outcome
			// into a summarized one. A later ordinary compaction with no handoff of
			// its own still carries the newest validated payload forward, which is
			// what keeps an eviction-only commit's state alive across summary cycles.
			...(continuityCarry === null ? {} : { continuity: continuityCarry }),
			// The summarization call is a real model call. Persisting its provider
			// usage on the entry is what puts it in front of `/usage` and `pancode usage
			// report`, which folded the ledger and so counted every call but this one.
			...(result.usage !== undefined ? { usage: result.usage } : {}),
		};
		const replayTokens = (history: ReadonlyArray<SessionEntry>): number =>
			estimateAgentContextBreakdown({
				messages: replay(session, history, activeLeafTurnId).map((message) => {
					const checkpoint = providerCheckpointFromMessage(message);
					if (!checkpoint || checkpoint.replayInputTokens === undefined) return message;
					// Replay input includes the static prefix and tail. Only native output
					// prices the opaque contribution on this message-only basis (#422).
					const { replayInputTokens: _inclusive, ...contribution } = checkpoint;
					return { ...message, pancodeProviderCheckpoint: contribution };
				}),
			}).messageTokens;
		// Raw rows include already summarized or evicted bodies. Price both live
		// projections without stale provider usage anchors before publishing (#422).
		// An unusable native handle is removed by destination replay before the cut (#422).
		const comparisonEntries = budget?.providerReplayFallback
			? entries.filter((entry) => entry.kind !== "compactionSummary" || !entry.providerCheckpoint)
			: entries;
		const replayBefore = replayTokens(comparisonEntries);
		const replayAfter = replayTokens([...comparisonEntries, { ...entry, timestamp: new Date().toISOString() }]);
		if (replayAfter >= replayBefore) {
			closure.outcome = "discarded";
			return { ...result, noGain: true };
		}
		// Preserve an inclusive provider anchor's unchanged prefix when no runtime
		// figures are available, applying only the current replay's reduction (#422).
		entry.tokensBefore = Math.max(result.tokensBefore, replayBefore);
		entry.tokensAfter = entry.tokensBefore + replayAfter - replayBefore;
		let figures: ReturnType<NonNullable<CompactionFlowBudget["checkpointTokenFigures"]>> | undefined;
		if (budget?.checkpointTokenFigures) {
			figures = budget.checkpointTokenFigures(entry);
			// The replay comparison above prices both sides at chars/4. The figures price them on the live estimate
			// (anchored before, calibrated after), and a checkpoint that is not smaller there costs more than the history
			// it replaces, so the original ledger stays (CLI-P4).
			if (figures.tokensAfter >= figures.tokensBefore) {
				closure.outcome = "discarded";
				return { ...result, noGain: true };
			}
			entry.tokensBefore = figures.tokensBefore;
			entry.tokensAfter = figures.tokensAfter;
		}
		if (budget?.checkpointForSummary) {
			entry.continuity = budget.checkpointForSummary(entry.turnId, entry.tokensBefore, entry.tokensAfter ?? 0);
		}
		if (trigger !== undefined) entry.trigger = trigger;
		// No asynchronous work may separate private publication from the owned ledger append (#423).
		if (budget?.signal?.aborted) {
			budget.signal.throwIfAborted();
		}
		if (!isOriginCurrent()) {
			throw tagCompactionFailure(new Error("compaction ownership changed before publication"), "superseded");
		}
		try {
			result.publishProviderCheckpoint?.();
		} catch {
			budget?.signal?.throwIfAborted();
			const { providerCompaction: _native, ...portableBudget } = budget ?? {};
			return runCompactionFlow(
				replay,
				session,
				settings,
				providers,
				instructions,
				trigger,
				telemetry,
				{ ...portableBudget, providerFallbackReason: "checkpoint-publication-failed" },
				summarize,
				{ ...admission, summaryAdmitted: true },
			);
		}
		closure.checkpointTurnId = entry.turnId;
		closure.outcome = "unresolved";
		try {
			session.appendEntry(entry);
		} catch (error) {
			// A write may have reached the ledger before its caller threw. Reconcile
			// this exact checkpoint identity before choosing a second accounting store.
			let written: boolean;
			try {
				written = compactionCheckpointWasWritten(sessionPaths(meta).current, entry.turnId);
			} catch (recordingError) {
				throw new AggregateError(
					[error, recordingError],
					"compaction checkpoint persistence is unresolved; usage was not duplicated",
				);
			}
			if (!written) {
				closure.outcome = "failed";
				if (result.providerCheckpoint) pruneProviderCheckpoints(result.providerCheckpoint);
				throw tagCompactionFailure(error, "persistence");
			}
			// The ledger holds this checkpoint by id, so the append committed and the
			// caller publishes it like any other; only an absent checkpoint fails.
		}
		session.flushAppends?.();
		closure.outcome = "committed";
		if (figures?.headroomTokens !== undefined) closure.headroomTokens = Math.max(0, Math.round(figures.headroomTokens));
		if (figures?.overTriggerTokens !== undefined && figures.overTriggerTokens > 0)
			closure.overTriggerTokens = Math.round(figures.overTriggerTokens);
		if (figures?.fitReserveTokens !== undefined) closure.fitReserveTokens = Math.round(figures.fitReserveTokens);
		return { ...result, checkpointId: entry.turnId };
	} catch (error) {
		// A failed compaction names why on its journal row, not only in the session ledger (FX-6).
		if (closure.outcome === "failed") {
			const failure = compactionFailureOf(error, budget?.signal?.aborted === true);
			closure.failureCause = failure.cause;
			if (failure.defect !== undefined) closure.checkpointDefect = failure.defect;
		}
		throw error;
	} finally {
		if (lease && callIds.size > 0)
			telemetryHub().emit(
				"compaction.settled",
				{ ...closure, callIds: [...callIds], durationMs: Math.max(0, Math.round(performance.now() - started)) },
				lease.context,
			);
		await lease?.release();
	}
}

function compactionCheckpointWasWritten(path: string, turnId: string): boolean {
	let malformed = false;
	for (const line of readFileSync(path, "utf8").split("\n")) {
		if (line.trim().length === 0) continue;
		try {
			const entry: unknown = JSON.parse(line);
			if (
				entry &&
				typeof entry === "object" &&
				"turnId" in entry &&
				entry.turnId === turnId &&
				"kind" in entry &&
				entry.kind === "compactionSummary"
			)
				return true;
		} catch {
			malformed = true;
		}
	}
	if (malformed) throw new Error("cannot prove checkpoint absence in a malformed session ledger");
	return false;
}
