// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { boundedExternalDiagnostic } from "../../../core/external-diagnostic.js";
import { errorText } from "../../../core/type-guards.js";
import { mcpScopeList, parseWwwAuthenticate } from "../oauth.js";
import { McpError, parseJsonRpcLine } from "../protocol.js";
import type { McpSendOptions } from "../transport.js";
import {
	createSseParser,
	ERROR_BODY_BYTES,
	ERROR_BODY_READ_BYTES,
	type Exchange,
	fetchFailure,
	headersFor,
	MAX_REDIRECTS,
	type McpHttpTransportScope,
	readBounded,
	SESSION_ID,
	TLS_FAILURE,
	UNREACHED,
} from "./scope.js";

/**
 * POST one body, following same-origin 307 and 308 redirects and retrying a
 * connection the server never accepted. Null means the exchange ended
 * without a response the caller should read: aborted, or already failed.
 */
async function postHttpMessage(
	scope: McpHttpTransportScope,
	body: Record<string, unknown>,
	modern: boolean,
	exchange: Exchange | null,
	signal: AbortSignal,
): Promise<Response | null | { broken: string }> {
	const payload = JSON.stringify(body);
	let target = scope.endpoint;
	let redirects = 0;
	let attempt = 0;
	let renewed = false;
	if (scope.authorizer?.stale() === true) {
		renewed = true;
		await scope.authorizer.renew(scope.authorizer.token(), signal).catch(() => false);
	}
	for (;;) {
		if (scope.isStopped() || signal.aborted) return null;
		let response: Response;
		const token = scope.bearer();
		const headers = headersFor(scope, body, modern, exchange);
		if (token !== null) headers.set("Authorization", `Bearer ${token}`);
		try {
			response = await scope.doFetch(target, {
				method: "POST",
				headers,
				body: payload,
				redirect: "manual",
				signal,
			});
		} catch (error) {
			if (scope.isStopped() || signal.aborted) return null;
			const failure = fetchFailure(error);
			if (TLS_FAILURE.test(failure.code)) {
				scope.fatal(
					new McpError(
						"closed",
						`cannot reach mcp server ${scope.serverId} at ${scope.origin}: TLS failed (${failure.message})`,
					),
				);
				return null;
			}
			if (UNREACHED.has(failure.code)) {
				const delay = scope.retryDelays[attempt];
				if (delay === undefined) {
					scope.fatal(
						new McpError(
							"closed",
							`cannot reach mcp server ${scope.serverId} at ${scope.origin} after ${attempt + 1} attempts: ${failure.message}`,
						),
					);
					return null;
				}
				attempt++;
				const waited = await new Promise<boolean>((resolve) => {
					if (signal.aborted) {
						resolve(false);
						return;
					}
					const onAbort = (): void => {
						clearTimeout(timer);
						resolve(false);
					};
					const timer = setTimeout(() => {
						signal.removeEventListener("abort", onAbort);
						resolve(true);
					}, delay);
					signal.addEventListener("abort", onAbort, { once: true });
				});
				if (!waited) return null;
				continue;
			}
			return { broken: failure.message };
		}
		if (response.status >= 300 && response.status < 400) {
			await response.body?.cancel().catch(() => {});
			const location = response.headers.get("location");
			let next: URL | null = null;
			try {
				next = location === null ? null : new URL(location, target);
			} catch {
				next = null;
			}
			if (next === null || next.origin !== scope.origin) {
				scope.fatal(
					new McpError(
						"closed",
						`mcp server ${scope.serverId} answered HTTP ${response.status} with a redirect ${next === null ? "PanCode cannot read" : `to another origin, ${next.origin}`}; PanCode does not follow it, so its credentials stay with ${scope.origin}`,
					),
				);
				return null;
			}
			if (scope.authorizer !== undefined && !scope.authorizer.covers(next)) {
				scope.fatal(
					new McpError(
						"closed",
						`mcp server ${scope.serverId} redirected to ${next.origin}${next.pathname}, outside the resource its sign-in is for; PanCode does not send the token there`,
					),
				);
				return null;
			}
			if (response.status !== 307 && response.status !== 308) {
				scope.fatal(
					new McpError(
						"closed",
						`mcp server ${scope.serverId} answered HTTP ${response.status}, a redirect that turns the POST into a GET; set its url to the endpoint itself`,
					),
				);
				return null;
			}
			if (++redirects > MAX_REDIRECTS) {
				scope.fatal(new McpError("closed", `mcp server ${scope.serverId} redirected more than ${MAX_REDIRECTS} times`));
				return null;
			}
			target = next;
			scope.setAddress(next);
			continue;
		}
		// basic/authorization, Token Refresh: one renewal per request, then the 401 stands.
		if (response.status === 401 && scope.authorizer !== undefined && token !== null && !renewed) {
			renewed = true;
			await response.body?.cancel().catch(() => {});
			let ready = false;
			try {
				ready = await scope.authorizer.renew(token, signal);
			} catch {
				ready = false;
			}
			if (ready) continue;
			if (scope.isStopped() || signal.aborted) return null;
			scope.fatal(
				new McpError(
					"auth",
					`mcp server ${scope.serverId} at ${scope.origin} no longer accepts PanCode's sign-in (HTTP 401) and it could not be renewed; sign in again with pancode mcp login ${scope.serverId}`,
					{ status: 401 },
				),
			);
			return null;
		}
		return response;
	}
}

