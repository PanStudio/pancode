// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * `pancode mcp add|remove|login|logout`: declare a server without editing
 * YAML, keep a remote server's header credentials in PanCode's credential
 * store, each bound to the origin it was entered for, and sign in to a
 * remote server that declares no headers with OAuth.
 */

import { createInterface } from "node:readline";
import { escapeTerminalControls } from "../core/terminal-controls.js";
import {
	addMcpServerDeclaration,
	type McpAddedServer,
	type McpEditScope,
	removeMcpServerDeclaration,
} from "../domains/mcp/config-edit.js";
import {
	McpOAuthError,
	type McpTrustOptions,
	mcpCredentialRoutes,
	mcpHeaderBindings,
	mcpHeaderCredentialRef,
	mcpHeaderValueRefusal,
	mcpOriginOf,
	openMcpHeaderCredentialStore,
	removeMcpOAuthGrants,
	resolveMcpServers,
	revokeMcpUserTrust,
	storeMcpOAuthClientSecret,
	untrustMcpServer,
} from "../domains/mcp/index.js";
import { type McpOAuthLoginResult, mcpOAuthLogin } from "../domains/mcp/oauth-login.js";
import type { McpCommandOutput } from "./mcp.js";
import { leaves as mcpLeaves } from "./specs/mcp.js";

type Fail = (code: number, message: string) => McpCommandOutput;

/** Look up one leaf's synopsis without `--json`, which `runMcpCommand` strips before calling these helpers. */
function mcpUsage(path: string): string {
	const usage = mcpLeaves.find((leaf) => leaf.path.join(" ") === path)?.usage;
	if (usage === undefined) throw new Error(`missing spec usage for ${path}`);
	return `usage: pancode ${usage.replace(/ \[--json\]$/u, "")}`;
}

const ADD_USAGE = mcpUsage("mcp add");
const REMOVE_USAGE = mcpUsage("mcp remove");

function parseScope(value: string | undefined): McpEditScope | null {
	return value === "user" || value === "project" ? value : null;
}

/** `add` and `remove`: edit the user or project mcp.yaml, validated before it is written. */
export function mcpEditOutput(argv: ReadonlyArray<string>, options: McpTrustOptions, fail: Fail): McpCommandOutput {
	const [command, id, ...rest] = argv;
	const usage = command === "add" ? ADD_USAGE : REMOVE_USAGE;
	if (id === undefined || id.startsWith("-")) return fail(2, usage);
	let scope: McpEditScope | undefined;
	let url: string | undefined;
	const headers: Record<string, string> = {};
	let launch: string[] | undefined;
	for (let index = 0; index < rest.length; index += 1) {
		const flag = rest[index] as string;
		if (flag === "--" && command === "add" && url === undefined) {
			launch = rest.slice(index + 1);
			break;
		}
		const value = rest[index + 1];
		index += 1;
		if (flag === "--scope" && scope === undefined) {
			const parsed = parseScope(value);
			if (parsed === null) return fail(2, `--scope takes user or project; ${usage}`);
			scope = parsed;
		} else if (flag === "--url" && command === "add" && url === undefined && value !== undefined) {
			url = value;
		} else if (flag === "--header" && command === "add" && value !== undefined) {
			const split = value.indexOf("=");
			if (split <= 0 || split === value.length - 1) return fail(2, `--header takes <Name>=<key>; ${usage}`);
			const name = value.slice(0, split);
			if (Object.keys(headers).some((existing) => existing.toLowerCase() === name.toLowerCase()))
				return fail(2, `--header ${name} is given twice`);
			headers[name] = value.slice(split + 1);
		} else return fail(2, usage);
	}
	const editOptions = {
		cwd: options.cwd,
		...(options.configDir ? { configDir: options.configDir } : {}),
		scope: scope ?? "user",
	};
	if (command === "remove") {
		const declared = resolveMcpServers(options).servers.find((entry) => entry.id === id);
		const targetScope: McpEditScope = scope ?? (declared?.scope === "project" ? "project" : "user");
		const removed = removeMcpServerDeclaration({ ...editOptions, scope: targetScope }, id);
		if (!removed.ok) return fail(1, removed.message);
		const untrusted =
			targetScope === "project" ? untrustMcpServer({ ...options, id }) : revokeMcpUserTrust({ ...options, id });
		if (!untrusted.ok) {
			return fail(
				1,
				`mcp: removed ${id} from ${removed.path}, but could not remove its trust record: ${untrusted.message}`,
			);
		}
		const kept =
			declared?.url !== undefined && Object.keys(declared.headers).length > 0
				? ` (the credentials it named stay stored for ${mcpOriginOf(declared.url)}; a server declared again with the same keys and origin uses them)`
				: "";
		return { code: 0, text: `mcp: removed ${id} from ${removed.path}${kept}`, data: { ok: true, path: removed.path } };
	}
	if ((url === undefined) === (launch === undefined)) return fail(2, ADD_USAGE);
	if (launch !== undefined && launch.length === 0) return fail(2, ADD_USAGE);
	if (url === undefined && Object.keys(headers).length > 0)
		return fail(2, "--header applies only to a server added with --url");
	const server: McpAddedServer =
		url !== undefined ? { id, url, headers } : { id, command: launch?.[0] as string, args: (launch ?? []).slice(1) };
	const added = addMcpServerDeclaration(editOptions, server);
	if (!added.ok) return fail(1, added.message);
	const next: string[] = [];
	if ("url" in server && Object.keys(server.headers).length > 0) next.push(`pancode mcp login ${id}`);
	if (editOptions.scope === "project") next.push(`pancode mcp trust ${id}`);
	const lines = [
		`mcp: added ${id} to ${added.path}`,
		...("url" in server ? mcpCredentialRoutes(server.url, server.headers).map((route) => `  ${route}`) : []),
		...(next.length > 0 ? [`next: ${next.join(", then ")}`] : []),
	];
	return { code: 0, text: lines.join("\n"), data: { ok: true, path: added.path, id } };
}

