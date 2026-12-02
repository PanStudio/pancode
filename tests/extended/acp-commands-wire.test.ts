// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, ok, rejects, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import { type AcpCommandHost, acpCommandControl } from "../../src/acp/commands.js";
import { AcpRequestError } from "../../src/acp/errors.js";
import { servePancodeAcpAgent } from "../../src/acp/server.js";
import type { AcpServerChat } from "../../src/acp/server-options.js";
import { fakeTransport } from "../harness/acp-fake-transport.js";

/** A prompt that never settles, so the test can observe the active-prompt window. */
function hangingChat(): AcpServerChat & { release: () => void } {
	let release: () => void = () => {};
	let streaming = false;
	return {
		submit: () =>
			new Promise<void>((resolve) => {
				streaming = true;
				release = () => {
					streaming = false;
					resolve();
				};
			}),
		cancel: () => release(),
		onEvent: () => () => {},
		isStreaming: () => streaming,
		getSessionId: () => null,
		release: () => release(),
	};
}

const CATALOG = { version: 1 as const, commands: [] };
const PROMPTS = [{ name: "review", description: "Review the diff" }];
const EXTENSION_COMMANDS = [{ name: "ext:fixture:inspect", description: "Inspect the fixture" }];

function control(calls: string[]) {
	return {
		catalog: () => {
			calls.push("catalog");
			return CATALOG;
		},
		invoke: (request: { command: unknown }) => {
			calls.push(`invoke:${String(request.command)}`);
			return { level: "info" as const, lines: ["ran"] };
		},
		injectsUserTurn: (command: unknown) => command === "share",
		prompts: () => PROMPTS,
		extensionCommands: () => EXTENSION_COMMANDS,
		capability: {
			version: 1 as const,
			list: "_pancode/commands/list",
			invoke: "_pancode/commands/invoke",
			count: 13,
		},
	};
}

describe("contracts/acp exposes the operator command catalog only when one is wired", () => {
	it("announces nothing and refuses both methods when the host wired no commands", async () => {
		const peer = fakeTransport();
		const chat = hangingChat();
		const served = servePancodeAcpAgent({ transport: peer.transport, chat, cwd: process.cwd() });
		const init = (await peer.call("initialize", { protocolVersion: 1, clientCapabilities: {} })) as {
			agentCapabilities: { _meta: Record<string, unknown> };
		};
		strictEqual(init.agentCapabilities._meta["pancode/commands"], undefined);
		await rejects(
			() => peer.call("_pancode/commands/list", {}),
			(error: unknown) => error instanceof AcpRequestError && error.detail?.code === "method_not_found",
		);
		peer.transport.close();
		strictEqual(await served, 0);
	});

	it("announces the capability, memoizes the catalog across polls, and invokes through the control", async () => {
		const peer = fakeTransport();
		const calls: string[] = [];
		const chat = hangingChat();
		const served = servePancodeAcpAgent({
			transport: peer.transport,
			chat,
			commands: control(calls),
			cwd: process.cwd(),
		});
		const init = (await peer.call("initialize", { protocolVersion: 1, clientCapabilities: {} })) as {
			protocolVersion: number;
			agentCapabilities: { _meta: Record<string, { count?: number; list?: string; invoke?: string }> };
		};
		// Everything rides `_meta`; the version stays where every existing client expects it.
		strictEqual(init.protocolVersion, 1);
		// The announcement names the two methods; how many commands the host wired is the catalog's to say.
		strictEqual(init.agentCapabilities._meta["pancode/commands"]?.list, "_pancode/commands/list");
		strictEqual(init.agentCapabilities._meta["pancode/commands"]?.count, undefined);
		const session = (await peer.call("session/new", { cwd: process.cwd(), mcpServers: [] })) as { sessionId: string };
		// The host's catalog plus the prompts and extension commands, which are read per call.
		const listed = { ...CATALOG, prompts: PROMPTS, extensionCommands: EXTENSION_COMMANDS };
		deepStrictEqual(await peer.call("_pancode/commands/list", {}), listed);
		deepStrictEqual(await peer.call("_pancode/commands/list", {}), listed);
		strictEqual(calls.filter((entry) => entry === "catalog").length, 1);
		const result = (await peer.call("_pancode/commands/invoke", {
			sessionId: session.sessionId,
			command: "doctor",
		})) as { lines: string[] };
		strictEqual(result.lines[0], "ran");
		peer.transport.close();
		strictEqual(await served, 0);
	});

	it("refuses a turn-injecting command while a prompt is active and admits the others", async () => {
		const peer = fakeTransport();
		const calls: string[] = [];
		const chat = hangingChat();
		const served = servePancodeAcpAgent({
			transport: peer.transport,
			chat,
			commands: control(calls),
			cwd: process.cwd(),
		});
		await peer.call("initialize", { protocolVersion: 1, clientCapabilities: {} });
		const session = (await peer.call("session/new", { cwd: process.cwd(), mcpServers: [] })) as { sessionId: string };
		const prompt = peer.call("session/prompt", {
			sessionId: session.sessionId,
			prompt: [{ type: "text", text: "go" }],
		});
		await new Promise((resolve) => setImmediate(resolve));
		await rejects(
			() => peer.call("_pancode/commands/invoke", { sessionId: session.sessionId, command: "share" }),
			(error: unknown) => error instanceof AcpRequestError && error.detail?.code === "prompt_active",
		);
		ok(!calls.includes("invoke:share"));
		// A command that submits nothing is unaffected by the running turn.
		await peer.call("_pancode/commands/invoke", { sessionId: session.sessionId, command: "mcp" });
		ok(calls.includes("invoke:mcp"));
		chat.release();
		await prompt;
		peer.transport.close();
		strictEqual(await served, 0);
	});
});

