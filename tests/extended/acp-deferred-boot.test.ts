// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, ok, rejects, strictEqual } from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { serveDeferredAcp } from "../../src/acp/deferred-boot.js";
import { createAcpHandshake } from "../../src/acp/server-handshake.js";
import { createStdioServerTransport, createStdioTransport } from "../../src/acp/transport.js";
import { makeScratchHome } from "../harness/scratch-env.js";

test("ACP binds the first session cwd before boot and refuses a different later cwd", async () => {
	const launch = process.cwd();
	const root = mkdtempSync(join(tmpdir(), "acp-deferred-root-"));
	const other = mkdtempSync(join(tmpdir(), "acp-deferred-other-"));
	const input = new PassThrough();
	const output = new PassThrough();
	const responses = new Map<number, Record<string, unknown>>();
	let buffer = "";
	output.setEncoding("utf8");
	output.on("data", (chunk: string) => {
		buffer += chunk;
		for (;;) {
			const newline = buffer.indexOf("\n");
			if (newline < 0) break;
			const row = JSON.parse(buffer.slice(0, newline)) as Record<string, unknown>;
			buffer = buffer.slice(newline + 1);
			if (typeof row.id === "number") responses.set(row.id, row);
		}
	});
	const transport = createStdioServerTransport({ input, output });
	const handshake = createAcpHandshake({
		version: "test",
		session: true,
		loadSession: true,
		settings: true,
		providers: true,
		steer: true,
		dispatch: true,
		toolRegistry: true,
		bus: true,
	});
	const seen: string[] = [];
	let markStarted!: () => void;
	let release!: () => void;
	const started = new Promise<void>((resolve) => {
		markStarted = resolve;
	});
	const released = new Promise<void>((resolve) => {
		release = resolve;
	});
	const done = serveDeferredAcp({
		transport,
		handshake,
		launchCwd: launch,
		boot: async (cwd, ready) => {
			seen.push(cwd);
			strictEqual(process.cwd(), realpathSync(root));
			markStarted();
			await released;
			transport.onRequest("session/new", () => ({ sessionId: "bound" }));
			transport.onRequest("session/list", () => ({ sessions: [] }));
			ready();
			return 0;
		},
	});
	const send = (id: number, method: string, params: unknown) => {
		input.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
	};
	const response = async (id: number): Promise<Record<string, unknown>> => {
		for (let tries = 0; tries < 300; tries += 1) {
			const value = responses.get(id);
			if (value) return value;
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		throw new Error(`missing ACP response ${id}`);
	};
	try {
		send(1, "initialize", { protocolVersion: 1 });
		const initialized = await response(1);
		strictEqual((initialized.result as { protocolVersion: number }).protocolVersion, 1);
		deepStrictEqual(seen, []);
		send(5, "session/new", { cwd: "./", mcpServers: [] });
		strictEqual(((await response(5)).error as { code: number }).code, -32602);
		deepStrictEqual(seen, []);
		send(2, "session/new", { cwd: root, mcpServers: [] });
		send(3, "session/list", {});
		await started;
		ok(!responses.has(2));
		ok(!responses.has(3));
		release();
		strictEqual((await response(2)).result && ((await response(2)).result as { sessionId: string }).sessionId, "bound");
		deepStrictEqual((await response(3)).result, { sessions: [] });
		deepStrictEqual(seen, [realpathSync(root)]);
		send(4, "session/new", { cwd: other, mcpServers: [] });
		const mismatch = await response(4);
		strictEqual((mismatch.error as { code: number }).code, -32602);
		strictEqual((mismatch.error as { message: string }).message.includes(realpathSync(root)), true);
	} finally {
		release();
		transport.close();
		await done;
		process.chdir(launch);
		rmSync(root, { recursive: true, force: true });
		rmSync(other, { recursive: true, force: true });
	}
});

// Every request below waits for its answer with no clock of its own. A cold tsx
// boot answered initialize in 3.3s idle and 49s at a thirteenth of one core, and
// stdin stays paused until the handlers exist, so a slow answer is never a lost
// frame. The test timeout bounds a real hang: its abort kills both children, the
// close rejects whatever is pending, and `finally` still runs.
test("ACP CLI boots the workspace named by its first session", { timeout: 300_000 }, async (t) => {
	const scratch = makeScratchHome("acp-deferred-cli-");
	const launch = join(scratch.dir, "launch");
	const project = join(scratch.dir, "project");
	mkdirSync(launch);
	mkdirSync(project);
	const cli = join(new URL("../..", import.meta.url).pathname, "dist", "cli", "index.js");
	const child = createStdioTransport(process.execPath, [cli, "--no-context-files", "--no-skills", "acp"], {
		cwd: launch,
		env: Object.fromEntries(
			Object.entries({ ...process.env, ...scratch.env, NODE_ENV: "test" }).filter(
				(entry): entry is [string, string] => entry[1] !== undefined,
			),
		),
	});
	t.signal.addEventListener("abort", () => void child.forceTerminate(), { once: true });
	try {
		const init = await child.request<{ protocolVersion: number; agentCapabilities: Record<string, unknown> }>(
			"initialize",
			{ protocolVersion: 1 },
		);
		strictEqual(init.protocolVersion, 1);
		const eager = createStdioTransport(
			process.execPath,
			[cli, "--no-context-files", "--no-skills", "acp", "--cwd", project],
			{
				cwd: launch,
				env: Object.fromEntries(
					Object.entries({ ...process.env, ...scratch.env, NODE_ENV: "test" }).filter(
						(entry): entry is [string, string] => entry[1] !== undefined,
					),
				),
			},
		);
		t.signal.addEventListener("abort", () => void eager.forceTerminate(), { once: true });
		try {
			const eagerInit = await eager.request<{ agentCapabilities: Record<string, unknown> }>("initialize", {
				protocolVersion: 1,
			});
			const normalized = (capabilities: Record<string, unknown>) => {
				const copy = structuredClone(capabilities);
				const metadata = copy._meta as Record<string, unknown>;
				const events = metadata["pancode/events"] as Record<string, unknown>;
				delete events.workspaceInstanceId;
				return copy;
			};
			deepStrictEqual(normalized(init.agentCapabilities), normalized(eagerInit.agentCapabilities));
			for (const params of [{ mcpServers: [] }, { cwd: launch, mcpServers: [] }]) {
				await rejects(eager.request("session/new", params));
			}
		} finally {
			await eager.forceTerminate();
		}
		const created = await child.request<{ sessionId: string }>("session/new", { cwd: project, mcpServers: [] });
		ok(created.sessionId);
		const listed = await child.request<{ sessions: Array<{ sessionId: string; cwd: string }> }>("session/list", {});
		// A session with no model turn is not offered for resume (293d79610), so the
		// fresh one is absent. The refusal below is what proves the boot bound `project`.
		strictEqual(
			listed.sessions.some((row) => row.sessionId === created.sessionId),
			false,
		);
		await rejects(
			child.request("session/new", { cwd: launch, mcpServers: [] }),
			(error: unknown) => error instanceof Error && error.message.includes(project),
		);
		await child.request("session/close", { sessionId: created.sessionId });
	} finally {
		await child.forceTerminate();
		scratch.cleanup();
	}
});

test("ACP first unfiltered session list binds the launch directory", async () => {
	const launch = process.cwd();
	const input = new PassThrough();
	const output = new PassThrough();
	let observed = "";
	output.setEncoding("utf8");
	output.on("data", (chunk: string) => {
		observed += chunk;
	});
	const transport = createStdioServerTransport({ input, output });
	const handshake = createAcpHandshake({
		session: true,
		loadSession: true,
		settings: true,
		providers: true,
		steer: true,
		dispatch: true,
		toolRegistry: true,
		bus: true,
	});
	let bootRoot: string | null = null;
	const done = serveDeferredAcp({
		transport,
		handshake,
		launchCwd: launch,
		boot: async (cwd, ready) => {
			bootRoot = cwd;
			transport.onRequest("session/list", () => ({ sessions: [] }));
			ready();
			return 0;
		},
	});
	try {
		input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } })}\n`);
		input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session/list", params: {} })}\n`);
		for (let tries = 0; tries < 300 && !observed.includes('"id":2'); tries += 1) {
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		strictEqual(bootRoot, realpathSync(launch));
		ok(observed.includes('"sessions":[]'), observed);
	} finally {
		transport.close();
		await done;
	}
});

