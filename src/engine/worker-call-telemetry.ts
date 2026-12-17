// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { hostname } from "node:os";
import type { Api, AssistantMessageEventStream, Context, Model } from "@earendil-works/pi-ai";
import type { BackendCompletionTimings } from "../core/cache-telemetry.js";
import type { CallFailureRecord } from "../core/call-failure.js";
import { processBirthToken } from "../core/process-identity.js";
import type { WorkerTelemetryContext } from "../core/telemetry/context.js";
import type { WorkerTelemetryFrame } from "../core/telemetry/forwarder.js";
import { createTelemetryForwarder } from "../core/telemetry/forwarder.js";
import { telemetryHub } from "../core/telemetry/hub.js";
import type { TelemetryCall } from "../core/telemetry/producer.js";
import { beginCall } from "../core/telemetry/producer.js";
import type { CallSettled, CallStarted } from "../core/telemetry/schemas.js";
import type { EffectivePricing } from "../domains/providers/catalog.js";
import { createCacheBaselineTracker } from "../domains/telemetry/cache-physics.js";
import { callSettlementFromMessage, reportedModelFromMessage } from "../domains/telemetry/call-facts.js";
import { hasAssistantGenerationDelta } from "./generation-delta.js";
import { createRequestStructures } from "./request-structure.js";

type Request = Pick<CallStarted, "roundKind" | "toolChoice"> &
	Partial<Pick<CallStarted, "responseFormat" | "thinkingLevel">>;
type WorkerColdReason = CallSettled["cache"]["expectedColdReasons"][number];

interface WorkerBaselineOptions {
	tier?: string | undefined;
	baseUrl?: string | undefined;
}