/** `logout <id>`: remove each header credential the server sends, for its own origin only, and its OAuth sign-in. */
export function mcpLogoutOutput(
	id: string | undefined,
	rest: ReadonlyArray<string>,
	options: McpTrustOptions,
	fail: Fail,
): McpCommandOutput {
	if (id === undefined || id.startsWith("-") || rest.length > 0) return fail(2, "usage: pancode mcp logout <id>");
	const server = resolveMcpServers(options).servers.find((entry) => entry.id === id);
	if (server === undefined) return fail(1, `no declared MCP server with id '${id}'`);
	if (server.url === undefined) return fail(1, `server '${id}' is a local server; it holds no stored credentials`);
	const store = openMcpHeaderCredentialStore();
	const removed: string[] = [];
	let signedOut: boolean;
	try {
		for (const binding of mcpHeaderBindings(server, store)) {
			if (!binding.stored) continue;
			store.remove(mcpHeaderCredentialRef(binding.key, binding.origin));
			removed.push(binding.key);
		}
		signedOut = removeMcpOAuthGrants(id, undefined, true) > 0;
	} catch (error) {
		return fail(1, `could not remove credentials: ${error instanceof Error ? error.message : String(error)}`);
	}
	const origin = mcpOriginOf(server.url);
	const lines = [
		...(removed.length > 0 ? [`mcp: removed ${removed.join(", ")} for ${origin}`] : []),
		...(signedOut ? [`mcp: signed ${id} out; the next pancode mcp login ${id} signs in again`] : []),
	];
	return {
		code: 0,
		text: lines.length > 0 ? lines.join("\n") : `mcp: no credential of ${id} is stored for ${origin}`,
		data: { ok: true, removed, origin, signedOut },
	};
}

/** Every line of a piped stdin; a terminal never reaches this. */
async function stdinLines(): Promise<string[]> {
	const lines: string[] = [];
	const rl = createInterface({ input: process.stdin, terminal: false });
	for await (const line of rl) lines.push(line);
	return lines;
}

/**
 * `login <id>`: read each header's full value, at a terminal with typing
 * hidden, otherwise one line per header from stdin in header-name order, and
 * store it for the server's origin. Nothing is stored unless every value is.
 */
export async function mcpLoginOutput(argv: ReadonlyArray<string>): Promise<McpCommandOutput> {
	const fail: Fail = (code, message) => ({ code, text: message, data: { ok: false, message } });
	const [, id, ...rest] = argv;
	const clientSecret = rest.length === 1 && rest[0] === "--client-secret";
	if (id === undefined || id.startsWith("-") || (rest.length > 0 && !clientSecret))
		return fail(2, "usage: pancode mcp login <id> [--client-secret]");
	const server = resolveMcpServers({ cwd: process.cwd() }).servers.find((entry) => entry.id === id);
	if (server === undefined) return fail(1, `no declared MCP server with id '${id}'`);
	if (server.url === undefined) return fail(1, `server '${id}' is a local server; it takes no credentials`);
	const store = openMcpHeaderCredentialStore();
	const bindings = mcpHeaderBindings(server, store);
	if (bindings.length === 0) return mcpOAuthLoginOutput(server, clientSecret, fail);
	if (clientSecret) return fail(2, `server '${id}' sends header credentials; --client-secret applies to OAuth sign-in`);
	const values: string[] = [];
	if (process.stdin.isTTY === true) {
		const { readApiKey } = await import("./auth.js");
		for (const binding of bindings) {
			const value = await readApiKey(
				`Full ${binding.header} header value for ${id} (credential ${binding.key}, sent only to ${binding.origin})`,
			);
			if (value === null) return fail(1, "login canceled; nothing was stored");
			values.push(value);
		}
	} else {
		const lines = await stdinLines();
		if (lines.length < bindings.length)
			return fail(
				1,
				`stdin held ${lines.length} line(s); ${id} needs one per header, in this order: ${bindings.map((binding) => binding.header).join(", ")}`,
			);
		values.push(...lines.slice(0, bindings.length).map((line) => line.trim()));
	}
	for (const [index, binding] of bindings.entries()) {
		const refusal = mcpHeaderValueRefusal(values[index] as string);
		if (refusal !== null) return fail(1, `the value for ${binding.header} ${refusal}; nothing was stored`);
	}
	try {
		for (const [index, binding] of bindings.entries()) {
			store.set(mcpHeaderCredentialRef(binding.key, binding.origin), values[index] as string);
		}
	} catch (error) {
		return fail(1, escapeTerminalControls(error instanceof Error ? error.message : String(error)));
	}
	return {
		code: 0,
		text: [
			`mcp: stored ${bindings.map((binding) => binding.key).join(", ")} for ${bindings[0]?.origin}`,
			...bindings.map((binding) => `  sends credential ${binding.key} as ${binding.header} to ${binding.origin}`),
		].join("\n"),
		data: { ok: true, stored: bindings.map(({ header, key, origin }) => ({ header, key, origin })) },
	};
}

