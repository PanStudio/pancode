// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { Api, AssistantMessage, Model, ProviderResponse } from "@earendil-works/pi-ai";
import { appendAssistantMessageDiagnostic, registerSessionResourceCleanup } from "@earendil-works/pi-ai";
import { sha256Hex } from "../../core/hash.js";
import type { ResponseModelIdObservation } from "../../core/response-model-id.js";
import type { CacheReadField } from "../../core/token-split.js";
import { isRecord } from "../../core/type-guards.js";
import type { RelayStage } from "../stream-relay.js";
import type { AnthropicResponseObservation } from "../types.js";
import { withProxyConnectionNote } from "./proxy-connection-error.js";

const RATE_LIMIT_PREFIX = "anthropic-ratelimit-unified-";
// Max/Haiku measurements bracket expiry at 285-300 s. API-key calls use the same conservative margin.
const THREAD_IDLE_LIMIT_MS = 270_000;
const MAX_THREAD_REPLIES = 10_000;
const threadReplies = new Map<string, { id: string; monotonicAt: number; wallAt: number }>();

registerSessionResourceCleanup((sessionId) => {
	if (sessionId) threadReplies.delete(sessionId);
	else threadReplies.clear();
});

function retryAfterSeconds(value: string | undefined): number | null {
	if (value === undefined || value.trim().length === 0) return null;
	const seconds = Number(value);
	if (Number.isFinite(seconds)) return Math.max(0, seconds);
	const date = Date.parse(value);
	return Number.isFinite(date) ? Math.max(0, (date - Date.now()) / 1000) : null;
}

/** Pi appends `thread` as the last key of a threaded request body, so the body's tail states what the request asks. */
const THREAD_REQUEST_TAIL = /,"thread":\{"type":"(create|continue)"[^{}]*\}\}$/;

function threadRequestOf(body: unknown): "create" | "continue" | "none" {
	if (typeof body !== "string") return "none";
	const kind = THREAD_REQUEST_TAIL.exec(body.slice(-256))?.[1];
	return kind === "create" || kind === "continue" ? kind : "none";
}

/**
 * Normalize non-whitespace `user` message string content to a single text block (invoked only when caching is enabled)
 * so user messages never flip wire shape between `content: [{ type: "text", text, cache_control }]` (when last) and
 * `content: "..."` (on later turns after Pi moves the rolling cache_control breakpoint off a reminder/continuation
 * message).
 */
function canonicalizeAnthropicMessages(payload: unknown): unknown {
	if (!isRecord(payload) || !Array.isArray(payload.messages)) return payload;
	let messages: unknown[] | undefined;
	for (let i = 0; i < payload.messages.length; i++) {
		const message = payload.messages[i];
		if (
			isRecord(message) &&
			message.role === "user" &&
			typeof message.content === "string" &&
			message.content.trim().length > 0
		) {
			messages ??= payload.messages.slice();
			messages[i] = { ...message, content: [{ type: "text", text: message.content }] };
		}
	}
	return messages ? { ...payload, messages } : payload;
}

