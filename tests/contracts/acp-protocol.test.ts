// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, ok, rejects, strictEqual } from "node:assert/strict";
import { test } from "node:test";
import type { AcpRequestError } from "../../src/acp/errors.js";
import { createAcpInterviewChannel } from "../../src/acp/host-members.js";
import { servePancodeAcpAgent } from "../../src/acp/server.js";
import type { AcpJsonRpcPeerTransport } from "../../src/acp/transport.js";

test("an attached answer settles the same ACP interview once and withdraws the client request", async () => {
	const interviews = createAcpInterviewChannel();
	const withdrawn: string[] = [];
	const detach = interviews.attach({
		transport: {
			request: () => new Promise(() => {}),
			notify: (method) => withdrawn.push(method),
		},
		enabled: () => true,
		sessionId: () => "session",
	});
	try {
		const pending = interviews.ask([
			{ question: "Which?", fixedChoices: true, options: [{ label: "One" }, { label: "Two" }] },
		]);
		const port = interviews.questions;
		const request = port?.questionOnScreen();
		ok(port && request);
		strictEqual(
			port.answerOnScreen(request.requestId, [{ text: "Other" }], { answeredBy: "attach:c1" }).status,
			"refused",
		);
		const reply = (label: string) =>
			port.answerOnScreen(request.requestId, [{ options: [label] }], { answeredBy: "attach:c1" });
		strictEqual(reply("Other").status, "refused");
		strictEqual(reply("Two").status, "resolved");
		strictEqual(reply("One").status, "stale");
		deepStrictEqual((await pending).answers, [{ question: "Which?", answer: "Two", options: ["Two"] }]);
		deepStrictEqual(withdrawn, ["_pancode/interview/cancel"]);
		strictEqual(port.questionOnScreen(), null);
	} finally {
		detach();
	}
});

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
