// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { rejects, strictEqual } from "node:assert/strict";
import { test } from "node:test";
import type { AcpRequestError } from "../../src/acp/errors.js";
import { servePancodeAcpAgent } from "../../src/acp/server.js";
import type { AcpJsonRpcPeerTransport } from "../../src/acp/transport.js";

test("an agent that cannot enforce a client tool ceiling refuses the session and the prompt that carry one", async () => {
	const handlers = new Map<string, (params: unknown) => unknown>();
	let close: () => void = () => {};
	const transport: AcpJsonRpcPeerTransport = {
		closed: false,
		request: async () => ({}) as never,
		notify: () => {},
		onNotification: () => () => {},
		onRequest: (method, handler) => {
			handlers.set(method, handler);
			return () => handlers.delete(method);
		},
		onClose: (handler) => {
			close = handler;
			return () => {};
		},
		close: () => close(),
	};
	let submitted = 0;
	const served = servePancodeAcpAgent({
		transport,
		chat: {
			submit: async () => {
				submitted += 1;
			},
			cancel: () => {},
			onEvent: () => () => {},
			isStreaming: () => false,
			getSessionId: () => null,
		},
		cwd: process.cwd(),
		permissionTimeoutMs: 120_000,
	});
	const call = async (method: string, params: unknown) => await handlers.get(method)?.(params);
	const ceiling = { _meta: { "pancode/ceiling": { readOnly: true } } };
	const unsupported = (error: unknown) => (error as AcpRequestError).detail?.code === "ceiling_unsupported";
	try {
		await call("initialize", { protocolVersion: 1, clientCapabilities: {} });
		await rejects(call("session/new", { cwd: process.cwd(), mcpServers: [], ...ceiling }), unsupported);
		const session = (await call("session/new", { cwd: process.cwd(), mcpServers: [] })) as { sessionId: string };
		const prompt = { sessionId: session.sessionId, prompt: [{ type: "text", text: "go" }] };
		await rejects(call("session/prompt", { ...prompt, ...ceiling }), unsupported);
		strictEqual(submitted, 0, "a refused prompt never reaches the chat");
	} finally {
		close();
		await served;
	}
});