test("ACP preboot logout keeps the workspace unbound", async () => {
	const input = new PassThrough();
	const output = new PassThrough();
	let observed = "";
	output.setEncoding("utf8");
	output.on("data", (chunk: string) => {
		observed += chunk;
	});
	const transport = createStdioServerTransport({ input, output });
	const handshake = createAcpHandshake({
		session: true,
		loadSession: true,
		settings: true,
		providers: true,
		steer: true,
		dispatch: true,
		toolRegistry: true,
		bus: true,
	});
	let booted = false;
	const done = serveDeferredAcp({
		transport,
		handshake,
		launchCwd: process.cwd(),
		boot: async (_cwd, ready) => {
			booted = true;
			ready();
			return 0;
		},
	});
	try {
		for (const [id, method, params] of [
			[1, "initialize", { protocolVersion: 1 }],
			[2, "authenticate", { methodId: "unknown" }],
			[3, "logout", {}],
		] as const) {
			input.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
		}
		for (let tries = 0; tries < 300 && !observed.includes('"id":3'); tries += 1) {
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		const rows = observed
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as { id: number; error?: { code: number } });
		strictEqual(rows.find((row) => row.id === 2)?.error?.code, -32602);
		// PanCode advertises no logout capability, so a preboot logout is an unknown method.
		strictEqual(rows.find((row) => row.id === 3)?.error?.code, -32601);
		strictEqual(booted, false);
	} finally {
		transport.close();
		await done;
	}
});