it("the real command control carries completed doctor findings through JSON-RPC", async () => {
	const peer = fakeTransport();
	const commandControl = acpCommandControl({
		dispatch: {},
		bus: {},
		providers: {},
		runDoctor: async () => {
			await Promise.resolve();
			return { level: "warn", text: "A target is unavailable" };
		},
	} as unknown as AcpCommandHost);
	const served = servePancodeAcpAgent({
		transport: peer.transport,
		chat: hangingChat(),
		cwd: process.cwd(),
		commands: commandControl,
	});
	try {
		await peer.call("initialize", { protocolVersion: 1, clientCapabilities: {} });
		const session = (await peer.call("session/new", { cwd: process.cwd(), mcpServers: [] })) as { sessionId: string };
		const result = (await peer.call("_pancode/commands/invoke", {
			sessionId: session.sessionId,
			command: "doctor",
			argv: [],
		})) as {
			level: string;
			lines: string[];
		};
		strictEqual(result.level, "warn");
		strictEqual(result.lines.join("\n"), "A target is unavailable");
	} finally {
		peer.transport.close();
		strictEqual(await served, 0);
	}
});

it("refuses /context compact with an attached resource over session/prompt and never calls chat.submit (E8)", async () => {
	const peer = fakeTransport();
	let submitCalls = 0;
	let compactCalls = 0;
	const chat: AcpServerChat = {
		submit: async () => {
			submitCalls += 1;
		},
		cancel: () => {},
		onEvent: () => () => {},
		isStreaming: () => false,
		getSessionId: () => null,
	};
	const commandControl = acpCommandControl({
		dispatch: {},
		bus: {},
		providers: {},
		runCompact: async () => {
			compactCalls += 1;
			return { level: "info", text: "compacted" };
		},
	} as unknown as AcpCommandHost);
	const served = servePancodeAcpAgent({
		transport: peer.transport,
		chat,
		cwd: process.cwd(),
		commands: commandControl,
	});
	try {
		await peer.call("initialize", { protocolVersion: 1, clientCapabilities: {} });
		const session = (await peer.call("session/new", { cwd: process.cwd(), mcpServers: [] })) as { sessionId: string };
		await rejects(
			() =>
				peer.call("session/prompt", {
					sessionId: session.sessionId,
					prompt: [
						{ type: "text", text: "/context compact" },
						{
							type: "resource",
							resource: { uri: "file:///workspace/notes.txt", mimeType: "text/plain", text: "attached context" },
						},
					],
				}),
			(error: unknown) =>
				error instanceof AcpRequestError && error.rpcCode === -32602 && error.detail.code === "invalid_params",
		);
		strictEqual(submitCalls, 0);
		strictEqual(compactCalls, 0);
	} finally {
		peer.transport.close();
		strictEqual(await served, 0);
	}
});
