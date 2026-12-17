// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * Black-box subprocess drivers for PanCode's built `dist/cli/index.js`:
 * - `AcpSessionDriver`: persistent JSON-RPC stdio client for `pancode acp` with:
 *   - `initialize`, `session/new`, `session/prompt`, `session/set_config_option`, `session/fork`
 *   - Automatic `session/request_permission` responder (`{ outcome: { outcome: "selected", optionId: "allow-once" } }`)
 *     so ACP sessions never hang on permission prompts (Red-Team High 5).
 *   - Exact `_meta["pancode/ceiling"]` field `allowedTools` (never `allowTools`).
 * - `runHeadlessCli`: invokes `pancode run ... --output-format stream-json` for S7 (process restart,
 *   `--resume`, `--fork`) and S4 live mode (`--max-context-tokens`).
 */

import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { createInterface } from "node:readline";

export interface AcpCeilingInput {
	readOnly?: boolean;
	allowedTools?: string[];
	delegation?: "allowed" | "forbidden";
}

export interface AcpPromptResult {
	stopReason: string;
	assistantText: string;
	rawResult: unknown;
}

export interface AcpPermissionEvent {
	method: string;
	params: unknown;
	optionId: string;
}

interface PendingRpc {
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
	timer: ReturnType<typeof setTimeout>;
}

/**
 * Persistent stdio JSON-RPC client for `node <dist>/cli/index.js acp`.
 */
export class AcpSessionDriver {
	private readonly child: ChildProcessWithoutNullStreams;
	private readonly pending = new Map<number, PendingRpc>();
	private nextId = 1;
	private closed = false;
	private stderrBuf = "";
	private activeTurnChunks: string[] = [];
	readonly permissionEvents: AcpPermissionEvent[] = [];
	private readonly permissionResponder: (params: unknown) => string;

	constructor(options: {
		distCliPath: string;
		cwd: string;
		env: NodeJS.ProcessEnv;
		permissionOptionId?: "allow-once" | "reject-once";
	}) {
		const defaultOption = options.permissionOptionId ?? "allow-once";
		this.permissionResponder = () => defaultOption;

		this.child = spawn(process.execPath, [options.distCliPath, "acp"], {
			cwd: options.cwd,
			env: options.env,
			stdio: ["pipe", "pipe", "pipe"],
		});

		this.child.stderr.setEncoding("utf8");
		this.child.stderr.on("data", (chunk: string) => {
			this.stderrBuf = (this.stderrBuf + chunk).slice(-32_768);
		});

		const rl = createInterface({ input: this.child.stdout, crlfDelay: Number.POSITIVE_INFINITY });
		rl.on("line", (line) => this.handleLine(line));

		this.child.on("exit", (code, signal) => {
			this.closed = true;
			const err = new Error(
				`pancode acp exited unexpectedly (code=${code ?? "null"}, signal=${signal ?? "null"}): ${this.stderrBuf.slice(-1000)}`,
			);
			for (const entry of this.pending.values()) {
				clearTimeout(entry.timer);
				entry.reject(err);
			}
			this.pending.clear();
		});
	}

	private handleLine(line: string): void {
		const trimmed = line.trim();
		if (!trimmed.startsWith("{")) return;
		let msg: Record<string, unknown>;
		try {
			msg = JSON.parse(trimmed) as Record<string, unknown>;
		} catch {
			return;
		}

		// Server-initiated request (e.g. `session/request_permission`).
		if (typeof msg.method === "string" && msg.id !== undefined) {
			if (msg.method === "session/request_permission") {
				const optionId = this.permissionResponder(msg.params);
				this.permissionEvents.push({ method: msg.method, params: msg.params, optionId });
				this.sendRaw({
					jsonrpc: "2.0",
					id: msg.id,
					result: { outcome: { outcome: "selected", optionId } },
				});
				return;
			}
			// Unknown server request: reply with method not found so server never hangs.
			this.sendRaw({
				jsonrpc: "2.0",
				id: msg.id,
				error: { code: -32601, message: `Unsupported client method: ${msg.method}` },
			});
			return;
		}

		// Server notification (`session/update` captures streamed assistant text).
		if (typeof msg.method === "string" && msg.id === undefined) {
			if (msg.method === "session/update" && msg.params && typeof msg.params === "object") {
				const params = msg.params as { update?: Record<string, unknown> };
				const update = params.update;
				if (update && update.sessionUpdate === "agent_message_chunk") {
					const content = update.content as { type?: string; text?: string } | undefined;
					if (content?.type === "text" && typeof content.text === "string") {
						this.activeTurnChunks.push(content.text);
					}
				}
			}
			return;
		}

		// Response to our client request.
		if (typeof msg.id === "number") {
			const entry = this.pending.get(msg.id);
			if (!entry) return;
			this.pending.delete(msg.id);
			clearTimeout(entry.timer);
			if (msg.error && typeof msg.error === "object") {
				const errObj = msg.error as { code?: number; message?: string; data?: unknown };
				const stderrTail = this.stderrBuf.replace(/\s+/gu, " ").trim().slice(-400);
				entry.reject(
					new Error(
						`ACP RPC error (${errObj.code ?? "unknown"}): ${errObj.message ?? "unknown"}${errObj.data ? ` ${JSON.stringify(errObj.data)}` : ""}${stderrTail ? ` | stderr=${stderrTail}` : ""}`,
					),
				);
			} else {
				entry.resolve(msg.result);
			}
		}
	}

