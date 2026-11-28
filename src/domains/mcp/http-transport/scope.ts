// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { isRecord } from "../../../core/type-guards.js";
import { encodeMcpHeaderValue, mcpNameSource, mcpParamHeaderValues } from "../http-headers.js";
import type { McpHttpAuthorizer } from "../http-transport.js";
import type { JsonRpcId, JsonRpcMessage } from "../protocol.js";
import { MCP_META_PROTOCOL_VERSION, MCP_META_SUBSCRIPTION_ID, type McpError } from "../protocol.js";
import type { McpSendOptions } from "../transport.js";

/** The error code an answer this transport makes up for a failed exchange carries. */
export const HTTP_EXCHANGE_FAILED = -32000;
export const DEFAULT_RETRY_DELAYS_MS = [200, 400, 800, 1600] as const;
export const MAX_REDIRECTS = 5;
/** Bytes of a non-JSON error body an answer quotes. */
export const ERROR_BODY_BYTES = 512;
/** Bytes of an error status body read while looking for a JSON-RPC error; the rest is never read. */
export const ERROR_BODY_READ_BYTES = 64 * 1024;
export const ACCEPT = "application/json, text/event-stream";
/** A connection failure before any byte reached the server; the message was not delivered and may be sent again. */
export const UNREACHED = new Set([
	"ECONNREFUSED",
	"ENOTFOUND",
	"EAI_AGAIN",
	"EHOSTUNREACH",
	"ENETUNREACH",
	"EADDRNOTAVAIL",
	"UND_ERR_CONNECT_TIMEOUT",
]);
export const TLS_FAILURE = /CERT|TLS|SSL|ALTNAME|SELF_SIGNED|UNABLE_TO_(?:GET|VERIFY)/u;
/** A legacy session id: visible ASCII only (2025-11-25 Session Management). */
export const SESSION_ID = /^[\x21-\x7e]+$/u;

export interface Exchange {
	/** The id the protocol client gave the request. */
	clientId: JsonRpcId;
	/** The id on the wire, which a re-issue changes. */
	wireId: JsonRpcId;
	method: string;
	body: Record<string, unknown>;
	modern: boolean;
	paramHeaders: McpSendOptions["paramHeaders"];
	controller: AbortController;
	/** The answer was delivered; ending the stream afterwards is not a break. */
	answered: boolean;
	/** The protocol client withdrew it, or the transport is closing. */
	withdrawn: boolean;
	reissued: boolean;
}

export interface McpHttpTransportScope {
	readonly serverId: string;
	readonly endpoint: URL;
	readonly origin: string;
	readonly doFetch: typeof fetch;
	readonly retryDelays: readonly number[];
	readonly credentialHeaders: ReadonlyArray<readonly [string, string]>;
	readonly authorizer: McpHttpAuthorizer | undefined;
	readonly maxMessageBytes: number;
	readonly exchanges: Map<JsonRpcId, Exchange>;
	readonly isStopped: () => boolean;
	readonly getSettled: () => { era: "modern" | "legacy"; protocolVersion: string } | null;
	readonly getSessionId: () => string | null;
	readonly setSessionId: (id: string | null) => void;
	readonly setAddress: (next: URL) => void;
	readonly nextReissueWireId: () => string;
	readonly bearer: () => string | null;
	readonly scrub: (text: string) => string;
	readonly fatal: (error: McpError) => void;
	readonly deliver: (frame: JsonRpcMessage) => void;
	readonly failExchange: (exchange: Exchange, message: string) => void;
	readonly accept: (exchange: Exchange | null, parsed: JsonRpcMessage | McpError) => boolean;
}

export function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** The code and message of a fetch rejection's underlying socket or TLS error. */
export function fetchFailure(error: unknown): { code: string; message: string } {
	const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
	const code = isRecord(cause) && typeof cause.code === "string" ? cause.code : "";
	return { code, message: errorText(cause) };
}

/** Read a body up to `cap` bytes; a longer one is cancelled after its first `cap` bytes. */
export async function readBounded(response: Response, cap: number): Promise<{ bytes: Buffer; whole: boolean }> {
	if (response.body === null) return { bytes: Buffer.alloc(0), whole: true };
	const reader = response.body.getReader();
	const chunks: Buffer[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		if (total + value.byteLength > cap) {
			chunks.push(Buffer.from(value.subarray(0, cap - total)));
			await reader.cancel().catch(() => {});
			return { bytes: Buffer.concat(chunks), whole: false };
		}
		total += value.byteLength;
		chunks.push(Buffer.from(value));
	}
	return { bytes: Buffer.concat(chunks), whole: true };
}

/**
 * Incremental `text/event-stream` parsing (WHATWG HTML 9.2.6) of the parts MCP
 * uses: `data` lines joined by newlines make one event, a blank line ends it,
 * and only events of the default `message` type carry JSON-RPC. Comments, `id`
 * and `retry` fields are ignored, since no stream is resumed.
 */
