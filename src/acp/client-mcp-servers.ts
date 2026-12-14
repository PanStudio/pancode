// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** Parsing and validation of client-declared MCP servers on `session/new`, `session/load`, `session/resume`, and `session/fork`. */

import { isAbsolute } from "node:path";
import { isRecord } from "../core/type-guards.js";
import { mcpDeclaredHeaderRefusal, mcpHeaderValueRefusal, mcpRemoteEndpoint } from "../domains/mcp/index.js";
import type { McpClientServerSpec } from "../tools/gateway/mcp-capability-types.js";
import { AcpRequestError } from "./errors.js";

/** An ACP client's Streamable HTTP server: https (http on localhost), with at most 16 header values. */
function parseClientHttpServer(raw: Record<string, unknown>): McpClientServerSpec {
	const endpoint = typeof raw.url === "string" && Buffer.byteLength(raw.url) <= 2048 ? mcpRemoteEndpoint(raw.url) : null;
	if (
		typeof raw.name !== "string" ||
		raw.name.trim().length === 0 ||
		Buffer.byteLength(raw.name) > 128 ||
		!(endpoint instanceof URL) ||
		!Array.isArray(raw.headers) ||
		raw.headers.length > 16
	) {
		throw new AcpRequestError(
			-32602,
			`invalid http MCP server declaration${typeof endpoint === "string" ? `: its url ${endpoint}` : ""}`,
			{ code: "invalid_params" },
		);
	}
	const headers: Record<string, string> = {};
	for (const entry of raw.headers) {
		if (
			!isRecord(entry) ||
			typeof entry.name !== "string" ||
			mcpDeclaredHeaderRefusal(entry.name) !== null ||
			Object.keys(headers).some((name) => name.toLowerCase() === (entry.name as string).toLowerCase()) ||
			typeof entry.value !== "string" ||
			mcpHeaderValueRefusal(entry.value) !== null
		) {
			throw new AcpRequestError(-32602, "invalid http MCP server header", { code: "invalid_params" });
		}
		headers[entry.name] = entry.value;
	}
	return { name: raw.name, url: endpoint.href, headers };
}

/** ACP stdio and http declarations are client authority for one session, never saved settings. */
export function parseClientMcpServers(value: unknown, required: boolean): McpClientServerSpec[] {
	if (value === undefined && !required) return [];
	if (value === undefined)
		throw new AcpRequestError(-32602, "mcpServers is required; send [] for none", { code: "invalid_params" });
	if (!Array.isArray(value) || value.length > 32) {
		throw new AcpRequestError(-32602, "mcpServers must be an array of at most 32 stdio or http servers", {
			code: "invalid_params",
		});
	}
	return value.map((raw: unknown) => {
		if (isRecord(raw) && raw.type === "http") return parseClientHttpServer(raw);
		if (isRecord(raw) && raw.type === "sse") {
			throw new AcpRequestError(-32602, "the 2024 HTTP+SSE MCP transport is not supported; use type http", {
				code: "invalid_params",
			});
		}
		if (
			!isRecord(raw) ||
			(raw.type !== undefined && raw.type !== "stdio") ||
			typeof raw.name !== "string" ||
			raw.name.trim().length === 0 ||
			Buffer.byteLength(raw.name) > 128 ||
			typeof raw.command !== "string" ||
			!isAbsolute(raw.command) ||
			Buffer.byteLength(raw.command) > 512 ||
			!Array.isArray(raw.args) ||
			raw.args.length > 64 ||
			!raw.args.every((arg: unknown) => typeof arg === "string" && Buffer.byteLength(arg) <= 4096) ||
			!Array.isArray(raw.env) ||
			raw.env.length > 64
		) {
			throw new AcpRequestError(-32602, "invalid stdio MCP server declaration", { code: "invalid_params" });
		}
		const env: Record<string, string> = {};
		for (const entry of raw.env) {
			if (
				!isRecord(entry) ||
				typeof entry.name !== "string" ||
				!/^[A-Za-z_][A-Za-z0-9_]*$/.test(entry.name) ||
				typeof entry.value !== "string" ||
				Buffer.byteLength(entry.value) > 4096
			) {
				throw new AcpRequestError(-32602, "invalid stdio MCP server environment", { code: "invalid_params" });
			}
			env[entry.name] = entry.value;
		}
		return { name: raw.name, command: raw.command, args: raw.args as string[], env };
	});
}

export function assertNoAdditionalDirectories(value: unknown): void {
	if (value === undefined || (Array.isArray(value) && value.length === 0)) return;
	throw new AcpRequestError(-32602, "additionalDirectories are not supported by this host", { code: "invalid_params" });
}
