// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, doesNotMatch, match, notStrictEqual, ok, strictEqual } from "node:assert/strict";
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { initializeScratchHome } from "../harness/headless-run.js";
import { editSettingsFile, section } from "../harness/openai-compat-fixture.js";
import { dropGeneratedToolEnv, scratchPancodeEnvVars } from "../harness/scratch-env.js";

const ROOT = new URL("../..", import.meta.url).pathname;
const CLI = join(ROOT, "dist", "cli", "index.js");

type Home = { root: string; env: NodeJS.ProcessEnv; cleanup(): void };
type Inbound = { id: number; method: string; params: Record<string, unknown> };
function home(): Home {
	const root = mkdtempSync(join(tmpdir(), "pancode-acp-boundary-"));
	return {
		root,
		env: {
			...process.env,
			NODE_ENV: "test",
			NO_COLOR: "1",
			PANCODE_HOME: root,
			PANCODE_CONFIG_DIR: join(root, "config"),
			PANCODE_DATA_DIR: join(root, "data"),
			PANCODE_STATE_DIR: join(root, "state"),
			PANCODE_CACHE_DIR: join(root, "cache"),
			PANCODE_REQUIRE_HOME_PREFIX: "1",
		},
		cleanup: () => rmSync(root, { recursive: true, force: true }),
	};
}
async function runCli(args: string[], env: NodeJS.ProcessEnv): Promise<number | null> {
	const child = spawn(process.execPath, [CLI, ...args], { cwd: ROOT, env, stdio: "ignore" });
	return new Promise((resolve, reject) => {
		child.once("error", reject);
		child.once("close", resolve);
	});
}
async function runCliWithStderr(
	args: string[],
	env: NodeJS.ProcessEnv,
): Promise<{ code: number | null; stderr: string }> {
	const child = spawn(process.execPath, [CLI, ...args], { cwd: ROOT, env, stdio: ["ignore", "ignore", "pipe"] });
	let stderr = "";
	child.stderr.setEncoding("utf8");
	child.stderr.on("data", (chunk: string) => {
		stderr += chunk;
	});
	return new Promise((resolve, reject) => {
		child.once("error", reject);
		child.once("close", (code) => resolve({ code, stderr }));
	});
}
async function initialize(target: Home): Promise<void> {
	initializeScratchHome(target.root);
}
function seedTarget(target: Home, endpoint: string): void {
	editSettingsFile(join(target.root, "config", "settings.yaml"), (settings) => {
		settings.connections = [
			{
				id: "acp-local",
				runtime: "openai-compat",
				url: endpoint,
				defaultModel: "mock-model",
				wireModels: ["mock-model"],
				lifecycle: "user-managed",
				capabilities: { chat: true, tools: true, toolCallFormat: "openai", contextWindow: 32768, maxTokens: 4096 },
			},
		];
		Object.assign(section(settings, "chat"), { connection: "acp-local", model: "mock-model" });
	});
}
function assistantText(updates: ReadonlyArray<Record<string, unknown>>): string {
	return updates
		.filter((update) => update.sessionUpdate === "agent_message_chunk")
		.map((update) => {
			const content = update.content as { type?: string; text?: string } | undefined;
			return content?.type === "text" ? (content.text ?? "") : "";
		})
		.join("");
}