export function createSseParser(cap: number): { push(chunk: Uint8Array): Buffer[] | "oversized" } {
	let carry: Buffer[] = [];
	let carryBytes = 0;
	let data: Buffer[] = [];
	let dataBytes = 0;
	let eventType = "";
	let sawData = false;
	let skipLf = false;
	const dispatch = (out: Buffer[]): void => {
		if (sawData && (eventType === "" || eventType === "message")) out.push(Buffer.concat(data));
		data = [];
		dataBytes = 0;
		eventType = "";
		sawData = false;
	};
	const line = (bytes: Buffer, out: Buffer[]): boolean => {
		if (bytes.length === 0) {
			dispatch(out);
			return true;
		}
		if (bytes[0] === 0x3a) return true;
		const colon = bytes.indexOf(0x3a);
		const field = (colon === -1 ? bytes : bytes.subarray(0, colon)).toString("utf8");
		let value = colon === -1 ? Buffer.alloc(0) : bytes.subarray(colon + 1);
		if (value[0] === 0x20) value = value.subarray(1);
		if (field === "data") {
			dataBytes += value.length + (sawData ? 1 : 0);
			if (dataBytes > cap) return false;
			if (sawData) data.push(Buffer.from("\n"));
			data.push(Buffer.from(value));
			sawData = true;
		} else if (field === "event") eventType = value.toString("utf8");
		return true;
	};
	return {
		push(chunk) {
			const out: Buffer[] = [];
			const bytes = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
			let start = 0;
			if (skipLf && bytes.length > 0) {
				if (bytes[0] === 0x0a) start = 1;
				skipLf = false;
			}
			// Only the new bytes are scanned; an unfinished line is joined once, when it ends.
			for (let index = start; index < bytes.length; index++) {
				const byte = bytes[index];
				if (byte !== 0x0a && byte !== 0x0d) continue;
				const tail = bytes.subarray(start, index);
				if (carryBytes + tail.length > cap + 16) return "oversized";
				const whole = carry.length === 0 ? tail : Buffer.concat([...carry, tail]);
				carry = [];
				carryBytes = 0;
				if (!line(whole, out)) return "oversized";
				if (byte === 0x0d) {
					if (index + 1 === bytes.length) skipLf = true;
					else if (bytes[index + 1] === 0x0a) index++;
				}
				start = index + 1;
			}
			if (start < bytes.length) {
				if (carryBytes + (bytes.length - start) > cap + 16) return "oversized";
				carry.push(Buffer.from(bytes.subarray(start)));
				carryBytes += bytes.length - start;
			}
			return out;
		},
	};
}

/** Map a frame read on an exchange's stream back to the protocol client's ids. */
export function fromWire(exchange: Exchange | null, frame: JsonRpcMessage): JsonRpcMessage {
	if (exchange === null || exchange.wireId === exchange.clientId) return frame;
	if (frame.kind === "response" && frame.message.id === exchange.wireId) {
		return { kind: "response", message: { ...frame.message, id: exchange.clientId } };
	}
	if (frame.kind !== "notification" || !isRecord(frame.message.params)) return frame;
	const params = frame.message.params;
	if (frame.message.method === "notifications/cancelled" && params.requestId === exchange.wireId) {
		return { kind: "notification", message: { ...frame.message, params: { ...params, requestId: exchange.clientId } } };
	}
	if (isRecord(params._meta) && params._meta[MCP_META_SUBSCRIPTION_ID] === exchange.wireId) {
		const meta = { ...params._meta, [MCP_META_SUBSCRIPTION_ID]: exchange.clientId };
		return { kind: "notification", message: { ...frame.message, params: { ...params, _meta: meta } } };
	}
	return frame;
}

export function headersFor(
	scope: McpHttpTransportScope,
	body: Record<string, unknown>,
	modern: boolean,
	exchange: Exchange | null,
): Headers {
	const headers = new Headers();
	for (const [name, value] of scope.credentialHeaders) headers.set(name, value);
	headers.set("Content-Type", "application/json");
	headers.set("Accept", ACCEPT);
	const settled = scope.getSettled();
	const method = typeof body.method === "string" ? body.method : null;
	const params = isRecord(body.params) ? body.params : undefined;
	if (modern) {
		const meta = isRecord(params?._meta) ? params._meta : {};
		const version = meta[MCP_META_PROTOCOL_VERSION];
		headers.set("MCP-Protocol-Version", typeof version === "string" ? version : (settled?.protocolVersion ?? ""));
		if (method !== null) {
			headers.set("Mcp-Method", method);
			const name = mcpNameSource(method, params);
			if (name !== null) headers.set("Mcp-Name", encodeMcpHeaderValue(name));
		}
		if (method === "tools/call" && exchange?.paramHeaders !== undefined) {
			for (const [name, value] of mcpParamHeaderValues(params?.arguments, exchange.paramHeaders)) {
				headers.set(name, value);
			}
		}
		return headers;
	}
	if (settled?.era === "legacy") headers.set("MCP-Protocol-Version", settled.protocolVersion);
	const sessionId = scope.getSessionId();
	if (sessionId !== null) headers.set("Mcp-Session-Id", sessionId);
	return headers;
}