test("ACP failed deferred boot answers the first and subsequent workspace requests", async () => {
	for (const throws of [false, true]) {
		const input = new PassThrough();
		const output = new PassThrough();
		const rows: Array<{ id: number; error?: { code: number } }> = [];
		output.setEncoding("utf8");
		output.on("data", (line: string) => rows.push(JSON.parse(line)));
		const transport = createStdioServerTransport({ input, output });
		let boots = 0;
		const done = serveDeferredAcp({
			transport,
			handshake: createAcpHandshake({
				session: true,
				loadSession: false,
				settings: false,
				providers: false,
				steer: false,
				dispatch: false,
				toolRegistry: false,
				bus: false,
			}),
			launchCwd: process.cwd(),
			pinned: true,
			boot: async () => {
				boots += 1;
				if (throws) throw new Error("boot failed");
				return 1;
			},
		});
		const settled = done.catch(() => 1);
		try {
			for (const [id, method, params] of [
				[1, "initialize", { protocolVersion: 1 }],
				[2, "session/new", { cwd: process.cwd(), mcpServers: [] }],
				[3, "session/new", { cwd: process.cwd(), mcpServers: [] }],
			] as const) {
				input.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
				for (let tries = 0; tries < 100 && !rows.some((row) => row.id === id); tries += 1) {
					await new Promise((resolve) => setTimeout(resolve, 10));
				}
			}
			strictEqual(rows.find((row) => row.id === 2)?.error?.code, -32603);
			strictEqual(rows.find((row) => row.id === 3)?.error?.code, -32603);
			strictEqual(boots, 1);
		} finally {
			transport.close();
			await settled;
		}
	}
});

/**
 * A deferred boot whose dispatch engine loads by hand. Its session/prompt and session/set_model handlers record each
 * run; `events` interleaves those runs with each answer the client reads and the moment the engine load starts.
 */
