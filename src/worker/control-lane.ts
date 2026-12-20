// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Worker-side control lane writer.
 *
 * Control frames go to stderr behind the lane marker, never to stdout. A run
 * that floods stdout with tool output therefore cannot delay a heartbeat or a
 * cancellation acknowledgement behind megabytes of queued bulk frames: the two
 * lanes are separate pipes with separate kernel buffers.
 *
 * Writes are synchronous and best effort. A control frame that cannot be
 * written is not worth aborting a run over, and the orchestrator already treats
 * a missing heartbeat as a stall.
 */

import {
	encodeControlFrame,
	WORKER_DETACH_EXITED_MARKER,
	type WorkerControlFrame,
} from "../lib/worker-wire/protocol.js";
import { detachControlLane, isDetachedControlLane, writeEncodedControlFrame } from "./control-lane-guard.js";

export { detachControlLane };

/**
 * Connected + detached encrypted control spool hook.
 * Receives the single encoded control frame line, encrypts & appends it to
 * `stderr.log`, and returns the `@pancode-detach-record/1 ...` wire line to
 * forward on stderr while connected.
 */
export type ControlSpoolSink = (encodedControlLine: string) => string;

let controlSpoolSink: ControlSpoolSink | null = null;

/** Install or clear the encrypted control-lane spool sink for v1 SSH deliveries. */
export function configureControlSpoolSink(sink: ControlSpoolSink | null): void {
	controlSpoolSink = sink;
}

/** Emit the terminal `@pancode-detach-exited/3 <canonicalFinalMeta>` marker on live stderr. */
export function writeDetachTerminalMarker(canonicalFinalMetaJson: string): void {
	if (isDetachedControlLane()) return;
	try {
		writeEncodedControlFrame(`${WORKER_DETACH_EXITED_MARKER}${canonicalFinalMetaJson}\n`);
	} catch {
		// Broken live stderr never suppresses the committed spool; home replays via `--attach`.
	}
}

export function emitControlFrame(frame: WorkerControlFrame): void {
	// Heartbeats stay unwrapped for liveness and are never counted in `finalControlSeq`.
	if (frame.kind === "heartbeat") {
		if (isDetachedControlLane()) return;
		try {
			writeEncodedControlFrame(encodeControlFrame(frame));
		} catch {
			// The orchestrator's stall watchdog covers a wedged control lane.
		}
		return;
	}
	const encoded = encodeControlFrame(frame);
	if (controlSpoolSink !== null) {
		let wrapped: string;
		try {
			wrapped = controlSpoolSink(encoded);
		} catch {
			// Spool failure aborts through onSpoolError; never fall back to unencrypted stderr.
			return;
		}
		if (isDetachedControlLane()) return;
		try {
			writeEncodedControlFrame(wrapped);
		} catch {
			// Live stderr EPIPE leaves the encrypted frame safely in stderr.log for `--attach`.
		}
		return;
	}
	try {
		writeEncodedControlFrame(encoded);
	} catch {
		// The orchestrator's stall watchdog covers a wedged control lane.
	}
}
