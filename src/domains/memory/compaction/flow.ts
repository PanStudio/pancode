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
import { markColdRouteFailure, markRouteRefusal } from "../../../core/call-failure.js";
import type { PancodeSettings } from "../../../core/config.js";
import type { ThinkingLevel } from "../../../core/defaults.js";
import type { SideCallAuth } from "../../../core/oauth-retry.js";
import { pruneProviderCheckpoints } from "../../../core/provider-checkpoint.js";
import { providerCheckpointFromMessage } from "../../../core/provider-checkpoint-handle.js";
import { mainRoute } from "../../../core/route-layers.js";
import type { EventPayload } from "../../../core/telemetry/events.js";
import { telemetryHub } from "../../../core/telemetry/hub.js";
import { pricingBasisFields } from "../../../core/telemetry/pricing.js";
import { sessionPaths } from "../../../engine/session.js";
import type { AgentMessage, EngineModel } from "../../../engine/types.js";
import type { EffectivePricing } from "../../providers/catalog.js";
import type { ProvidersContract, ResolvedRuntimeConnection, RuntimeTier } from "../../providers/index.js";
import {
	applyModelCapabilityPatch,
	connectionRequiresAuth,
	endpointCapacitiesForStatuses,
	endpointCapacityFor,
	LOCAL_API_KEY_FALLBACK,
	modelEndpointKey,
	modelLoadAllowanceMs,
	prepareBackgroundModelMetadata,
	type ResolvedSideTarget,
	refineRuntimeConnectionWithModelHints,
	registerForegroundStream,
	resolveEffectivePricing,
	resolveRuntimeConnection,
	resolveSideCallAuth,
	resolveSideRoute,
	routerEndpointKey,
	walkSideRouteChain,
} from "../../providers/index.js";
import type { SchedulingContract } from "../../scheduling/contract.js";
import type { MeteredTarget } from "../../scheduling/index.js";
import type { SessionContract, SessionMeta } from "../../session/contract.js";
import type { CompactionSummaryEntry, CompactionTrigger, SessionEntry } from "../../session/entries.js";
import {
	continuityProjectionTokens,
	estimateAgentContextBreakdown,
	filterEntriesToActivePath,
	firstTokenStallLimitMs,
	isOperatorMessage,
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
import type {
	BackgroundCompactionBudget,
	BackgroundCompactionCommitOptions,
	CompactInput,
	CompactResult,
	PreparedBackgroundCompaction,
} from "./types.js";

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
	/** Background snapshot + deferred-commit mode for soft pre-compaction. */
	background?: BackgroundCompactionBudget;
};