/**
 * Handle a status PanCode cannot carry on from; true when it ended the
 * exchange. A server without header credentials is told to sign in; a
 * 403 for scopes the last sign-in already asked for fails only the call.
 */
async function refuseHttpStatus(
	scope: McpHttpTransportScope,
	response: Response,
	exchange: Exchange | null,
): Promise<boolean> {
	if (response.status === 401 || response.status === 403) {
		await response.body?.cancel().catch(() => {});
		const challenge = parseWwwAuthenticate(response.headers.get("www-authenticate"));
		const bearerChallenge = challenge?.scheme.toLowerCase() === "bearer" ? challenge : null;
		if (scope.credentialHeaders.length === 0) {
			const scopes = mcpScopeList(bearerChallenge?.params.scope);
			const stepUp = response.status === 403 && bearerChallenge?.params.error === "insufficient_scope";
			if (stepUp && scope.authorizer !== undefined) {
				const { permanent } = await scope.authorizer.insufficientScope(scopes);
				if (permanent && exchange !== null) {
					scope.failExchange(
						exchange,
						`mcp server ${scope.serverId} needs scope ${scopes.join(" ") || "(unnamed)"} for ${exchange.method}, which the last sign-in already asked for and was not granted; PanCode does not ask again`,
					);
					return true;
				}
			}
			const reason = stepUp
				? `needs more access${scopes.length > 0 ? ` (scope ${scopes.join(" ")})` : ""} than PanCode's sign-in grants (HTTP 403); sign in again with pancode mcp login ${scope.serverId}, which asks for it`
				: scope.authorizer !== undefined
					? `refused PanCode's sign-in (HTTP ${response.status}); sign in again with pancode mcp login ${scope.serverId}`
					: `needs sign-in (HTTP ${response.status}); sign in with pancode mcp login ${scope.serverId}`;
			scope.fatal(
				new McpError("auth", `mcp server ${scope.serverId} at ${scope.origin} ${reason}`, {
					status: response.status,
					...(challenge !== null ? { challenge } : {}),
				}),
			);
			return true;
		}
		const why = response.status === 401 ? "refused PanCode's credentials" : "refused access with its credentials";
		scope.fatal(
			new McpError(
				"auth",
				`mcp server ${scope.serverId} at ${scope.origin} ${why} (HTTP ${response.status}); the operator stores its credentials with pancode mcp login ${scope.serverId}`,
				{ status: response.status, ...(challenge !== null ? { challenge } : {}) },
			),
		);
		return true;
	}
	if (response.status === 404 && scope.getSessionId() !== null) {
		scope.setSessionId(null);
		await response.body?.cancel().catch(() => {});
		scope.fatal(
			new McpError(
				"closed",
				`mcp server ${scope.serverId} ended its session (HTTP 404); the next call starts a new session`,
			),
		);
		return true;
	}
	return false;
}

/** Read a 2xx body; true once the exchange's answer arrived. */
async function readHttpAnswer(
	scope: McpHttpTransportScope,
	exchange: Exchange | null,
	response: Response,
): Promise<boolean> {
	const type = (response.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
	if (type === "text/event-stream" && response.body !== null) {
		const parser = createSseParser(scope.maxMessageBytes);
		const reader = response.body.getReader();
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) return false;
				const events = parser.push(value);
				if (events === "oversized") {
					await reader.cancel().catch(() => {});
					scope.fatal(
						new McpError(
							"protocol",
							`protocol error from mcp server ${scope.serverId}: an event exceeds the ${scope.maxMessageBytes}-byte message cap`,
						),
					);
					return true;
				}
				for (const data of events) {
					if (data.length === 0) continue;
					if (scope.accept(exchange, parseJsonRpcLine(data))) {
						await reader.cancel().catch(() => {});
						return true;
					}
				}
			}
		} finally {
			reader.releaseLock();
		}
	}
	const body = await readBounded(response, scope.maxMessageBytes);
	if (!body.whole) {
		scope.fatal(
			new McpError(
				"protocol",
				`protocol error from mcp server ${scope.serverId}: a response exceeds the ${scope.maxMessageBytes}-byte message cap`,
			),
		);
		return true;
	}
	if (body.bytes.toString("utf8").trim().length === 0) return false;
	return scope.accept(exchange, parseJsonRpcLine(body.bytes));
}

