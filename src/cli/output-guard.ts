// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { writeSync } from "node:fs";
import { telemetryHub } from "../core/telemetry/hub.js";
import { terminationPhase } from "../core/termination-phase.js";

interface StdoutTakeoverState {
	rawStdoutWrite: (chunk: string, callback?: (error?: Error | null) => void) => boolean;
	originalStdoutWrite: typeof process.stdout.write;
}

let stdoutTakeoverState: StdoutTakeoverState | undefined;
/** Set once `run`'s stdout failed (reader gone, device full): later writes and flushes are no-ops. */
let stdoutDead = false;
let onStdoutFailure: ((error: NodeJS.ErrnoException) => void) | undefined;

export function isStdoutDead(): boolean {
	return stdoutDead;
}

/**
 * `run` owns its stdout errors (S-50): a closed reader ends it with SIGPIPE status and a full device with one line,
 * both through `shutdown`, so the turn is canceled, children stop and the run record and session settle.
 */
export function handleRunStdoutErrors(shutdown: (code: number) => unknown): void {
	if (onStdoutFailure) return;
	onStdoutFailure = (error) => {
		if (stdoutDead) return;
		stdoutDead = true;
		if (error.code !== "EPIPE") process.stderr.write(`pancode run: cannot write output: ${error.message}\n`);
		void shutdown(error.code === "EPIPE" ? 141 : 1);
	};
	process.stdout.on("error", onStdoutFailure);
}

/** How long a run that ended by itself waits for a reader that takes nothing. */
const STALLED_READER_MS = 10_000;
/** How long the end of a stopped run waits for its reader in all, and the last part of it, kept for the result line. */
const STOPPED_READER_MS = 5_000;
const RESULT_LINE_MS = 2_000;
const READER_POLL_MS = 10;

let stoppedReaderDeadline: number | undefined;

/** When a stopped run gives up on its reader. The first wait sets it, so the waits share one bound and do not add up. */
function stoppedRunDeadline(): number {
	stoppedReaderDeadline ??= performance.now() + STOPPED_READER_MS;
	return stoppedReaderDeadline;
}

/**
 * Let the next signal end a process whose exit handler is about to block. No signal listener can run there, and one
 * that is installed keeps the default from applying. A signal then skips the other exit listeners, so they run first;
 * Node's own later call finds each `once` wrapper spent.
 */
function letSignalsEndExit(): void {
	for (const listener of process.rawListeners("exit")) listener.call(process, process.exitCode);
	for (const signal of ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"]) process.removeAllListeners(signal);
}

/**
 * Write `text` to stdout from an `exit` handler, where nothing can be awaited. A pipe takes only what fits, so this
 * waits for the reader until all of it is out, or for a run that a signal or its timeout stopped, until that run's
 * deadline. Returns the exit status of a write that failed, as `handleRunStdoutErrors` gives it, or null.
 */
export function writeStdoutAtExit(text: string, stopped: boolean): number | null {
	const bytes = Buffer.from(text);
	const sleeper = new Int32Array(new SharedArrayBuffer(4));
	const giveUpAt = (): number => (stopped ? stoppedRunDeadline() : performance.now() + STALLED_READER_MS);
	let deadline = giveUpAt();
	let waited = false;
	for (let offset = 0; offset < bytes.length; ) {
		try {
			offset += writeSync(1, bytes, offset);
			deadline = giveUpAt();
		} catch (error) {
			const { code, message } = error as NodeJS.ErrnoException;
			if (code === "EPIPE") return 141;
			if (code !== "EAGAIN" || performance.now() >= deadline) {
				const late = stopped
					? `its reader was still behind after ${STOPPED_READER_MS / 1000} s`
					: `its reader took nothing for ${STALLED_READER_MS / 1000} s`;
				const reason = code === "EAGAIN" ? late : message;
				process.stderr.write(`pancode run: cannot write output: ${reason}\n`);
				return 1;
			}
			if (!waited) letSignalsEndExit();
			waited = true;
			Atomics.wait(sleeper, 0, 0, READER_POLL_MS);
		}
	}
	return null;
}

export function takeOverStdout(): void {
	if (stdoutTakeoverState) return;
	const rawStdoutWrite = process.stdout.write.bind(process.stdout) as StdoutTakeoverState["rawStdoutWrite"];
	const rawStderrWrite = process.stderr.write.bind(process.stderr) as StdoutTakeoverState["rawStdoutWrite"];
	const originalStdoutWrite = process.stdout.write;

	process.stdout.write = ((
		chunk: string | Uint8Array,
		encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void),
		callback?: (error?: Error | null) => void,
	): boolean => {
		const cb = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
		return rawStderrWrite(String(chunk), cb);
	}) as typeof process.stdout.write;

	stdoutTakeoverState = { rawStdoutWrite, originalStdoutWrite };
}

export function restoreStdout(): void {
	if (!stdoutTakeoverState) return;
	process.stdout.write = stdoutTakeoverState.originalStdoutWrite;
	stdoutTakeoverState = undefined;
}

export function writeRawStdout(text: string, callback?: (error?: Error | null) => void): boolean {
	if (stdoutDead) {
		callback?.(new Error("stdout is closed"));
		return false;
	}
	if (stdoutTakeoverState) {
		return stdoutTakeoverState.rawStdoutWrite(text, callback);
	}
	return process.stdout.write(text, callback);
}

/**
 * Wait until the reader has taken everything a settled run wrote. A shutdown that starts meanwhile, as a signal does,
 * drops the rest: only the reader was still waited for. Inside a shutdown this leaves the result line its time.
 */
export async function flushRawStdout(): Promise<void> {
	if (stdoutDead) return;
	let release: (() => void) | undefined;
	let timer: NodeJS.Timeout | undefined;
	await new Promise<void>((resolve, reject) => {
		if (terminationPhase() !== "idle")
			timer = setTimeout(resolve, stoppedRunDeadline() - RESULT_LINE_MS - performance.now());
		release = telemetryHub().subscribe("shutdown.requested", () => {
			stdoutDead = true;
			// The coordinator's own flush finds the stream ended and does not wait for this reader either.
			process.stdout.end();
			resolve();
		});
		const write = stdoutTakeoverState?.rawStdoutWrite ?? process.stdout.write.bind(process.stdout);
		write("", (err) => {
			if (err && onStdoutFailure) {
				// Settle the failure before the caller's own exit code can reach shutdown first.
				onStdoutFailure(err);
				resolve();
			} else if (err) reject(err);
			else resolve();
		});
	}).finally(() => {
		clearTimeout(timer);
		release?.();
	});
}