/** How the summarizer request is admitted and what memory it may offer. */
export interface CompactionFlowAdmission {
	scheduling?: SchedulingContract;
	headless?: boolean;
	/** Foreground blocking compaction may ask for metered consent; speculative/background work skips (#90). */
	interaction?: "foreground" | "background";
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
	connection: ResolvedRuntimeConnection["connection"];
	runtime: ResolvedRuntimeConnection["runtime"];
	pricing: EffectivePricing;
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

async function resolveCompactionTarget(
	entry: ResolvedSideTarget,
	providers: ProvidersContract,
	signal?: AbortSignal,
): Promise<CompactionResolution> {
	const connectionId = entry.target.connection;
	const wireModelId = entry.model;
	const requestedThinkingLevel = entry.target.thinkingLevel ?? "off";
	if (!connectionId || !wireModelId) {
		throw markColdRouteFailure(new Error("the compaction route names no model; select a connection/model target"));
	}
	await prepareBackgroundModelMetadata(providers, connectionId, signal);
	const status = providers.list().find((candidate) => candidate.connection.id === connectionId);
	if (!status?.available) {
		throw markColdRouteFailure(
			new Error("the compaction route's connection is unavailable; check it with pancode connections"),
		);
	}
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
		throw markRouteRefusal(
			new Error("the compaction route cannot run as a summarizer; select an available HTTP chat model"),
		);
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
		throw markRouteRefusal(
			new Error("the compaction route could not be prepared; check the selected connection/model configuration"),
		);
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
		throw markRouteRefusal(
			new Error(
				"the compaction route's authentication is unavailable; authenticate the selected connection with pancode auth",
			),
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
	const pricing = resolveEffectivePricing(route.connection, route.runtime, route.wireModelId);
	return {
		model,
		connection: route.connection,
		runtime: route.runtime,
		pricing,
		...pricingBasisFields(route),
		rates: pricing.rates,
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

function buildCompactionSummaryTarget(
	route: CompactionResolution,
	sessionId: string,
	trigger: CompactionTrigger | undefined,
	interaction: "foreground" | "background",
	signal?: AbortSignal,
): MeteredTarget {
	return {
		connectionId: route.connectionId,
		runtimeId: route.runtimeId,
		wireModelId: route.wireModelId,
		origin: trigger ? `compaction (${trigger})` : "compaction",
		interaction,
		sessionId,
		connection: route.connection,
		runtime: route.runtime,
		pricing: route.pricing,
		...(signal ? { signal } : {}),
	};
}

/**
 * Checks one summary call against metered consent and the session cost ceiling (#90).
 * An unpriced route projects nothing, but the session's settled spend may already be at the
 * ceiling and metered consent still applies per resolved destination.
 */
async function admitCompactionSummaryCall(
	admission: CompactionFlowAdmission | undefined,
	hold: AdmissionHold,
	target: MeteredTarget,
	signal?: AbortSignal,
	skipCeilingPreflight = false,
): Promise<void> {
	const scheduling = admission?.scheduling;
	if (!scheduling) return;
	if (skipCeilingPreflight) {
		await scheduling.admitMeteredCall?.(target);
		return;
	}
	const foreground = target.interaction === "foreground" && (admission.interaction ?? "foreground") === "foreground";
	if (scheduling.admitPaidRequest) {
		await scheduling.admitPaidRequest({
			waitForRaise: foreground && admission.headless !== true,
			target,
			connectionId: target.connectionId,
			...(admission.getCeilingUsd ? { getCeilingUsd: admission.getCeilingUsd } : {}),
			// The ceiling held this summary call, so its admission stage reads as a budget wait (#424, #434).
			onBlocked: () => {
				hold.waitedOn = "budget";
			},
			...(signal ? { signal } : {}),
		});
	} else {
		await scheduling.admitMeteredCall?.(target);
	}
}

/** What a compaction needs of telemetry: its session's journal. */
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
	const background = budget?.background;
	const isBackground = background !== undefined;
	const effectiveInteraction: "foreground" | "background" = isBackground
		? "background"
		: (admission?.interaction ?? "foreground");
	const effectiveAdmission =
		admission === undefined ? undefined : isBackground ? { ...admission, interaction: "background" as const } : admission;
	const activeLeafTurnId = session.leafId(meta.id) ?? undefined;
	const isOriginCurrent = isBackground
		? () => session.current()?.id === meta.id && background.isLineageValid()
		: () => session.current()?.id === meta.id && (session.leafId(meta.id) ?? undefined) === activeLeafTurnId;
	const entries = isBackground
		? withProviderCheckpointMeasurements(background.snapshotEntries)
		: withProviderCheckpointMeasurements(filterEntriesToActivePath(session.readEntries(), activeLeafTurnId));
	if (entries.length === 0) return null;
	// Keep this owner alive through checkpoint publication, after individual streams close (#434).
	const lease = await telemetry?.acquireTelemetrySession?.(
		meta,
		{ role: "compaction", id: meta.id },
		budget?.chargeTurnId,
	);
	const telemetryContext = lease ? { ...lease.context } : null;
	const started = performance.now();
	const callIds = new Set<string>();
	const closure: EventPayload<"compaction.settled"> = { callIds: [], outcome: "failed", checkpointTurnId: null };
	let settledEmitted = false;
	let deferSettlement = false;
	const emitSettled = (payload: EventPayload<"compaction.settled">, durationMs: number): void => {
		if (settledEmitted || telemetryContext === null || callIds.size === 0) return;
		settledEmitted = true;
		telemetryHub().emit(
			"compaction.settled",
			{ ...payload, callIds: [...callIds], durationMs: Math.max(0, Math.round(durationMs)) },
			telemetryContext,
		);
	};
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
		const sideResolution = resolveSideRoute(providers, settings, "compaction");
		if (sideResolution.status !== "routed" || sideResolution.targets.length === 0) {
			throw new Error(
				sideResolution.explanation[0] ?? "no compaction route configured; set routes.compaction or routes.main",
			);
		}
		if (!isOriginCurrent()) throw new Error("compaction session or branch changed before summarization");
		// The summary calls of the current route attempt; `callIds` stays operation-wide across attempts.
		let attemptCalls = 0;
		const {
			providerCompaction,
			livePrefix,
			summaryOutputCap,
			chatRouteSummaryOutputCap,
			onRouteFallback,
			background: _background,
			...compactionBudget
		} = budget ?? {};
		const main = mainRoute(settings);
		// A call's own signal wakes it when parked in admission, a split fold's sibling failure included (MD10).
		// Ceiling preflight (`summaryAdmitted`) is separate from per-send metered consent: even when a recursive
		// fallback already passed ceiling preflight, each actual destination still requires metered permission (#90).
		const admitSummary = async (
			hold: AdmissionHold,
			route: CompactionResolution,
			signal?: AbortSignal,
			skipCeilingPreflight = effectiveAdmission?.summaryAdmitted === true,
		): Promise<void> => {
			const effectiveSignal = signal ?? budget?.signal;
			const target = buildCompactionSummaryTarget(route, meta.id, trigger, effectiveInteraction, effectiveSignal);
			if (!skipCeilingPreflight) await budget?.beforeSummaryCall?.(hold, signal);
			await admitCompactionSummaryCall(effectiveAdmission, hold, target, effectiveSignal, skipCeilingPreflight);
		};
		// Two summaries admitted together both read the same settled spend, so under a cost ceiling a split fold's pair
		// runs in sequence and the second is admitted against what the first spent (MD2, MD10).
		const costCeilingActive = (): boolean => {
			const scheduling = effectiveAdmission?.scheduling;
			if (!effectiveAdmission || effectiveAdmission.summaryAdmitted || !scheduling?.admitPaidRequest) return false;
			return (
				(effectiveAdmission.getCeilingUsd?.() ?? scheduling.ceilingUsd()) > 0 ||
				(scheduling.runCostCap?.() ?? null) !== null
			);
		};

		const preparedRoutes = new Map<number, CompactionResolution>();
		const prepareTarget = async (entry: ResolvedSideTarget): Promise<CompactionResolution> => {
			const cached = preparedRoutes.get(entry.index);
			if (cached !== undefined) return cached;
			const next = await resolveCompactionTarget(entry, providers, budget?.signal);
			preparedRoutes.set(entry.index, next);
			return next;
		};

		// One summary attempt on one route; every route-dependent setting comes from `route`.
		const runOnRoute = async (
			entry: ResolvedSideTarget,
			route: CompactionResolution,
			isFallback: boolean,
		): Promise<CompactResult> => {
			attemptCalls = 0;
			const onMainRoute = main !== null && route.connectionId === main.connection && route.wireModelId === main.model;
			// A compaction summary is a full streamed request against its resolved connection.
			// The whole transcript goes to it, so the session's restrictions decide first.
			const flowViolation = effectiveAdmission?.admitFlow?.({
				connectionId: route.connectionId,
				runtimeId: route.runtimeId,
				wireModelId: route.wireModelId,
			});
			const nativeEnabled =
				!isBackground &&
				!isFallback &&
				onMainRoute &&
				settings.context.compaction.provider === "native" &&
				route.runtimeId === "openai-codex";
			let nativeAdmission: Promise<void> | undefined;
			let nativeAdmissionShared = false;
			// A summary that fell back to the main route shares its small window with the history it reads (bt-18).
			// A first target that is the chat route (the configured head was skipped) needs the chat cap as a fallback does.
			const routeSummaryOutputCap =
				isFallback || onMainRoute ? (summaryOutputCap ?? chatRouteSummaryOutputCap) : summaryOutputCap;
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
									route: entry.origin,
									...(budget?.chargeTurnId !== undefined ? { turnId: budget.chargeTurnId } : {}),
									connectionId: route.connectionId,
									runtimeId: route.runtimeId,
									...(route.runtimeTier !== undefined ? { tier: route.runtimeTier } : {}),
									...(route.model.baseUrl ? { baseUrl: route.model.baseUrl } : {}),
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
						const scope = effectiveAdmission?.memory?.observationStatus().scope;
						if (!scope) return null;
						// Units come from the raw ledger slice, the material the batches were
						// prepared from; an uncovered unit is serialized from the projected
						// entries under the ordinary text's caps, so it costs and carries what
						// the ordinary summary would have.
						return (
							effectiveAdmission?.memory?.offerCompaction({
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
					...(onMainRoute && livePrefix ? { livePrefix } : {}),
					...(routeSummaryOutputCap !== undefined ? { summaryOutputCap: routeSummaryOutputCap } : {}),
					...(nativeEnabled && providerCompaction ? { providerCompaction } : {}),
					...(nativeEnabled
						? { providerCheckpointSource: { sessionId: meta.id, archive: sessionPaths(meta).current } }
						: {}),
					...(trigger === "auto" ? { automatic: true } : {}),
					...(settings.context.compaction.provider === "native" && !nativeEnabled && !isBackground
						? { providerFallbackReason: "non-codex-or-compaction-override" }
						: {}),
					// Native rejection and its first portable retry share ceiling preflight (#423), never per-send metered
					// permission across sends or targets (#90); a split fold's second summary runs full admission on its own.
					beforeSummaryCall: async (hold, signal) => {
						if (flowViolation !== undefined && flowViolation !== null)
							throw markRouteRefusal(tagCompactionFailure(new Error(`compaction refused: ${flowViolation}`), "refused"));
						if (!nativeEnabled || !providerCompaction) {
							await admitSummary(hold, route, signal);
							return;
						}
						if (nativeAdmission === undefined) {
							nativeAdmission = admitSummary(hold, route, signal);
							await nativeAdmission;
							return;
						}
						if (nativeAdmissionShared) {
							await admitSummary(hold, route, signal);
							return;
						}
						nativeAdmissionShared = true;
						await nativeAdmission;
						await admitSummary(hold, route, signal, true);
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

		const assertOriginCurrent = (): void => {
			if (!isOriginCurrent()) {
				throw tagCompactionFailure(
					new Error("compaction session or branch changed; summary discarded and originating usage retained"),
					"superseded",
				);
			}
		};
		let activeRoute: CompactionResolution | null = null;
		const result = await walkSideRouteChain({
			providers,
			role: "compaction",
			resolution: sideResolution,
			sessionId: meta.id,
			...(budget?.signal ? { signal: budget.signal } : {}),
			run: async (entry, { isFallback }) => {
				const route = await prepareTarget(entry);
				budget?.signal?.throwIfAborted();
				assertOriginCurrent();
				activeRoute = route;
				return runOnRoute(entry, route, isFallback);
			},
			extraAdvanceReason: (error) =>
				compactionFailureOf(error, false).cause === "window" || isProviderOverflowFailure(error)
					? "summary exceeded the route's context window"
					: null,
			acceptNext: async (next, previous, _error, cold) => {
				assertOriginCurrent();
				if (cold) return true;
				const prevRoute = preparedRoutes.get(previous.index);
				let candidateRoute: CompactionResolution;
				try {
					candidateRoute = await prepareTarget(next);
				} catch {
					budget?.signal?.throwIfAborted();
					return false;
				}
				const prevWindow = prevRoute?.model.contextWindow ?? 0;
				const nextWindow = candidateRoute.model.contextWindow;
				return !(prevWindow > 0 && nextWindow > 0 && nextWindow <= prevWindow);
			},
			onFallback: (next) => {
				onRouteFallback?.({ connectionId: next.target.connection, modelId: next.model ?? "default" });
			},
		});
		if (activeRoute === null) throw new Error("compaction completed without a resolved route");
		const resolvedRoute: CompactionResolution = activeRoute;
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
			result.usage = { ...result.usage, connectionId: resolvedRoute.connectionId, modelId: resolvedRoute.wireModelId };
		}
		if (isBackground && background.deferCommit) {
			const summarizeDurationMs = Math.max(0, Math.round(performance.now() - started));
			const preparedBackground = createPreparedBackgroundCompaction({
				replay,
				session,
				meta,
				snapshotEntries: entries,
				background,
				result,
				trigger,
				providerReplayFallback: budget?.providerReplayFallback,
				callIds,
				baseClosure: { ...closure },
				summarizeDurationMs,
				emitSettled,
			});
			deferSettlement = true;
			return { ...result, preparedBackground };
		}
		return await commitForegroundCheckpoint({
			replay,
			session,
			meta,
			entries,
			activeLeafTurnId,
			isOriginCurrent,
			result,
			callIds,
			closure,
			trigger,
			budget,
			onProviderCheckpointFallback: () => {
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
			},
		});
	} catch (error) {
		// A failed compaction names why on its journal row, not only in the session ledger (FX-6).
		if (closure.outcome === "failed") {
			const failure = compactionFailureOf(error, budget?.signal?.aborted === true);
			closure.failureCause = failure.cause;
			if (failure.defect !== undefined) closure.checkpointDefect = failure.defect;
		}
		throw error;
	} finally {
		if (!deferSettlement) emitSettled(closure, performance.now() - started);
		await lease?.release();
	}
}

function replayEntryTokens(
	replay: CompactionReplay,
	session: SessionContract,
	history: ReadonlyArray<SessionEntry>,
	activeLeafTurnId: string | undefined,
): number {
	return estimateAgentContextBreakdown({
		messages: replay(session, history, activeLeafTurnId).map((message) => {
			const checkpoint = providerCheckpointFromMessage(message);
			if (!checkpoint || checkpoint.replayInputTokens === undefined) return message;
			// Replay input includes the static prefix and tail. Only native output
			// prices the opaque contribution on this message-only basis (#422).
			const { replayInputTokens: _inclusive, ...contribution } = checkpoint;
			return { ...message, pancodeProviderCheckpoint: contribution };
		}),
	}).messageTokens;
}

function buildCompactionSummaryEntry(input: {
	result: CompactResult;
	callIds: ReadonlySet<string>;
	parentTurnId: string | null;
	firstKeptTurnId: string;
	userContext: CompactResult["userContext"];
	continuityCarry: ReturnType<typeof checkpointContinuityCarry>;
}): Omit<CompactionSummaryEntry, "timestamp"> {
	const { result, callIds, parentTurnId, firstKeptTurnId, userContext, continuityCarry } = input;
	return {
		kind: "compactionSummary",
		...(callIds.size > 0 ? { callIds: [...callIds] } : result.callIds === undefined ? {} : { callIds: result.callIds }),
		turnId: randomUUID(),
		// A checkpoint hangs from the path's newest message, as native and step checkpoints do, so /tree shows it
		// after the suffix it kept rather than as a sibling branch of that suffix (CTX-12). Which path replays it
		// keys on firstKeptTurnId, never on this parent.
		parentTurnId,
		summary: result.summary,
		...(result.providerCheckpoint ? { providerCheckpoint: result.providerCheckpoint } : {}),
		...(result.providerFallbackReason ? { providerFallbackReason: result.providerFallbackReason } : {}),
		...(result.skillContext ? { skillContext: result.skillContext } : {}),
		...(userContext ? { userContext } : {}),
		...(result.memoryReceipt ? { memoryReceipt: result.memoryReceipt } : {}),
		tokensBefore: result.tokensBefore,
		firstKeptTurnId,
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
}

type CheckpointTokenFigures = ReturnType<NonNullable<CompactionFlowBudget["checkpointTokenFigures"]>>;

function priceAndFinalizeCheckpoint(input: {
	replay: CompactionReplay;
	session: SessionContract;
	entries: ReadonlyArray<SessionEntry>;
	activeLeafTurnId: string | undefined;
	entry: Omit<CompactionSummaryEntry, "timestamp">;
	result: CompactResult;
	trigger: CompactionTrigger | undefined;
	providerReplayFallback: boolean | undefined;
	checkpointTokenFigures: CompactionFlowBudget["checkpointTokenFigures"];
	checkpointForSummary: CompactionFlowBudget["checkpointForSummary"];
	closure: EventPayload<"compaction.settled">;
}): { ok: false; result: CompactResult } | { ok: true; figures: CheckpointTokenFigures | undefined } {
	const {
		replay,
		session,
		entries,
		activeLeafTurnId,
		entry,
		result,
		trigger,
		providerReplayFallback,
		checkpointTokenFigures,
		checkpointForSummary,
		closure,
	} = input;
	// Raw rows include already summarized or evicted bodies. Price both live
	// projections without stale provider usage anchors before publishing (#422).
	// An unusable native handle is removed by destination replay before the cut (#422).
	const comparisonEntries = providerReplayFallback
		? entries.filter((candidate) => candidate.kind !== "compactionSummary" || !candidate.providerCheckpoint)
		: entries;
	const replayBefore = replayEntryTokens(replay, session, comparisonEntries, activeLeafTurnId);
	const replayAfter = replayEntryTokens(
		replay,
		session,
		[...comparisonEntries, { ...entry, timestamp: new Date().toISOString() }],
		activeLeafTurnId,
	);
	const { preparedBackground: _bg, ...plainResult } = result;
	if (replayAfter >= replayBefore) {
		closure.outcome = "discarded";
		return { ok: false, result: { ...plainResult, noGain: true } };
	}
	// Preserve an inclusive provider anchor's unchanged prefix when no runtime
	// figures are available, applying only the current replay's reduction (#422).
	entry.tokensBefore = Math.max(result.tokensBefore, replayBefore);
	entry.tokensAfter = entry.tokensBefore + replayAfter - replayBefore;
	let figures: CheckpointTokenFigures | undefined;
	if (checkpointTokenFigures) {
		figures = checkpointTokenFigures(entry);
		// The replay comparison above prices both sides at chars/4. The figures price them on the live estimate
		// (anchored before, calibrated after), and a checkpoint that is not smaller there costs more than the history
		// it replaces, so the original ledger stays (CLI-P4).
		if (figures.tokensAfter >= figures.tokensBefore) {
			closure.outcome = "discarded";
			return { ok: false, result: { ...plainResult, noGain: true } };
		}
		entry.tokensBefore = figures.tokensBefore;
		entry.tokensAfter = figures.tokensAfter;
	}
	if (checkpointForSummary) {
		entry.continuity = checkpointForSummary(entry.turnId, entry.tokensBefore, entry.tokensAfter ?? 0);
	}
	if (trigger !== undefined) entry.trigger = trigger;
	return { ok: true, figures };
}

function appendCompactionCheckpoint(
	session: SessionContract,
	meta: SessionMeta,
	entry: Omit<CompactionSummaryEntry, "timestamp">,
	result: CompactResult,
	closure: EventPayload<"compaction.settled">,
	figures: CheckpointTokenFigures | undefined,
): void {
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
}

async function commitForegroundCheckpoint(input: {
	replay: CompactionReplay;
	session: SessionContract;
	meta: SessionMeta;
	entries: ReadonlyArray<SessionEntry>;
	activeLeafTurnId: string | undefined;
	isOriginCurrent: () => boolean;
	result: CompactResult;
	callIds: ReadonlySet<string>;
	closure: EventPayload<"compaction.settled">;
	trigger: CompactionTrigger | undefined;
	budget: CompactionFlowBudget | undefined;
	onProviderCheckpointFallback: () => Promise<CompactResult | null>;
}): Promise<CompactResult | null> {
	const {
		replay,
		session,
		meta,
		entries,
		activeLeafTurnId,
		isOriginCurrent,
		result,
		callIds,
		closure,
		trigger,
		budget,
		onProviderCheckpointFallback,
	} = input;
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
	const parentTurnId =
		result.checkpointParentTurnId ??
		[...entries].reverse().find((candidate) => candidate.kind === "message")?.turnId ??
		null;
	const entry = buildCompactionSummaryEntry({
		result,
		callIds,
		parentTurnId,
		firstKeptTurnId: result.firstKeptTurnId ?? "",
		userContext: result.userContext,
		continuityCarry,
	});
	const priced = priceAndFinalizeCheckpoint({
		replay,
		session,
		entries,
		activeLeafTurnId,
		entry,
		result,
		trigger,
		providerReplayFallback: budget?.providerReplayFallback,
		checkpointTokenFigures: budget?.checkpointTokenFigures,
		checkpointForSummary: budget?.checkpointForSummary,
		closure,
	});
	if (!priced.ok) return priced.result;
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
		return onProviderCheckpointFallback();
	}
	appendCompactionCheckpoint(session, meta, entry, result, closure, priced.figures);
	return { ...result, checkpointId: entry.turnId };
}

function createPreparedBackgroundCompaction(input: {
	replay: CompactionReplay;
	session: SessionContract;
	meta: SessionMeta;
	snapshotEntries: ReadonlyArray<SessionEntry>;
	background: BackgroundCompactionBudget;
	result: CompactResult;
	trigger: CompactionTrigger | undefined;
	providerReplayFallback: boolean | undefined;
	callIds: ReadonlySet<string>;
	baseClosure: EventPayload<"compaction.settled">;
	summarizeDurationMs: number;
	emitSettled: (payload: EventPayload<"compaction.settled">, durationMs: number) => void;
}): PreparedBackgroundCompaction {
	const {
		replay,
		session,
		meta,
		snapshotEntries,
		background,
		result,
		trigger,
		providerReplayFallback,
		callIds,
		baseClosure,
		summarizeDurationMs,
		emitSettled,
	} = input;
	let settled = false;
	const emitDiscard = (): void => {
		if (settled) return;
		settled = true;
		emitSettled({ ...baseClosure, outcome: "discarded", checkpointTurnId: null }, summarizeDurationMs);
	};
	return {
		sessionId: meta.id,
		snapshotEntryCount: snapshotEntries.length,
		discard: emitDiscard,
		commit(options?: BackgroundCompactionCommitOptions): CompactResult {
			if (settled) {
				throw tagCompactionFailure(new Error("background compaction was already settled"), "superseded");
			}
			const commitStarted = performance.now();
			if (options?.signal?.aborted) {
				emitDiscard();
				options.signal.throwIfAborted();
			}
			if (session.current()?.id !== meta.id || !background.isLineageValid()) {
				emitDiscard();
				throw tagCompactionFailure(new Error("compaction ownership changed before publication"), "superseded");
			}
			const currentLeafTurnId = options?.leafTurnId ?? session.leafId(meta.id) ?? undefined;
			const currentActive = withProviderCheckpointMeasurements(
				filterEntriesToActivePath(session.readEntries(), currentLeafTurnId),
			);
			if (
				currentActive.length < snapshotEntries.length ||
				snapshotEntries.some((candidate, index) => currentActive[index]?.turnId !== candidate.turnId)
			) {
				emitDiscard();
				throw tagCompactionFailure(new Error("compaction lineage diverged since snapshot"), "superseded");
			}
			const addedSinceSnapshot = currentActive.slice(snapshotEntries.length);
			if (addedSinceSnapshot.some((candidate) => candidate.kind === "compactionSummary")) {
				emitDiscard();
				throw tagCompactionFailure(
					new Error("intervening compaction checkpoint invalidated background summary"),
					"superseded",
				);
			}
			const rebasedFirstKeptTurnId =
				result.firstKeptTurnId && result.firstKeptTurnId.length > 0
					? result.firstKeptTurnId
					: (addedSinceSnapshot.find((candidate) => candidate.kind === "message")?.turnId ?? "");
			const parentTurnId = [...currentActive].reverse().find((candidate) => candidate.kind === "message")?.turnId ?? null;
			const continuityCarry = checkpointContinuityCarry({
				entries: currentActive,
				sessionId: meta.id,
				...(meta.parentSessionId && meta.parentTurnId
					? { fork: { parentSessionId: meta.parentSessionId, parentTurnId: meta.parentTurnId } }
					: {}),
			});
			const omitUserContext =
				options?.pendingOperatorTurn === true || addedSinceSnapshot.some((candidate) => isOperatorMessage(candidate));
			const rebasedUserContext = omitUserContext ? undefined : result.userContext;
			const entry = buildCompactionSummaryEntry({
				result,
				callIds,
				parentTurnId,
				firstKeptTurnId: rebasedFirstKeptTurnId,
				userContext: rebasedUserContext,
				continuityCarry,
			});
			const commitClosure: EventPayload<"compaction.settled"> = { ...baseClosure };
			const priced = priceAndFinalizeCheckpoint({
				replay,
				session,
				entries: currentActive,
				activeLeafTurnId: currentLeafTurnId,
				entry,
				result,
				trigger,
				providerReplayFallback,
				checkpointTokenFigures: options?.checkpointTokenFigures,
				checkpointForSummary: options?.checkpointForSummary,
				closure: commitClosure,
			});
			if (!priced.ok) {
				settled = true;
				emitSettled(commitClosure, summarizeDurationMs + (performance.now() - commitStarted));
				return priced.result;
			}
			if (options?.signal?.aborted) {
				emitDiscard();
				options.signal.throwIfAborted();
			}
			if (session.current()?.id !== meta.id || !background.isLineageValid()) {
				emitDiscard();
				throw tagCompactionFailure(new Error("compaction ownership changed before publication"), "superseded");
			}
			try {
				appendCompactionCheckpoint(session, meta, entry, result, commitClosure, priced.figures);
				settled = true;
				emitSettled(commitClosure, summarizeDurationMs + (performance.now() - commitStarted));
			} catch (error) {
				if (commitClosure.outcome === "failed") {
					const failure = compactionFailureOf(error, options?.signal?.aborted === true);
					commitClosure.failureCause = failure.cause;
					if (failure.defect !== undefined) commitClosure.checkpointDefect = failure.defect;
				}
				settled = true;
				emitSettled(commitClosure, summarizeDurationMs + (performance.now() - commitStarted));
				throw error;
			}
			const { preparedBackground: _bg, userContext: _oldUserContext, ...baseResult } = result;
			return {
				...baseResult,
				...(rebasedUserContext !== undefined ? { userContext: rebasedUserContext } : {}),
				firstKeptTurnId: entry.firstKeptTurnId || null,
				checkpointId: entry.turnId,
			};
		},
	};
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
