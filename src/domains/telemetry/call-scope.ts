// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { BackendCompletionTimings, CacheRequestStructure } from "../../core/cache-telemetry.js";
import { writeDiagnostic } from "../../core/diagnostics.js";
import type { SurfaceId } from "../../core/side-surfaces.js";
import { asSideAgent } from "../../core/telemetry/context.js";
import type { AgentRole } from "../../core/telemetry/enums.js";
import { pricingBasisFields } from "../../core/telemetry/pricing.js";
import type { TelemetryCall } from "../../core/telemetry/producer.js";
import { beginCall, processTelemetryContext } from "../../core/telemetry/producer.js";
import type { CallRouteOrigin, CallSettled, CallStarted } from "../../core/telemetry/schemas.js";
import type { EffectivePricing } from "../providers/catalog.js";
import { type CacheBaselineTracker, type CacheTrackerMode, getScopedCacheBaselineTracker } from "./cache-physics.js";
import { callSettlementFromMessage, reportedModelFromMessage, sideCallShutdownCause } from "./call-facts.js";
import type { TelemetryContract } from "./contract.js";
import type { TelemetrySessionOrigin } from "./session-journals.js";

const backendTimingsFromMessage = (message: unknown): BackendCompletionTimings | null => {
	if (!message || typeof message !== "object") return null;
	const raw = (message as { backendTimings?: unknown }).backendTimings;
	if (!raw || typeof raw !== "object") return null;
	const timings = raw as Record<string, unknown>;
	if (!Number.isSafeInteger(timings.promptTokens) || !Number.isSafeInteger(timings.cachedTokens)) return null;
	return timings as unknown as BackendCompletionTimings;
};

export interface CallJournalOptions {
	/** Null for a call no session owns, such as a startup warm: it is the process's own call (#434). */
	origin: TelemetrySessionOrigin | null;
	acquire?: NonNullable<TelemetryContract["acquireTelemetrySession"]>;
	/** The side agent making the call, named by the session it serves or, with no session, by the process (#434). */
	role: AgentRole;
	/** Optional explicit agent id (for example a System One engine name); defaults to the session or process id. */
	agentId?: string;
	/** The side surface the call is for, journaled on its `call.started` (memory design 4.1). */
	purpose?: SurfaceId;
	/** Where this call's route came from (`resolveRoute` step origin and position in `targets`). */
	route?: CallRouteOrigin;
	/** The turn the call serves, journaled on its context so accounting charges it there. */
	turnId?: string;
	connectionId: string;
	runtimeId: string;
	tier?: string | undefined;
	baseUrl?: string | undefined;
	/** Explicit cache scope key; defaults to `side:${origin?.id ?? "process"}:${role}:${purpose ?? "-"}:${agentId ?? "-"}`. */
	cacheScopeKey?: string;
	/** Cache baseline tracking mode; defaults to `"stateless-head"` for side calls. */
	cacheTrackerMode?: CacheTrackerMode;
	/** Optional explicit tracker (for tests or isolated callers). */
	baselineTracker?: CacheBaselineTracker;
	pricedBy: EffectivePricing["pricedBy"];
	freeRule?: EffectivePricing["freeRule"];
	/** The route's rates, so a connection-rates call is priced from its settled counts (#434). */
	rates?: EffectivePricing["rates"];
	onSettled?: (facts: CallSettled) => void;
}

/** Filled by an admission gate while it runs; `waitedOn` names what held the request (#424, #434). */
export interface AdmissionHold {
	waitedOn?: "budget" | "capacity" | "steering";
}

