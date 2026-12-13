// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { Static, TSchema } from "typebox";
import { Value } from "typebox/value";
import type { CliCommand } from "../cli-commands.js";
import { runPancodeCommand, stopPancodeCommand } from "../process-policy.js";
import { AppProblem } from "./problem.js";

/** A stopped child cleans up before exiting; SIGKILL comes only if that stalls. */
const KILL_GRACE_MS = 15_000;
const STDOUT_LIMIT = 8 * 1024 * 1024;

export type ProgramResult = { id: string; message: string };

export interface OwnedRunClose {
	code: number | null;
	termination: NodeJS.Signals | null;
	stdout: Buffer;
	stderrHead: string;
}

export interface OwnedRunMessages {
	abortedBeforeStart: string;
	canceled: string;
	timedOut: string;
	outputExceeded: string;
	startFailed: string;
}

export interface OwnedRunOptions<T> {
	signal: AbortSignal;
	timeoutMs: number;
	messages: OwnedRunMessages;
	onStart?: () => void;
	onStderrLine: (line: string) => void;
	onFailure?: (failure: Error) => Error;
	onClose: (result: OwnedRunClose) => T;
}

export function checked<T extends TSchema>(schema: T, value: unknown, what: string): Static<T> {
	if (!Value.Check(schema, value)) {
		throw new AppProblem("operation_failed", `PanCode returned an invalid ${what}.`);
	}
	return value as Static<T>;
}

export function parseStdoutJson<T extends TSchema>(schema: T, stdout: Buffer): Static<T> | undefined {
	try {
		const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(stdout));
		return Value.Check(schema, parsed) ? (parsed as Static<T>) : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Owns long-lived PanCode CLI child processes that outlive the shared short CLI runner: started and stopped only
 * through process policy, bounded by a caller-provided timeout, cancelled with their operation, and stopped by
 * `close()` when the GUI shuts down.
 */
export class OwnedRun {
	private runs = new Set<AbortController>();
	private settled = new Set<Promise<unknown>>();
	private _closed = false;
	constructor(private readonly env: NodeJS.ProcessEnv = process.env) {}
	get closed() {
		return this._closed;
	}
	execute<T>(command: CliCommand, cwd: string, options: OwnedRunOptions<T>): Promise<T> {
		if (this._closed) return Promise.reject(new AppProblem("unavailable", "PanCode is stopping."));
		const controller = new AbortController();
		const forward = () => controller.abort();
		options.signal.addEventListener("abort", forward, { once: true });
		this.runs.add(controller);
		const job = this.spawn(command, cwd, { ...options, signal: controller.signal }).finally(() => {
			options.signal.removeEventListener("abort", forward);
			this.runs.delete(controller);
		});
		const settled = job.catch(() => undefined);
		this.settled.add(settled);
		void settled.finally(() => this.settled.delete(settled));
		return job;
	}
	async spawn<T>(command: CliCommand, cwd: string, options: OwnedRunOptions<T>): Promise<T> {
		const { signal, messages } = options;
		if (signal.aborted) throw new AppProblem("operation_failed", messages.abortedBeforeStart);
		const { child, birthToken } = await runPancodeCommand(command, cwd, this.env);
		options.onStart?.();
		return new Promise((resolve, reject) => {
			let failure: Error | undefined;
			let stdoutBytes = 0;
			const chunks: Buffer[] = [];
			let pending = "";
			let stderrHead = "";
			let kill: NodeJS.Timeout | undefined;
			const alive = () => !!child.pid && child.exitCode === null && child.signalCode === null;
			const stop = (error: Error) => {
				failure ??= error;
				if (alive()) stopPancodeCommand(child, birthToken, "SIGTERM");
				kill ??= setTimeout(() => {
					if (alive()) stopPancodeCommand(child, birthToken, "SIGKILL");
				}, KILL_GRACE_MS);
			};
			const abort = () => stop(new AppProblem("operation_failed", messages.canceled));
			const timer = setTimeout(
				() => stop(new AppProblem("operation_failed", messages.timedOut)),
				options.timeoutMs,
			);
			signal.addEventListener("abort", abort, { once: true });
			child.stdout.on("data", (chunk: Buffer) => {
				stdoutBytes += chunk.length;
				if (stdoutBytes > STDOUT_LIMIT) stop(new AppProblem("operation_failed", messages.outputExceeded));
				else chunks.push(chunk);
			});
			child.stderr.setEncoding("utf8");
			child.stderr.on("data", (chunk: string) => {
				if (stderrHead.length < 4096) stderrHead += chunk.slice(0, 4096 - stderrHead.length);
				pending = (pending + chunk).slice(-65_536);
				const lines = pending.split("\n");
				pending = lines.pop() ?? "";
				for (const line of lines) options.onStderrLine(line);
			});
			child.on("error", () => {
				failure ??= new AppProblem("operation_failed", messages.startFailed);
			});
			child.on("close", (code, termination) => {
				clearTimeout(timer);
				if (kill) clearTimeout(kill);
				signal.removeEventListener("abort", abort);
				if (failure) {
					reject(options.onFailure ? options.onFailure(failure) : failure);
					return;
				}
				try {
					resolve(options.onClose({ code, termination, stdout: Buffer.concat(chunks), stderrHead }));
				} catch (error) {
					reject(error);
				}
			});
			if (signal.aborted) abort();
		});
	}
	/** Stops every live child and waits for it to settle, so shutdown leaves no orphan run. */
	async close() {
		this._closed = true;
		for (const controller of this.runs) controller.abort();
		await Promise.allSettled([...this.settled]);
	}
}
