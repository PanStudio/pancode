// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, doesNotMatch, match, ok, strictEqual, throws } from "node:assert/strict";
import { getEventListeners } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, it } from "node:test";
import { parseElicitationRequest } from "../../src/domains/mcp/elicitation.js";
import {
	classifyJsonRpcMessage,
	createLineFramer,
	createMcpProtocolClient,
	createMcpStdioClient,
	encodeJsonRpcMessage,
	formContentErrors,
	MCP_PROTOCOL_VERSION,
	MCP_TOOL_LIST_CAP,
	type McpClient,
	McpError,
	type McpTransportEvents,
	parseJsonRpcLine,
	renderMcpContent,
} from "../../src/domains/mcp/index.js";
import { ownRequestId } from "../../src/domains/mcp/protocol.js";
import { askUserElicitationHost } from "../../src/tools/gateway/mcp-elicitation-prompt.js";

const FIXTURE = resolve("tests/fixtures/mcp-fake-server.mjs");
const roots: string[] = [];
const clients: McpClient[] = [];
/** Processes the fixture started on our behalf; every test that creates one must see it die. */
const strays: number[] = [];

function workspace(): string {
	const root = mkdtempSync(join(tmpdir(), "pancode-mcp-client-"));
	roots.push(root);
	return root;
}

function client(
	mode = "normal",
	options: Partial<Parameters<typeof createMcpStdioClient>[1]> = {},
	spec: Partial<Parameters<typeof createMcpStdioClient>[0]> = {},
): McpClient {
	const root = workspace();
	const created = createMcpStdioClient(
		{ id: "fake", command: process.execPath, args: [FIXTURE, mode], ...spec },
		{ workspaceRoot: root, requestTimeoutMs: 1_500, initializeTimeoutMs: 1_500, killGraceMs: 200, ...options },
	);
	clients.push(created);
	return created;
}

async function rejectsWithCode(promise: Promise<unknown>, code: McpError["code"], pattern?: RegExp): Promise<McpError> {
	let caught: unknown = null;
	try {
		await promise;
	} catch (error) {
		caught = error;
	}
	ok(caught instanceof McpError, `expected an McpError, got ${String(caught)}`);
	strictEqual(caught.code, code, caught.message);
	if (pattern) match(caught.message, pattern);
	return caught;
}

function processAlive(pid: number | undefined): boolean {
	if (pid === undefined) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
}

async function waitFor(predicate: () => boolean, timeoutMs = 1_500): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error("condition not met in time");
		await new Promise((settle) => setTimeout(settle, 10));
	}
}

/**
 * Ask the fixture to start a descendant that ignores SIGTERM. The pid comes
 * back only once the descendant's handler is installed; the handler writes
 * the delivery time into `marker`, which is how a test proves the descendant
 * saw SIGTERM and lived through the grace period.
 */
async function spawnDescendant(c: McpClient, exitLeader: boolean): Promise<{ pid: number; marker: string }> {
	const marker = join(workspace(), "sigterm.marker");
	const result = await c.callTool("spawn_descendant", { marker, ...(exitLeader ? { exitLeader: true } : {}) });
	const { pid } = JSON.parse(result.text) as { pid: number };
	ok(Number.isInteger(pid) && pid > 0, "the fixture reports the descendant pid");
	strays.push(pid);
	ok(processAlive(pid), "the descendant is running with its SIGTERM handler installed");
	ok(!existsSync(marker), "no SIGTERM has reached the descendant yet");
	return { pid, marker };
}

type GroupSignal = [number, string | number | undefined];

/**
 * Run `action` while recording every process.kill aimed at a process group
 * (negative pid). With `phantomMember` the group is made to look occupied no
 * matter what: probes report a member and real signals have their ESRCH
 * swallowed, which is the only way to stage a group that outlives SIGKILL.
 */
async function recordGroupSignals(action: () => Promise<unknown>, phantomMember = false): Promise<GroupSignal[]> {
	const calls: GroupSignal[] = [];
	const realKill = process.kill;
	process.kill = ((pid: number, signal?: string | number) => {
		if (pid >= 0) return realKill.call(process, pid, signal);
		calls.push([pid, signal]);
		if (!phantomMember) return realKill.call(process, pid, signal);
		if (signal === 0) return true;
		try {
			return realKill.call(process, pid, signal);
		} catch {
			return true;
		}
	}) as typeof process.kill;
	try {
		await action();
	} finally {
		process.kill = realKill;
	}
	return calls;
}

function signalsOnly(calls: ReadonlyArray<GroupSignal>): GroupSignal[] {
	return calls.filter(([, signal]) => signal !== 0);
}

