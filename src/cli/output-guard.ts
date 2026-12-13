// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
interface StdoutTakeoverState {
	rawStdoutWrite: (chunk: string, callback?: (error?: Error | null) => void) => boolean;
	originalStdoutWrite: typeof process.stdout.write;
}

let stdoutTakeoverState: StdoutTakeoverState | undefined;
/** Set once `run`'s stdout failed (reader gone, device full): later writes and flushes are no-ops. */
let stdoutDead = false;
let onStdoutFailure: ((error: NodeJS.ErrnoException) => void) | undefined;

/**
 * Silence headless stdout/stderr pipe errors after a watched rescue releases
 * the waiting CLI caller and closes its private pipes. Prevents EPIPE from
 * triggering shutdown or crashing the live interactive host.
 */
export function silenceStdoutAfterRescue(): void {
	stdoutDead = true;
	if (onStdoutFailure !== undefined) {
		process.stdout.off("error", onStdoutFailure);
		onStdoutFailure = undefined;
	}
	process.stdout.on("error", () => {
		// Caller closed its private stdout pipe after rescue; host continues interactively over attach.
	});
	process.stderr.on("error", () => {
		// Caller closed its private stderr pipe after rescue; host continues interactively over attach.
	});
}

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

export async function flushRawStdout(): Promise<void> {
	if (stdoutDead) return;
	await new Promise<void>((resolve, reject) => {
		const write = stdoutTakeoverState?.rawStdoutWrite ?? process.stdout.write.bind(process.stdout);
		write("", (err) => {
			if (err && onStdoutFailure) {
				// Settle the failure before the caller's own exit code can reach shutdown first.
				onStdoutFailure(err);
				resolve();
			} else if (err) reject(err);
			else resolve();
		});
	});
}
