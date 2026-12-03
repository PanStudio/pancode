// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * NDJSON stdout emitter for the worker subprocess. One JSON object per line.
 *
 * The orchestrator consumes stdout line-by-line and pauses it when its own
 * evidence backlog fills, so stdout is a bounded lane here too: a frame that
 * cannot be serialized, would pass the lane's frame ceiling, would grow the
 * unwritten backlog past its bound, or fails to write leaves a gap in the
 * receipt trail. The first such failure is reported on stderr behind
 * WORKER_STDOUT_INCOMPLETE_MARKER, the run is stopped through the handler the
 * entry registers, nothing further is written, and the exit code cannot be 0.
 */

import type { WorkerStdoutFailure } from "../../core/telemetry/run-vocabulary.js";
import { flushStdout } from "../../core/termination.js";
import {
	WORKER_BULK_FRAME_MAX_BYTES,
	WORKER_STDOUT_BACKLOG_MAX_BYTES,
	WORKER_STDOUT_FAILURE_MARKER,
	WORKER_STDOUT_INCOMPLETE_MARKER,
} from "./protocol.js";

/** Start of the drain-timeout reason; failure classification reads it as the orchestrator falling behind (#425). */
export const WORKER_STDOUT_UNDRAINED_REASON = "stdout did not drain within";

let failure: string | null = null;
let failureHandler: ((reason: string) => void) | null = null;
let errorListenerInstalled = false;
let stdoutSpoolSink: ((line: string) => void) | null = null;
let stdoutDetached = false;
let stdoutBroken = false;
let spoolOnlyFrames = false;
let pendingEpipeTimer: ReturnType<typeof setTimeout> | null = null;

const EPIPE_DETACH_RACE_MS = 250;

/** Mirror every emitted NDJSON line to a durable detach spool before writing to stdout. */
export function setStdoutSpool(sink: (line: string) => void): void {
	stdoutSpoolSink = sink;
}

/** Disable stdout spooling after a write error while still attached so a later drop cannot replay a drifted spool. */
export function disableStdoutSpool(): void {
	stdoutSpoolSink = null;
}

/** Switch stdout emission to spool-only mode after stdin EOF closes a detachable channel. */
export function setStdoutDetached(): void {
	stdoutDetached = true;
	if (pendingEpipeTimer !== null) {
		clearTimeout(pendingEpipeTimer);
		pendingEpipeTimer = null;
	}
}

/** True when any frame went only to the detach spool (never delete that spool on exit). */
export function hasSpoolOnlyFrames(): boolean {
	return spoolOnlyFrames;
}

function handleDetachableWriteError(reason: string, error: unknown, event?: unknown): void {
	if (stdoutDetached) return;
	if (stdoutSpoolSink === null) {
		failOutput(reason, "write-failed", error, event);
		return;
	}
	// On an SSH drop, stdout EPIPE can fire a tick before stdin EOF. Hold briefly for setStdoutDetached(),
	// then fail loud if stdin stayed open so an attached run never loses frames silently.
	stdoutBroken = true;
	spoolOnlyFrames = true;
	if (pendingEpipeTimer !== null) return;
	pendingEpipeTimer = setTimeout(() => {
		pendingEpipeTimer = null;
		if (!stdoutDetached) failOutput(reason, "write-failed", error, event);
	}, EPIPE_DETACH_RACE_MS);
	pendingEpipeTimer.unref?.();
}

function failOutput(reason: string, kind: WorkerStdoutFailure, error?: unknown, event?: unknown): void {
	if (failure !== null) return;
	failure = reason;
	const code = (error as { code?: unknown } | undefined)?.code;
	const frameType = (event as { type?: unknown } | null | undefined)?.type;
	const typed = {
		failure: kind,
		errno: typeof code === "string" ? code : null,
		frameType: typeof frameType === "string" ? frameType : null,
	};
	try {
		// stderr only: stdout is the NDJSON lane and is what just failed (invariant 3).
		process.stderr.write(
			`${WORKER_STDOUT_INCOMPLETE_MARKER}${reason}\n${WORKER_STDOUT_FAILURE_MARKER}${JSON.stringify(typed)}\n`,
		);
	} catch {
		// The nonzero exit code still carries the failure when stderr is gone.
	}
	failureHandler?.(reason);
}

/** Stop the run when output fails; called at once if it already failed. */
export function onStdoutFailure(handler: (reason: string) => void): void {
	failureHandler = handler;
	if (failure !== null) handler(failure);
}

export function emitEvent(event: unknown): void {
	if (failure !== null) return;
	if (!errorListenerInstalled) {
		errorListenerInstalled = true;
		process.stdout.on("error", (err) => handleDetachableWriteError(`stdout write failed: ${err.message}`, err));
	}
	let json: string | undefined;
	try {
		json = JSON.stringify(event);
	} catch (err) {
		failOutput(
			`an event could not be serialized: ${err instanceof Error ? err.message : String(err)}`,
			"unserializable-frame",
			undefined,
			event,
		);
		return;
	}
	if (typeof json !== "string") {
		failOutput("an event serialized to nothing", "unserializable-frame", undefined, event);
		return;
	}
	const line = `${json}\n`;
	const bytes = Buffer.byteLength(line, "utf8");
	if (bytes - 1 > WORKER_BULK_FRAME_MAX_BYTES) {
		failOutput(
			`a ${bytes} byte frame exceeds the ${WORKER_BULK_FRAME_MAX_BYTES} byte bulk lane limit`,
			"oversize-frame",
			undefined,
			event,
		);
		return;
	}
	if (stdoutSpoolSink !== null) {
		stdoutSpoolSink(line);
		if (stdoutDetached || stdoutBroken) {
			spoolOnlyFrames = true;
			return;
		}
	}
	if (process.stdout.writableLength + bytes > WORKER_STDOUT_BACKLOG_MAX_BYTES) {
		failOutput(
			`the unwritten stdout backlog would pass ${WORKER_STDOUT_BACKLOG_MAX_BYTES} bytes (${process.stdout.writableLength} pending)`,
			"backlog-full",
			undefined,
			event,
		);
		return;
	}
	try {
		process.stdout.write(line, (err) => {
			if (err) handleDetachableWriteError(`stdout write failed: ${err.message}`, err, event);
		});
	} catch (err) {
		handleDetachableWriteError(`stdout write failed: ${err instanceof Error ? err.message : String(err)}`, err, event);
	}
}

/**
 * Resolve once every previously queued stdout line has been handed to the OS,
 * or after timeoutMs when the pipe is wedged (reader gone or paused). Resolves
 * true only when the whole trail was handed over; otherwise the output failure
 * is recorded, since process.exit would drop whole buffered frames with no trace
 * on the reader's side. Only a timeout reads as an undrained pipe (#425); a
 * failed or closed stdout is a failed write.
 */
async function drainStdout(timeoutMs = 2000): Promise<boolean> {
	const flush = await flushStdout(process.stdout, timeoutMs);
	if (flush.kind === "timed-out") failOutput(`${WORKER_STDOUT_UNDRAINED_REASON} ${timeoutMs} ms`, "undrained");
	else if (flush.kind === "failed")
		failOutput(`stdout write failed: ${flush.error.message}`, "write-failed", flush.error);
	return failure === null;
}

/** Exit after draining stdout; an incomplete trail turns a clean code into 1. */
export async function exitAfterDrain(code: number): Promise<never> {
	if (stdoutDetached && stdoutSpoolSink !== null) process.exit(code);
	const complete = await drainStdout();
	process.exit(complete || code !== 0 ? code : 1);
}