function deferredEngine(
	load: () => Promise<void>,
	options: { beforeReady?: Promise<void>; onAnswer?: (id: number, closeNow: () => void) => void } = {},
) {
	const input = new PassThrough();
	const output = new PassThrough();
	const rows = new Map<number, { result?: unknown; error?: { code: number; message: string; data?: unknown } }>();
	const events: string[] = [];
	const diagnostics: string[] = [];
	const transport = createStdioServerTransport({ input, output });
	output.setEncoding("utf8");
	output.on("data", (chunk: string) => {
		for (const line of chunk.trim().split("\n")) {
			const row = JSON.parse(line) as { id: number; result?: unknown; error?: { code: number; message: string } };
			rows.set(row.id, row);
			events.push(`answer:${row.id}`);
			options.onAnswer?.(row.id, () => transport.close());
		}
	});
	const done = serveDeferredAcp({
		transport,
		handshake: createAcpHandshake({
			session: true,
			loadSession: true,
			settings: false,
			providers: false,
			steer: false,
			dispatch: true,
			toolRegistry: false,
			bus: false,
		}),
		launchCwd: process.cwd(),
		diagnostic: (line) => diagnostics.push(line),
		boot: async (_cwd, ready) => {
			await options.beforeReady;
			transport.onRequest("session/new", () => ({ sessionId: "s1" }));
			transport.onRequest("session/load", () => ({ sessionId: "s1" }));
			transport.onRequest("session/prompt", (params) => {
				events.push(`prompt:${(params as { sessionId: string }).sessionId}`);
				return { stopReason: "end_turn" };
			});
			transport.onRequest("session/set_model", () => {
				events.push("set_model");
				return {};
			});
			ready(async () => {
				events.push("load");
				await load();
			});
			return 0;
		},
	});
	const send = (id: number | null, method: string, params: unknown) =>
		input.write(`${JSON.stringify({ jsonrpc: "2.0", ...(id === null ? {} : { id }), method, params })}\n`);
	const response = async (id: number) => {
		for (let tries = 0; tries < 300; tries += 1) {
			const row = rows.get(id);
			if (row) return row;
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		throw new Error(`missing ACP response ${id}`);
	};
	const bind = async () => {
		send(1, "initialize", { protocolVersion: 1 });
		await response(1);
		send(2, "session/new", { cwd: process.cwd(), mcpServers: [] });
		await response(2);
		for (let tries = 0; tries < 300 && !events.includes("load"); tries += 1) {
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
	};
	const close = async () => {
		transport.close();
		await done;
	};
	return { rows, events, diagnostics, send, response, bind, close, done };
}

function heldLoad() {
	let release!: () => void;
	let fail!: (error: unknown) => void;
	const loaded = new Promise<void>((resolve, reject) => {
		release = resolve;
		fail = reject;
	});
	return { load: () => loaded, release, fail };
}

test("ACP binds before the deferred dispatch engine loads and holds later requests for it in order", async () => {
	const engine = heldLoad();
	const acp = deferredEngine(engine.load);
	try {
		await acp.bind();
		deepStrictEqual(acp.events, ["answer:1", "answer:2", "load"]);
		acp.send(3, "session/prompt", { sessionId: "s1", prompt: [] });
		acp.send(4, "session/set_model", { sessionId: "s1", modelId: "m" });
		await new Promise((resolve) => setTimeout(resolve, 30));
		ok(!acp.rows.has(3) && !acp.rows.has(4));
		engine.release();
		deepStrictEqual((await acp.response(3)).result, { stopReason: "end_turn" });
		await acp.response(4);
		deepStrictEqual(acp.events.slice(3), ["prompt:s1", "set_model", "answer:3", "answer:4"]);
		acp.send(5, "session/prompt", { sessionId: "s1", prompt: [] });
		deepStrictEqual((await acp.response(5)).result, { stopReason: "end_turn" });
	} finally {
		engine.release();
		await acp.close();
	}
});

test("ACP session/cancel ends a prompt held for the dispatch engine before it ever runs", async () => {
	const engine = heldLoad();
	const acp = deferredEngine(engine.load);
	try {
		await acp.bind();
		acp.send(3, "session/prompt", { sessionId: "s1", prompt: [] });
		acp.send(4, "session/prompt", { sessionId: "s2", prompt: [] });
		acp.send(5, "session/prompt", { sessionId: "s3", prompt: [] });
		// Another session's cancel, and a context operation's cancel, leave these prompts held.
		acp.send(null, "session/cancel", { sessionId: "s2", _meta: { "pancode/context": { operationId: "op" } } });
		acp.send(null, "session/cancel", { sessionId: "s1" });
		acp.send(6, "_pancode/session/cancel", { sessionId: "s3" });
		deepStrictEqual((await acp.response(3)).result, { stopReason: "cancelled" });
		deepStrictEqual((await acp.response(5)).result, { stopReason: "cancelled" });
		ok(!acp.rows.has(4));
		engine.release();
		deepStrictEqual((await acp.response(4)).result, { stopReason: "end_turn" });
		deepStrictEqual(
			acp.events.filter((event) => event.startsWith("prompt:")),
			["prompt:s2"],
		);
	} finally {
		engine.release();
		await acp.close();
	}
});

test("ACP fails closed when the deferred dispatch engine does not load", async () => {
	const engine = heldLoad();
	const acp = deferredEngine(engine.load);
	try {
		await acp.bind();
		acp.send(3, "session/prompt", { sessionId: "s1", prompt: [] });
		engine.fail(new Error("engine fixture failure at /private/path"));
		acp.send(4, "session/set_model", { sessionId: "s1", modelId: "m" });
		for (const id of [3, 4]) {
			const { error } = await acp.response(id);
			strictEqual(error?.code, -32603);
			ok(error?.message.includes("dispatch engine failed to load"), error?.message);
			ok(!JSON.stringify(error).includes("/private/path"));
			ok(JSON.stringify(error).includes("dispatch_engine_failed"));
		}
		ok(!acp.events.some((event) => event.startsWith("prompt:") || event === "set_model"));
		deepStrictEqual(acp.diagnostics, ["dispatch engine failed to load: engine fixture failure at /private/path"]);
	} finally {
		await acp.close();
	}
});

test("ACP skips the deferred dispatch engine load when the transport closes during or right after binding", async () => {
	// Closing right as session/new answers cancels the pending setImmediate before loadDispatchEngine runs.
	const afterBind = deferredEngine(
		async () => {
			throw new Error("dispatch stopped before its engine loaded");
		},
		{
			onAnswer: (id, closeNow) => {
				if (id === 2) closeNow();
			},
		},
	);
	try {
		afterBind.send(1, "initialize", { protocolVersion: 1 });
		await afterBind.response(1);
		afterBind.send(2, "session/new", { cwd: process.cwd(), mcpServers: [] });
		await afterBind.response(2);
		await afterBind.done;
		await new Promise((resolve) => setImmediate(resolve));
		await new Promise((resolve) => setImmediate(resolve));
		ok(!afterBind.events.includes("load"));
		deepStrictEqual(afterBind.diagnostics, []);
	} finally {
		await afterBind.close();
	}

	// Closing while boot is still running leaves the deferred engine unscheduled once ready settles.
	let finishBoot!: () => void;
	const bootGate = new Promise<void>((resolve) => {
		finishBoot = resolve;
	});
	const duringBoot = deferredEngine(
		async () => {
			throw new Error("dispatch stopped before its engine loaded");
		},
		{ beforeReady: bootGate },
	);
	try {
		duringBoot.send(1, "initialize", { protocolVersion: 1 });
		await duringBoot.response(1);
		duringBoot.send(2, "session/new", { cwd: process.cwd(), mcpServers: [] });
		await new Promise((resolve) => setImmediate(resolve));
		const closing = duringBoot.close();
		finishBoot();
		await closing;
		await new Promise((resolve) => setImmediate(resolve));
		await new Promise((resolve) => setImmediate(resolve));
		ok(!duringBoot.events.includes("load"));
		deepStrictEqual(duringBoot.diagnostics, []);
	} finally {
		finishBoot();
		await duringBoot.close();
	}
});

test("ACP session/cancel ends a pipelined prompt held behind session/load before boot finishes", async () => {
	let finishBoot!: () => void;
	const bootGate = new Promise<void>((resolve) => {
		finishBoot = resolve;
	});
	const engine = heldLoad();
	const acp = deferredEngine(engine.load, { beforeReady: bootGate });
	try {
		acp.send(1, "initialize", { protocolVersion: 1 });
		await acp.response(1);
		acp.send(2, "session/load", { sessionId: "s1", cwd: process.cwd(), mcpServers: [] });
		acp.send(3, "session/prompt", { sessionId: "s1", prompt: [] });
		acp.send(4, "session/prompt", { sessionId: "s2", prompt: [] });
		acp.send(5, "session/set_model", { sessionId: "s2", modelId: "m" });
		acp.send(null, "session/cancel", { sessionId: "s1" });
		deepStrictEqual((await acp.response(3)).result, { stopReason: "cancelled" });
		ok(!acp.rows.has(2) && !acp.rows.has(4) && !acp.rows.has(5));
		finishBoot();
		await acp.response(2);
		for (let tries = 0; tries < 300 && !acp.events.includes("load"); tries += 1) {
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		ok(!acp.rows.has(4) && !acp.rows.has(5));
		engine.release();
		deepStrictEqual((await acp.response(4)).result, { stopReason: "end_turn" });
		await acp.response(5);
		deepStrictEqual(
			acp.events.filter((event) => event.startsWith("prompt:") || event === "set_model"),
			["prompt:s2", "set_model"],
		);
	} finally {
		finishBoot();
		engine.release();
		await acp.close();
	}
});

test("ACP never invokes booting or held requests after transport close", async () => {
	// Case 1: transport closes while boot is still running, with pipelined requests held at bootGate.
	let finishBoot!: () => void;
	const bootGate = new Promise<void>((resolve) => {
		finishBoot = resolve;
	});
	const bootInput = new PassThrough();
	const bootOutput = new PassThrough();
	const bootTransport = createStdioServerTransport({ input: bootInput, output: bootOutput });
	const bootInvoked: string[] = [];
	const bootDiagnostics: string[] = [];
	const bootDone = serveDeferredAcp({
		transport: bootTransport,
		handshake: createAcpHandshake({
			session: true,
			loadSession: true,
			settings: false,
			providers: false,
			steer: false,
			dispatch: true,
			toolRegistry: false,
			bus: false,
		}),
		launchCwd: process.cwd(),
		diagnostic: (line) => bootDiagnostics.push(line),
		boot: async (_cwd, ready) => {
			await bootGate;
			bootTransport.onRequest("session/new", () => {
				bootInvoked.push("session/new");
				return { sessionId: "s1" };
			});
			bootTransport.onRequest("session/prompt", () => {
				bootInvoked.push("session/prompt");
				return { stopReason: "end_turn" };
			});
			bootTransport.onRequest("session/set_model", () => {
				bootInvoked.push("session/set_model");
				return {};
			});
			ready(async () => {
				bootInvoked.push("load");
			});
			return 0;
		},
	});
	try {
		bootInput.write(
			`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } })}\n`,
		);
		bootInput.write(
			`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: process.cwd(), mcpServers: [] } })}\n`,
		);
		bootInput.write(
			`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "session/prompt", params: { sessionId: "s1", prompt: [] } })}\n`,
		);
		bootInput.write(
			`${JSON.stringify({ jsonrpc: "2.0", id: 4, method: "session/set_model", params: { sessionId: "s1", modelId: "m" } })}\n`,
		);
		await new Promise((resolve) => setImmediate(resolve));
		bootTransport.close();
		finishBoot();
		await bootDone;
		await new Promise((resolve) => setImmediate(resolve));
		await new Promise((resolve) => setImmediate(resolve));
		deepStrictEqual(bootInvoked, []);
		deepStrictEqual(bootDiagnostics, []);
	} finally {
		finishBoot();
		bootTransport.close();
		await bootDone;
	}

	// Case 2: transport closes while loadDispatchEngine is in flight with held requests, and load then resolves.
	const engine = heldLoad();
	const duringLoad = deferredEngine(engine.load);
	try {
		await duringLoad.bind();
		duringLoad.send(3, "session/prompt", { sessionId: "s1", prompt: [] });
		duringLoad.send(4, "session/set_model", { sessionId: "s1", modelId: "m" });
		await new Promise((resolve) => setImmediate(resolve));
		await duringLoad.close();
		engine.release();
		await new Promise((resolve) => setImmediate(resolve));
		await new Promise((resolve) => setImmediate(resolve));
		ok(!duringLoad.events.some((event) => event.startsWith("prompt:") || event === "set_model"));
		deepStrictEqual(duringLoad.diagnostics, []);
	} finally {
		engine.release();
		await duringLoad.close();
	}
});

test("ACP fails closed when loadDispatchEngine throws synchronously", async () => {
	const input = new PassThrough();
	const output = new PassThrough();
	const rows = new Map<number, { result?: unknown; error?: { code: number; message: string; data?: unknown } }>();
	const diagnostics: string[] = [];
	const transport = createStdioServerTransport({ input, output });
	output.setEncoding("utf8");
	output.on("data", (chunk: string) => {
		for (const line of chunk.trim().split("\n")) {
			const row = JSON.parse(line) as { id: number; result?: unknown; error?: { code: number; message: string } };
			rows.set(row.id, row);
		}
	});
	const done = serveDeferredAcp({
		transport,
		handshake: createAcpHandshake({
			session: true,
			loadSession: false,
			settings: false,
			providers: false,
			steer: false,
			dispatch: true,
			toolRegistry: false,
			bus: false,
		}),
		launchCwd: process.cwd(),
		diagnostic: (line) => diagnostics.push(line),
		boot: async (_cwd, ready) => {
			transport.onRequest("session/new", () => ({ sessionId: "s1" }));
			transport.onRequest("session/prompt", () => ({ stopReason: "end_turn" }));
			ready(() => {
				throw new Error("sync engine failure");
			});
			return 0;
		},
	});
	const response = async (id: number) => {
		for (let tries = 0; tries < 300; tries += 1) {
			const row = rows.get(id);
			if (row) return row;
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		throw new Error(`missing ACP response ${id}`);
	};
	try {
		input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } })}\n`);
		await response(1);
		input.write(
			`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: process.cwd(), mcpServers: [] } })}\n`,
		);
		await response(2);
		input.write(
			`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "session/prompt", params: { sessionId: "s1", prompt: [] } })}\n`,
		);
		const failed = await response(3);
		strictEqual(failed.error?.code, -32603);
		ok(JSON.stringify(failed.error).includes("dispatch_engine_failed"));
		deepStrictEqual(diagnostics, ["dispatch engine failed to load: sync engine failure"]);
	} finally {
		transport.close();
		await done;
	}
});