/** The answer an error status carries: its JSON-RPC error when the body is one, else the status itself. */
async function answerFromHttpStatus(
	scope: McpHttpTransportScope,
	exchange: Exchange,
	response: Response,
): Promise<void> {
	const body = await readBounded(response, Math.min(scope.maxMessageBytes, ERROR_BODY_READ_BYTES)).catch(() => null);
	const parsed = body?.whole === true ? parseJsonRpcLine(body.bytes) : null;
	if (parsed !== null && !(parsed instanceof McpError) && parsed.kind === "response" && parsed.message.error) {
		if (exchange.answered || exchange.withdrawn) return;
		exchange.answered = true;
		scope.exchanges.delete(exchange.clientId);
		scope.deliver({ kind: "response", message: { ...parsed.message, id: exchange.clientId } });
		return;
	}
	const text =
		body === null ? "" : boundedExternalDiagnostic(scope.scrub(body.bytes.toString("utf8")), ERROR_BODY_BYTES);
	const detail = text.replace(/\s+/gu, " ").trim();
	scope.failExchange(
		exchange,
		`HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ""}${detail ? `: ${detail}` : ""}`,
	);
}

function reissueHttpExchange(scope: McpHttpTransportScope, exchange: Exchange, why: string): void {
	if (exchange.answered || exchange.withdrawn || scope.isStopped()) return;
	if (!exchange.modern || exchange.reissued) {
		scope.failExchange(exchange, `the HTTP exchange with mcp server ${scope.serverId} broke before it answered: ${why}`);
		return;
	}
	// basic/transports/streamable-http: a request whose stream broke is sent
	// again under a new id, since no stream is resumed in the modern era.
	exchange.reissued = true;
	exchange.wireId = scope.nextReissueWireId();
	exchange.body = { ...exchange.body, id: exchange.wireId };
	exchange.controller = new AbortController();
	void runHttpExchange(scope, exchange);
}

export async function runHttpExchange(scope: McpHttpTransportScope, exchange: Exchange): Promise<void> {
	const { signal } = exchange.controller;
	let response: Response | null | { broken: string };
	try {
		response = await postHttpMessage(scope, exchange.body, exchange.modern, exchange, signal);
	} catch (error) {
		response = { broken: errorText(error) };
	}
	if (response === null) return;
	if (!(response instanceof Response)) {
		reissueHttpExchange(scope, exchange, response.broken);
		return;
	}
	if (exchange.method === "initialize" && response.ok) {
		const id = response.headers.get("mcp-session-id");
		if (id !== null) {
			if (!SESSION_ID.test(id)) {
				scope.fatal(new McpError("protocol", `mcp server ${scope.serverId} set a session id that is not visible ASCII`));
				return;
			}
			scope.setSessionId(id);
		}
	}
	if (await refuseHttpStatus(scope, response, exchange)) return;
	if (!response.ok) {
		await answerFromHttpStatus(scope, exchange, response);
		return;
	}
	if (response.status === 202 || response.status === 204) {
		scope.failExchange(
			exchange,
			`mcp server ${scope.serverId} accepted ${exchange.method} (HTTP ${response.status}) without answering it`,
		);
		return;
	}
	let answered: boolean;
	try {
		answered = await readHttpAnswer(scope, exchange, response);
	} catch (error) {
		if (scope.isStopped() || exchange.withdrawn || exchange.answered) return;
		reissueHttpExchange(scope, exchange, errorText(error));
		return;
	}
	if (!answered) reissueHttpExchange(scope, exchange, "the response ended without an answer");
}

/** POST a notification or an answer to a server request; the 202 carries nothing back. */
export async function postOneWayHttpMessage(
	scope: McpHttpTransportScope,
	body: Record<string, unknown>,
	modern: boolean,
	sendOptions: McpSendOptions,
): Promise<void> {
	const controller = new AbortController();
	let response: Response | null | { broken: string };
	try {
		response = await postHttpMessage(scope, body, modern, null, controller.signal);
	} catch (error) {
		response = { broken: errorText(error) };
	}
	if (response === null) return;
	if (!(response instanceof Response)) {
		sendOptions.onError?.(new Error(scope.scrub(response.broken)));
		return;
	}
	if (await refuseHttpStatus(scope, response, null)) return;
	sendOptions.onSent?.();
	if (response.ok && response.status !== 202 && response.status !== 204) {
		await readHttpAnswer(scope, null, response).catch(() => {});
		return;
	}
	await response.body?.cancel().catch(() => {});
}
