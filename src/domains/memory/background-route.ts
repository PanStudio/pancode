// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The background memory role's model route: which connection and model a memory
 * step calls, whether it may call it now (budget, quota, endpoint capacity and
 * information flow), and the usage and call journal it settles. The
 * composition root constructs these with its live providers, settings, bus and
 * session spend; the policy itself lives here so changing it never means
 * editing the module that boots every interface.
 */
import {
	classifyCallFailure,
	isColdRouteFailure,
	isRouteFailure,
	markColdRouteFailure,
	markRouteRefusal,
} from "../../core/call-failure.js";
import { codexAccountScope } from "../../core/codex-account.js";
import type { PancodeSettings } from "../../core/config.js";
import { conversationDataRefusal, dataClassOf } from "../../core/data-class.js";
import type { ThinkingLevel } from "../../core/defaults.js";
import { writeDiagnostic } from "../../core/diagnostics.js";
import { type FundingDefinitions, resolveFundingBinding } from "../../core/funding-config.js";
import { keepRouteLayers, mainRoute, routeOf, targetWithDefaultModel } from "../../core/route-layers.js";
import type { BackgroundSurfaceId } from "../../core/side-surfaces.js";
import { requestedThinking } from "../../core/telemetry/call-effort.js";
import type { TelemetryRecord } from "../../core/telemetry/envelope.js";
import type { Fact } from "../../core/telemetry/fact.js";
import type { TelemetryHub } from "../../core/telemetry/hub.js";
import { noCallRunUsageFacts, pricingBasisFields, unobservedRunUsageFacts } from "../../core/telemetry/pricing.js";
import type { CallRouteOrigin, CallUsage } from "../../core/telemetry/schemas.js";
import { completeEngineText, type EngineTextCompletionResult } from "../../engine/ai.js";
import { declareRuntimeNoticeProducer } from "../../engine/apis/residency.js";
import { endpointCapacityUsage } from "../dispatch/capacity-lease.js";
import { prepareBackgroundModelMetadata } from "../providers/background-model-metadata.js";
import { resolveEffectivePricing } from "../providers/catalog.js";
import { assertSideTargetAvailable } from "../providers/cold-route.js";
import type { ConnectionDescriptor, ProvidersContract, ResolvedRuntimeConnection } from "../providers/index.js";
import {
	applyModelCapabilityPatch,
	backgroundMemoryAdmissionLimit,
	backgroundSlotKey,
	backgroundStreamUsage,
	canonicalEndpointKey,
	coldRouteDecision,
	endpointThroughput,
	firstRuntimeResolutionError,
	isModelRoutedRuntime,
	modelEndpointKey,
	modelLoadAllowanceMs,
	modelStreamUsage,
	type ResolvedSideTarget,
	recordEndpointThroughput,
	refineRuntimeConnectionWithModelHints,
	refuseStoppedSlot,
	resolveEndpointCapacities,
	resolveRuntimeConnection,
	resolveSideRoute,
	THINKING_LEVELS,
	walkSideRouteChain,
} from "../providers/index.js";
import { memoryInterventionModelMaxTokens } from "../providers/model-runtime-capabilities.js";
import { LOCAL_API_KEY_FALLBACK, resolveSideCallAuth } from "../providers/side-call-auth.js";
import { observedAnthropicQuota, observedCodexQuota } from "../quota/index.js";
import { observedQuota } from "../quota/observed.js";
import { quotaProviderIdForRuntime } from "../quota/registry.js";
import { MeteredConnectionApprovalError, type MeteredTarget } from "../scheduling/index.js";
import { ceilChars, estimateAgentContextTokens } from "../session/context-accounting.js";
import { callSettlementFromMessage } from "../telemetry/call-facts.js";
import type { CallJournalOptions } from "../telemetry/call-scope.js";
import { openCallScope } from "../telemetry/call-scope.js";
import type { BackgroundRouteFacts, SideShareFacts, SideShareHeld } from "./background-budget.js";
import { decideBackgroundStep, foldSideShare, SIDE_SHARE_EXEMPT } from "./background-budget.js";
import { announceMemoryStepEndpoint } from "./memory-step-endpoint.js";
import type { TaskMemoryModelClient, TaskMemoryModelRequest, TaskMemoryStepUsage } from "./task-memory-policy.js";
import {
	TaskMemoryBudgetSkipError,
	TaskMemoryEndpointBusyError,
	TaskMemoryInformationFlowBlockedError,
} from "./task-memory-policy.js";

/**
 * The surfaces whose request is checked against the route's context window before it is sent: the ones that named a
 * purpose before every memory request had to, kept as they were so attribution changes no admission.
 */
const WINDOW_CHECKED_PURPOSES: ReadonlySet<BackgroundSurfaceId> = new Set([
	"memory.retain",
	"memory.classify",
	"title",
	"suggest",
]);

/**
 * Background memory surfaces that run over internal trajectories or notes with no new operator prompt
 * and opt out of Copilot PRU billing on fresh non-continued steps. Every other purpose stays billable.
 */
const NON_BILLABLE_COPILOT_PURPOSES: ReadonlySet<BackgroundSurfaceId> = new Set(["memory.history"]);

/**
 * The background memory role, resolved to the endpoint it would call.
 *
 * The endpoint key joins the existing dispatch capacity evidence and local
 * request holds. A router key does not identify one physical model server or
 * imply a one-slot limit; the configured protocol owns downstream routing.
 */
export interface BackgroundMemoryRoute {
	client: TaskMemoryModelClient;
	connectionId: string;
	wireModelId: string;
	endpointKey: string | null;
	foregroundEndpointKey: string | null;
	origin: CallRouteOrigin;
	modelMaxTokens(configuredMaxTokens: number): number;
}

/** Background metered-call consent check supplied by scheduling (#90). */
export type AdmitBackgroundMeteredCall = (target: MeteredTarget) => Promise<void>;