/** Record every Anthropic response Pi reports, refused and retried ones included (#423), and restart idle threads. */
export function anthropicResponseStage(model: Model<Api>): RelayStage | undefined {
	if (model.api !== "anthropic-messages") return undefined;
	const observation: AnthropicResponseObservation = {
		observedAt: new Date().toISOString(),
		status: null,
		attempts: 0,
		requestId: null,
		accountScope: null,
		retryAfterSeconds: null,
		rateLimit: {},
		messageStart: null,
	};
	const threadRequests: NonNullable<AnthropicResponseObservation["threadRequests"]> = [];
	let sessionId: string | undefined;
	let fullPayload: unknown;
	const restarts = new Map<string, boolean>();
	let restarted = false;
	let restartSkipped = false;
	// Whether the reply carried a cache read count, so a read of zero is a miss and not an omission (PV-8).
	let cacheReadField: CacheReadField = "omitted";
	const annotate = (terminal: AssistantMessage): void => {
		if (restarted)
			appendAssistantMessageDiagnostic(terminal, {
				type: "anthropic_thread_restart",
				timestamp: Date.now(),
				details: { reason: "idle_or_unobserved_reply", idleLimitMs: THREAD_IDLE_LIMIT_MS },
			});
		if (restartSkipped)
			appendAssistantMessageDiagnostic(terminal, {
				type: "anthropic_thread_restart_skipped",
				timestamp: Date.now(),
				error: { message: "Anthropic request shape changed; leaving thread recovery to Pi." },
			});
		(terminal as AssistantMessage & { anthropicResponse?: AnthropicResponseObservation }).anthropicResponse = observation;
		if (observation.messageStart === null) return;
		(terminal.usage as AssistantMessage["usage"] & { cacheReadField?: CacheReadField }).cacheReadField = cacheReadField;
		const reported = observation.messageStart.model;
		const reportedModelId = typeof reported === "string" ? reported.trim() : "";
		const modelIdObservation: ResponseModelIdObservation = reportedModelId
			? { state: "reported", reportedModelId }
			: { state: "not-reported" };
		terminal.responseModelIdObservation = modelIdObservation;
		if (reportedModelId && reportedModelId !== model.id) terminal.responseModel = reportedModelId;
	};
	return {
		name: "anthropic-response",
		options(options) {
			const fetchImpl = options?.fetch ?? ((url, init) => globalThis.fetch(url, init));
			const currentSessionId = options?.sessionId;
			sessionId = currentSessionId;
			const onPayload = options?.onPayload;
			const onResponse = options?.onResponse;
			const onProviderStreamEvent = options?.onProviderStreamEvent;
			return {
				...options,
				onPayload: async (payload: unknown, payloadModel: Model<Api>) => {
					const canonical = options?.cacheRetention === "none" ? payload : canonicalizeAnthropicMessages(payload);
					const replacement = await onPayload?.(canonical, payloadModel);
					fullPayload = replacement === undefined ? canonical : replacement;
					return replacement === undefined ? (canonical !== payload ? canonical : undefined) : replacement;
				},
				fetch: async (url, init) => {
					if (
						currentSessionId &&
						threadRequestOf(init?.body) === "continue" &&
						/^https:\/\/api\.anthropic\.com(?:[/:]|$)/u.test(url instanceof Request ? url.url : String(url))
					) {
						const wire: unknown = JSON.parse(String(init?.body));
						if (isRecord(wire) && isRecord(wire.thread) && typeof wire.thread.previous_message_id === "string") {
							const previousId = wire.thread.previous_message_id;
							const reply = threadReplies.get(currentSessionId);
							// Keep the verdict across retries; wall time additionally catches hosts whose monotonic clock suspends.
							const expired =
								restarts.get(previousId) ??
								(reply?.id !== previousId ||
									performance.now() - reply.monotonicAt > THREAD_IDLE_LIMIT_MS ||
									Date.now() - reply.wallAt > THREAD_IDLE_LIMIT_MS);
							restarts.set(previousId, expired);
							if (expired) {
								const { thread: _thread, ...rest } = wire;
								const rebuilt = isRecord(fullPayload)
									? {
											...rest,
											messages: fullPayload.messages,
											...(fullPayload.system === undefined ? {} : { system: fullPayload.system }),
											...(fullPayload.tools === undefined ? {} : { tools: fullPayload.tools }),
											thread: { type: "create" },
										}
									: undefined;
								// Pi strips only these three fields; the SDK moves its routing fields into headers.
								// A changed adapter must fall back through Pi, not send a partially reconstructed request.
								if (
									rebuilt &&
									Array.isArray(rebuilt.messages) &&
									isRecord(fullPayload) &&
									Object.entries(fullPayload).every(
										([key, value]) =>
											value === undefined ||
											["betas", "user_profile_id", "workspace_id"].includes(key) ||
											Object.hasOwn(rebuilt, key),
									)
								) {
									const headers = new Headers(init?.headers);
									headers.delete("content-length");
									init = { ...init, headers, body: JSON.stringify(rebuilt) };
									restarted = true;
								} else {
									restartSkipped = true;
								}
							}
						}
					}
					// Only the wire body says whether Pi continued a thread; the payload hook sees the request before that.
					threadRequests.push(threadRequestOf(init?.body));
					if (threadRequests.some((kind) => kind !== "none")) observation.threadRequests = threadRequests;
					return fetchImpl(url, init);
				},
				onResponse: async (response: ProviderResponse, responseModel: Model<Api>) => {
					const { headers } = response;
					observation.observedAt = new Date().toISOString();
					observation.status = response.status;
					observation.attempts++;
					observation.requestId = headers["request-id"] ?? null;
					const organization = headers["anthropic-organization-id"];
					observation.accountScope = organization ? sha256Hex(organization).slice(0, 12) : null;
					observation.retryAfterSeconds = retryAfterSeconds(headers["retry-after"]);
					observation.rateLimit = {};
					for (const [key, value] of Object.entries(headers)) {
						if (key.startsWith(RATE_LIMIT_PREFIX)) observation.rateLimit[key.slice(RATE_LIMIT_PREFIX.length)] = value;
					}
					await onResponse?.(response, responseModel);
				},
				onProviderStreamEvent: async (data: unknown, eventModel: Model<Api>) => {
					if (isRecord(data) && data.type === "message_start" && isRecord(data.message)) {
						const { content: _content, ...message } = data.message;
						observation.messageStart = structuredClone(message);
					}
					const usage = isRecord(data) ? (isRecord(data.message) ? data.message.usage : data.usage) : undefined;
					const read = isRecord(usage) ? usage.cache_read_input_tokens : undefined;
					if (typeof read === "number" && Number.isFinite(read) && read >= 0) cacheReadField = "sent";
					await onProviderStreamEvent?.(data, eventModel);
				},
			};
		},
		terminal(message, via) {
			if (via !== "event") return undefined;
			const isError = message.stopReason === "error" || message.stopReason === "aborted";
			if (
				!isError &&
				sessionId &&
				message.responseId !== undefined &&
				message.responseModel === undefined &&
				(threadRequests.at(-1) === "create" || threadRequests.at(-1) === "continue")
			) {
				threadReplies.delete(sessionId);
				threadReplies.set(sessionId, {
					id: message.responseId,
					monotonicAt: performance.now(),
					wallAt: Date.now(),
				});
				if (threadReplies.size > MAX_THREAD_REPLIES) {
					const oldest = threadReplies.keys().next().value;
					if (oldest !== undefined) threadReplies.delete(oldest);
				}
			}
			if (isError && message.errorMessage !== undefined)
				message.errorMessage = withProxyConnectionNote(message.errorMessage, model.baseUrl);
			annotate(message);
			return undefined;
		},
		thrown(base, phase) {
			// Dispatch ran outside the old wrapper's try, so only throws while reading the stream are caught here.
			if (phase === "open") return false;
			if (base.errorMessage !== undefined) base.errorMessage = withProxyConnectionNote(base.errorMessage, model.baseUrl);
			(base as AssistantMessage & { anthropicResponse?: AnthropicResponseObservation }).anthropicResponse = observation;
			annotate(base);
			return base;
		},
	};
}