afterEach(async () => {
	for (const entry of clients.splice(0)) await entry.close();
	for (const pid of strays.splice(0)) {
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			// Already gone, which is what the tests assert.
		}
	}
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("mcp stdio protocol framing", () => {
	it("splits newline-delimited messages across chunks and tolerates CRLF and blank lines", () => {
		const framer = createLineFramer();
		const first = framer.push(Buffer.from('{"jsonrpc":"2.0","id":1,"res'));
		deepStrictEqual(first, []);
		strictEqual(framer.pendingBytes, Buffer.byteLength('{"jsonrpc":"2.0","id":1,"res'));
		const second = framer.push(Buffer.from('ult":{}}\r\n\n{"jsonrpc":"2.0","method":"notifications/x"}\n'));
		strictEqual(second.length, 2);
		deepStrictEqual(second[0], {
			kind: "message",
			message: { kind: "response", message: { jsonrpc: "2.0", id: 1, result: {} } },
		});
		deepStrictEqual(second[1], {
			kind: "message",
			message: { kind: "notification", message: { jsonrpc: "2.0", method: "notifications/x" } },
		});
		strictEqual(framer.pendingBytes, 0);
	});

	it("flushes a final unterminated line at end of stream", () => {
		const framer = createLineFramer();
		framer.push(Buffer.from('{"jsonrpc":"2.0","id":"a","method":"roots/list"}'));
		const frames = framer.flush();
		strictEqual(frames.length, 1);
		ok(frames[0]?.kind === "message" && frames[0].message.kind === "request");
		deepStrictEqual(framer.flush(), []);
	});

	it("refuses a line over the cap before its newline arrives and yields nothing afterwards", () => {
		const framer = createLineFramer(16);
		const frames = framer.push(Buffer.from("x".repeat(17)));
		strictEqual(frames.length, 1);
		ok(frames[0]?.kind === "error");
		strictEqual(frames[0].error.code, "protocol");
		match(frames[0].error.message, /exceeds 16 bytes/);
		ok(framer.failed);
		deepStrictEqual(framer.push(Buffer.from('{"jsonrpc":"2.0","id":1,"result":1}\n')), []);
	});

	it("maps numeric and safe decimal-string ids in ownRequestId and rejects unsafe integer strings", () => {
		strictEqual(ownRequestId(7), 7);
		strictEqual(ownRequestId("0"), 0);
		strictEqual(ownRequestId("42"), 42);
		strictEqual(ownRequestId(String(Number.MAX_SAFE_INTEGER)), Number.MAX_SAFE_INTEGER);
		strictEqual(ownRequestId("9007199254740993"), null);
		strictEqual(ownRequestId("9".repeat(400)), null);
		strictEqual(ownRequestId("07"), null);
	});

	it("refuses invalid UTF-8 and invalid JSON as protocol errors", () => {
		const utf8 = createLineFramer().push(
			Buffer.concat([Buffer.from('{"a":"'), Buffer.from([0xff]), Buffer.from('"}\n')]),
		);
		ok(utf8[0]?.kind === "error");
		match(utf8[0].error.message, /not valid UTF-8/);
		const json = createLineFramer().push(Buffer.from("not json\n"));
		ok(json[0]?.kind === "error");
		match(json[0].error.message, /not valid JSON/);
	});

	it("classifies message shapes and names malformed ones", () => {
		ok(!(classifyJsonRpcMessage({ jsonrpc: "2.0", id: 1, method: "m" }) instanceof McpError));
		const missingVersion = classifyJsonRpcMessage({ id: 1, result: 1 });
		ok(missingVersion instanceof McpError);
		match(missingVersion.message, /jsonrpc/);
		const both = classifyJsonRpcMessage({ jsonrpc: "2.0", id: 1, result: 1, error: { code: 1, message: "x" } });
		ok(both instanceof McpError);
		const badError = classifyJsonRpcMessage({ jsonrpc: "2.0", id: 1, error: { message: "x" } });
		ok(badError instanceof McpError);
		const neither = classifyJsonRpcMessage({ jsonrpc: "2.0", id: 1 });
		ok(neither instanceof McpError);
		const badId = classifyJsonRpcMessage({ jsonrpc: "2.0", id: {}, method: "m" });
		ok(badId instanceof McpError);
		const encoded = encodeJsonRpcMessage({ jsonrpc: "2.0", method: "n", params: { text: "a\nb" } });
		strictEqual(encoded.indexOf(0x0a), encoded.length - 1, "the only raw newline is the terminator");
	});

	it("bounds the rendered result text at a UTF-8 boundary", () => {
		const rendered = renderMcpContent([{ type: "text", text: "é".repeat(100) }], 80);
		ok(rendered.truncated);
		ok(Buffer.byteLength(rendered.text, "utf8") <= 80);
		ok(!rendered.text.includes("�"));
		match(rendered.text, /truncated at 80 bytes/);
	});
});

describe("mcp stdio client", () => {
	it("initializes, records server info, and captures the stderr tail", async () => {
		const c = client();
		strictEqual(c.state().status, "idle");
		const info = await c.initialize();
		strictEqual(info.protocolVersion, MCP_PROTOCOL_VERSION);
		deepStrictEqual(info.serverInfo, { name: "fake", version: "1.0" });
		deepStrictEqual(info.capabilities, { tools: { listChanged: true } });
		strictEqual(info.instructions, "fixture");
		strictEqual(c.state().status, "ready");
		strictEqual(c.serverInfo(), info);
		strictEqual(await c.initialize(), info, "a second initialize reuses the first");
		await waitFor(() => c.stderrTail().includes("fake server started"));
	});

	it("keeps only the last stderrTailBytes under a stderr flood", async () => {
		const c = client("normal", { stderrTailBytes: 2048 });
		strictEqual((await c.callTool("stderr_flood", {})).text, "flooded");
		await waitFor(() => c.stderrTail().endsWith("flood done\n"));
		const tail = c.stderrTail();
		ok(Buffer.byteLength(tail, "utf8") <= 2048, `tail is ${Buffer.byteLength(tail, "utf8")} bytes`);
		ok(Buffer.byteLength(tail, "utf8") > 1024, "the tail keeps the most recent lines, not just the last one");
		ok(!tail.includes("fake server started"), "the oldest output has been evicted");
	});

	it("lists tools across pages and normalizes descriptors", async () => {
		const c = client();
		const listing = await c.listTools();
		strictEqual(listing.truncated, false);
		deepStrictEqual(
			listing.tools.map((tool) => tool.name),
			[
				"echo",
				"fail",
				"sleep",
				"media",
				"structured",
				"crash",
				"oversized",
				"invalid_utf8",
				"server_request",
				"list_changed",
				"env",
				"spawn_descendant",
				"stderr_flood",
				"flood_requests",
			],
		);
		const sleep = listing.tools[2];
		strictEqual(sleep?.title, "Sleeper");
		deepStrictEqual(sleep?.annotations, { readOnlyHint: true, idempotentHint: true });
		strictEqual(listing.tools[1]?.title, null);
		deepStrictEqual(listing.tools[1]?.inputSchema, { type: "object" });
	});

	it("stops pagination at the tool cap and reports the truncation", async () => {
		const c = client("endless-tools");
		const listing = await c.listTools();
		strictEqual(listing.tools.length, MCP_TOOL_LIST_CAP);
		strictEqual(listing.truncated, true);
	});

	it("calls tools and returns text, error flags, structured content, and every content kind", async () => {
		const c = client();
		const echo = await c.callTool("echo", { text: "hi", n: 2 });
		strictEqual(echo.isError, false);
		strictEqual(echo.text, JSON.stringify({ text: "hi", n: 2 }));
		strictEqual(echo.textTruncated, false);
		const failed = await c.callTool("fail", {});
		strictEqual(failed.isError, true);
		strictEqual(failed.text, "boom");
		const structured = await c.callTool("structured", {});
		deepStrictEqual(structured.structuredContent, { a: 1 });
		const media = await c.callTool("media", {});
		deepStrictEqual(
			media.content.map((block) => block.type),
			["text", "image", "audio", "resource", "resource_link", "other"],
		);
		strictEqual(
			media.text,
			[
				"hello",
				"[image image/png, 3 bytes]",
				"[audio audio/wav, 4 bytes]",
				"[resource file:///a.txt]\nalpha",
				'[resource link file:///b.txt ("b")]',
				"[unsupported content type hologram]",
			].join("\n"),
		);
	});

	it("rejects malformed tools/call envelopes instead of reporting an empty success", async () => {
		const c = client("raw-result");
		for (const result of [
			{},
			{ content: { error: "operation failed" } },
			{ content: null },
			{ content: [], isError: "true" },
			{ content: [], isError: 0 },
		]) {
			await rejectsWithCode(c.callTool("echo", { result }), "protocol", /tools\/call/u);
		}
		const scalar = await c.callTool("echo", { result: { content: [], structuredContent: "a string" } });
		strictEqual(scalar.structuredContent, "a string");
		const empty = await c.callTool("echo", { result: { content: [], isError: false } });
		strictEqual(empty.isError, false);
		strictEqual(empty.text, "");
	});

	it("projects structured-only results into bounded model-visible text", async () => {
		const c = client("raw-result", { maxResultTextBytes: 256 });
		const data = { mass: 9007199254740991, unit: "kg", valid: true };
		for (const isError of [false, true]) {
			const result = await c.callTool("echo", { result: { content: [], structuredContent: data, isError } });
			deepStrictEqual(JSON.parse(result.text), data);
			deepStrictEqual(result.structuredContent, data);
			deepStrictEqual(result.content, []);
			strictEqual(result.isError, isError);
			strictEqual(result.textTruncated, false);
		}
		const large = await c.callTool("echo", {
			result: { content: [], structuredContent: { value: "α".repeat(1000) } },
		});
		strictEqual(large.textTruncated, true);
		ok(Buffer.byteLength(large.text) <= 256);
		match(large.text, /mcp result text truncated/u);
	});

	it("maps a JSON-RPC error response to a server error carrying the server's error object", async () => {
		const c = client();
		const error = await rejectsWithCode(c.callTool("nope", {}), "server", /unknown tool: nope/);
		deepStrictEqual(error.data, { code: -32602, message: "unknown tool: nope" });
		strictEqual(c.state().status, "ready");
	});

	it("names the server's own explanation of an error answer, redacted and clipped", async () => {
		const c = client();
		const answer = {
			code: -32602,
			message: "Invalid params",
			data: { detail: `source is hidden; token=ghp_${"a".repeat(36)} ${"x".repeat(4096)}` },
		};
		const error = await rejectsWithCode(
			c.callTool("echo", { error: answer }),
			"server",
			/^tools\/call: Invalid params \(code -32602\): source is hidden; token=/u,
		);
		doesNotMatch(error.message, /ghp_a{36}/u);
		ok(Buffer.byteLength(error.message) < 2400, String(error.message.length));
		deepStrictEqual(error.data, answer);
	});

	it("preserves raw-wire numeric literals in structured text and retained evidence", async () => {
		const expected =
			'{"integer":9007199254740993,"decimal":0.1000000000000000055511151231257827,"huge":1e400,"negativeZero":-0,"nested":[1e400,-0]}';
		for (const maxResultTextBytes of [1024, 96]) {
			const c = client("raw-numeric-result", { maxResultTextBytes });
			const result = await c.callTool("echo", {});
			strictEqual(result.structuredContentJson, expected);
			deepStrictEqual(JSON.parse(JSON.stringify(result.structuredContent)), {
				integer: { $literal: "9007199254740993" },
				decimal: { $literal: "0.1000000000000000055511151231257827" },
				huge: { $literal: "1e400" },
				negativeZero: { $literal: "-0" },
				nested: [{ $literal: "1e400" }, { $literal: "-0" }],
			});
			strictEqual(result.isError, false);
			strictEqual(result.textTruncated, maxResultTextBytes === 96);
			ok(Buffer.byteLength(result.text) <= maxResultTextBytes);
			if (maxResultTextBytes === 1024) strictEqual(result.text, expected);
			else match(result.text, /mcp result text truncated/u);
		}
	});

	it("times out a sent call only after ending owned server work", async () => {
		const c = client();
		const error = await rejectsWithCode(
			c.callTool("sleep", { ms: 500 }, { timeoutMs: 50 }),
			"timeout",
			/timed out after 50ms/,
		);
		strictEqual(c.state().status, "failed");
		deepStrictEqual(c.state().teardown, { complete: true });
		strictEqual(processAlive(c.pid), false);
		strictEqual(await rejectsWithCode(c.callTool("echo", {}), "timeout"), error);
	});

	it("cancels a sent long poll and keeps the same server usable", async () => {
		const c = client();
		await c.initialize();
		const pid = c.pid;
		const controller = new AbortController();
		const call = c.callTool("sleep", { ms: 20_000 }, { signal: controller.signal });
		await waitFor(() => c.stderrTail().includes("sleep start"));
		controller.abort();
		await rejectsWithCode(call, "aborted");
		await waitFor(() => c.stderrTail().includes("cancelled "));
		strictEqual(c.state().status, "ready");
		strictEqual(c.pid, pid);
		strictEqual((await c.callTool("echo", { after: "abort" })).isError, false);
	});

	it("cancelled sent call ends owned server work", async () => {
		const c = client("ignore-sigterm", { cancelGraceMs: 50 });
		await c.initialize();
		const early = new AbortController();
		early.abort();
		await rejectsWithCode(c.callTool("echo", {}, { signal: early.signal }), "aborted", /before it was sent/);
		strictEqual((await c.callTool("echo", { ok: true })).isError, false);
		const { pid: descendant } = await spawnDescendant(c, false);
		const controller = new AbortController();
		const call = c.callTool("sleep", { ms: 5_000 }, { signal: controller.signal });
		await waitFor(() => c.stderrTail().includes("sleep start"));
		controller.abort();
		await rejectsWithCode(call, "aborted", /tools\/call aborted$/);
		deepStrictEqual(c.state().teardown, { complete: true });
		strictEqual(c.state().status, "failed");
		strictEqual(processAlive(c.pid), false, "the server is gone before cancellation settles");
		strictEqual(processAlive(descendant), false, "owned descendant work is gone before cancellation settles");
	});

	it("answers server-initiated requests with method-not-found and counts notifications", async () => {
		const c = client();
		const answered = await c.callTool("server_request", {});
		strictEqual(answered.text, "client error code -32601");
		strictEqual(c.toolsChanged(), false);
		const notified = await c.callTool("list_changed", {});
		strictEqual(notified.text, "notified");
		strictEqual(c.toolsChanged(), true);
		strictEqual(c.notificationCount(), 2);
		c.acknowledgeToolsChanged();
		strictEqual(c.toolsChanged(), false);
	});

	it("fails closed on an oversized line and on invalid UTF-8, and then refuses further calls", async () => {
		const oversized = client("normal", { maxLineBytes: 1024 });
		const pid = oversized.pid;
		const first = await rejectsWithCode(
			oversized.callTool("oversized", { bytes: 4096 }),
			"protocol",
			/exceeds 1024 bytes/,
		);
		const state = oversized.state();
		strictEqual(state.status, "failed");
		match(state.status === "failed" ? state.reason : "", /protocol error from mcp server fake/);
		// The failure closes the server; its exit is a second fatal event that must not replace the first.
		await waitFor(() => !processAlive(pid));
		const later = oversized.state();
		strictEqual(later.status === "failed" ? later.reason : "", first.message);
		strictEqual(await rejectsWithCode(oversized.callTool("echo", {}), "protocol"), first, "the same error instance");
		const invalid = client();
		await rejectsWithCode(invalid.callTool("invalid_utf8", {}), "protocol", /not valid UTF-8/);
	});

	it("reports a crashing server as closed with its exit code and keeps that cause", async () => {
		const c = client();
		const first = await rejectsWithCode(
			c.callTool("crash", {}),
			"closed",
			/exited with code 3 before the client closed it; its stderr ends with: fake server started \| fatal: index locked by pid 4242$/u,
		);
		strictEqual(c.state().status, "failed");
		await waitFor(() => !processAlive(c.pid));
		strictEqual(await rejectsWithCode(c.callTool("echo", {}), "closed"), first);
		strictEqual(await rejectsWithCode(c.initialize(), "closed"), first);
	});

	it("keeps the first of two competing fatal events as the cause", async () => {
		// The server writes garbage and exits; whichever event the loop sees first is the cause, and it stays the cause.
		const c = client("garbage-then-exit");
		let caught: unknown = null;
		try {
			await c.initialize();
		} catch (error) {
			caught = error;
		}
		ok(caught instanceof McpError, `expected an McpError, got ${String(caught)}`);
		const first = caught;
		ok(first.code === "protocol" || first.code === "closed", first.code);
		ok(/(not valid JSON|exited with code 9)/.test(first.message), first.message);
		const state = c.state();
		strictEqual(state.status, "failed");
		strictEqual(state.status === "failed" ? state.reason : "", first.message);
		await waitFor(() => !processAlive(c.pid));
		const settled = c.state();
		strictEqual(settled.status === "failed" ? settled.reason : "", first.message);
		strictEqual(await rejectsWithCode(c.callTool("echo", {}), first.code), first);
	});

	it("times out initialize against a silent server and reports a server that exits during initialize", async () => {
		const silent = client("silent-init", { initializeTimeoutMs: 100 });
		await rejectsWithCode(silent.initialize(), "timeout", /initialize failed: initialize timed out after 100ms/);
		strictEqual(silent.state().status, "failed");
		await waitFor(() => !processAlive(silent.pid));
		const exiting = client("exit-on-init");
		await rejectsWithCode(exiting.initialize(), "closed", /exited with code 7/);
		const garbage = client("garbage");
		await rejectsWithCode(garbage.initialize(), "protocol", /not valid JSON/);
	});

	it("reports a missing executable as a spawn failure", async () => {
		const c = client("normal", {}, { command: "pancode-definitely-missing-binary" });
		await rejectsWithCode(c.initialize(), "spawn", /failed to start/);
		strictEqual(c.state().status, "failed");
		await rejectsWithCode(c.callTool("echo", {}), "spawn");
	});

	it("refuses a cwd outside the containment root before spawning", () => {
		const root = workspace();
		throws(
			() => createMcpStdioClient({ id: "x", command: process.execPath, cwd: "../.." }, { workspaceRoot: root }),
			(error: unknown) =>
				error instanceof McpError && error.code === "spawn" && /escapes workspace root/.test(error.message),
		);
		throws(
			() => createMcpStdioClient({ id: "x", command: process.execPath, cwd: "absent" }, { workspaceRoot: root }),
			(error: unknown) => error instanceof McpError && error.code === "spawn" && /cannot be resolved/.test(error.message),
		);
	});

	it("refuses a cwd that leaves the workspace through a symbolic link, at creation and again at spawn", async () => {
		const root = workspace();
		const outside = workspace();
		symlinkSync(outside, join(root, "link"));
		throws(
			() => createMcpStdioClient({ id: "x", command: process.execPath, cwd: "link" }, { workspaceRoot: root }),
			(error: unknown) =>
				error instanceof McpError &&
				error.code === "spawn" &&
				/escapes workspace root through a symbolic link/.test(error.message),
		);
		mkdirSync(join(root, "srv"));
		const c = createMcpStdioClient(
			{ id: "x", command: process.execPath, args: [FIXTURE], cwd: "srv" },
			{ workspaceRoot: root, requestTimeoutMs: 1_500, killGraceMs: 200 },
		);
		clients.push(c);
		// Between creation and launch the directory becomes a link to the outside.
		rmSync(join(root, "srv"), { recursive: true });
		symlinkSync(outside, join(root, "srv"));
		await rejectsWithCode(c.initialize(), "spawn", /failed to start: cwd escapes workspace root through a symbolic link/);
		strictEqual(c.state().status, "failed");
		strictEqual(c.pid, undefined, "nothing was spawned");
	});

	it("passes only the allowlisted environment plus declared entries and runs in the declared cwd", async () => {
		process.env.TEST_MCP_SECRET = "must-not-leak";
		try {
			const root = workspace();
			mkdirSync(join(root, "srv"));
			const c = createMcpStdioClient(
				{ id: "env", command: process.execPath, args: [FIXTURE], cwd: "srv", env: { FIXTURE_VAR: "declared" } },
				{ workspaceRoot: root, requestTimeoutMs: 1_500, killGraceMs: 200 },
			);
			clients.push(c);
			const result = JSON.parse((await c.callTool("env", {})).text) as {
				fixture: string;
				secret: string | null;
				cwd: string;
			};
			strictEqual(result.fixture, "declared");
			strictEqual(result.secret, null);
			strictEqual(resolve(result.cwd), resolve(root, "srv"));
		} finally {
			delete process.env.TEST_MCP_SECRET;
		}
	});

	it("refuses one request larger than the outbound cap without failing the client", async () => {
		const c = client("normal", { maxOutboundBytes: 16 * 1024 });
		await rejectsWithCode(
			c.callTool("echo", { pad: "x".repeat(32 * 1024) }),
			"overload",
			/tools\/call request of \d+ bytes exceeds the 16384-byte outbound cap/,
		);
		strictEqual(c.state().status, "ready");
		strictEqual((await c.callTool("echo", { fits: true })).text, JSON.stringify({ fits: true }));
	});

	it("fails with overload and closes when the server floods requests without reading its stdin", async () => {
		const c = client("normal", { maxOutboundBytes: 16 * 1024 });
		await c.initialize();
		const pid = c.pid;
		const first = await rejectsWithCode(
			c.callTool("flood_requests", {}),
			"overload",
			/stopped reading its stdin: \d+ bytes are queued for it and the outbound cap is 16384 bytes/,
		);
		const state = c.state();
		strictEqual(state.status, "failed");
		strictEqual(state.status === "failed" ? state.reason : "", first.message);
		await waitFor(() => !processAlive(pid));
		strictEqual(await rejectsWithCode(c.callTool("echo", {}), "overload"), first);
	});

	it("fails with overload instead of queueing without bound against a server that stopped reading", async () => {
		const c = client("deaf", { maxOutboundBytes: 16 * 1024 });
		await c.initialize();
		const pid = c.pid;
		const pad = "x".repeat(8 * 1024);
		const results = await Promise.allSettled(
			Array.from({ length: 64 }, () => c.callTool("echo", { pad }, { timeoutMs: 1_000 })),
		);
		const codes = new Set(results.map((entry) => (entry.status === "rejected" ? (entry.reason as McpError).code : "ok")));
		deepStrictEqual([...codes], ["overload"], "every call reports the overload, none succeeds or merely times out");
		const state = c.state();
		strictEqual(state.status, "failed");
		match(state.status === "failed" ? state.reason : "", /stopped reading its stdin/);
		await waitFor(() => !processAlive(pid));
	});

	it("the synchronous exit backstop does nothing before launch or after completed teardown", async () => {
		const c = client();
		deepStrictEqual(await recordGroupSignals(async () => c.killOwnedOnExit()), []);
		strictEqual(c.pid, undefined);
		await c.initialize();
		deepStrictEqual(await c.close(), { complete: true });
		deepStrictEqual(await recordGroupSignals(async () => c.killOwnedOnExit()), []);
	});

	it("normal close removes parent listener", async () => {
		const controller = new AbortController();
		const c = client("normal", { signal: controller.signal });
		await c.initialize();
		strictEqual(getEventListeners(controller.signal, "abort").length, 1);
		deepStrictEqual(await c.close(), { complete: true });
		strictEqual(getEventListeners(controller.signal, "abort").length, 0);
	});

	it("close ends the process group, rejects pending calls, and is idempotent", async () => {
		const c = client();
		await c.initialize();
		const pid = c.pid;
		ok(processAlive(pid));
		const pendingCall = c.callTool("sleep", { ms: 5_000 });
		const closing = c.close();
		await rejectsWithCode(pendingCall, "closed", /is closed/);
		deepStrictEqual(await closing, { complete: true });
		deepStrictEqual(c.state(), { status: "closed", cleanupIncomplete: false, teardown: { complete: true } });
		ok(!processAlive(pid));
		deepStrictEqual(await c.close(), { complete: true });
		await rejectsWithCode(c.callTool("echo", {}), "closed");
		await rejectsWithCode(c.initialize(), "closed");
	});

	it("escalates to SIGKILL when the server ignores SIGTERM", async () => {
		const c = client("ignore-sigterm", { killGraceMs: 100 });
		await c.initialize();
		const pid = c.pid;
		const startedAt = Date.now();
		await c.close();
		ok(Date.now() - startedAt < 1_500);
		ok(!processAlive(pid));
	});

	it("close escalates to SIGKILL for a descendant that ignored the SIGTERM which ended its leader", async () => {
		const c = client("normal", { killGraceMs: 300 });
		await c.initialize();
		const leader = c.pid;
		const { pid: descendant, marker } = await spawnDescendant(c, false);
		const startedAt = Date.now();
		const closing = c.close();
		await waitFor(() => existsSync(marker), 1_000);
		ok(processAlive(descendant), "the descendant received SIGTERM and survived it");
		const termAt = Number(readFileSync(marker, "utf8"));
		await closing;
		const closedAt = Date.now();
		ok(closedAt - startedAt < 1_500, `close took ${closedAt - startedAt}ms`);
		ok(!processAlive(leader), "the leader is gone");
		ok(!processAlive(descendant), "the descendant is gone before close returns");
		ok(closedAt - termAt >= 250, `the descendant lived ${closedAt - termAt}ms past SIGTERM: killed by escalation`);
		strictEqual(c.state().status, "closed");
	});

	it("tears the group down as soon as the leader exits and never signals the released id again", async () => {
		const c = client("normal", { killGraceMs: 300 });
		await c.initialize();
		const leader = c.pid;
		const { pid: descendant, marker } = await spawnDescendant(c, true);
		await waitFor(() => !processAlive(leader) && c.state().status === "failed");
		// Nobody has called close(): the client tears the group down on its own.
		await waitFor(() => existsSync(marker), 1_000);
		ok(processAlive(descendant), "the descendant received SIGTERM, survived it, and still holds the pipes");
		const termAt = Number(readFileSync(marker, "utf8"));
		await waitFor(() => !processAlive(descendant), 1_500);
		const deadAt = Date.now();
		ok(deadAt - termAt >= 250, `the descendant lived ${deadAt - termAt}ms past SIGTERM: killed by escalation`);
		// Give the client's own 10 ms poll time to observe the empty group and release the id.
		await new Promise((settle) => setTimeout(settle, 100));
		// A late close() must not probe or signal a number that may belong to someone else by now.
		const startedAt = Date.now();
		const groupSignals = await recordGroupSignals(() => c.close());
		ok(Date.now() - startedAt < 1_500);
		deepStrictEqual(groupSignals, [], "no probe or signal reached the released group id");
		strictEqual(c.state().status, "failed");
	});

	it("reports a group that outlives SIGKILL through close() and state(), then never signals it again", async () => {
		const c = client("normal", { killGraceMs: 50, teardownBoundMs: 100 });
		await c.initialize();
		const pgid = c.pid;
		ok(pgid !== undefined);
		deepStrictEqual(c.state(), { status: "ready", cleanupIncomplete: false, teardown: null });
		let outcome: Awaited<ReturnType<McpClient["close"]>> | null = null;
		const startedAt = Date.now();
		const during = await recordGroupSignals(async () => {
			outcome = await c.close();
		}, true);
		const elapsed = Date.now() - startedAt;
		ok(elapsed >= 150 && elapsed < 1_500, `close waited out both bounds (${elapsed}ms)`);
		const expected = { complete: false, reason: "group-survived-sigkill", pgid, boundMs: 150 };
		deepStrictEqual(outcome, expected, "close() resolves with the flagged outcome instead of throwing");
		deepStrictEqual(c.state(), { status: "closed", cleanupIncomplete: true, teardown: expected });
		deepStrictEqual(signalsOnly(during), [
			[-pgid, "SIGTERM"],
			[-pgid, "SIGKILL"],
		]);
		ok(!processAlive(pgid), "the leader itself did die");
		const after = await recordGroupSignals(async () => {
			c.killOwnedOnExit();
			deepStrictEqual(await c.close(), expected, "a repeated close reports the same outcome");
		});
		deepStrictEqual(after, [], "the released id is never probed or signalled again");
	});

	it("keeps an incomplete exit-triggered teardown on the state alongside the earlier fatal error", async () => {
		const c = client("normal", { killGraceMs: 50, teardownBoundMs: 100 });
		await c.initialize();
		const pgid = c.pid;
		ok(pgid !== undefined);
		const seen: { first: McpError | null } = { first: null };
		const during = await recordGroupSignals(async () => {
			seen.first = await rejectsWithCode(c.callTool("crash", {}), "closed", /exited with code 3/);
			await waitFor(() => c.state().cleanupIncomplete, 1_500);
		}, true);
		const first = seen.first;
		ok(first !== null);
		const expected = { complete: false, reason: "group-survived-sigkill", pgid, boundMs: 150 };
		deepStrictEqual(c.state(), { status: "failed", reason: first.message, cleanupIncomplete: true, teardown: expected });
		deepStrictEqual(signalsOnly(during), [
			[-pgid, "SIGTERM"],
			[-pgid, "SIGKILL"],
		]);
		const after = await recordGroupSignals(async () => {
			c.killOwnedOnExit();
			deepStrictEqual(await c.close(), expected);
		});
		deepStrictEqual(after, []);
		const settled = c.state();
		strictEqual(settled.status, "failed");
		strictEqual(settled.cleanupIncomplete, true);
		strictEqual(await rejectsWithCode(c.callTool("echo", {}), "closed"), first, "the fatal cause is untouched");
	});

	it("does not signal the group id once the group has been observed gone", async () => {
		const c = client();
		const first = await rejectsWithCode(c.callTool("crash", {}), "closed");
		await waitFor(() => !processAlive(c.pid));
		// The exit-triggered cleanup observed ESRCH; nothing below may aim at the group id.
		await new Promise((settle) => setTimeout(settle, 50));
		const groupSignals = await recordGroupSignals(async () => {
			await c.close();
			await c.close();
		});
		deepStrictEqual(groupSignals, [], "the released id is never probed or signalled");
		strictEqual(await rejectsWithCode(c.callTool("echo", {}), "closed"), first);
	});

	it("closes when the client-level signal aborts", async () => {
		const controller = new AbortController();
		const c = client("normal", { signal: controller.signal });
		await c.initialize();
		const pid = c.pid;
		controller.abort();
		await waitFor(() => c.state().status === "closed" && !processAlive(pid));
	});
});

describe("mcp stdio client, modern protocol and tasks extension", () => {
	const countOf = (c: McpClient, line: string): number =>
		c
			.stderrTail()
			.split("\n")
			.filter((entry) => entry === line).length;

	it("selects 2026-07-28 through server/discover and follows a task to its completed result", async () => {
		const c = client("modern");
		const info = await c.initialize();
		strictEqual(info.protocolVersion, "2026-07-28");
		deepStrictEqual(info.serverInfo, { name: "fake-modern", version: "2.0" });
		strictEqual((await c.listTools()).tools[0]?.name, "task");
		strictEqual((await c.callTool("echo", { text: "direct" })).text, '{"text":"direct"}');
		const result = await c.callTool("task", { steps: 2 });
		strictEqual(result.text, "task done");
		strictEqual(result.structuredContentJson, '{"n":1e400}');
		await waitFor(() => countOf(c, "tasks/get task-1") === 3);
	});

	it("reports the installed PanCode version in clientInfo", async () => {
		const c = client("modern");
		await c.initialize();
		const pkg = JSON.parse(readFileSync(resolve("package.json"), "utf8")) as { version: string };
		deepStrictEqual(JSON.parse((await c.callTool("client-info", {})).text), { name: "pancode", version: pkg.version });
	});

	it("sends an input_required call again with its requestState and refuses one that asks for input", async () => {
		const c = client("modern");
		strictEqual((await c.callTool("confirm", {})).text, "confirmed round-1");
		await waitFor(() => countOf(c, "confirm state=none") === 1 && countOf(c, "confirm state=round-1") === 1);
		await rejectsWithCode(c.callTool("confirm", { ask: true }), "protocol", /asking for elicitation\/create/);
	});

	it("reports a failed task as the server's JSON-RPC error", async () => {
		const c = client("modern");
		const error = await rejectsWithCode(
			c.callTool("task", { outcome: "failed" }),
			"server",
			/upstream exploded \(code -32603\)/,
		);
		deepStrictEqual(error.data, { code: -32603, message: "upstream exploded" });
		strictEqual(c.state().status, "ready");
	});

	it("cancels a task that asks for input this client cannot give", async () => {
		const c = client("modern");
		await rejectsWithCode(c.callTool("task", { outcome: "input_required" }), "server", /asked for client input/);
		await waitFor(() => countOf(c, "tasks/cancel task-1") === 1);
		strictEqual(c.state().status, "ready");
	});

	it("waits the server's poll interval and cancels the task when the turn aborts", async () => {
		const c = client("modern");
		const controller = new AbortController();
		const call = c.callTool("task", { steps: 1_000, pollIntervalMs: 60_000 }, { signal: controller.signal });
		await waitFor(() => c.stderrTail().includes("task-1") || c.state().status === "ready");
		setTimeout(() => controller.abort(), 50);
		await rejectsWithCode(call, "aborted");
		await waitFor(() => countOf(c, "tasks/cancel task-1") === 1);
		strictEqual(countOf(c, "tasks/get task-1"), 0, "no poll before the 60 s interval elapsed");
		strictEqual(c.state().status, "ready");
	});

	it("cancels the task when the call's timeout passes", async () => {
		const c = client("modern");
		await rejectsWithCode(
			c.callTool("task", { steps: 1_000 }, { timeoutMs: 200 }),
			"timeout",
			/tools\/call timed out after 200ms/,
		);
		await waitFor(() => countOf(c, "tasks/cancel task-1") === 1);
		strictEqual(c.state().status, "ready");
	});

	it("handles server-cancelled subscriptions, slow modern probe races, MRTR progress resets and outputSchema edge cases", async () => {
		let events: McpTransportEvents | null = null;
		let started = false;
		const sent: Array<Record<string, unknown>> = [];
		const deliver = (payload: Record<string, unknown>): void => {
			const frame = parseJsonRpcLine(Buffer.from(JSON.stringify(payload), "utf8"));
			ok(!(frame instanceof McpError));
			events?.message(frame);
		};
		const c = createMcpProtocolClient(
			"inmem",
			(e) => {
				events = e;
				return {
					pid: undefined,
					start: async () => {
						started = true;
						return true;
					},
					started: () => started,
					endReported: () => null,
					send: (message, opts) => {
						const record = message as unknown as Record<string, unknown>;
						sent.push(record);
						opts?.onSent?.();
						const method = "method" in message ? message.method : undefined;
						const id = "id" in message ? message.id : undefined;
						if (method === "initialize") {
							// Slow modern server answers discover first, then rejects speculative initialize with -32022.
							const discoverReq = sent.find((m) => m.method === "server/discover");
							queueMicrotask(() => {
								deliver({
									jsonrpc: "2.0",
									id: discoverReq?.id,
									result: {
										resultType: "complete",
										supportedVersions: ["2026-07-28"],
										capabilities: { tools: {} },
										_meta: { "io.modelcontextprotocol/serverInfo": { name: "slow-modern", version: "1.0" } },
									},
								});
								deliver({
									jsonrpc: "2.0",
									id,
									error: {
										code: -32022,
										message: "Unsupported protocol version",
										data: { supported: ["2026-07-28"], requested: "2025-11-25" },
									},
								});
							});
						} else if (method === "tools/list") {
							queueMicrotask(() =>
								deliver({
									jsonrpc: "2.0",
									id,
									result: {
										resultType: "complete",
										tools: [
											{
												name: "bad-ref",
												description: "bad percent ref",
												inputSchema: { type: "object" },
												outputSchema: { $ref: "#/%ZZ" },
											},
											{
												name: "literal-key",
												description: "real $literal property",
												inputSchema: { type: "object" },
												outputSchema: {
													type: "object",
													properties: { $literal: { type: "string" } },
													required: ["$literal"],
												},
											},
											{
												name: "mrtr-progress",
												description: "mrtr with progress reset",
												inputSchema: { type: "object" },
											},
										],
									},
								}),
							);
						} else if (method === "tools/call" && "params" in message) {
							const params = message.params as {
								name: string;
								requestState?: string;
								_meta?: { progressToken?: string };
							};
							queueMicrotask(() => {
								if (params.name === "bad-ref") {
									deliver({
										jsonrpc: "2.0",
										id,
										result: { resultType: "complete", content: [], structuredContent: { a: 1 } },
									});
								} else if (params.name === "literal-key") {
									deliver({
										jsonrpc: "2.0",
										id,
										result: { resultType: "complete", content: [], structuredContent: { $literal: "hello" } },
									});
								} else if (params.name === "mrtr-progress") {
									const token = params._meta?.progressToken;
									if (params.requestState === undefined) {
										deliver({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: token, progress: 50 } });
										deliver({ jsonrpc: "2.0", id, result: { resultType: "input_required", requestState: "step-2" } });
									} else {
										deliver({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: token, progress: 10 } });
										deliver({
											jsonrpc: "2.0",
											id,
											result: { resultType: "complete", content: [{ type: "text", text: "done" }] },
										});
									}
								}
							});
						} else if (method === "subscriptions/listen") {
							queueMicrotask(() => {
								deliver({
									jsonrpc: "2.0",
									method: "notifications/subscriptions/acknowledged",
									params: { _meta: { "io.modelcontextprotocol/subscriptionId": id }, notifications: { toolsListChanged: true } },
								});
								deliver({
									jsonrpc: "2.0",
									method: "notifications/cancelled",
									params: { requestId: id, reason: "server shutting down stream" },
								});
							});
						}
						return { kind: "queued" };
					},
					withdraw: () => {},
					close: async () => ({ complete: true }),
					killOwnedOnExit: () => {},
					stderrTail: () => "",
					teardown: () => ({ complete: true }),
				};
			},
			{},
		);
		clients.push(c);
		const info = await c.initialize();
		strictEqual(info.protocolVersion, "2026-07-28");
		strictEqual(c.state().status, "ready");

		await c.listTools();
		const badRef = await c.callTool("bad-ref", {});
		strictEqual(badRef.isError, true);
		match(badRef.outputSchemaMismatch ?? "", /does not resolve/);

		const literal = await c.callTool("literal-key", {});
		strictEqual(literal.isError, false);
		strictEqual(literal.outputSchemaMismatch, undefined);

		const progressValues: number[] = [];
		const mrtr = await c.callTool("mrtr-progress", {}, { onProgress: (u) => progressValues.push(u.progress) });
		strictEqual(mrtr.text, "done");
		deepStrictEqual(progressValues, [50, 10]);

		const sub = c.subscribe({ toolsListChanged: true }, () => {});
		deepStrictEqual(await sub.acknowledged, { toolsListChanged: true });
		await sub.ended;
		await c.close();
		strictEqual(
			sent.some(
				(m) => m.method === "notifications/cancelled" && (m.params as { requestId?: unknown })?.requestId === sub.id,
			),
			false,
			"client does not cancel a stream the server already cancelled",
		);

		// Ordinary floats (0.0, 1.0, 2.50, 1e5) stay plain numbers; only lossy tokens become $literal.
		const rawLine =
			'{"jsonrpc":"2.0","id":9,"result":{"content":[],"structuredContent":{"z":0.0,"one":1.0,"half":2.50,"sci":1e5,"under":1e-400,"over":1e400,"negZero":-0,"big":9007199254740993,"inexact":1.0000000000000001}}}';
		const parsed = parseJsonRpcLine(Buffer.from(rawLine, "utf8"));
		ok(!(parsed instanceof McpError) && parsed.kind === "response");
		deepStrictEqual((parsed.message.result as { structuredContent: unknown }).structuredContent, {
			z: 0,
			one: 1,
			half: 2.5,
			sci: 100000,
			under: { $literal: "1e-400" },
			over: { $literal: "1e400" },
			negZero: { $literal: "-0" },
			big: { $literal: "9007199254740993" },
			inexact: { $literal: "1.0000000000000001" },
		});
	});

	it("scopes per-request elicitation capability to MRTR requests, enforces elicitation safety bounds, and preserves literal 'Leave unset'", async () => {
		const envelopes: Array<{ method: string; meta: Record<string, unknown> | undefined }> = [];
		let started = false;
		let events: McpTransportEvents | null = null;
		const deliver = (msg: Record<string, unknown>) => {
			const parsed = parseJsonRpcLine(Buffer.from(JSON.stringify(msg), "utf8"));
			if (!(parsed instanceof McpError)) events?.message(parsed);
		};
		const c = createMcpProtocolClient(
			"elicit-scope",
			(e) => {
				events = e;
				return {
					pid: undefined,
					start: async () => {
						started = true;
						return true;
					},
					started: () => started,
					endReported: () => null,
					send: (msg, opts) => {
						opts?.onSent?.();
						const m = msg as { id?: number; method?: string; params?: { _meta?: Record<string, unknown> } };
						if (m.method) envelopes.push({ method: m.method, meta: m.params?._meta });
						if (m.method === "server/discover") {
							queueMicrotask(() =>
								deliver({
									jsonrpc: "2.0",
									id: m.id ?? 1,
									result: {
										resultType: "complete",
										supportedVersions: ["2026-07-28"],
										capabilities: {
											tools: {},
											resources: {},
											prompts: {},
											extensions: { "io.modelcontextprotocol/skills": {} },
										},
										_meta: { "io.modelcontextprotocol/serverInfo": { name: "elicit-scope", version: "1.0" } },
									},
								}),
							);
						} else if (m.method === "skills/list") {
							queueMicrotask(() =>
								deliver({
									jsonrpc: "2.0",
									id: m.id ?? 2,
									result: { skills: [] },
								}),
							);
						} else if (m.method === "resources/read" || m.method === "prompts/get") {
							const p = (m.params ?? {}) as Record<string, unknown>;
							const responses = p.inputResponses as
								| Record<string, { action?: string; content?: { note?: string } }>
								| undefined;
							if (responses === undefined) {
								queueMicrotask(() =>
									deliver({
										jsonrpc: "2.0",
										id: m.id ?? 2,
										result: {
											resultType: "input_required",
											requestState: `tok:${m.method}`,
											inputRequests: {
												q1: {
													method: "elicitation/create",
													params: {
														mode: "form",
														message: "Provide note",
														requestedSchema: {
															type: "object",
															properties: { note: { type: "string" } },
															required: ["note"],
														},
													},
												},
											},
										},
									}),
								);
							} else {
								strictEqual(p.requestState, `tok:${m.method}`);
								const note = responses.q1?.content?.note ?? "";
								queueMicrotask(() =>
									deliver({
										jsonrpc: "2.0",
										id: m.id ?? 2,
										result:
											m.method === "resources/read"
												? { resultType: "complete", contents: [{ uri: "skill://a", text: `read:${note}` }] }
												: {
														resultType: "complete",
														messages: [{ role: "user", content: { type: "text", text: `prompt:${note}` } }],
													},
									}),
								);
							}
						} else if (m.method === "tools/call") {
							queueMicrotask(() =>
								deliver({
									jsonrpc: "2.0",
									id: m.id ?? 3,
									result: { resultType: "complete", content: [{ type: "text", text: "ok" }] },
								}),
							);
						}
						return { kind: "queued" };
					},
					withdraw: () => {},
					close: async () => ({ complete: true }),
					killOwnedOnExit: () => {},
					stderrTail: () => "",
					teardown: () => ({ complete: true }),
				};
			},
			{ elicitation: async () => ({ action: "accept", content: { note: "ok-mrtr" } }) },
		);
		clients.push(c);
		await c.initialize();
		const skills = c.skills();
		ok(skills !== null);
		await skills.listSkills(undefined);
		const readRes = await c.readResource("skill://a");
		const firstRead = readRes.contents[0];
		strictEqual(firstRead !== undefined && "text" in firstRead ? firstRead.text : "", "read:ok-mrtr");
		const promptRes = await c.getPrompt("p1", {});
		const firstPrompt = promptRes.messages[0]?.content;
		strictEqual(firstPrompt?.type === "text" ? firstPrompt.text : "", "prompt:ok-mrtr");
		await c.callTool("go", {});
		const listCaps = (envelopes.find((e) => e.method === "skills/list")?.meta?.[
			"io.modelcontextprotocol/clientCapabilities"
		] ?? {}) as Record<string, unknown>;
		const readCaps = (envelopes.find((e) => e.method === "resources/read")?.meta?.[
			"io.modelcontextprotocol/clientCapabilities"
		] ?? {}) as Record<string, unknown>;
		const promptCaps = (envelopes.find((e) => e.method === "prompts/get")?.meta?.[
			"io.modelcontextprotocol/clientCapabilities"
		] ?? {}) as Record<string, unknown>;
		const callCaps = (envelopes.find((e) => e.method === "tools/call")?.meta?.[
			"io.modelcontextprotocol/clientCapabilities"
		] ?? {}) as Record<string, unknown>;
		strictEqual(listCaps.elicitation, undefined, "non-MRTR skills/list must not advertise elicitation");
		ok(readCaps.elicitation !== undefined, "MRTR resources/read advertises elicitation when wired");
		ok(promptCaps.elicitation !== undefined, "MRTR prompts/get advertises elicitation when wired");
		ok(callCaps.elicitation !== undefined, "MRTR tools/call advertises elicitation when wired");

		// Encoded URL length > 2048 must be rejected; punycode warning stays bounded <= 512 chars.
		const wideUrl = parseElicitationRequest(
			{
				mode: "url",
				message: "Sign in",
				elicitationId: "e-wide",
				url: `https://example.com/${"é".repeat(400)}`,
			},
			false,
		);
		strictEqual(wideUrl.kind, "declined");
		const longPunycodeHost = `${Array.from({ length: 40 }, () => "xn--bcher-kva").join(".")}.example`;
		const punyUrl = parseElicitationRequest(
			{
				mode: "url",
				message: "Sign in",
				elicitationId: "e-puny",
				url: `https://${longPunycodeHost}/login`,
			},
			false,
		);
		ok(punyUrl.kind === "ok" && punyUrl.request.mode === "url");
		ok(punyUrl.request.warnings.length > 0);
		ok(punyUrl.request.warnings.every((w) => w.length <= 512));

		// Contradictory bounds are rejected; invalid/control defaults are ignored; whitespace URIs fail validation.
		for (const badProp of [
			{ type: "string", minLength: 5, maxLength: 3 },
			{ type: "number", minimum: 10, maximum: 5 },
			{ type: "integer", minimum: 0.2, maximum: 0.8 },
			{ type: "array", items: { enum: ["a", "b"] }, minItems: 3, maxItems: 2 },
			{ type: "array", items: { enum: ["a", "b"] }, minItems: 3 },
		]) {
			const bad = parseElicitationRequest(
				{
					message: "Provide",
					requestedSchema: { type: "object", properties: { x: badProp } },
				},
				false,
			);
			strictEqual(bad.kind, "declined", `contradictory schema must be rejected: ${JSON.stringify(badProp)}`);
		}
		const form = parseElicitationRequest(
			{
				message: "Provide",
				requestedSchema: {
					type: "object",
					properties: {
						note: { type: "string", default: "ok\u202ebad" },
						link: { type: "string", format: "uri", default: "not a uri" },
					},
				},
			},
			false,
		);
		ok(form.kind === "ok" && form.request.mode === "form");
		strictEqual(form.request.fields[0]?.default, undefined);
		strictEqual(form.request.fields[1]?.default, undefined);
		strictEqual(formContentErrors(form.request, { link: " https://example.com" }).length, 1);

		// Typing literal "Leave unset" into an optional string field (where ask_user sets value) must keep the text.
		const optForm = parseElicitationRequest(
			{
				message: "Optional note",
				requestedSchema: { type: "object", properties: { note: { type: "string" } } },
			},
			false,
		);
		ok(optForm.kind === "ok" && optForm.request.mode === "form");
		let step = 0;
		const host = askUserElicitationHost(async (questions) => {
			step += 1;
			if (step === 1) {
				return {
					answers: [{ question: questions[0]?.question ?? "", answer: "Leave unset", value: "Leave unset" }],
				};
			}
			return { answers: [{ question: questions[0]?.question ?? "", answer: "Accept", options: ["Accept"] }] };
		});
		const outcome = await host("s", optForm.request, {
			signal: new AbortController().signal,
			awaitCompletion: false,
			consented: false,
		});
		deepStrictEqual(outcome, { action: "accept", content: { note: "Leave unset" } });
	});

	it("checks date and date-time fields numerically without Date.parse", () => {
		const form = parseElicitationRequest(
			{
				message: "When",
				requestedSchema: {
					type: "object",
					properties: {
						on: { type: "string", format: "date" },
						at: { type: "string", format: "date-time" },
					},
				},
			},
			false,
		);
		ok(form.kind === "ok" && form.request.mode === "form");
		deepStrictEqual(formContentErrors(form.request, { on: "0099-01-01" }), []);
		deepStrictEqual(formContentErrors(form.request, { on: "2024-02-29" }), []);
		strictEqual(formContentErrors(form.request, { on: "2026-02-30" }).length, 1);
		strictEqual(formContentErrors(form.request, { on: "1900-02-29" }).length, 1);
		deepStrictEqual(formContentErrors(form.request, { at: "2026-07-28 09:30:00Z" }), []);
		deepStrictEqual(formContentErrors(form.request, { at: "0099-01-01T00:00:00.123+02:30" }), []);
		strictEqual(formContentErrors(form.request, { at: "2026-07-28T24:00:00Z" }).length, 1);
		strictEqual(formContentErrors(form.request, { at: "2026-07-28 09:30:00+25:00" }).length, 1);
		strictEqual(formContentErrors(form.request, { at: "2026-07-28T09:30:00+02:60" }).length, 1);
	});

	it("ignores bare list_changed on modern servers, keeps live clients alive on listResources abort, and omits empty getPrompt arguments", async () => {
		let events: McpTransportEvents | null = null;
		let started = false;
		const sent: Array<Record<string, unknown>> = [];
		const deliver = (payload: Record<string, unknown>): void => {
			const frame = parseJsonRpcLine(Buffer.from(JSON.stringify(payload), "utf8"));
			ok(!(frame instanceof McpError));
			events?.message(frame);
		};
		let holdResources = false;
		const c = createMcpProtocolClient(
			"inmem-r4",
			(e) => {
				events = e;
				return {
					pid: undefined,
					start: async () => {
						started = true;
						return true;
					},
					started: () => started,
					endReported: () => null,
					send: (message, opts) => {
						const record = message as unknown as Record<string, unknown>;
						sent.push(record);
						opts?.onSent?.();
						const method = "method" in message ? message.method : undefined;
						const id = "id" in message ? message.id : undefined;
						if (method === "server/discover") {
							queueMicrotask(() =>
								deliver({
									jsonrpc: "2.0",
									id,
									result: {
										resultType: "complete",
										supportedVersions: ["2026-07-28"],
										capabilities: {
											tools: { listChanged: true },
											resources: { listChanged: true },
											prompts: { listChanged: true },
										},
										_meta: { "io.modelcontextprotocol/serverInfo": { name: "modern-r4", version: "1.0" } },
									},
								}),
							);
						} else if (method === "ping") {
							queueMicrotask(() => deliver({ jsonrpc: "2.0", id, result: {} }));
						} else if (method === "resources/list") {
							if (!holdResources) {
								queueMicrotask(() =>
									deliver({
										jsonrpc: "2.0",
										id,
										result: { resultType: "complete", resources: [{ uri: "file:///a", name: "a" }] },
									}),
								);
							}
						} else if (method === "resources/templates/list") {
							queueMicrotask(() =>
								deliver({
									jsonrpc: "2.0",
									id,
									result: { resultType: "complete", resourceTemplates: [] },
								}),
							);
						} else if (method === "prompts/get") {
							queueMicrotask(() =>
								deliver({
									jsonrpc: "2.0",
									id,
									result: {
										resultType: "complete",
										messages: [{ role: "user", content: { type: "text", text: "ok" } }],
									},
								}),
							);
						}
						return { kind: "queued" };
					},
					withdraw: () => {},
					close: async () => ({ complete: true }),
					killOwnedOnExit: () => {},
					stderrTail: () => "",
					teardown: () => ({ complete: true }),
				};
			},
			{},
		);
		clients.push(c);
		await c.initialize();
		const notified: string[] = [];
		c.onListChanged((kind) => notified.push(kind));

		// Bare (unsubscribed) list_changed notifications on a 2026-07-28 server must be ignored.
		deliver({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
		deliver({ jsonrpc: "2.0", method: "notifications/resources/list_changed" });
		deliver({ jsonrpc: "2.0", method: "notifications/prompts/list_changed" });
		strictEqual(c.toolsChanged(), false);
		strictEqual(c.listChanged("resources"), false);
		strictEqual(c.listChanged("prompts"), false);
		deepStrictEqual(notified, []);

		// Aborting a single listResources call cancels only that request and leaves the client ready.
		holdResources = true;
		const controller = new AbortController();
		const pending = c.listResources(controller.signal);
		setTimeout(() => controller.abort(), 15);
		await rejectsWithCode(pending, "aborted");
		strictEqual(c.state().status, "ready");
		holdResources = false;
		strictEqual((await c.listResources()).resources[0]?.uri, "file:///a");

		// getPrompt with empty arguments omits the arguments property on the wire.
		await c.getPrompt("brief", {});
		const promptReq = sent.find((m) => m.method === "prompts/get");
		ok(promptReq);
		strictEqual("arguments" in (promptReq.params as Record<string, unknown>), false);
	});
});