/**
 * What the background budget reads beside the route itself. Settings are the
 * snapshot the route was resolved from; spend is read when a step asks.
 */
export interface BackgroundBudgetInputs {
	settings: Readonly<PancodeSettings>;
	/** Priced session spend; absent where no session ledger exists, which reads as none. */
	sessionSpendUsd?: () => number;
	/** The session's side-share governor; absent where no session journal is read, which admits. */
	sideShare?: SideShareGovernor;
	/** Background metered-call admission gate from scheduling (#90); throws MeteredConnectionApprovalError on refusal. */
	admitMeteredCall?: AdmitBackgroundMeteredCall;
	/** Originating session id when known at route preparation, so metered admission stays bound to it (#90). */
	sessionId?: string | null;
}

/** The session journal the governor reads: the session's call records once they are settled. */
interface SideShareJournal {
	sessionId: string | null;
	records: readonly TelemetryRecord[];
}

/**
 * The telemetry the governor reads, structurally the telemetry contract: a barrier that flushes every queued record and
 * waits for the live view's seed, then that view. Without the barrier a resumed session's view is the unseeded buffer
 * and its count would restart at zero.
 */
interface SideShareTelemetry {
	settledSessionSpend(): Promise<unknown>;
	read?: { live(): { sessionId: string; callRecords(): TelemetryRecord[] } | null };
}

/** The journaled call a memory request is, as the routing wrapper opened it. */
interface SideShareAttempt {
	/** The session whose journal records the call; null for a call the process journal records. */
	sessionId: string | null;
	callId: string;
}

/**
 * The side-share governor of one process (memory design 4.1), shared by every routing instance a call journal serves so
 * a call held by one counts for the others. Its counters fold from the session's own settled journal on each decision.
 */
export interface SideShareGovernor {
	/**
	 * The current session's settled journal; read before a decision, never between the decision and its hold. When it
	 * cannot be read it names the current session with no records, so that session's holds and admissions still count.
	 */
	journal(): Promise<SideShareJournal>;
	/** What the governor reads for a call of `purpose`: that journal plus the calls this process holds for its session. */
	facts(
		journal: SideShareJournal,
		purpose: BackgroundSurfaceId,
		memory: Readonly<PancodeSettings["context"]["memory"]>,
	): SideShareFacts;
	/**
	 * Hold an admitted call's output budget, taken in the step that admitted it. Releasing it keeps a session-journaled
	 * call counted until that journal shows the call settled, so a call is never between held and recorded.
	 */
	hold(purpose: BackgroundSurfaceId, maxTokens: number, attempt: SideShareAttempt | undefined): () => void;
}

/** Request budgets of the calls this process made, so a settlement without usage is charged its own budget. */
const SIDE_SHARE_BUDGETS_LIMIT = 1024;
/** A released call whose settlement never reaches the journal stops counting after this long. */
const SIDE_SHARE_SETTLING_MS = 60_000;

function createSideShareGovernor(
	telemetry: () => SideShareTelemetry | undefined,
	currentOrigin: () => CallJournalOptions["origin"] | undefined,
): SideShareGovernor {
	type Held = SideShareHeld & { sessionId: string | null; releasedAt: number | null };
	const held = new Set<Held>();
	const budgets = new Map<string, number>();
	/**
	 * Automatic calls this process admitted per session. A floor under the journal's count: with the journal unreadable
	 * the free calls stay three, and past them a zero main denominator refuses (fails closed).
	 */
	const admitted = new Map<string | null, number>();
	const currentSession = (): string | null => currentOrigin()?.id ?? null;
	return {
		async journal() {
			const unreadable = (): SideShareJournal => ({ sessionId: currentSession(), records: [] });
			const source = telemetry();
			if (!source) return unreadable();
			try {
				await source.settledSessionSpend();
				const view = source.read?.live();
				return view ? { sessionId: view.sessionId, records: view.callRecords() } : unreadable();
			} catch {
				return unreadable();
			}
		},
		facts(journal, purpose, memory) {
			const now = Date.now();
			for (const call of held)
				if (call.releasedAt !== null && now - call.releasedAt > SIDE_SHARE_SETTLING_MS) held.delete(call);
			// A call held for another session (before /new or /resume), or for no session at all, is not this session's.
			const own = [...held].filter((call) => call.sessionId === journal.sessionId);
			const { facts, covered } = foldSideShare(
				journal.records,
				own,
				(callId) => budgets.get(callId) ?? memory.maxOutputTokens,
			);
			for (const call of covered) if ((call as Held).releasedAt !== null) held.delete(call as Held);
			return {
				share: memory.sideShare,
				automatic: !SIDE_SHARE_EXEMPT.has(purpose),
				...facts,
				automaticCalls: Math.max(facts.automaticCalls, admitted.get(journal.sessionId) ?? 0),
			};
		},
		hold(purpose, maxTokens, attempt) {
			const sessionId = attempt === undefined ? currentSession() : attempt.sessionId;
			const call: Held = { purpose, maxTokens, callId: attempt?.callId ?? null, sessionId, releasedAt: null };
			held.add(call);
			if (!SIDE_SHARE_EXEMPT.has(purpose)) admitted.set(sessionId, (admitted.get(sessionId) ?? 0) + 1);
			if (call.callId !== null) {
				budgets.set(call.callId, maxTokens);
				if (budgets.size > SIDE_SHARE_BUDGETS_LIMIT) budgets.delete(budgets.keys().next().value as string);
			}
			return () => {
				// Only a session journal will show the settlement: an unjournaled call, or one the process journal records,
				// stops counting when it finishes.
				if (call.callId === null || call.sessionId === null) held.delete(call);
				else call.releasedAt = Date.now();
			};
		},
	};
}