class AcpClient {
	readonly updates: Array<Record<string, unknown>> = [];
	private nextId = 1;
	private buffer = "";
	private stderr = "";
	private pending = new Map<number, { resolve(value: unknown): void; reject(error: unknown): void }>();
	private inbound: Inbound[] = [];
	private inboundWaiters: Array<(request: Inbound) => void> = [];
	private readonly exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
	constructor(private readonly child: ChildProcessWithoutNullStreams) {
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (text: string) => this.consume(text));
		child.stderr.on("data", (text: string) => {
			this.stderr += text;
		});
		this.exit = new Promise((resolve) => child.once("close", (code, signal) => resolve({ code, signal })));
	}
	assertRunningChild(expectedPid?: number): number {
		const pid = this.child.pid;
		ok(pid !== undefined && Number.isSafeInteger(pid) && pid > 1, "ACP child has an OS process identity");
		if (expectedPid !== undefined) strictEqual(pid, expectedPid, "ACP close/new keeps the same child");
		strictEqual(this.child.exitCode, null, "ACP child has not exited");
		strictEqual(this.child.signalCode, null, "ACP child has not been terminated");
		process.kill(pid, 0);
		return pid;
	}
	private consume(text: string): void {
		this.buffer += text;
		for (;;) {
			const newline = this.buffer.indexOf("\n");
			if (newline === -1) return;
			const line = this.buffer.slice(0, newline);
			this.buffer = this.buffer.slice(newline + 1);
			if (!line.trim()) continue;
			const frame = JSON.parse(line) as Record<string, unknown>;
			if (typeof frame.id === "number" && ("result" in frame || "error" in frame)) {
				const pending = this.pending.get(frame.id);
				if (!pending) continue;
				this.pending.delete(frame.id);
				if (frame.error) pending.reject(frame);
				else pending.resolve(frame.result);
			} else if (typeof frame.id === "number" && typeof frame.method === "string") {
				const request = { id: frame.id, method: frame.method, params: (frame.params ?? {}) as Record<string, unknown> };
				const waiter = this.inboundWaiters.shift();
				if (waiter) waiter(request);
				else this.inbound.push(request);
			} else if (frame.method === "session/update") {
				const params = frame.params as { update?: Record<string, unknown> };
				if (params.update) this.updates.push(params.update);
			}
		}
	}
	request<T>(method: string, params: unknown = {}): Promise<T> {
		const id = this.nextId++;
		this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
		return new Promise<T>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`${method} timed out; stderr=${this.stderr}`));
			}, 20_000);
			this.pending.set(id, {
				resolve: (value) => {
					clearTimeout(timer);
					resolve(value as T);
				},
				reject: (error) => {
					clearTimeout(timer);
					reject(error);
				},
			});
		});
	}
	waitInbound(): Promise<Inbound> {
		const queued = this.inbound.shift();
		if (queued) return Promise.resolve(queued);
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error(`permission request timed out; stderr=${this.stderr}`)), 20_000);
			this.inboundWaiters.push((request) => {
				clearTimeout(timer);
				resolve(request);
			});
		});
	}
	respond(id: number, result: unknown): void {
		this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
	}
	async close(sessionId: string): Promise<void> {
		await this.request("session/close", { sessionId });
		this.child.stdin.end();
		const exited = await this.exit;
		strictEqual(exited.code, 0, this.stderr);
	}
	kill(): void {
		if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill("SIGKILL");
	}
	async killAndWait(): Promise<void> {
		this.kill();
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			await Promise.race([
				this.exit,
				new Promise<never>((_, reject) => {
					timer = setTimeout(() => reject(new Error("ACP child cleanup exceeded 5 seconds")), 5_000);
				}),
			]);
		} finally {
			clearTimeout(timer);
		}
	}
}
function launch(target: Home, project: string): AcpClient {
	return new AcpClient(
		spawn(
			process.execPath,
			[CLI, "--no-context-files", "--no-skills", "acp", "--cwd", project, "--permission-timeout", "10000"],
			{ cwd: target.root, env: target.env, stdio: ["pipe", "pipe", "pipe"] },
		),
	);
}
async function openSession(client: AcpClient, project: string): Promise<string> {
	const initialized = await client.request<{ protocolVersion: number }>("initialize", {
		protocolVersion: 1,
		clientInfo: { name: "smoke", version: "1" },
	});
	strictEqual(initialized.protocolVersion, 1);
	const session = await client.request<{ sessionId: string }>("session/new", { cwd: project, mcpServers: [] });
	return session.sessionId;
}
async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
	let text = "";
	request.setEncoding("utf8");
	for await (const chunk of request) text += chunk;
	return JSON.parse(text) as Record<string, unknown>;
}
async function provider(options: {
	reply: string;
	authorization?: string;
	tool?: boolean;
	toolCallId?: string;
	next?: () => { reply?: string; tool?: { name: string; args: Record<string, unknown> } };
}): Promise<{ server: Server; url: string; requests: Array<Record<string, unknown>> }> {
	const requests: Array<Record<string, unknown>> = [];
	const server = createServer(async (request, response) => {
		if (request.method === "GET" && request.url === "/v1/models") {
			response.writeHead(200, { "content-type": "application/json" });
			response.end(JSON.stringify({ data: [{ id: "mock-model", tools: true }] }));
			return;
		}
		if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
			response.statusCode = 404;
			response.end();
			return;
		}
		if (options.authorization && request.headers.authorization !== options.authorization) {
			response.writeHead(401, { "content-type": "application/json" });
			response.end(JSON.stringify({ error: { message: "Fixture requires its saved credential" } }));
			return;
		}
		const payload = await readBody(request);
		if (payload.stream === false) {
			response.writeHead(200, { "content-type": "application/json" });
			response.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: options.reply } }] }));
			return;
		}
		requests.push(payload);
		const next = options.next?.();
		const messages = payload.messages as Array<{ role?: string }>;
		const callTool = next?.tool !== undefined || (options.tool && !messages.some((message) => message.role === "tool"));
		const delta = callTool
			? {
					role: "assistant",
					tool_calls: [
						{
							index: 0,
							id: options.toolCallId ?? "call-write",
							type: "function",
							function: next?.tool
								? {
										name: next.tool.name,
										arguments: JSON.stringify(next.tool.args),
									}
								: {
										name: "bash",
										arguments: JSON.stringify({
											command: "printf 'from ACP' > note.txt",
											unsandboxed: true,
											unsandboxed_reason: "the sandbox makes the project read-only",
										}),
									},
						},
					],
				}
			: { role: "assistant", content: next?.reply ?? options.reply };
		response.writeHead(200, { "content-type": "text/event-stream" });
		response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`);
		response.write(
			`data: ${JSON.stringify({
				choices: [{ index: 0, delta: {}, finish_reason: callTool ? "tool_calls" : "stop" }],
				usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
			})}\n\n`,
		);
		response.end("data: [DONE]\n\n");
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests };
}
async function closeServer(server: Server): Promise<void> {
	server.closeAllConnections();
	await new Promise<void>((resolve) => server.close(() => resolve()));
}
describe("smoke/ACP stdio boundary", { concurrency: false }, () => {
	it("runs terminal authentication args through interactive Quick Connect", async () => {
		const target = home();
		try {
			const result = await runCliWithStderr(["acp", "auth", "login"], target.env);
			strictEqual(result.code, 2);
			match(result.stderr, /--quick needs a terminal/u);
		} finally {
			target.cleanup();
		}
	});
	it("reports missing service credentials before admission and uses saved auth after reopening", async () => {
		const target = home();
		const fixture = await provider({
			reply: "SAVED_CREDENTIAL_REPLY",
			authorization: "Bearer synthetic-service-test-key",
		});
		let client: AcpClient | undefined;
		try {
			await initialize(target);
			seedTarget(target, fixture.url);
			const settingsPath = join(target.root, "config", "settings.yaml");
			writeFileSync(
				settingsPath,
				readFileSync(settingsPath, "utf8").replace(
					"    runtime: openai-compat",
					"    runtime: openai-compat\n    auth:\n      apiKeyEnvVar: PANCODE_ACP_TEST_ONLY_KEY",
				),
			);
			delete target.env.PANCODE_ACP_TEST_ONLY_KEY;
			delete target.env.OPENAI_API_KEY;
			const project = join(target.root, "project");
			mkdirSync(project);
			client = launch(target, project);
			const sessionId = await openSession(client, project);
			const rejected = await client
				.request("session/prompt", {
					sessionId,
					prompt: [{ type: "text", text: "hi" }],
				})
				.then(
					() => null,
					(error: unknown) =>
						error as { error: { code: number; message: string; data: { _meta: Record<string, Record<string, unknown>> } } },
				);
			ok(rejected);
			strictEqual(rejected.error.code, -32000);
			strictEqual(rejected.error.data._meta["pancode/error"]?.code, "prompt_not_admitted");
			strictEqual(rejected.error.data._meta["pancode/error"]?.reason, "authentication-required");
			doesNotMatch(JSON.stringify(rejected), /PANCODE_ACP_TEST_ONLY_KEY|settings.yaml|credentials.yaml/);
			for (const update of client.updates) {
				if (update.sessionUpdate === "available_commands_update") continue;
				deepStrictEqual(update, {
					sessionUpdate: "session_info_update",
					_meta: { "pancode/memory": { state: "off" } },
				});
			}
			strictEqual(fixture.requests.length, 0);
			await client.close(sessionId);
			strictEqual(await runCli(["auth", "login", "acp-local", "--api-key", "synthetic-service-test-key"], target.env), 0);
			client = launch(target, project);
			await client.request("initialize", { protocolVersion: 1 });
			await client.request("session/load", { sessionId, cwd: project, mcpServers: [] });
			const turn = await client.request<{ stopReason: string }>("session/prompt", {
				sessionId,
				prompt: [{ type: "text", text: "hi" }],
			});
			strictEqual(turn.stopReason, "end_turn");
			match(assistantText(client.updates), /SAVED_CREDENTIAL_REPLY/);
			doesNotMatch(JSON.stringify(client.updates), /synthetic-service-test-key/);
			strictEqual(fixture.requests.length, 1);
			await client.close(sessionId);
		} finally {
			await client?.killAndWait();
			await closeServer(fixture.server);
			target.cleanup();
		}
	});

	it("serves a real text turn and rejects an unadmitted prompt before updates", async () => {
		const configured = home();
		const empty = home();
		const fixture = await provider({ reply: "ACP_TEXT_REPLY" });
		let textClient: AcpClient | undefined;
		let emptyClient: AcpClient | undefined;
		try {
			await initialize(configured);
			seedTarget(configured, fixture.url);
			const project = join(configured.root, "project");
			mkdirSync(project);
			textClient = launch(configured, project);
			const sessionId = await openSession(textClient, project);
			const turn = await textClient.request<{ stopReason: string }>("session/prompt", {
				sessionId,
				prompt: [{ type: "text", text: "say it" }],
			});
			strictEqual(turn.stopReason, "end_turn");
			match(assistantText(textClient.updates), /ACP_TEXT_REPLY/u);
			await textClient.close(sessionId);

			await initialize(empty);
			const emptyProject = join(empty.root, "project");
			mkdirSync(emptyProject);
			emptyClient = launch(empty, emptyProject);
			const emptySession = await openSession(emptyClient, emptyProject);
			const rejected = await emptyClient
				.request("session/prompt", { sessionId: emptySession, prompt: [{ type: "text", text: "cannot run" }] })
				.then(
					() => null,
					(error: unknown) => error as Record<string, unknown>,
				);
			ok(rejected, "unconfigured prompt unexpectedly succeeded");
			const error = rejected.error as { code: number; data: { _meta: Record<string, Record<string, unknown>> } };
			strictEqual(error.code, -32603);
			strictEqual(error.data._meta["pancode/error"]?.code, "prompt_not_admitted");
			// Session-level frames (commands, usage, workspace) may arrive; a refused prompt streams no turn content.
			const turnContent = new Set(["agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update"]);
			strictEqual(
				emptyClient.updates.some((update) => turnContent.has(String(update.sessionUpdate))),
				false,
			);
			await emptyClient.close(emptySession);
		} finally {
			textClient?.kill();
			emptyClient?.kill();
			await closeServer(fixture.server);
			configured.cleanup();
			empty.cleanup();
		}
	});

	it("direct ACP close/new resets history, ancestry and tasks on the same child and still resumes the original session", async (t) => {
		const target = home();
		let phase: "first" | "second" | "resume" = "first";
		let step = 0;
		const fixture = await provider({
			reply: "ACP_FIRST_ANSWER",
			next: () => {
				const current = step++;
				if (phase === "first" && current === 0) {
					return { tool: { name: "tasks", args: { action: "plan", title: "ACP_FIRST_BOARD", tasks: ["ACP_FIRST_TASK"] } } };
				}
				if (phase === "first" && current === 1) return { tool: { name: "tasks", args: { action: "start", id: "t1" } } };
				if (phase !== "first" && current === 0) return { tool: { name: "tasks", args: { action: "list" } } };
				return {
					reply: phase === "first" ? "ACP_FIRST_ANSWER" : phase === "second" ? "ACP_SECOND_ANSWER" : "ACP_RESUME_ANSWER",
				};
			},
		});
		let client: AcpClient | undefined;
		try {
			await initialize(target);
			seedTarget(target, fixture.url);
			const project = join(target.root, "project");
			mkdirSync(project);
			client = launch(target, project);
			const first = await openSession(client, project);
			const childPid = client.assertRunningChild();
			const prompt = async (sessionId: string, text: string): Promise<void> => {
				const turn = await client?.request<{ stopReason: string }>("session/prompt", {
					sessionId,
					prompt: [{ type: "text", text }],
				});
				strictEqual(turn?.stopReason, "end_turn");
			};
			const ledger = (sessionId: string): Array<Record<string, unknown>> => {
				const root = join(target.root, "state", "sessions");
				const path = readdirSync(root, { recursive: true }).find((name) =>
					String(name).endsWith(`${sessionId}/current.jsonl`),
				);
				ok(path, "scratch session ledger exists");
				return readFileSync(join(root, String(path)), "utf8")
					.trim()
					.split("\n")
					.map((line) => JSON.parse(line));
			};
			await prompt(first, "ACP_FIRST_PROMPT");
			match(assistantText(client.updates), /ACP_FIRST_ANSWER/);
			match(JSON.stringify(fixture.requests.at(-1)), /\[>\] t1 ACP_FIRST_TASK/);
			await client.request("session/close", { sessionId: first });
			client.assertRunningChild(childPid);
			const firstEntries = ledger(first);
			const firstTurnIds = new Set(firstEntries.map((entry) => entry.turnId).filter(Boolean));
			ok(firstTurnIds.size > 0);

			phase = "second";
			step = 0;
			const second = await client.request<{ sessionId: string }>("session/new", { cwd: project, mcpServers: [] });
			client.assertRunningChild(childPid);
			notStrictEqual(second.sessionId, first);
			const secondStart = fixture.requests.length;
			client.updates.length = 0;
			await prompt(second.sessionId, "ACP_SECOND_PROMPT");
			match(assistantText(client.updates), /ACP_SECOND_ANSWER/);
			const secondRequests = fixture.requests.slice(secondStart);
			ok(secondRequests.length >= 2, "second turn used the real tasks tool");
			match(JSON.stringify(secondRequests), /no task board yet/, "the new session has no task board");
			// A system prompt or the first user message's <session-context> block (S-85)
			// may attribute a prior session here. Its old turns must not become messages
			// on the new conversation path.
			const stripPriorAttribution = (text: string): string =>
				text.replace(
					/(<session-context>[\s\S]*?)- Last recorded session here, \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z: "ACP_FIRST_PROMPT"\. Answer "last time" from this record; git log is not session history\. \/resume opens it\.\n?([\s\S]*?<\/session-context>)/g,
					"$1$2",
				);
			const secondConversation = secondRequests.flatMap((request) =>
				Array.isArray(request.messages)
					? request.messages
							.filter((message: { role?: string }) => message.role !== "system")
							.map((message: { role?: string; content?: unknown }, index: number) => {
								if (index !== 0 || message.role !== "user") return message;
								if (typeof message.content === "string") {
									return { ...message, content: stripPriorAttribution(message.content) };
								}
								if (Array.isArray(message.content)) {
									return {
										...message,
										content: message.content.map((part: { type?: string; text?: string }) =>
											typeof part.text === "string" ? { ...part, text: stripPriorAttribution(part.text) } : part,
										),
									};
								}
								return message;
							})
					: [],
			);
			doesNotMatch(JSON.stringify(secondConversation), /ACP_FIRST_(PROMPT|ANSWER|BOARD|TASK)/);
			await client.request("session/close", { sessionId: second.sessionId });
			const secondEntries = ledger(second.sessionId);
			ok(secondEntries.length > 0, "new-session ancestry assertions inspect a nonempty ledger");
			match(JSON.stringify(secondEntries), /ACP_SECOND_PROMPT/);
			const firstUserEntry = secondEntries.findIndex((entry) => entry.kind === "message" && entry.role === "user");
			const secondLedger = secondEntries.map((entry, index) => {
				if (index !== firstUserEntry) return entry;
				const payload = entry.payload as { text?: unknown } | undefined;
				if (typeof payload?.text !== "string") return entry;
				return { ...entry, payload: { ...payload, text: stripPriorAttribution(payload.text) } };
			});
			doesNotMatch(JSON.stringify(secondLedger), /ACP_FIRST_(PROMPT|ANSWER|BOARD|TASK)/);
			for (const entry of secondEntries) {
				strictEqual(firstTurnIds.has(entry.turnId), false, "turn identity belongs to the new session");
				strictEqual(firstTurnIds.has(entry.parentTurnId), false, "turn ancestry belongs to the new session");
			}

			phase = "resume";
			step = 0;
			await client.request("session/load", { sessionId: first, cwd: project, mcpServers: [] });
			const resumeStart = fixture.requests.length;
			await prompt(first, "ACP_RESUME_PROMPT");
			const resumed = JSON.stringify(fixture.requests.slice(resumeStart));
			match(resumed, /ACP_FIRST_PROMPT/);
			match(resumed, /ACP_FIRST_ANSWER/);
			match(resumed, /\[>\] t1 ACP_FIRST_TASK/);
			doesNotMatch(resumed, /ACP_SECOND_(PROMPT|ANSWER)/);
			client.assertRunningChild(childPid);
			t.diagnostic(`direct ACP same child: pid=${childPid}; sessions=${first} -> ${second.sessionId} -> ${first}`);
			await client.close(first);
		} finally {
			await client?.killAndWait();
			await closeServer(fixture.server);
			target.cleanup();
		}
	});

	it("a cancelled permission response aborts the turn before the tool can resume the model", async () => {
		const target = home();
		const fixture = await provider({ reply: "unexpected continuation", tool: true });
		let client: AcpClient | undefined;
		try {
			await initialize(target);
			seedTarget(target, fixture.url);
			const project = join(target.root, "project");
			mkdirSync(project);
			client = launch(target, project);
			const sessionId = await openSession(client, project);
			const prompt = client.request<{ stopReason: string }>("session/prompt", {
				sessionId,
				prompt: [{ type: "text", text: "Create note.txt after approval." }],
			});
			const permission = await client.waitInbound();
			strictEqual(permission.method, "session/request_permission");
			// No session/cancel notification follows this response.
			client.respond(permission.id, { outcome: { outcome: "cancelled" } });
			const turn = await prompt;
			strictEqual(existsSync(join(project, "note.txt")), false);
			strictEqual(
				turn.stopReason,
				"cancelled",
				JSON.stringify({
					stopReason: turn.stopReason,
					streamingRequests: fixture.requests.length,
				}),
			);
			// The safety judge may review the call on the same route before the ask;
			// no request may carry the refused tool's result back to the model.
			strictEqual(
				fixture.requests.some((request) =>
					(request.messages as Array<{ role?: string }>).some((message) => message.role === "tool"),
				),
				false,
			);
			doesNotMatch(JSON.stringify(client.updates), /unexpected continuation/);
			await client.close(sessionId);
		} finally {
			client?.kill();
			await closeServer(fixture.server);
			target.cleanup();
		}
	});

	it("mediates one unrecognized shell write allow and one reject", async () => {
		for (const decision of ["allow-once", "reject-once"] as const) {
			const target = home();
			const fixture = await provider({
				reply: `permission ${decision}`,
				tool: true,
				toolCallId: decision === "allow-once" ? "x".repeat(256) : "call-7",
			});
			let client: AcpClient | undefined;
			try {
				await initialize(target);
				seedTarget(target, fixture.url);
				const project = join(target.root, "project");
				mkdirSync(project);
				client = launch(target, project);
				const sessionId = await openSession(client, project);
				const prompt = client.request<{ stopReason: string }>("session/prompt", {
					sessionId,
					prompt: [{ type: "text", text: "write note" }],
				});
				const permission = await client.waitInbound();
				strictEqual(permission.method, "session/request_permission");
				const toolCall = permission.params.toolCall as Record<string, unknown>;
				strictEqual(toolCall.status, "pending");
				strictEqual("sessionUpdate" in toolCall, false);
				if (decision === "allow-once") match(String(toolCall.toolCallId), /^pancode-tool-\d+$/u);
				else strictEqual(toolCall.toolCallId, "call-7");
				client.respond(permission.id, { outcome: { outcome: "selected", optionId: decision } });
				strictEqual((await prompt).stopReason, "end_turn");
				const file = join(project, "note.txt");
				strictEqual(existsSync(file), decision === "allow-once");
				if (decision === "allow-once") strictEqual(readFileSync(file, "utf8"), "from ACP");
				const terminal = client.updates
					.filter((update) => update.sessionUpdate === "tool_call_update")
					.reverse()
					.find((update) => update.toolCallId === toolCall.toolCallId);
				strictEqual(terminal?.status, decision === "allow-once" ? "completed" : "failed");
				await client.close(sessionId);
			} finally {
				client?.kill();
				await closeServer(fixture.server);
				target.cleanup();
			}
		}
	});
});

type NoticeFrame = { sessionId: string; update: Record<string, unknown> };
type PersistedJob = {
	id: string;
	state: string;
	settled: number;
	delivery: {
		id: string;
		kind: string;
		state: string;
		reason: string | null;
		evidence: { summary: string } | null;
	} | null;
};
const LOOP_MARKER_SOURCE = '"RAW_"+"STDOUT_MARKER"';
const LOOP_MARKER = "RAW_STDOUT_MARKER";

/** An ACP client over the same child that also keeps each `session/update` with its session id and the child's stderr. */
class LoopClient extends AcpClient {
	readonly frames: NoticeFrame[] = [];
	readonly raw: string[] = [];
	private log = "";
	private pendingText = "";
	constructor(readonly proc: ChildProcessWithoutNullStreams) {
		super(proc);
		proc.stdout.on("data", (text: string) => {
			this.pendingText += text;
			for (;;) {
				const newline = this.pendingText.indexOf("\n");
				if (newline === -1) return;
				const line = this.pendingText.slice(0, newline);
				this.pendingText = this.pendingText.slice(newline + 1);
				if (!line.trim()) continue;
				this.raw.push(line);
				const frame = JSON.parse(line) as {
					method?: string;
					params?: { sessionId?: string; update?: Record<string, unknown> };
				};
				if (frame.method === "session/update" && frame.params?.update)
					this.frames.push({ sessionId: String(frame.params.sessionId), update: frame.params.update });
			}
		});
		proc.stderr.on("data", (text: string) => {
			this.log += text;
		});
	}
	jobNotices(): Array<{ sessionId: string; text: string; key: string; level: string }> {
		return this.frames.flatMap(({ sessionId, update }) => {
			const notice = (update._meta as Record<string, { text?: string; key?: string; level?: string }> | undefined)?.[
				"pancode/notice"
			];
			if (update.sessionUpdate !== "session_info_update" || !notice?.key?.startsWith("job:")) return [];
			return [{ sessionId, text: String(notice.text), key: notice.key, level: String(notice.level) }];
		});
	}
	async until<T>(what: string, probe: () => T | undefined): Promise<T> {
		for (let attempt = 0; attempt < 800; attempt++) {
			const found = probe();
			if (found !== undefined) return found;
			await new Promise((resolve) => setTimeout(resolve, 25));
		}
		throw new Error(`timed out waiting for ${what}; stderr=${this.log}`);
	}
}
function loopHome(): Home {
	const root = mkdtempSync(join(tmpdir(), "pancode-acp-loop-"));
	initializeScratchHome(root);
	// A recurring command is admitted only at unconfined yolo; the generated tool env would cap it.
	editSettingsFile(join(root, "config", "settings.yaml"), (settings) => {
		Object.assign(section(settings, "safety"), {
			autonomy: "yolo",
			yoloConfinement: "unconfined",
			yoloUnconfinedAccepted: true,
		});
	});
	return {
		root,
		env: dropGeneratedToolEnv({
			...process.env,
			NODE_ENV: "test",
			NO_COLOR: "1",
			...scratchPancodeEnvVars(root, { requireHomePrefix: true }),
		}),
		cleanup: () => rmSync(root, { recursive: true, force: true }),
	};
}
function launchLoop(target: Home, project: string): LoopClient {
	return new LoopClient(
		spawn(
			process.execPath,
			[CLI, "--no-context-files", "--no-skills", "acp", "--cwd", project, "--permission-timeout", "10000"],
			{ cwd: target.root, env: target.env, stdio: ["pipe", "pipe", "pipe"] },
		),
	);
}
function persistedJobs(target: Home): PersistedJob[] {
	const dir = join(target.root, "state", "jobs");
	if (!existsSync(dir)) return [];
	return readdirSync(dir)
		.filter((name) => name.endsWith(".json"))
		.flatMap((name) => (JSON.parse(readFileSync(join(dir, name), "utf8")) as { jobs: PersistedJob[] }).jobs);
}
/** A command whose JSON stdout matches `json.ok == true` once `flag` exists, carrying a marker built only at run time. */
function flagCommand(flag: string, options: { block?: string } = {}): string {
	const ok = `{ok:fs.existsSync(${JSON.stringify(flag)}),marker:${LOOP_MARKER_SOURCE}}`;
	if (options.block === undefined) return `const fs=require("node:fs");console.log(JSON.stringify(${ok}))`;
	// Blocks inside one run until the flag appears, after announcing the run started.
	return `const fs=require("node:fs");fs.writeFileSync(${JSON.stringify(options.block)},"1");while(!fs.existsSync(${JSON.stringify(flag)}))Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,20);console.log(JSON.stringify(${ok}))`;
}
async function createNoticeLoop(client: AcpClient, sessionId: string, code: string): Promise<void> {
	const created = await client.request<{ level: string; lines: string[] }>("_pancode/commands/invoke", {
		sessionId,
		command: "loop",
		argv: [
			"1s",
			"--count",
			"30",
			"--until",
			"json.ok == true",
			"--on-match",
			"notice",
			"--command",
			process.execPath,
			"-e",
			code,
		],
	});
	strictEqual(created.level, "success", created.lines.join("\n"));
}
async function heldProvider(): Promise<{ server: Server; url: string; requested: Promise<void>; release(): void }> {
	let release!: () => void;
	const released = new Promise<void>((resolve) => {
		release = resolve;
	});
	let markRequested!: () => void;
	const requested = new Promise<void>((resolve) => {
		markRequested = resolve;
	});
	const server = createServer(async (request, response) => {
		if (request.method === "GET" && request.url === "/v1/models") {
			response.writeHead(200, { "content-type": "application/json" });
			response.end(JSON.stringify({ data: [{ id: "mock-model", tools: true }] }));
			return;
		}
		if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
			response.statusCode = 404;
			response.end();
			return;
		}
		const payload = await readBody(request);
		if (payload.stream === false) {
			response.writeHead(200, { "content-type": "application/json" });
			response.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "HELD_TURN_REPLY" } }] }));
			return;
		}
		response.writeHead(200, { "content-type": "text/event-stream" });
		response.write(
			`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant", content: "HELD_TURN_REPLY" } }] })}\n\n`,
		);
		markRequested();
		await released;
		response.write(
			`data: ${JSON.stringify({
				choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
				usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
			})}\n\n`,
		);
		response.end("data: [DONE]\n\n");
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requested, release };
}

