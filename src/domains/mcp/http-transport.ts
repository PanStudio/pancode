// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The Streamable HTTP transport (MCP 2026-07-28 basic/transports/streamable-http,
 * and the 2025-03-26 through 2025-11-25 transport a legacy server speaks). Every
 * client message is one POST to the endpoint. A request's answer comes back as
 * a JSON body or on a `text/event-stream` body that may carry notifications and,
 * in the legacy era, server requests before it; the stream is read until the
 * answer arrives. No standalone GET stream is opened, so a legacy server's
 * unsolicited notifications are not heard and a changed tool list is seen at the
 * next listing.
 *
 * Credentials ride in the static headers the declaration names, or as the
 * Bearer token of an OAuth grant. They go to the declared endpoint only: a
 * redirect is followed only within the same origin and only when it keeps the
 * POST (307, 308), a token never follows one out of the resource it was issued
 * for, every value is registered with the report scrub, and no value reaches
 * an error message this transport makes or relays from the server.
 */

import { rememberResolvedSecret } from "../../core/sandbox/env-scrub.js";
import { isRecord } from "../../core/type-guards.js";
import { postOneWayHttpMessage, runHttpExchange } from "./http-transport/exchange.js";
import {
	DEFAULT_RETRY_DELAYS_MS,
	type Exchange,
	fromWire,
	HTTP_EXCHANGE_FAILED,
	type McpHttpTransportScope,
} from "./http-transport/scope.js";
import type { JsonRpcErrorObject, JsonRpcId, JsonRpcMessage } from "./protocol.js";
import { MCP_META_PROTOCOL_VERSION, McpError, ownRequestId } from "./protocol.js";
import { mcpOriginOf } from "./remote.js";
import type {
	McpHttpBinding,
	McpOutboundMessage,
	McpSendOptions,
	McpSendOutcome,
	McpTeardownOutcome,
	McpTransport,
	McpTransportEvents,
} from "./transport.js";

export interface McpHttpServerSpec {
	id: string;
	/** The endpoint, already checked by mcpRemoteEndpoint. */
	url: string;
	/** Header name to the resolved credential value; never logged, never sent to another origin. */
	headers?: Readonly<Record<string, string>>;
	/** The OAuth grant a server without headers is signed in with. */
	authorizer?: McpHttpAuthorizer;
}

/** What the transport needs from an OAuth grant (basic/authorization, Access Token Usage). */
export interface McpHttpAuthorizer {
	/** The access token to send as `Authorization: Bearer`. */
	token(): string;
	/** Whether the token is past its recorded expiry, so it is renewed before it is sent. */
	stale(): boolean;
	/** Whether `url` lies inside the resource the token was issued for. */
	covers(url: URL): boolean;
	/** The resource the token was issued for. */
	resource(): string;
	/** After a 401 for `rejected`: adopt a newer stored token or refresh once; true when another token is ready. */
	renew(rejected: string, signal: AbortSignal): Promise<boolean>;
	/**
	 * A 403 insufficient_scope for `scopes`: record them for the next sign-in.
	 * Permanent when the last sign-in already requested them all, so PanCode
	 * never asks for the same scopes in a loop.
	 */
	insufficientScope(scopes: ReadonlyArray<string>): Promise<{ permanent: boolean }>;
}

/** Bound on the session DELETE a legacy close sends. An exit waits for it, and a server that never sees it expires the session. */
const SESSION_DELETE_BOUND_MS = 500;

interface McpHttpTransportOptions {
	/** Cap on one inbound JSON-RPC message, whether a JSON body or one SSE event. */
	maxMessageBytes: number;
	/** Cap on one outbound message body. */
	maxOutboundBytes: number;
	fetch?: typeof fetch;
}

/** The era each endpoint answered in, so a reconnect to a legacy endpoint skips the probe (basic/versioning). */
const eraByEndpoint = new Map<string, "modern" | "legacy">();

function eraCacheKey(endpoint: URL): string {
	const key = new URL(endpoint.href);
	key.hash = "";
	return key.href;
}