function backgroundRouteFacts(
	refined: ReturnType<typeof prepareBackgroundMemoryModel>["refined"],
	definitions: Readonly<FundingDefinitions> | undefined,
): BackgroundRouteFacts {
	const pricing = resolveEffectivePricing(refined.connection, refined.runtime, refined.wireModelId);
	return {
		pricedBy: pricing.pricedBy,
		rates: pricing.rates,
		runtime: refined.runtime,
		quotaProviderId: quotaProviderIdForRuntime(refined.runtimeId),
		// The runtime tier no longer makes a route free (#50), so a declared local funding pool must reach the budget.
		...(definitions !== undefined
			? { funding: resolveFundingBinding(definitions, refined.connection.funding, undefined) }
			: {}),
	};
}

export type AdmitBackgroundModelFlow = (destination: {
	connectionId: string;
	runtimeId: string;
	wireModelId: string;
	origin: CallRouteOrigin;
	/** The descriptor and runtime tier the step was prepared on, so the data gate judges the endpoint that will receive it (#50). */
	connection: Pick<ConnectionDescriptor, "runtime" | "url" | "data" | "modelRouter">;
	runtimeTier: string | undefined;
}) => string | null;

export function createBackgroundMemoryModelClient(
	providers: ProvidersContract,
	settings: Readonly<PancodeSettings>,
	timeoutMs: number,
	bus: Pick<TelemetryHub, "emit"> | null,
	admitModelFlow?: AdmitBackgroundModelFlow,
	sessionSpendUsd?: () => number,
	sideShare?: SideShareGovernor,
	role: "memory" | "title" | "suggest" = "memory",
	callJournal?: BackgroundCallJournal,
	announce = true,
	admitMeteredCall?: AdmitBackgroundMeteredCall,
): BackgroundMemoryRoute | null {
	if (role === "memory" && !settings.context.memory.enabled) return null;
	const routeSessionId = callJournal?.currentSessionId?.() ?? null;
	const budget: BackgroundBudgetInputs = {
		settings,
		...(sessionSpendUsd === undefined ? {} : { sessionSpendUsd }),
		...(sideShare === undefined ? {} : { sideShare }),
		...(admitMeteredCall === undefined ? {} : { admitMeteredCall }),
		...(routeSessionId !== null ? { sessionId: routeSessionId } : {}),
	};
	const resolution = resolveSideRoute(providers, settings, role, {
		announce: role === "suggest" ? false : announce,
		bus,
	});
	if (resolution.status !== "routed" || resolution.targets.length === 0) return null;
	const prepareEntry = (entry: ResolvedSideTarget): BackgroundMemoryRoute => {
		const connectionId = entry.target.connection.trim();
		const wireModelId = entry.model?.trim();
		if (!connectionId || !wireModelId) {
			throw markColdRouteFailure(new Error(`role '${role}' target '${connectionId}' names no model`));
		}
		return prepareBackgroundMemoryRoute(
			providers,
			connectionId,
			wireModelId,
			timeoutMs,
			bus,
			settings.connections,
			entry.origin,
			role,
			admitModelFlow,
			budget,
			entry.target.thinkingLevel ?? "off",
		);
	};
	let primary: BackgroundMemoryRoute | null = null;
	let primaryIndex = 0;
	let lastColdError: { entry: ResolvedSideTarget; error: unknown } | null = null;
	for (let index = 0; index < resolution.targets.length; index += 1) {
		const entry = resolution.targets[index] as ResolvedSideTarget;
		if (!entry.target.connection.trim() || !entry.model?.trim()) continue;
		try {
			primary = prepareEntry(entry);
			primaryIndex = index;
			break;
		} catch (error) {
			const next = resolution.targets[index + 1];
			// A target PanCode cannot prepare moves the role on only when the chain has another; alone, it fails as before.
			if (!isColdRouteFailure(error) && !(next !== undefined && isRouteFailure(error))) throw error;
			if (next !== undefined) {
				coldRouteDecision({
					providers,
					role,
					connectionId: entry.target.connection.trim(),
					modelId: entry.model.trim(),
					error,
					fallbackTo: `${next.target.connection}/${next.model ?? "default"}`,
					stepText: next.stepText,
					hasNextTarget: true,
					bus,
				});
			} else {
				lastColdError = { entry, error };
			}
		}
	}
	if (primary === null) {
		if (lastColdError !== null) {
			coldRouteDecision({
				providers,
				role,
				connectionId: lastColdError.entry.target.connection,
				modelId: lastColdError.entry.model ?? "default",
				error: lastColdError.error,
				hasNextTarget: false,
				bus,
			});
		}
		return null;
	}
	const remainingResolution =
		primaryIndex === 0 ? resolution : { ...resolution, targets: resolution.targets.slice(primaryIndex) };
	const runWithJournal = (prepared: BackgroundMemoryRoute, request: TaskMemoryModelRequest) => {
		if (callJournal === undefined) return prepared.client.complete(request);
		return (async () => {
			const destination = prepared.client.route;
			const options = destination
				? callJournal(destination.connectionId, destination.modelId, request.purpose, prepared.origin)
				: undefined;
			const runtime = options ? providers.getRuntime(options.runtimeId) : null;
			const connection = destination ? providers.getConnection(destination.connectionId) : null;
			const scope = await openCallScope(
				options
					? {
							...options,
							tier: runtime?.tier ?? "unknown",
							baseUrl: connection?.url ?? "",
							cacheTrackerMode: "stateless-head",
						}
					: undefined,
				{
					api: runtime?.apiFamily ?? "unknown",
					id: destination?.modelId ?? "unknown",
					baseUrl: connection?.url ?? "",
				},
			);
			let attempt: SideShareAttempt | undefined;
			const callTelemetry = {
				...scope,
				startAttempt(next?: Parameters<typeof scope.startAttempt>[0]) {
					const identity = scope.startAttempt({ ...requestedThinking(prepared.client.thinkingLevel), ...next });
					// The first attempt names the call the side-share governor holds; it stays held until that attempt settles.
					if (identity && options && attempt === undefined)
						attempt = { sessionId: options.origin?.id ?? null, callId: identity.callId };
					if (identity && options?.origin) {
						try {
							request.onCall?.({ ...identity, sessionId: options.origin.id, repoIdentity: options.origin.cwdHash });
						} catch {
							writeDiagnostic("[pancode:telemetry] memory call reference was not recorded\n");
						}
					}
				},
			};
			callTelemetry.startAttempt();
			try {
				const result = await scope.withContext(() =>
					prepared.client.complete({
						...request,
						callTelemetry,
						...(attempt === undefined ? {} : { sideShareAttempt: attempt }),
						onUsage: (usage) => {
							if (!scope.identity() && usage.failure)
								scope.settle({ stopReason: request.signal.aborted ? "aborted" : "error", failure: usage.failure });
							request.onUsage?.({ ...usage, ...scope.identity() });
						},
					}),
				);
				return { ...result, ...(result.usage ? { usage: { ...result.usage, ...scope.identity() } } : {}) };
			} catch (error) {
				// Engine attempts settle first; only failures in preparation reach this fallback (#434).
				scope.settle({
					stopReason: request.signal.aborted ? "aborted" : "error",
					failure: classifyCallFailure(error, { invoked: false, aborted: request.signal.aborted }),
				});
				throw error;
			} finally {
				await scope.close();
			}
		})();
	};
	return {
		...primary,
		client: {
			...primary.client,
			complete: (request) =>
				walkSideRouteChain({
					providers,
					role,
					resolution: remainingResolution,
					...(routeSessionId !== null ? { sessionId: routeSessionId } : {}),
					signal: request.signal,
					bus,
					run: (entry) => runWithJournal(entry.index === primary.origin.index ? primary : prepareEntry(entry), request),
				}),
		},
	};
}