describe("smoke/ACP loop notices", { concurrency: false }, () => {
	it("delivers an idle condition notice on session_info_update without job.changed and records the local handoff", async () => {
		const target = loopHome();
		let client: LoopClient | undefined;
		try {
			const project = join(target.root, "project");
			mkdirSync(project);
			const flag = join(target.root, "flag");
			writeFileSync(flag, "1");
			client = launchLoop(target, project);
			// The initialize request opts into no event kinds, so job.changed is off.
			const sessionId = await openSession(client, project);
			await createNoticeLoop(client, sessionId, flagCommand(flag));
			const notice = await client.until("the idle job notice", () => client?.jobNotices()[0]);
			const [job] = persistedJobs(target);
			ok(job, "the loop job is persisted");
			const settled = await client.until("the delivered record", () => {
				const current = persistedJobs(target).find((candidate) => candidate.id === job.id);
				return current?.delivery?.state === "delivered" ? current : undefined;
			});
			strictEqual(notice.sessionId, sessionId);
			strictEqual(notice.level, "info");
			strictEqual(notice.key, `job:delivery:${settled.delivery?.id}`);
			match(notice.text, new RegExp(`^job ${job.id}: condition matched after 1 run`, "u"));
			ok(Buffer.byteLength(notice.text, "utf8") <= 256, "the notice text is bounded");
			strictEqual(settled.delivery?.kind, "notice");
			strictEqual(
				settled.delivery?.evidence?.summary,
				"Condition notice handed off to ACP client output (peer rendering unconfirmed).",
			);
			doesNotMatch(client.raw.join("\n"), new RegExp(LOOP_MARKER, "u"), "raw command stdout never reaches the client");
			strictEqual(client.jobNotices().length, 1);
		} finally {
			await client?.killAndWait();
			target.cleanup();
		}
	});

	it("keeps a notice that lands during an active prompt off agent_message_chunk", async () => {
		const target = loopHome();
		const fixture = await heldProvider();
		let client: LoopClient | undefined;
		try {
			seedTarget(target, fixture.url);
			const project = join(target.root, "project");
			mkdirSync(project);
			const flag = join(target.root, "flag");
			const started = join(target.root, "started");
			client = launchLoop(target, project);
			const sessionId = await openSession(client, project);
			await createNoticeLoop(client, sessionId, flagCommand(flag, { block: started }));
			await client.until("the job's command run", () => (existsSync(started) ? true : undefined));
			let turnSettled = false;
			const turn = client
				.request<{ stopReason: string }>("session/prompt", { sessionId, prompt: [{ type: "text", text: "hold" }] })
				.finally(() => {
					turnSettled = true;
				});
			await fixture.requested;
			writeFileSync(flag, "1");
			const notice = await client.until("the in-prompt job notice", () => client?.jobNotices()[0]);
			strictEqual(turnSettled, false, "the notice arrived while the prompt was still active");
			fixture.release();
			strictEqual((await turn).stopReason, "end_turn");
			const [job] = persistedJobs(target);
			strictEqual(notice.sessionId, sessionId);
			match(notice.text, new RegExp(`^job ${job?.id}: condition matched`, "u"));
			const chunks = assistantText(client.frames.map((frame) => frame.update));
			match(chunks, /HELD_TURN_REPLY/u);
			doesNotMatch(chunks, /condition matched|job-|RAW_STDOUT_MARKER/u);
			strictEqual(
				client.frames.some(
					(frame) => frame.update.sessionUpdate === "agent_message_chunk" && JSON.stringify(frame.update).includes("job-"),
				),
				false,
			);
		} finally {
			fixture.release();
			await client?.killAndWait();
			await closeServer(fixture.server);
			target.cleanup();
		}
	});

	it("never delivers a closed session's job notice to the next session on the same child", async () => {
		const target = loopHome();
		let client: LoopClient | undefined;
		try {
			const project = join(target.root, "project");
			mkdirSync(project);
			const heldFlag = join(target.root, "held-flag");
			const matchedFlag = join(target.root, "matched-flag");
			writeFileSync(matchedFlag, "1");
			client = launchLoop(target, project);
			const firstSession = await openSession(client, project);
			await createNoticeLoop(client, firstSession, flagCommand(heldFlag));
			const [held] = persistedJobs(target);
			ok(held, "the first session's polling job is persisted");
			await client.until("the polling job's first settled run", () =>
				persistedJobs(target).find((job) => job.id === held.id && job.settled >= 1),
			);
			await createNoticeLoop(client, firstSession, flagCommand(matchedFlag));
			const matched = await client.until("the matching job", () =>
				persistedJobs(target).find((job) => job.id !== held.id),
			);
			const delivered = await client.until("the first session's job notice", () =>
				client?.jobNotices().find((notice) => notice.text.startsWith(`job ${matched.id}:`)),
			);
			strictEqual(delivered.sessionId, firstSession);
			await client.request("session/close", { sessionId: firstSession });
			const closed = persistedJobs(target).find((job) => job.id === held.id);
			strictEqual(closed?.state, "paused", "closing the owning session holds its live job");
			// The held job would match from here on if anything still ran it for the next session.
			writeFileSync(heldFlag, "1");
			const second = await client.request<{ sessionId: string }>("session/new", { cwd: project, mcpServers: [] });
			notStrictEqual(second.sessionId, firstSession);
			const listing = await client.request<{ lines: string[] }>("_pancode/commands/invoke", {
				sessionId: second.sessionId,
				command: "loop",
				argv: [],
			});
			match(listing.lines.join("\n"), /No loop jobs in this session/u);
			const after = persistedJobs(target).find((job) => job.id === held.id);
			strictEqual(after?.state, "paused");
			strictEqual(after?.delivery ?? null, null);
			deepStrictEqual(
				client.jobNotices().map((notice) => notice.sessionId),
				[firstSession],
				"closing and opening sessions emit no job notice, and none reaches the second session",
			);
			for (const notice of client.jobNotices()) ok(!notice.key.includes(held.id), notice.key);
			strictEqual(
				client.frames.some(
					(frame) => frame.sessionId === second.sessionId && JSON.stringify(frame.update).includes("job-"),
				),
				false,
			);
		} finally {
			await client?.killAndWait();
			target.cleanup();
		}
	});

	it("records a notice whose handoff hits EPIPE on a broken stdout as failed, never delivered", async () => {
		const target = loopHome();
		let client: LoopClient | undefined;
		try {
			const project = join(target.root, "project");
			mkdirSync(project);
			const flag = join(target.root, "flag");
			const started = join(target.root, "started");
			client = launchLoop(target, project);
			const sessionId = await openSession(client, project);
			await createNoticeLoop(client, sessionId, flagCommand(flag, { block: started }));
			await client.until("the job's command run", () => (existsSync(started) ? true : undefined));
			// Stop reading and queue far more than the pipe holds, so the confirmed notice waits behind pending writes.
			client.proc.stdout.pause();
			const flood = Array.from(
				{ length: 20 },
				(_, index) =>
					`${JSON.stringify({ jsonrpc: "2.0", id: 10_000 + index, method: "_pancode/commands/list", params: {} })}\n`,
			).join("");
			await new Promise<void>((resolve, reject) =>
				client?.proc.stdin.write(flood, (error) => (error ? reject(error) : resolve())),
			);
			writeFileSync(flag, "1");
			const running = await client.until("the notice handoff in flight", () => {
				const job = persistedJobs(target)[0];
				return job?.delivery && job.delivery.state !== "pending" ? job : undefined;
			});
			strictEqual(running.delivery?.state, "running", "the notice is held behind the unread output");
			client.proc.stdout.destroy();
			const settled = await client.until("the settled delivery", () => {
				const job = persistedJobs(target).find((candidate) => candidate.id === running.id);
				return job?.delivery && job.delivery.state !== "running" && job.delivery.state !== "pending" ? job : undefined;
			});
			strictEqual(settled.delivery?.state, "failed");
			match(String(settled.delivery?.reason), /EPIPE/u);
		} finally {
			await client?.killAndWait();
			target.cleanup();
		}
	});
});
