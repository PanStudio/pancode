// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { Api, AssistantMessage, Model, StreamOptions } from "@earendil-works/pi-ai";
import { registerSessionResourceCleanup } from "@earendil-works/pi-ai";
import { isProviderAuthRejection } from "../../core/provider-auth-error.js";
import type { RelayStage } from "../stream-relay.js";
import type { CodexTransportCounters, CodexTransportObservation } from "../types.js";
import { cacheConversationOf, withoutCacheConversation } from "./cache-family.js";
import { withProxyConnectionNote } from "./proxy-connection-error.js";
import type { ResponsesWebSocketFlavor } from "./responses-websocket.js";
import {
	keepResponsesWebSocketSession,
	newTransportCall,
	resetResponsesWebSocketSession,
	responsesWebSocketFetch,
} from "./responses-websocket.js";

/** A session's counters since its last reset, which a recovery reports as what came before it. */
const totals = new Map<string, CodexTransportCounters>();

registerSessionResourceCleanup((sessionId) => {
	for (const key of totals.keys()) if (sessionId === undefined || key.endsWith(`\n${sessionId}`)) totals.delete(key);
});

function zero(): CodexTransportCounters {
	return newTransportCall().counters;
}

function add(into: CodexTransportCounters, from: CodexTransportCounters): void {
	for (const key of Object.keys(into) as Array<keyof CodexTransportCounters>) into[key] += from[key];
}

/** The public API's own endpoint; a gateway or proxy that speaks the HTTP shape need not speak its socket. */
function isPublicOpenAI(baseUrl: string | undefined): boolean {
	try {
		return baseUrl !== undefined && new URL(baseUrl).hostname === "api.openai.com";
	} catch {
		return false;
	}
}

function flavorOf(model: Model<Api>): ResponsesWebSocketFlavor | undefined {
	if (model.api === "openai-codex-responses") return "codex";
	if (model.api === "openai-responses" && isPublicOpenAI(model.baseUrl)) return "public";
	return undefined;
}

/**
 * Route a Responses call through PanCode's WebSocket transport (`responses-websocket.ts`) and attach what it did as
 * `codexTransport` on the terminal message (#423 / #427 AC4). Pi runs its SSE path with a fetch that sends the request
 * over the socket, so Pi still builds the body and parses the stream while PanCode owns the send, the delta decision and
 * recovery. `transport: "sse"` keeps the request on HTTP; Pi's `websocket` sends full frames only.
 */
export function transportStage(model: Model<Api>): RelayStage | undefined {
	// Routing depends on options (session, transport), and the private conversation field is always stripped before Pi.
	let finish: ((message: AssistantMessage) => void) | undefined;
	let signal: AbortSignal | undefined;
	return {
		name: "responses-transport",
		options(requested) {
			// A routed main request's lanes and counters are its own conversation's, whatever cache it is routed to (M-11).
			const session = cacheConversationOf(requested);
			const options = withoutCacheConversation(requested);
			const flavor = flavorOf(model);
			if (flavor === undefined) return options;
			const requestedTransport = options?.transport ?? "auto";
			// Without a session the public API has no conversation to continue, so a socket would only add a handshake.
			if (flavor === "public" && (session === undefined || requestedTransport === "sse")) return options;
			const totalsKey = session === undefined ? undefined : `${flavor}\n${session}`;
			const call = newTransportCall();
			const base = options?.fetch ?? ((url, init) => globalThis.fetch(url, init));
			const routed: StreamOptions = {
				...options,
				transport: "sse",
				...(requestedTransport === "sse"
					? {}
					: {
							fetch: responsesWebSocketFetch({
								flavor,
								base,
								continuation: requestedTransport !== "websocket",
								call,
								...(session !== undefined ? { session } : {}),
								...(options?.signal !== undefined ? { signal: options.signal } : {}),
							}),
						}),
			};
			let responseStatus: number | undefined;
			let finished = false;
			signal = options?.signal;
			finish = (message: AssistantMessage): void => {
				if (finished) return;
				finished = true;
				if (message.stopReason === "error" && message.errorMessage !== undefined && flavor === "codex")
					message.errorMessage = withProxyConnectionNote(message.errorMessage, model.baseUrl);
				const mode = requestedTransport === "sse" ? "sse" : call.mode;
				const before = totalsKey === undefined ? undefined : (totals.get(totalsKey) ?? zero());
				let recovery: CodexTransportObservation["recovery"];
				if (call.recovered && before) {
					recovery = {
						action: "cooldown_reset",
						countersBeforeReset: { ...before },
						outcome:
							mode === "unknown"
								? "unknown"
								: mode === "websocket" && message.stopReason !== "error" && message.stopReason !== "aborted"
									? "recovered"
									: "failed",
					};
				}
				const observation: CodexTransportObservation = {
					mode,
					request: mode === "sse" ? "full" : call.request,
					attribution: session === undefined ? "no_session" : "exclusive",
					counters: { ...call.counters },
					lastInputItems: call.lastInputItems,
					fallbackActive: call.fallbackActive,
					...(call.reason !== undefined && call.fallbackActive
						? { reason: call.reason, retryAt: call.retryAt ?? null, cooldownMs: call.cooldownMs ?? null }
						: {}),
					...(recovery ? { recovery } : {}),
				};
				// Only a cache keepalive asks for HTTP; one that got its reply refreshed the cache the session's socket reads.
				if (
					requestedTransport === "sse" &&
					session !== undefined &&
					message.stopReason !== "error" &&
					message.stopReason !== "aborted"
				)
					keepResponsesWebSocketSession(flavor, session);
				const auth = isProviderAuthRejection(message.errorMessage, responseStatus);
				if (auth && session !== undefined && call.fallbackActive) {
					// #427 AC4: a refreshed credential must not inherit a cooldown its predecessor's rejection earned.
					observation.recovery = {
						action: "auth_reset",
						countersBeforeReset: { ...(before ?? zero()) },
						outcome: "eligible",
					};
					resetResponsesWebSocketSession(flavor, session);
					observation.fallbackActive = false;
					observation.reason = "auth_rejection";
					observation.retryAt = null;
					observation.cooldownMs = null;
				}
				if (totalsKey !== undefined) {
					const next = observation.recovery ? zero() : (before ?? zero());
					add(next, call.counters);
					totals.set(totalsKey, next);
				}
				(message as AssistantMessage & { codexTransport?: CodexTransportObservation }).codexTransport = observation;
			};
			const onResponse = options?.onResponse;
			return {
				...routed,
				onResponse: async (response: { status: number; headers: Record<string, string> }, responseModel: Model<Api>) => {
					responseStatus = response.status;
					await onResponse?.(response, responseModel);
				},
			};
		},
		terminal(message, via) {
			if (via === "event" || via === "settled") finish?.(message);
			return undefined;
		},
		thrown(base, phase) {
			// Inert when no routing applied, so the throw passes outward as the old early return did.
			if (!finish) return false;
			base.stopReason = signal?.aborted ? "aborted" : "error";
			if (phase === "open") {
				(base.usage as AssistantMessage["usage"] & { callInvoked?: false }).callInvoked = false;
			}
			finish(base);
			return base;
		},
	};
}