export function prepareBackgroundMemoryModel(
	providers: ProvidersContract,
	connectionId: string,
	wireModelId: string,
	thinkingLevel: ThinkingLevel = "off",
) {
	assertSideTargetAvailable(providers, connectionId, wireModelId);
	refuseStoppedSlot(providers, connectionId, wireModelId);
	const resolved = resolveRuntimeConnection(providers, {
		connectionId,
		wireModelId,
		// Memory reads a trajectory and writes a fixed envelope. Reasoning adds
		// latency and, on a small local model, routinely consumes the entire
		// output budget before the envelope is ever written, so the default is off;
		// a memory slot's `:thinking` suffix resolves like the chat route's level.
		requestedThinkingLevel: thinkingLevel,
		use: "orchestrator",
		requireTools: false,
		requireOutputBudget: true,
	});
	if (!resolved.ok) {
		const detail = firstRuntimeResolutionError(resolved.diagnostics) ?? "background connection resolution failed";
		throw markRouteRefusal(new Error(detail));
	}
	const kbHit = providers.knowledgeBase?.lookup(resolved.connection.wireModelId, resolved.connection.runtime.id) ?? null;
	const model = resolved.connection.runtime.synthesizeModel(
		resolved.connection.connection,
		resolved.connection.wireModelId,
		kbHit,
	);
	const refined = refineRuntimeConnectionWithModelHints(resolved.connection, model, providers.knowledgeBase);
	applyModelCapabilityPatch(model, refined.capabilities);
	return { model, refined };
}

/**
 * The least reasoning a memory call can ask of its route: off where the model can turn thinking off, and where it
 * takes no level at all (none, or always on); else its lowest supported level, which the wire then names explicitly.
 * An off the model does not list otherwise leaves the effort out, and the server's default level runs (C-2).
 */
function leastThinkingLevel(refined: ResolvedRuntimeConnection): ThinkingLevel {
	const { mechanism, supportedLevels } = refined.modelRuntime.thinking;
	if (supportedLevels.includes("off") || mechanism === "none" || mechanism === "always-on") return "off";
	return THINKING_LEVELS.find((level) => supportedLevels.includes(level)) ?? "off";
}

/**
 * The slot bound background memory admits against on the route's endpoint.
 * Unlike dispatch, an endpoint whose capacity nothing proves is one slot here;
 * see `backgroundMemoryAdmissionLimit`. The middleware's pre-check and the
 * reservation in the client both read this one function over the same connection
 * set, so route selection, capacity and reservation cannot disagree.
 */
function memoryAdmissionLimitFor(
	providers: ProvidersContract,
	endpointKey: string,
	connections: ReadonlyArray<ConnectionDescriptor>,
): number {
	const capacity = resolveEndpointCapacities({
		statuses: providers.list(),
		connections,
		runtimeFor: (id) => providers.getRuntime(id),
	})[endpointKey];
	return backgroundMemoryAdmissionLimit(capacity);
}

/**
 * The slot key a background memory step admits against. Behind a model-routed
 * router that nothing bounds (no override, no discovered slots), the step's
 * own model is the scheduler it competes with, so it counts only that model's
 * streams; another model's turn through the same router no longer reads as
 * busy. Once the router carries a bound, the step admits against the
 * router total exactly as before, so optional work never exceeds what the
 * operator declared.
 */
function backgroundMemoryEndpointKey(
	providers: ProvidersContract,
	connection: ConnectionDescriptor,
	wireModelId: string,
	connections: ReadonlyArray<ConnectionDescriptor>,
): string | null {
	return backgroundSlotKey(
		connection,
		wireModelId,
		(router) =>
			resolveEndpointCapacities({
				statuses: providers.list(),
				connections,
				runtimeFor: (id) => providers.getRuntime(id),
			})[router] !== undefined,
	);
}

export function backgroundMemoryEndpointBusy(
	providers: ProvidersContract,
	endpointKey: string | null,
	connections: ReadonlyArray<ConnectionDescriptor>,
): boolean {
	if (endpointKey === null) return false;
	const limit = memoryAdmissionLimitFor(providers, endpointKey, connections);
	return modelStreamUsage(endpointCapacityUsage(), endpointKey) >= limit;
}