export function createMcpHttpTransport(
	spec: McpHttpServerSpec,
	options: McpHttpTransportOptions,
	events: McpTransportEvents,
): McpTransport {
	const endpoint = new URL(spec.url);
	const origin = mcpOriginOf(endpoint);
	const eraKey = eraCacheKey(endpoint);
	const doFetch = options.fetch ?? globalThis.fetch;
	const retryDelays = DEFAULT_RETRY_DELAYS_MS;
	const credentialHeaders = Object.entries(spec.headers ?? {});
	const authorizer = spec.authorizer;
	/** The MCP address the latest request reached, after the same-origin redirects it followed. */
	let address = endpoint;
	/** Each credential, and the token after an auth scheme, as text a server could echo back. */
	const secrets = credentialHeaders
		.flatMap(([, value]) => [value.trim(), value.trim().split(/\s+/u).at(-1) ?? ""])
		.filter((value) => value.length >= 4)
		.sort((a, b) => b.length - a.length);
	for (const value of secrets) rememberResolvedSecret(value);
	/** The current Bearer token, scrubbed like a header credential from the first time it is sent. */
	const bearer = (): string | null => {
		if (authorizer === undefined) return null;
		const token = authorizer.token();
		if (token.length >= 4 && !secrets.includes(token)) {
			secrets.push(token);
			secrets.sort((a, b) => b.length - a.length);
			rememberResolvedSecret(token);
		}
		return token;
	};

	const exchanges = new Map<JsonRpcId, Exchange>();
	let isStarted = false;
	let stopped = false;
	let closePromise: Promise<McpTeardownOutcome> | null = null;
	let teardownOutcome: McpTeardownOutcome | null = null;
	let settled: { era: "modern" | "legacy"; protocolVersion: string } | null = null;
	let sessionId: string | null = null;
	let reissues = 0;

	const scrub = (text: string): string => {
		let out = text;
		for (const value of secrets) out = out.split(value).join("[redacted]");
		return out;
	};
	const scrubDeep = (value: unknown): unknown => {
		if (typeof value === "string") return scrub(value);
		if (Array.isArray(value)) return value.map(scrubDeep);
		if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, scrubDeep(item)]));
		return value;
	};

	const fatal = (error: McpError): void => {
		if (stopped) return;
		stopped = true;
		for (const exchange of exchanges.values()) {
			exchange.withdrawn = true;
			exchange.controller.abort();
		}
		exchanges.clear();
		events.fatal(new McpError(error.code, scrub(error.message), error.data), false);
	};

	const deliver = (frame: JsonRpcMessage): void => {
		if (stopped) return;
		if (frame.kind === "response" && frame.message.error !== undefined && secrets.length > 0) {
			frame.message.error = scrubDeep(frame.message.error) as JsonRpcErrorObject;
		}
		events.message(frame);
	};

	/** Answer a request with an error this transport makes up; the protocol client words it like any server error. */
	const failExchange = (exchange: Exchange, message: string): void => {
		if (exchange.answered || exchange.withdrawn) return;
		exchange.answered = true;
		exchanges.delete(exchange.clientId);
		deliver({
			kind: "response",
			message: { jsonrpc: "2.0", id: exchange.clientId, error: { code: HTTP_EXCHANGE_FAILED, message: scrub(message) } },
		});
	};

	/** Deliver one inbound message; true once it was this exchange's answer. */
	const accept = (exchange: Exchange | null, parsed: JsonRpcMessage | McpError): boolean => {
		if (parsed instanceof McpError) {
			fatal(new McpError("protocol", `protocol error from mcp server ${spec.id}: ${parsed.message}`));
			return true;
		}
		const frame = fromWire(exchange, parsed);
		const isAnswer =
			exchange !== null && frame.kind === "response" && ownRequestId(frame.message.id) === exchange.clientId;
		if (isAnswer) {
			if (exchange.answered || exchange.withdrawn) return true;
			exchange.answered = true;
			exchanges.delete(exchange.clientId);
		}
		deliver(frame);
		return isAnswer;
	};

	const scope: McpHttpTransportScope = {
		serverId: spec.id,
		endpoint,
		origin,
		doFetch,
		retryDelays,
		credentialHeaders,
		authorizer,
		maxMessageBytes: options.maxMessageBytes,
		exchanges,
		isStopped: () => stopped,
		getSettled: () => settled,
		getSessionId: () => sessionId,
		setSessionId: (id) => {
			sessionId = id;
		},
		setAddress: (next) => {
			address = next;
		},
		nextReissueWireId: () => `pancode-reissue-${++reissues}`,
		bearer,
		scrub,
		fatal,
		deliver,
		failExchange,
		accept,
	};

	const isModernShaped = (body: Record<string, unknown>): boolean => {
		if (settled !== null) return settled.era === "modern";
		const params = body.params;
		return isRecord(params) && isRecord(params._meta) && typeof params._meta[MCP_META_PROTOCOL_VERSION] === "string";
	};

	const send = (message: McpOutboundMessage, sendOptions: McpSendOptions = {}): McpSendOutcome => {
		const body = message as unknown as Record<string, unknown>;
		const bytes = Buffer.byteLength(JSON.stringify(body), "utf8");
		if (bytes > options.maxOutboundBytes) return { kind: "oversized", bytes, cap: options.maxOutboundBytes };
		if (stopped) {
			queueMicrotask(() => sendOptions.onError?.(new Error(`mcp server ${spec.id} is closed`)));
			return { kind: "queued" };
		}
		const isRequest = "method" in message && "id" in message;
		const method = "method" in message ? message.method : null;
		if (method === "notifications/cancelled" && isRecord(body.params)) {
			const target = exchanges.get(body.params.requestId as JsonRpcId);
			// basic/transports/streamable-http: a modern request is cancelled by
			// ending its HTTP exchange; there is no cancellation message to send.
			if (target?.modern === true || settled?.era === "modern") {
				if (target !== undefined) {
					target.withdrawn = true;
					exchanges.delete(target.clientId);
					target.controller.abort();
				}
				queueMicrotask(() => sendOptions.onSent?.());
				return { kind: "queued" };
			}
		}
		const modern = isModernShaped(body);
		if (!isRequest || method === null) {
			void postOneWayHttpMessage(scope, body, modern, sendOptions);
			return { kind: "queued" };
		}
		const clientId = (message as { id: JsonRpcId }).id;
		const exchange: Exchange = {
			clientId,
			wireId: clientId,
			method,
			body,
			modern,
			paramHeaders: sendOptions.paramHeaders,
			controller: new AbortController(),
			answered: false,
			withdrawn: false,
			reissued: false,
		};
		exchanges.set(clientId, exchange);
		// The body leaves with the POST; the client's cancellation path needs it marked sent.
		queueMicrotask(() => sendOptions.onSent?.());
		void runHttpExchange(scope, exchange);
		return { kind: "queued" };
	};

	const withdraw = (requestId: number): void => {
		const exchange = exchanges.get(requestId);
		if (exchange === undefined) return;
		exchanges.delete(requestId);
		exchange.withdrawn = true;
		exchange.controller.abort();
	};

	const endSession = async (): Promise<void> => {
		if (sessionId === null) return;
		const headers = new Headers();
		for (const [name, value] of credentialHeaders) headers.set(name, value);
		const token = bearer();
		if (token !== null) headers.set("Authorization", `Bearer ${token}`);
		headers.set("Mcp-Session-Id", sessionId);
		if (settled?.era === "legacy") headers.set("MCP-Protocol-Version", settled.protocolVersion);
		sessionId = null;
		try {
			const response = await doFetch(endpoint, {
				method: "DELETE",
				headers,
				redirect: "manual",
				signal: AbortSignal.timeout(SESSION_DELETE_BOUND_MS),
			});
			await response.body?.cancel().catch(() => {});
		} catch {
			// A server that cannot be reached, or refuses DELETE with 405, ends the session itself.
		}
	};

	const close = (): Promise<McpTeardownOutcome> => {
		closePromise ??= (async () => {
			stopped = true;
			for (const exchange of exchanges.values()) {
				exchange.withdrawn = true;
				exchange.controller.abort();
			}
			exchanges.clear();
			if (isStarted) await endSession();
			teardownOutcome = { complete: true };
			return teardownOutcome;
		})();
		return closePromise;
	};

	const http: McpHttpBinding = {
		cachedEra: () => eraByEndpoint.get(eraKey) ?? null,
		settleEra: (era, protocolVersion) => {
			settled = { era, protocolVersion };
			eraByEndpoint.set(eraKey, era);
		},
		forgetEra: () => {
			eraByEndpoint.delete(eraKey);
		},
		address: () => new URL(address.href),
		credentialOrigin: () => (authorizer !== undefined ? new URL(authorizer.resource()).origin : address.origin),
		authorization: async (signal) => {
			if (authorizer !== undefined) {
				if (authorizer.stale()) {
					await authorizer.renew(authorizer.token(), signal ?? new AbortController().signal).catch(() => false);
				}
				const token = bearer();
				return token === null ? null : `Bearer ${token}`;
			}
			const header = credentialHeaders.find(([name]) => name.toLowerCase() === "authorization");
			return header === undefined ? null : header[1];
		},
	};

	return {
		pid: undefined,
		http,
		start: async () => {
			isStarted = true;
			return true;
		},
		started: () => isStarted,
		endReported: () => null,
		send,
		withdraw,
		close,
		killOwnedOnExit: () => {
			stopped = true;
			for (const exchange of exchanges.values()) exchange.controller.abort();
			exchanges.clear();
		},
		teardown: () => teardownOutcome,
		stderrTail: () => "",
	};
}