/** Capture each wire attempt before retry wrappers suppress its terminal event (#434). */
export function createWorkerCallTelemetry(
	context: WorkerTelemetryContext,
	connection: CallStarted["connection"],
	// A connection-rates route always hands its rates over, so settlement never prices a runtime's placeholder total (#434).
	pricing:
		| Exclude<EffectivePricing["pricedBy"], "connection-rates">
		| Pick<EffectivePricing, "pricedBy" | "freeRule" | "rates">,
	emit: (frame: WorkerTelemetryFrame) => void,
	baselineOptions?: WorkerBaselineOptions,
) {
	const forwarder = createTelemetryForwarder(
		context,
		{
			host: hostname(),
			pid: process.pid,
			birthToken: processBirthToken(),
			monoEpochWallMs: performance.timeOrigin,
		},
		emit,
	);
	// Announce the fact lane before a synchronous stream can publish usage (#434).
	telemetryHub().emit("process.started", {}, context);
	forwarder.flush();
	const requestStructure = createRequestStructures();
	const cacheTracker = createCacheBaselineTracker();
	const pendingRequests = new Map<
		string,
		{ model: Model<Api>; context: Context; coldReasons: readonly WorkerColdReason[] }
	>();
	let carriedColdReasons: WorkerColdReason[] = [];
	const effectivePricing: EffectivePricing =
		typeof pricing === "string"
			? { pricedBy: pricing, rates: null }
			: {
					pricedBy: pricing.pricedBy,
					...(pricing.freeRule !== undefined ? { freeRule: pricing.freeRule } : {}),
					rates: pricing.rates ?? null,
				};
	let call: TelemetryCall | undefined;
	const settle = (attempt: TelemetryCall | undefined, message: unknown): void => {
		if (!attempt) return;
		const pending = pendingRequests.get(attempt.attemptId);
		pendingRequests.delete(attempt.attemptId);
		const baseSettlement = callSettlementFromMessage(message, pricing);
		const recovery = baseSettlement.transport.recovery?.action;
		const reasons: WorkerColdReason[] = [
			...new Set([
				...carriedColdReasons,
				...(pending?.coldReasons ?? []),
				...(recovery === "cooldown_reset" ? ["transport_reset" as const] : []),
			]),
		];
		carriedColdReasons = [];
		if (baseSettlement.disposition === "never_sent") carriedColdReasons = [...reasons];
		if (recovery === "auth_reset") carriedColdReasons = [...new Set([...carriedColdReasons, "transport_reset" as const])];
		const backend = (message as { backendTimings?: BackendCompletionTimings } | null)?.backendTimings;
		const applied = cacheTracker.apply({
			settlement: baseSettlement,
			key: {
				connectionId: connection.connectionId,
				runtimeId: connection.runtimeId,
				tier: baselineOptions?.tier ?? "unknown",
				api: pending?.model.api ?? connection.api,
				baseUrl: pending?.model.baseUrl ?? baselineOptions?.baseUrl ?? "",
				wireModelId: pending?.model.id ?? connection.requestedModel,
			},
			pricing: effectivePricing,
			mode: "conversational",
			structure: pending ? () => requestStructure(pending.model, pending.context) : undefined,
			backend,
			attemptId: attempt.attemptId,
			journalScope: context.runId,
			expectedColdReasons: reasons,
			unknownOnAnsweredWithoutBaseline: true,
			requireStructureForHot: true,
		});
		// Once per attempt, never per delta: the settlement reaches stdout ahead of the message_end the live display
		// counts, so a kill between the two cannot keep a call the display showed out of the receipt (#434).
		const facts = attempt.settle(applied.settlement, reportedModelFromMessage(message));
		if (facts) {
			if (facts.disposition !== "never_sent") applied.commit();
			else if (baseSettlement.disposition !== "never_sent")
				carriedColdReasons = [...new Set([...carriedColdReasons, ...reasons])];
			forwarder.flush();
		}
	};
	return {
		begin(request: Request): void {
			call = beginCall({ ...request, connection }, context);
			// Pi converts the conversation before it resolves the key; getApiKey closes this stage (#434).
			call.stage("transform", "start");
		},
		attempt(request: Request): void {
			call = call ? (call.nextAttempt(request) ?? call) : beginCall({ ...request, connection }, context);
			call.stage("send", "start");
		},
		/** Capture request inputs for the active attempt before provider send; digests lazily at settle (#434). */
		captureRequest(model: Model<Api>, attemptContext: Context, coldReasons?: readonly WorkerColdReason[]): void {
			if (!call) return;
			pendingRequests.set(call.attemptId, {
				model,
				context: { ...attemptContext, messages: [...attemptContext.messages] },
				coldReasons: coldReasons ? [...coldReasons] : [],
			});
		},
		/** Stage facts for the live attempt; a settled attempt ignores them (#434). */
		stage(...args: Parameters<TelemetryCall["stage"]>): void {
			call?.stage(...args);
		},
		mark(name: Parameters<TelemetryCall["mark"]>[0]): void {
			call?.mark(name);
		},
		settle(message: unknown): void {
			settle(call, message);
			if (call && message && typeof message === "object")
				Object.assign(message, { callId: call.callId, attemptId: call.attemptId });
		},
		observe(
			source: AssistantMessageEventStream,
			failure: (message: unknown) => CallFailureRecord,
		): AssistantMessageEventStream {
			const attempt = call;
			// The stream is handed back once Pi's provider owns the request; TTFT is firstToken minus this mark (#434).
			attempt?.stage("send", "end");
			return new Proxy(source, {
				get(target, key) {
					if (key === Symbol.asyncIterator)
						return async function* () {
							try {
								for await (const event of target) {
									if (hasAssistantGenerationDelta(event)) attempt?.mark("firstToken");
									if (event.type === "done") settle(attempt, event.message);
									else if (event.type === "error") settle(attempt, { ...event.error, failure: failure(event.error) });
									yield event;
								}
							} catch (error) {
								settle(attempt, { stopReason: "error", failure: failure(error) });
								throw error;
							}
						};
					const value: unknown = Reflect.get(target, key, target);
					return typeof value === "function" ? value.bind(target) : value;
				},
			});
		},
		close(fallback: unknown): void {
			settle(call, fallback);
			forwarder.close();
		},
	};
}