/** Non-preemptible occupancy on `endpointKey`: excludes active background holds that a foreground title claim preempts. */
function titleStreamUsage(endpointKey: string, foregroundEndpointKey: string | null): number {
	const total = modelStreamUsage(endpointCapacityUsage(), endpointKey);
	const preemptible = backgroundStreamUsage(foregroundEndpointKey ?? endpointKey);
	return Math.max(0, total - preemptible);
}

function titleEndpointBusy(
	providers: ProvidersContract,
	endpointKey: string | null,
	foregroundEndpointKey: string | null,
	connections: ReadonlyArray<ConnectionDescriptor>,
): boolean {
	if (endpointKey === null) return false;
	const limit = memoryAdmissionLimitFor(providers, endpointKey, connections);
	return titleStreamUsage(endpointKey, foregroundEndpointKey) >= limit;
}

export function prepareBackgroundMemoryRoute(
	providers: ProvidersContract,
	connectionId: string,
	wireModelId: string,
	timeoutMs: number,
	bus: Pick<TelemetryHub, "emit"> | null,
	connections: ReadonlyArray<ConnectionDescriptor>,
	origin: CallRouteOrigin,
	role: "memory" | "title" | "suggest",
	admitModelFlow?: AdmitBackgroundModelFlow,
	budget?: BackgroundBudgetInputs,
	thinkingLevel: ThinkingLevel = "off",
): BackgroundMemoryRoute {
	const initial = prepareBackgroundMemoryModel(providers, connectionId, wireModelId, thinkingLevel);
	const { refined } = initial;
	const routerKey = canonicalEndpointKey(refined.connection);
	const endpointKey = backgroundMemoryEndpointKey(providers, refined.connection, refined.wireModelId, connections);
	const foregroundEndpointKey = modelEndpointKey(refined.connection, refined.wireModelId);
	const routeFacts = backgroundRouteFacts(refined, budget?.settings.funding);
	return {
		connectionId,
		wireModelId: refined.wireModelId,
		endpointKey,
		foregroundEndpointKey,
		origin,
		modelMaxTokens: (configuredMaxTokens) =>
			memoryInterventionModelMaxTokens({
				configuredMaxTokens,
				thinkingMechanism: refined.modelRuntime.thinking.mechanism,
				modelMaxTokens: refined.capabilityDecisions.maxTokens,
			}),
		client: {
			// The route this client is bound to. The middleware reads it for the
			// telemetry row, so a fallback client names the connection that served the step.
			route: { connectionId, modelId: refined.wireModelId },
			// The level its requests ask for, clamped as `complete` sends it, so every attempt of a call records one level.
			thinkingLevel: thinkingLevel === "off" ? leastThinkingLevel(refined) : refined.effectiveThinkingLevel,
			loadAllowanceMs: () => modelLoadAllowanceMs(providers, connectionId, wireModelId),
			// Wrapped at the layer that knows a request left the process: the step
			// holds endpoint capacity while it is out and publishes the cache
			// disturbance even when a timeout means the usage sink never sees it.
			complete: async (request) => {
				let usageObserved = false;
				let releaseHold: (() => void) | undefined;
				try {
					// The governor reads the settled journal first, so nothing awaits between its decision and its hold.
					const shareJournal = budget?.sideShare === undefined ? undefined : await budget.sideShare.journal();
					// Decided before the metadata probe, auth or any byte leaves, so a
					// skipped step costs nothing; the next cadence tick decides again.
					const nowMs = Date.now();
					const throughput = endpointThroughput(endpointKey);
					let routeQuota = routeFacts.quotaProviderId === null ? null : observedQuota(routeFacts.quotaProviderId, nowMs);
					if (initial.refined.runtimeId === "openai-codex") {
						const status = providers.auth.statusForConnection(initial.refined.connection, initial.refined.runtime);
						const stored = providers.auth.getStored(status.providerId);
						const scope =
							status.source === "stored-oauth" && stored?.type === "oauth" ? codexAccountScope(stored.access) : null;
						// #434: the `codex` poll reads PanCode's default openai-codex login and stands in for no other profile.
						if (status.source !== "stored-oauth" || status.providerId !== "openai-codex") routeQuota = null;
						const streamed = observedCodexQuota(connectionId, scope, nowMs);
						if (streamed !== null && !streamed.stale) routeQuota = streamed;
					} else if (initial.refined.runtimeId === "anthropic-max") {
						const status = providers.auth.statusForConnection(initial.refined.connection, initial.refined.runtime);
						const profile = status.source === "stored-oauth" ? status.providerId : null;
						// #423: the provider-wide poll belongs only to PanCode's default OAuth profile.
						if (profile !== "anthropic-max") routeQuota = null;
						const streamed = observedAnthropicQuota(connectionId, nowMs, profile);
						if (streamed !== null && !streamed.stale) routeQuota = streamed;
					}
					const decision = decideBackgroundStep({
						route: routeFacts,
						inputTokens: ceilChars(request.systemPrompt.length + request.userPrompt.length),
						maxOutputTokens: budget?.settings.context.memory.maxOutputTokens ?? request.maxTokens,
						timeoutCapMs: timeoutMs,
						nowMs,
						session: {
							spendUsd: budget?.sessionSpendUsd?.() ?? 0,
							ceilingUsd: budget?.settings.safety.limits.sessionCostUsd ?? 0,
						},
						quota: routeQuota,
						...(budget?.sideShare === undefined || shareJournal === undefined
							? {}
							: {
									sideShare: budget.sideShare.facts(shareJournal, request.purpose, budget.settings.context.memory),
								}),
						endpoint: {
							occupied:
								endpointKey === null
									? 0
									: role === "title"
										? titleStreamUsage(endpointKey, foregroundEndpointKey)
										: modelStreamUsage(endpointCapacityUsage(), endpointKey),
							admissionLimit:
								endpointKey === null ? Number.POSITIVE_INFINITY : memoryAdmissionLimitFor(providers, endpointKey, connections),
							prefillTokensPerSecond: throughput?.prefillTokensPerSecond ?? null,
							generationTokensPerSecond: throughput?.generationTokensPerSecond ?? null,
						},
					});
					if (!decision.admit) {
						if (decision.reason === "endpoint_busy") {
							throw new TaskMemoryEndpointBusyError("endpoint occupancy exhausts the background memory slot bound");
						}
						throw new TaskMemoryBudgetSkipError(decision.reason, decision.resumeAt);
					}
					const originSessionId = budget?.sessionId ?? request.sideShareAttempt?.sessionId ?? shareJournal?.sessionId;
					const checkMeteredConsent = async (targetRefined: ResolvedRuntimeConnection): Promise<void> => {
						if (budget?.admitMeteredCall === undefined) return;
						const targetPricing = resolveEffectivePricing(
							targetRefined.connection,
							targetRefined.runtime,
							targetRefined.wireModelId,
						);
						try {
							await budget.admitMeteredCall({
								connectionId,
								runtimeId: targetRefined.runtimeId,
								wireModelId: targetRefined.wireModelId,
								origin: `background ${request.purpose}`,
								interaction: "background",
								...(originSessionId !== undefined ? { sessionId: originSessionId } : {}),
								connection: targetRefined.connection,
								runtime: targetRefined.runtime,
								pricing: targetPricing,
								signal: request.signal,
							});
						} catch (error) {
							if (error instanceof MeteredConnectionApprovalError) {
								throw new TaskMemoryBudgetSkipError("metered_approval");
							}
							throw error;
						}
					};
					// Gate metered consent before taking side-share holds, probing metadata, or resolving auth (#90).
					await checkMeteredConsent(initial.refined);
					// In the step that admitted it, so a concurrent decision on another routing instance already counts it.
					releaseHold = budget?.sideShare?.hold(request.purpose, request.maxTokens, request.sideShareAttempt);
					await prepareBackgroundModelMetadata(providers, connectionId, request.signal);
					const { model, refined } = prepareBackgroundMemoryModel(providers, connectionId, wireModelId, thinkingLevel);
					if (refined.runtimeId !== initial.refined.runtimeId || canonicalEndpointKey(refined.connection) !== routerKey) {
						throw new Error("background memory connection changed during preparation");
					}
					if (WINDOW_CHECKED_PURPOSES.has(request.purpose)) {
						const inputTokens = estimateAgentContextTokens({
							systemPrompt: request.systemPrompt,
							messages: [{ role: "user", content: [{ type: "text", text: request.userPrompt }], timestamp: Date.now() }],
						});
						if (!(model.contextWindow > 0) || inputTokens + request.maxTokens + 64 > model.contextWindow)
							throw new TaskMemoryBudgetSkipError("time_budget");
					}
					const sideAuth = await resolveSideCallAuth(
						providers.auth,
						refined.connection,
						refined.runtime,
						LOCAL_API_KEY_FALLBACK,
						request.signal,
					);
					request.signal.throwIfAborted();
					const refusal =
						admitModelFlow?.({
							connectionId,
							runtimeId: refined.runtimeId,
							wireModelId: refined.wireModelId,
							origin,
							connection: refined.connection,
							runtimeTier: refined.runtime.tier,
						}) ?? null;
					if (refusal !== null) throw markRouteRefusal(new TaskMemoryInformationFlowBlockedError(refusal));
					// Re-verify metered consent against the final prepared destination immediately before inference (#90).
					await checkMeteredConsent(refined);
					// Preparation yielded after the middleware's first check. The wrapper
					// rechecks occupancy and registers the preemptible hold in one
					// synchronous step, so no local request can take the last slot between.
					const admissionLimit =
						endpointKey === null ? Number.POSITIVE_INFINITY : memoryAdmissionLimitFor(providers, endpointKey, connections);
					return await announceMemoryStepEndpoint(
						{
							bus,
							endpointKey,
							connectionId,
							...(role === "title"
								? {
										foreground: true,
										foregroundEndpointKey,
										admit: () => endpointKey === null || titleStreamUsage(endpointKey, foregroundEndpointKey) < admissionLimit,
									}
								: {
										admissionLimit,
										admit: () => endpointKey === null || modelStreamUsage(endpointCapacityUsage(), endpointKey) < admissionLimit,
									}),
						},
						async (request: TaskMemoryModelRequest) => {
							const startedAt = performance.now();
							let observedUsage: TaskMemoryStepUsage | undefined;
							let facts = unobservedRunUsageFacts();
							const observer = request.callTelemetry;
							const callTelemetry = {
								startAttempt: (next?: Parameters<NonNullable<typeof observer>["startAttempt"]>[0]) =>
									observer?.startAttempt(next),
								noteRequestStructure: (
									structure: Parameters<NonNullable<NonNullable<typeof observer>["noteRequestStructure"]>>[0],
								) => observer?.noteRequestStructure?.(structure),
								withContext: <T>(work: () => T): T => (observer ? observer.withContext(work) : work()),
								settle(message: unknown) {
									const settled = callSettlementFromMessage(
										message,
										resolveEffectivePricing(refined.connection, refined.runtime, refined.wireModelId),
									);
									facts =
										settled.usage === null
											? noCallRunUsageFacts()
											: {
													usage: settled.usage,
													totalTokens: memoryTotalTokens(settled.usage),
													apiCalls: { kind: "measured", value: 1, source: "local-count" },
													pricing: settled.pricing,
												};
									observer?.settle(message);
								},
							};
							const mapUsage = (
								completion: Pick<EngineTextCompletionResult, "usage" | "backend" | "failure">,
							): TaskMemoryStepUsage => ({
								...facts.usage,
								totalTokens: facts.totalTokens,
								pricing: facts.pricing,
								...(completion.failure === undefined ? {} : { failure: completion.failure }),
								connectionId,
								attributedModelId: refined.wireModelId,
								durationMs: performance.now() - startedAt,
								backend: completion.backend,
							});
							const completion = await completeEngineText({
								callTelemetry,
								model,
								systemPrompt: request.systemPrompt,
								userPrompt: request.userPrompt,
								maxTokens:
									refined.capabilityDecisions.maxTokens > 0
										? Math.min(request.maxTokens, refined.capabilityDecisions.maxTokens)
										: request.maxTokens,
								// The memory slot's `:thinking` suffix, never the operator's chat level. Off
								// (the default) asks for the least reasoning the model allows: none where
								// it can turn thinking off, else its lowest level, sent explicitly so the
								// server's default never runs (C-2). Another level is the route's clamped
								// level. A model that reasons anyway still works: `completeEngineText`
								// keeps only text blocks, and the memory output budget leaves room for the
								// preamble.
								thinkingLevel: thinkingLevel === "off" ? leastThinkingLevel(refined) : refined.effectiveThinkingLevel,
								// Memory decides what to keep; the same completed task must get the same answer.
								// A live local-model review retained a validator recipe in one run and abstained on
								// the identical trajectory in the next, at the server's default temperature.
								deterministicRuntimeId: refined.runtimeId,
								...(NON_BILLABLE_COPILOT_PURPOSES.has(request.purpose) ? { copilotBillable: false } : {}),
								signal: request.signal,
								// The measured-speed budget does not cover a model the gateway loads for this call.
								timeoutMs: decision.timeoutMs + modelLoadAllowanceMs(providers, connectionId, wireModelId),
								...(budget === undefined ? {} : { streamIdle: { ms: budget.settings.chat.retry.streamStallMs, connectionId } }),
								onUsage: (observation) => {
									usageObserved = true;
									observedUsage = mapUsage(observation);
									request.onUsage?.(observedUsage);
								},
								...sideAuth,
								...(refined.connection.auth?.headers ? { headers: refined.connection.auth.headers } : {}),
							});
							recordEndpointThroughput(endpointKey, completion.backend);
							// The step is billed here whatever the policy later decides about the
							// answer. A model that read a trajectory and chose silence spent the
							// same prefill as one that produced a reminder.
							return {
								text: completion.text,
								inputTokens: facts.usage.input,
								outputTokens: facts.usage.output,
								usage: observedUsage ?? mapUsage(completion),
							};
						},
					)(request);
				} catch (error) {
					if (
						!usageObserved &&
						!(error instanceof TaskMemoryBudgetSkipError) &&
						!(error instanceof TaskMemoryEndpointBusyError) &&
						!(error instanceof TaskMemoryInformationFlowBlockedError)
					)
						request.onUsage?.({
							connectionId,
							attributedModelId: initial.refined.wireModelId,
							...noCallRunUsageFacts().usage,
							totalTokens: noCallRunUsageFacts().totalTokens,
							pricing: noCallRunUsageFacts().pricing,
							durationMs: 0,
							backend: null,
							failure: classifyCallFailure(error, { invoked: false, aborted: request.signal.aborted }),
						});
					// Cold-route stopping or fallback is handled by the shared chain walker (`walkSideRouteChain`).
					throw error;
				} finally {
					releaseHold?.();
				}
			},
		},
	};
}

