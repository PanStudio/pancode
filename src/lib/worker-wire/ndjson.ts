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
	WORKER_DELIVERY_WIRE_FRAME_MAX_BYTES,
	WORKER_STDOUT_BACKLOG_MAX_BYTES,
	WORKER_STDOUT_DETACHED_REPLAY_EXIT,
	WORKER_STDOUT_FAILURE_MARKER,
	WORKER_STDOUT_INCOMPLETE_MARKER,
} from "./protocol.js";

/** Start of the drain-timeout reason; failure classification reads it as the orchestrator falling behind (#425). */
export const WORKER_STDOUT_UNDRAINED_REASON = "stdout did not drain within";

/**
 * Spool hook for bulk stdout lines. In encrypted v1 delivery mode it encrypts
 * and appends `line` to `bulk.ndjson` and returns the exact wrapped
 * `DeliveryRecordWireFrame` line to forward to stdout; returning `undefined`
 * keeps legacy pass-through framing.
 */
export type StdoutSpoolSink = (line: string) => string | undefined;

let failure: string | null = null;
let failureHandler: ((reason: string) => void) | null = null;
let errorListenerInstalled = false;
let stdoutSpoolSink: StdoutSpoolSink | null = null;
let stdoutDetached = false;
let channelDetached = false;

/** True once any stdout or spool write failure has poisoned the bulk lane. */
export function hasStdoutFailure(): boolean {
	return failure !== null;
}

/** Configure the stdout spool (`sink` to encrypt/mirror, `"detached"` for spool-only, `null` to disable) and return detached state. */
export function configureStdoutSpool(mode?: StdoutSpoolSink | "detached" | null): boolean {
	if (mode === "detached") {
		stdoutDetached = true;
		channelDetached = true;
	} else if (mode === null) {
		stdoutSpoolSink = null;
		// Once stdout detached into the spool, disabling the spool leaves an unrecoverable gap on stdout.
		if (stdoutDetached) {
			failOutput("detach spool disabled after stdout detached", "write-failed");
		}
	} else if (mode !== undefined) {
		stdoutSpoolSink = mode;
	}
	return stdoutDetached;
}

function handleWriteError(reason: string, error: unknown, event?: unknown): void {
	if (stdoutDetached) return;
	const code = (error as { code?: unknown } | undefined)?.code;
	if (stdoutSpoolSink !== null && (code === "EPIPE" || code === "ERR_STREAM_DESTROYED")) {
		stdoutDetached = true;
		return;
	}
	failOutput(reason, "write-failed", error, event);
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
		process.stdout.on("error", (err) => handleWriteError(`stdout write failed: ${err.message}`, err));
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
	let wireLine = line;
	let wireBytes = bytes;
	if (stdoutSpoolSink !== null) {
		let wrapped: string | undefined;
		try {
			wrapped = stdoutSpoolSink(line);
		} catch (err) {
			failOutput(
				`detach spool bulk write failed: ${err instanceof Error ? err.message : String(err)}`,
				"write-failed",
				err,
				event,
			);
			return;
		}
		if (typeof wrapped === "string") {
			wireLine = wrapped.endsWith("\n") ? wrapped : `${wrapped}\n`;
			wireBytes = Buffer.byteLength(wireLine, "utf8");
			if (wireBytes - 1 > WORKER_DELIVERY_WIRE_FRAME_MAX_BYTES) {
				failOutput(
					`wrapped delivery frame (${wireBytes} bytes) exceeds the ${WORKER_DELIVERY_WIRE_FRAME_MAX_BYTES} byte wire limit`,
					"oversize-frame",
					undefined,
					event,
				);
				return;
			}
		}
		if (stdoutDetached) return;
	}
	const backlogLimit =
		stdoutSpoolSink !== null
			? Math.max(WORKER_STDOUT_BACKLOG_MAX_BYTES, 4 * WORKER_DELIVERY_WIRE_FRAME_MAX_BYTES)
			: WORKER_STDOUT_BACKLOG_MAX_BYTES;
	if (process.stdout.writableLength + wireBytes > backlogLimit) {
		if (stdoutSpoolSink !== null) {
			stdoutDetached = true;
			return;
		}
		failOutput(
			`the unwritten stdout backlog would pass ${WORKER_STDOUT_BACKLOG_MAX_BYTES} bytes (${process.stdout.writableLength} pending)`,
			"backlog-full",
			undefined,
			event,
		);
		return;
	}
	try {
		process.stdout.write(wireLine, (err) => {
			if (err) handleWriteError(`stdout write failed: ${err.message}`, err, event);
		});
	} catch (err) {
		handleWriteError(`stdout write failed: ${err instanceof Error ? err.message : String(err)}`, err, event);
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
const DRAIN_STDOUT_TIMEOUT_MS = 2000;

export async function drainStdout(): Promise<boolean> {
	if (stdoutDetached) return failure === null && stdoutSpoolSink !== null;
	const flush = await flushStdout(process.stdout, DRAIN_STDOUT_TIMEOUT_MS);
	if (flush.kind === "timed-out") {
		if (stdoutSpoolSink !== null) {
			stdoutDetached = true;
			return failure === null;
		}
		failOutput(`${WORKER_STDOUT_UNDRAINED_REASON} ${DRAIN_STDOUT_TIMEOUT_MS} ms`, "undrained");
	} else if (flush.kind === "failed") {
		handleWriteError(`stdout write failed: ${flush.error.message}`, flush.error);
	}
	return failure === null;
}

/** Exit after draining stdout; an incomplete trail turns a clean code into 1. */
export async function exitAfterDrain(code: number): Promise<never> {
	const complete = await drainStdout();
	if (stdoutDetached && stdoutSpoolSink !== null && failure === null) {
		process.exit(channelDetached ? code : WORKER_STDOUT_DETACHED_REPLAY_EXIT);
	}
	process.exit(complete || code !== 0 ? code : 1);
}