	private sendRaw(payload: Record<string, unknown>): void {
		if (this.closed || !this.child.stdin.writable) return;
		this.child.stdin.write(`${JSON.stringify(payload)}\n`);
	}

	request<T = unknown>(method: string, params: Record<string, unknown>, timeoutMs = 120_000): Promise<T> {
		if (this.closed) {
			return Promise.reject(new Error(`Cannot send ${method}: pancode acp already exited`));
		}
		const id = this.nextId++;
		return new Promise<T>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`ACP request ${method} timed out after ${timeoutMs}ms. stderr=${this.stderrBuf.slice(-500)}`));
			}, timeoutMs);
			this.pending.set(id, {
				resolve: resolve as (value: unknown) => void,
				reject,
				timer,
			});
			this.sendRaw({ jsonrpc: "2.0", id, method, params });
		});
	}

	async initialize(timeoutMs = 30_000): Promise<void> {
		await this.request(
			"initialize",
			{
				protocolVersion: 1,
				clientCapabilities: {},
				clientInfo: { name: "prefix-cache-bench", version: "1.0.0" },
			},
			timeoutMs,
		);
	}

	async newSession(cwd: string, mcpServers: unknown[] = [], timeoutMs = 30_000): Promise<string> {
		const res = await this.request<{ sessionId?: string }>("session/new", { cwd, mcpServers }, timeoutMs);
		if (!res || typeof res.sessionId !== "string" || res.sessionId.length === 0) {
			throw new Error(`ACP session/new returned no sessionId: ${JSON.stringify(res)}`);
		}
		return res.sessionId;
	}

	async prompt(
		sessionId: string,
		text: string,
		options: { ceiling?: AcpCeilingInput; timeoutMs?: number } = {},
	): Promise<AcpPromptResult> {
		this.activeTurnChunks = [];
		const params: Record<string, unknown> = {
			sessionId,
			prompt: [{ type: "text", text }],
		};
		if (options.ceiling) {
			params._meta = {
				"pancode/ceiling": {
					...(options.ceiling.readOnly === true ? { readOnly: true } : {}),
					...(options.ceiling.allowedTools !== undefined ? { allowedTools: options.ceiling.allowedTools } : {}),
					...(options.ceiling.delegation !== undefined ? { delegation: options.ceiling.delegation } : {}),
				},
			};
		}
		const res = (await this.request<Record<string, unknown>>("session/prompt", params, options.timeoutMs ?? 120_000)) as {
			stopReason?: string;
		};
		return {
			stopReason: typeof res?.stopReason === "string" ? res.stopReason : "unknown",
			assistantText: this.activeTurnChunks.join(""),
			rawResult: res,
		};
	}

	async setConfigOption(
		sessionId: string,
		configId: "connection" | "model" | "thinking_level",
		value: string,
		timeoutMs = 30_000,
	): Promise<unknown> {
		return this.request("session/set_config_option", { sessionId, configId, value }, timeoutMs);
	}

	async forkSession(sessionId: string, cwd: string, timeoutMs = 30_000): Promise<string> {
		const res = await this.request<{ sessionId?: string }>("session/fork", { sessionId, cwd }, timeoutMs);
		if (!res || typeof res.sessionId !== "string") {
			throw new Error(`ACP session/fork returned no sessionId: ${JSON.stringify(res)}`);
		}
		return res.sessionId;
	}

	getStderr(): string {
		return this.stderrBuf;
	}

	async close(): Promise<void> {
		if (this.closed) return;
		this.closed = true;
		try {
			this.child.stdin.end();
		} catch {
			// Ignore already closed stdin.
		}
		await new Promise<void>((resolve) => {
			const killTimer = setTimeout(() => {
				try {
					this.child.kill("SIGKILL");
				} catch {
					// Ignore already exited.
				}
				resolve();
			}, 3000);
			this.child.once("exit", () => {
				clearTimeout(killTimer);
				resolve();
			});
			try {
				this.child.kill("SIGTERM");
			} catch {
				clearTimeout(killTimer);
				resolve();
			}
		});
	}
}