function memoryTotalTokens(usage: CallUsage): Fact<number> {
	if (usage.total) return usage.total;
	const fields = [usage.input, usage.output, usage.cacheRead, usage.cacheWrite];
	const unknown = fields.find((fact) => fact.kind === "unknown" || fact.kind === "absent");
	if (unknown) return unknown;
	const estimated = fields.find((fact) => fact.kind === "estimated");
	const value = fields.reduce((sum, fact) => sum + ("value" in fact ? fact.value : 0), 0);
	return estimated?.kind === "estimated"
		? { kind: "estimated", value, method: estimated.method }
		: { kind: "measured", value, source: "provider" };
}

const emitMemoryFlowNotice = declareRuntimeNoticeProducer("background-memory-flow", ["memory-flow-blocked"]);

/**
 * Conversation-data gate for background memory, title and history calls (#50). The class comes from the descriptor
 * the step was prepared on, and the main target from the live settings, so a /model switch moves the session's own
 * model at once.
 */
export function memoryDataRefusal(getSettings: () => Readonly<PancodeSettings> | undefined): AdmitBackgroundModelFlow {
	return (destination) => {
		const settings = getSettings();
		return conversationDataRefusal({
			destination: {
				connectionId: destination.connectionId,
				model: destination.wireModelId,
				fact: dataClassOf(destination.connection, destination.wireModelId, destination.runtimeTier),
			},
			main: settings ? mainRoute(settings) : null,
			modelRouted: destination.connection.modelRouter === true || isModelRoutedRuntime(destination.runtimeId),
			originScope: destination.origin.scope,
		});
	};
}