/** One non-empty line typed at the terminal, given up when `signal` aborts. */
function promptLine(question: string, signal: AbortSignal): Promise<string> {
	return new Promise<string>((resolve, reject) => {
		const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: true });
		let done = false;
		const stop = (): void => {
			if (done) return;
			done = true;
			process.stderr.write("\n");
			rl.close();
			reject(new Error("prompt closed"));
		};
		if (signal.aborted) {
			stop();
			return;
		}
		signal.addEventListener("abort", stop, { once: true });
		rl.setPrompt(question);
		rl.prompt();
		rl.on("line", (line) => {
			if (done) return;
			if (line.trim().length === 0) {
				rl.prompt();
				return;
			}
			done = true;
			signal.removeEventListener("abort", stop);
			rl.close();
			resolve(line);
		});
		rl.on("close", () => {
			signal.removeEventListener("abort", stop);
		});
	});
}

function signedInText(id: string, result: Extract<McpOAuthLoginResult, { kind: "signed-in" }>): string {
	const scopes = result.granted ?? result.requested;
	return [
		`mcp: signed in to ${id} at ${result.issuer}`,
		`  its token is sent only as Authorization: Bearer within ${result.resource}`,
		`  scope: ${scopes.length > 0 ? scopes.join(" ") : "(none named)"}`,
		`  client: ${result.client}; ${result.refreshable ? "renewed automatically when it expires" : "no refresh token, so sign in again when it expires"}`,
	].join("\n");
}

/**
 * OAuth sign-in for a server without headers. `--client-secret` first stores
 * the secret of the client the declaration registered with its issuer.
 */
async function mcpOAuthLoginOutput(
	server: {
		id: string;
		url: string;
		oauth?: { issuer?: string; clientId?: string; scopes?: string[]; redirectPort?: number };
	},
	clientSecret: boolean,
	fail: Fail,
): Promise<McpCommandOutput> {
	const terminal = process.stdin.isTTY === true;
	if (clientSecret) {
		const { issuer, clientId } = server.oauth ?? {};
		if (issuer === undefined || clientId === undefined)
			return fail(1, `server '${server.id}' declares no oauth.issuer and oauth.clientId, so it has no client secret`);
		let secret: string | null;
		if (terminal) {
			const { readApiKey } = await import("./auth.js");
			secret = await readApiKey(`Client secret of ${clientId} at ${issuer} (sent only to that authorization server)`);
		} else secret = (await stdinLines())[0]?.trim() ?? null;
		if (secret === null || secret.length === 0) return fail(1, "no client secret was given; nothing was stored");
		try {
			storeMcpOAuthClientSecret(issuer, clientId, secret);
		} catch (error) {
			return fail(1, escapeTerminalControls(error instanceof Error ? error.message : String(error)));
		}
	}
	const paste = new AbortController();
	try {
		const result = await mcpOAuthLogin(server, {
			notice: (line) => process.stderr.write(`${escapeTerminalControls(line)}\n`),
			...(terminal
				? {
						pasted: (signal) =>
							promptLine(
								"Or paste the URL the browser landed on, then press Enter: ",
								AbortSignal.any([signal, paste.signal]),
							),
					}
				: {}),
		});
		if (result.kind === "not-needed")
			return { code: 0, text: `mcp: ${result.detail}`, data: { ok: true, signedIn: false } };
		return {
			code: 0,
			text: signedInText(server.id, result),
			data: {
				ok: true,
				signedIn: true,
				issuer: result.issuer,
				resource: result.resource,
				scopes: result.granted ?? result.requested,
			},
		};
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return fail(1, escapeTerminalControls(error instanceof McpOAuthError ? `sign-in failed: ${message}` : message));
	} finally {
		paste.abort();
	}
}