export interface HeadlessCliResult {
	exitCode: number;
	sessionId: string | null;
	assistantText: string;
	events: Array<Record<string, unknown>>;
	stdout: string;
	stderr: string;
}

/**
 * Run `node <dist>/cli/index.js run ... --output-format stream-json`.
 */
export async function runHeadlessCli(options: {
	distCliPath: string;
	cwd: string;
	env: NodeJS.ProcessEnv;
	prompt: string;
	route?: string;
	resumeSessionId?: string;
	fork?: boolean;
	maxContextTokens?: number;
	autonomy?: "default" | "yolo";
	timeoutMs?: number;
}): Promise<HeadlessCliResult> {
	const args: string[] = [
		options.distCliPath,
		"run",
		"--output-format",
		"stream-json",
		"--autonomy",
		options.autonomy ?? "yolo",
	];
	if (options.route) {
		args.push("--model", options.route);
	}
	if (options.resumeSessionId) {
		args.push("--resume", options.resumeSessionId);
	}
	if (options.fork) {
		args.push("--fork");
	}
	if (options.maxContextTokens !== undefined) {
		args.push("--max-context-tokens", String(options.maxContextTokens));
	}
	args.push(options.prompt);

	return new Promise<HeadlessCliResult>((resolve, reject) => {
		const child = spawn(process.execPath, args, {
			cwd: options.cwd,
			env: options.env,
			stdio: ["ignore", "pipe", "pipe"],
		});

		let stdout = "";
		let stderr = "";
		const events: Array<Record<string, unknown>> = [];
		let sessionId: string | null = null;
		const textParts: string[] = [];

		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");

		const rl = createInterface({ input: child.stdout, crlfDelay: Number.POSITIVE_INFINITY });
		rl.on("line", (line) => {
			stdout += `${line}\n`;
			const trimmed = line.trim();
			if (!trimmed.startsWith("{")) return;
			try {
				const ev = JSON.parse(trimmed) as Record<string, unknown>;
				events.push(ev);
				if (typeof ev.sessionId === "string" && ev.sessionId.length > 0) {
					sessionId = ev.sessionId;
				}
				if (typeof ev.session_id === "string" && ev.session_id.length > 0) {
					sessionId = ev.session_id;
				}
				if (ev.type === "text_delta" && typeof ev.delta === "string") {
					textParts.push(ev.delta);
				} else if (ev.type === "result" && typeof ev.text === "string" && textParts.length === 0) {
					textParts.push(ev.text);
				} else if (ev.type === "assistant_message" && typeof ev.text === "string") {
					textParts.push(ev.text);
				}
			} catch {
				// Ignore non-JSON lines.
			}
		});

		child.stderr.on("data", (chunk: string) => {
			stderr = (stderr + chunk).slice(-32_768);
		});

		const timer = setTimeout(() => {
			try {
				child.kill("SIGKILL");
			} catch {
				// Ignore already dead.
			}
			reject(new Error(`pancode run timed out after ${options.timeoutMs ?? 120_000}ms. stderr=${stderr.slice(-500)}`));
		}, options.timeoutMs ?? 120_000);

		child.on("error", (err) => {
			clearTimeout(timer);
			reject(err);
		});

		child.on("exit", (code) => {
			clearTimeout(timer);
			resolve({
				exitCode: code ?? 1,
				sessionId,
				assistantText: textParts.join(""),
				events,
				stdout,
				stderr,
			});
		});
	});
}