/**
 * Information-flow and data-class admission for background memory steps (#50).
 * The conversation-data gate runs before the session's flow restrictions; the
 * first refusal in a session is announced once, and later refusals stay quiet.
 */
export function createMemoryFlowAdmission(
	admitModelFlow: AdmitBackgroundModelFlow,
	currentSessionId: () => string | null,
	bus: Pick<TelemetryHub, "emit">,
	dataRefusal: AdmitBackgroundModelFlow,
): AdmitBackgroundModelFlow {
	const memoryFlowNoticedSessions = new Set<string | null>();
	return (destination) => {
		const refusal = dataRefusal(destination) ?? admitModelFlow(destination);
		const sessionId = currentSessionId();
		if (refusal !== null && !memoryFlowNoticedSessions.has(sessionId)) {
			memoryFlowNoticedSessions.add(sessionId);
			emitMemoryFlowNotice(
				{
					kind: "memory-flow-blocked",
					level: "info",
					message: `Memory skipped connection ${destination.connectionId}: ${refusal}`,
					connectionId: destination.connectionId,
					runtimeId: destination.runtimeId,
					model: destination.wireModelId,
				},
				bus,
			);
		}
		return refusal;
	};
}

/**
 * Each memory step is a journaled call, in its session's journal or the
 * process journal (#434). Undefined when telemetry cannot journal or the
 * connection no longer resolves. With `sideShareTelemetry`, the telemetry that
 * holds the session's settled call journal, it also carries the process's
 * side-share governor.
 */
