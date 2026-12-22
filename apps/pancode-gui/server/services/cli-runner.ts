// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { createInterface } from "node:readline";
import { type CliCommand, commandPlan } from "../cli-commands.js";
import { runPancodeCommand, stopPancodeCommand } from "../process-policy.js";
import { AppProblem } from "./problem.js";

/** What a stopped contest gets to take down its coders and their worktrees before it is killed. */
const LONG_STOP_MS = 30_000;

function contestDocument(stdout: string): { error?: { message: string } } | null {
	try {
		return JSON.parse(stdout);
	} catch {
		// It died before it printed one; its exit code is what is left to report.
		return null;
	}
}

export class CliCanceled extends Error {}
export class CliRunner {
	private jobs = new Map<AbortController, Promise<unknown>>();
	/** Jobs that last as long as their work; they take no place from the short ones. */
	private long = 0;
	private closed = false;
	constructor(
		private readonly env: NodeJS.ProcessEnv = process.env,
		private readonly timeoutMs = 60_000,
	) {
		if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000)
			throw new TypeError("CLI timeout must be 1–60000 ms.");
	}
	get activeCount() {
		return this.jobs.size;
	}
	/** With `onLine`, a command that runs as long as its work does: its stderr by line, no time limit, and time to clean up. */
	run(command: CliCommand, cwd: string, signal?: AbortSignal, onLine?: (line: string) => void): Promise<unknown> {
		const plan = commandPlan(command, cwd);
		if (this.closed || (onLine === undefined && this.jobs.size - this.long >= 4))
			return Promise.reject(
				new AppProblem("unavailable", "PanCode is running too many commands or is stopping. Retry shortly."),
			);
		if (signal?.aborted) return Promise.reject(new CliCanceled());
		const controller = new AbortController();
		const abort = () => controller.abort();
		signal?.addEventListener("abort", abort, { once: true });
		if (onLine !== undefined) this.long += 1;
		const job = this.execute(command, cwd, plan.output, controller.signal, onLine).finally(() => {
			signal?.removeEventListener("abort", abort);
			if (onLine !== undefined) this.long -= 1;
			this.jobs.delete(controller);
		});
		this.jobs.set(controller, job);
		return job;
	}
	private async execute(
		command: CliCommand,
		cwd: string,
		output: "json" | "exit",
		signal: AbortSignal,
		onLine: ((line: string) => void) | undefined,
	): Promise<unknown> {
		const { child, birthToken } = await runPancodeCommand(command, cwd, this.env);
		return new Promise((resolve, reject) => {
			let failure: Error | undefined;
			let stdoutBytes = 0,
				stderrBytes = 0;
			const chunks: Buffer[] = [];
			let kill: NodeJS.Timeout | undefined;
			const stop = (error: Error) => {
				failure ??= error;
				if (child.pid && child.exitCode === null && child.signalCode === null)
					stopPancodeCommand(child, birthToken, "SIGTERM");
				kill ??= setTimeout(
					() => {
						if (child.pid && child.exitCode === null && child.signalCode === null)
							stopPancodeCommand(child, birthToken, "SIGKILL");
					},
					onLine === undefined ? 1000 : LONG_STOP_MS,
				);
			};
			const abort = () => stop(new CliCanceled());
			const timer =
				onLine === undefined
					? setTimeout(
							() => stop(new AppProblem("operation_failed", "The pancode command exceeded its time limit.")),
							this.timeoutMs,
						)
					: undefined;
			if (onLine !== undefined) createInterface({ input: child.stderr }).on("line", onLine);
			signal.addEventListener("abort", abort, { once: true });
			child.stdout.on("data", (chunk: Buffer) => {
				stdoutBytes += chunk.length;
				if (stdoutBytes > 8 * 1024 * 1024)
					stop(new AppProblem("operation_failed", "The pancode command printed more than 8 MiB."));
				else if (!failure && output !== "exit") chunks.push(chunk);
			});
			child.stderr.on("data", (chunk: Buffer) => {
				stderrBytes += chunk.length;
				if (stderrBytes > 256 * 1024 && onLine === undefined)
					stop(new AppProblem("operation_failed", "The pancode command printed more than 256 KiB of errors."));
			});
			child.on("error", () => {
				failure ??= new AppProblem("operation_failed", "The pancode command could not start.");
			});
			child.on("close", (code, termination) => {
				clearTimeout(timer);
				if (kill) clearTimeout(kill);
				signal.removeEventListener("abort", abort);
				if (failure) {
					reject(failure);
					return;
				}
				// A contest prints its record, or why it was refused, whatever it exits with.
				if (command.kind.startsWith("contest.")) {
					const document = contestDocument(Buffer.concat(chunks).toString("utf8"));
					if (document?.error !== undefined) {
						reject(new AppProblem("conflict", document.error.message));
						return;
					}
					if (document !== null) {
						resolve(document);
						return;
					}
				}
				// A completed fleet preflight exits 1 for negative evidence and still emits its JSON record.
				if (code !== 0 && !(command.kind === "hosts.check" && code === 1)) {
					reject(
						new AppProblem(
							"operation_failed",
							`The pancode command exited with ${code === null ? `signal ${termination ?? "unknown"}` : `exit code ${code}`}.`,
						),
					);
					return;
				}
				if (output === "exit") {
					resolve({ exitCode: 0 });
					return;
				}
				try {
					const decoded = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
					resolve(JSON.parse(decoded));
				} catch {
					reject(new AppProblem("operation_failed", "The pancode command returned invalid UTF-8 or JSON."));
				}
			});
			if (signal.aborted) abort();
		});
	}
	async close() {
		this.closed = true;
		for (const controller of this.jobs.keys()) controller.abort();
		await Promise.allSettled(this.jobs.values());
	}
}