/** One logical helper call retains its originating writer across schema and auth retries (#434). */
export async function openCallScope(
	options: CallJournalOptions | undefined,
	model: { api: string; id: string; baseUrl?: string },
) {
	const acquired =
		options?.origin && options.acquire
			? await options.acquire(
					options.origin,
					{ role: options.role, id: options.agentId ?? options.origin.id },
					options.turnId,
				)
			: undefined;
	// A session writer that failed to open owns no call; its journal records the gap (#434). A call with no session is
	// the process journal's.
	const processContext = options?.origin === null ? processTelemetryContext() : undefined;
	const owner =
		options && processContext
			? options.agentId !== undefined
				? { ...processContext, agent: { role: options.role, id: options.agentId } }
				: asSideAgent(processContext, options.role)
			: acquired?.journaled
				? acquired.context
				: undefined;
	let call: TelemetryCall | undefined;
	let settledIdentity: { callId: string; attemptId: string } | undefined;
	let pendingStructure: CacheRequestStructure | (() => CacheRequestStructure) | undefined;
	const settled = (facts: CallSettled | undefined): CallSettled | undefined => {
		if (facts) settledIdentity = { callId: facts.callId, attemptId: facts.attemptId };
		if (facts && options?.onSettled) {
			try {
				options.onSettled(facts);
			} catch {
				writeDiagnostic("[pancode:telemetry] live helper projection failed; journal retains the call\n");
			}
		}
		return facts;
	};
	return {
		identity: () => settledIdentity,
		startAttempt(
			request?: Partial<Pick<CallStarted, "roundKind" | "toolChoice" | "thinkingLevel">>,
		): { callId: string; attemptId: string } | undefined {
			if (!options || !owner) return;
			const previousAttempt = call?.attemptId;
			call = call
				? (call.nextAttempt(request) ?? call)
				: beginCall(
						{
							connection: {
								connectionId: options.connectionId,
								runtimeId: options.runtimeId,
								api: model.api,
								requestedModel: model.id,
								reportedModel: { kind: "unknown", reason: "not-observed" },
							},
							...(options.route !== undefined ? { route: options.route } : {}),
							roundKind: "tools-removed",
							...(options.purpose !== undefined ? { purpose: options.purpose } : {}),
							toolChoice: "none",
							...request,
						},
						owner,
					);
			if (call.attemptId !== previousAttempt) {
				settledIdentity = undefined;
				pendingStructure = undefined;
			}
			return { callId: call.callId, attemptId: call.attemptId };
		},
		noteRequestStructure(structure: CacheRequestStructure | (() => CacheRequestStructure)): void {
			pendingStructure = structure;
		},
		settle(message: unknown): CallSettled | undefined {
			if (!call || !options) return undefined;
			const structure = pendingStructure;
			pendingStructure = undefined;
			const effectivePricing: EffectivePricing = {
				...pricingBasisFields(options),
				rates: options.rates ?? null,
			};
			const baseSettlement = callSettlementFromMessage(
				message,
				{ ...pricingBasisFields(options), ...(options.rates !== undefined ? { rates: options.rates } : {}) },
				sideCallShutdownCause(message),
			);
			const mode: CacheTrackerMode = options.cacheTrackerMode ?? "stateless-head";
			const scopeId =
				options.cacheScopeKey ??
				`side:${options.origin?.id ?? "process"}:${options.role}:${options.purpose ?? "-"}:${options.agentId ?? "-"}`;
			const tracker = options.baselineTracker ?? getScopedCacheBaselineTracker(scopeId);
			const applied = tracker.apply({
				settlement: baseSettlement,
				key: {
					connectionId: options.connectionId,
					runtimeId: options.runtimeId,
					tier: options.tier ?? "unknown",
					api: model.api,
					baseUrl: options.baseUrl ?? model.baseUrl ?? "",
					wireModelId: model.id,
				},
				pricing: effectivePricing,
				mode,
				structure,
				backend: backendTimingsFromMessage(message),
				attemptId: call.attemptId,
				journalScope: options.origin?.id ?? "process",
				unknownOnAnsweredWithoutBaseline: mode === "conversational",
				requireStructureForHot: true,
			});
			const facts = call.settle(applied.settlement, reportedModelFromMessage(message));
			if (facts && facts.disposition !== "never_sent") applied.commit();
			return settled(facts);
		},
		/** Time a gate as the current attempt's admission stage, so a wait reads as admission and never as a stall. */
		async admit<T>(gate: (hold: AdmissionHold) => T | Promise<T>): Promise<T> {
			const hold: AdmissionHold = {};
			call?.stage("admission", "start");
			try {
				// Inside the attempt's context, so a budget hold the gate makes is journaled for this call (#424, #434).
				return await (call ? call.withContext(() => gate(hold)) : gate(hold));
			} finally {
				call?.stage("admission", "end", hold);
			}
		},
		withContext<T>(work: () => T): T {
			return call ? call.withContext(work) : work();
		},
		async close(): Promise<void> {
			// An attempt that got no message before its helper finished still settles; a settled one is untouched (#434).
			if (call) settled(call.abandon("internal"));
			await acquired?.release();
		},
	};
}
export type CallScope = Awaited<ReturnType<typeof openCallScope>>;