export function createBackgroundCallJournal(
	providers: ProvidersContract,
	acquireTelemetrySession: () => CallJournalOptions["acquire"] | undefined,
	currentOrigin: () => CallJournalOptions["origin"] | undefined,
	sideShareTelemetry?: () => SideShareTelemetry | undefined,
): BackgroundCallJournal {
	const journal = (
		connectionId: string,
		modelId: string,
		purpose: BackgroundSurfaceId,
		route?: CallRouteOrigin,
	): CallJournalOptions | undefined => {
		const origin = currentOrigin();
		const acquire = acquireTelemetrySession();
		const connection = providers.getConnection(connectionId);
		const runtime = connection ? providers.getRuntime(connection.runtime) : null;
		if (!acquire || !connection || !runtime) return undefined;
		const pricing = resolveEffectivePricing(connection, runtime, modelId);
		return {
			origin: origin ?? null,
			acquire,
			role: purpose.startsWith("memory.") ? "memory" : "helper",
			purpose,
			...(route !== undefined ? { route } : {}),
			connectionId,
			runtimeId: runtime.id,
			...pricingBasisFields(pricing),
			rates: pricing.rates,
		};
	};
	const extras: {
		readonly sideShare?: SideShareGovernor;
		readonly currentSessionId: () => string | null;
	} = {
		currentSessionId: () => currentOrigin()?.id ?? null,
		...(sideShareTelemetry === undefined
			? {}
			: { sideShare: createSideShareGovernor(sideShareTelemetry, currentOrigin) }),
	};
	return Object.assign(journal, extras);
}

/** Opens a memory call's journal options; the governor, when present, is shared by every routing instance using it. */
export type BackgroundCallJournal = ((
	connectionId: string,
	modelId: string,
	purpose: BackgroundSurfaceId,
	route?: CallRouteOrigin,
) => CallJournalOptions | undefined) & {
	readonly sideShare?: SideShareGovernor;
	readonly currentSessionId?: () => string | null;
};

/** Production callback composition shared with routing/capacity contracts. */
export function createBackgroundMemoryRouting(
	providers: ProvidersContract,
	getSettings: () => Readonly<PancodeSettings> | undefined,
	bus: Pick<TelemetryHub, "emit"> | null,
	admitModelFlow?: AdmitBackgroundModelFlow,
	/** False for a second routing instance whose inactive route the first already announces. */
	announceFallback = true,
	/** Priced session spend the metered budget adds a step's projected cost to. */
	sessionSpendUsd?: () => number,
	callJournal?: BackgroundCallJournal,
	/** Background metered-call consent check from scheduling (#90). */
	admitMeteredCall?: AdmitBackgroundMeteredCall,
) {
	let route: BackgroundMemoryRoute | null = null;
	let snapshot: Readonly<PancodeSettings> | undefined;
	return {
		getModelClient: (): TaskMemoryModelClient | null => {
			const current = getSettings();
			snapshot = current === undefined ? undefined : structuredClone(current);
			if (current !== undefined && snapshot !== undefined) keepRouteLayers(current, snapshot);
			route =
				snapshot === undefined
					? null
					: createBackgroundMemoryModelClient(
							providers,
							snapshot,
							snapshot.context.memory.timeoutMs,
							bus,
							admitModelFlow,
							sessionSpendUsd,
							callJournal?.sideShare,
							"memory",
							callJournal,
							announceFallback,
							admitMeteredCall,
						);
			return route?.client ?? null;
		},
		getTitleModelClient: (): TaskMemoryModelClient | null => {
			const current = getSettings();
			if (current === undefined) return null;
			const titleSnapshot = structuredClone(current);
			keepRouteLayers(current, titleSnapshot);
			try {
				const titleRoute = createBackgroundMemoryModelClient(
					providers,
					titleSnapshot,
					titleSnapshot.context.memory.timeoutMs,
					bus,
					admitModelFlow,
					sessionSpendUsd,
					callJournal?.sideShare,
					"title",
					callJournal,
					announceFallback,
					admitMeteredCall,
				);
				if (titleRoute === null) return null;
				if (
					titleRoute.endpointKey !== null &&
					titleEndpointBusy(providers, titleRoute.endpointKey, titleRoute.foregroundEndpointKey, titleSnapshot.connections)
				) {
					return null;
				}
				return titleRoute.client;
			} catch {
				return null;
			}
		},
		getModelMaxTokens: (configured: number): number => route?.modelMaxTokens(configured) ?? configured,
		backgroundEndpointBusy: (): boolean => {
			if (route?.endpointKey == null || snapshot === undefined) return false;
			return backgroundMemoryEndpointBusy(providers, route.endpointKey, snapshot.connections);
		},
	};
}

/** Memory is on and role `memory` resolves to a connection and model (no chat fallback). */
export function memoryRouteConfigured(settings: Readonly<PancodeSettings>): boolean {
	const first = routeOf(settings, "memory").targets[0];
	const route = first ? targetWithDefaultModel(settings, first) : null;
	return settings.context.memory.enabled && Boolean(route?.connection?.trim()) && Boolean(route?.model?.trim());
}
