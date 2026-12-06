// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Minimal control-lane stderr guard, kept free of protocol and runtime imports
 * so `worker/entry.ts` installs it before evaluating the rest of the worker
 * module graph.
 */

import { CONTROL_FRAME_PREFIX } from "../lib/worker-wire/control-prefix.js";

/**
 * Text that is not a control frame, such as a model-written command echoed in a
 * diagnostic, must not start a stderr line with the lane marker, or the
 * orchestrator parses it as a frame. Lines that do, or that begin with a piece
 * of it a later write could complete, are indented by one space.
 */
function neutralizeControlPrefix(text: string, atLineStart: boolean): string {
	let out = "";
	let lineStart = atLineStart;
	for (const piece of text.split(/(?<=\n)/u)) {
		const head = piece.slice(0, CONTROL_FRAME_PREFIX.length);
		const risky = lineStart && head.length > 0 && CONTROL_FRAME_PREFIX.startsWith(head.replace(/\n$/u, "") || "\0");
		out += risky ? ` ${piece}` : piece;
		lineStart = piece.endsWith("\n");
	}
	return out;
}

let rawStderrWrite: ((chunk: string) => void) | null = null;
let stderrAtLineStart = true;
let detachedStderrSink: ((text: string) => void) | null = null;

/** Route subsequent stderr writes and non-heartbeat control frames to `sink` instead of the closed stderr pipe. */
export function detachControlLane(sink: (text: string) => void): void {
	detachedStderrSink = sink;
}

export function isDetachedControlLane(): boolean {
	return detachedStderrSink !== null;
}

/** Route every non-frame stderr write in this worker through neutralizeControlPrefix and guard stderr EPIPE. */
export function guardControlLane(): void {
	if (rawStderrWrite !== null) return;
	process.stderr.on("error", () => {
		// Control-lane diagnostics are best effort; a vanished SSH pipe must not crash a detachable worker.
	});
	const raw = process.stderr.write.bind(process.stderr) as (chunk: string | Uint8Array, ...rest: unknown[]) => boolean;
	rawStderrWrite = (chunk) => raw(chunk);
	process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
		const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
		const safe = neutralizeControlPrefix(text, stderrAtLineStart);
		if (text.length > 0) stderrAtLineStart = text.endsWith("\n");
		if (detachedStderrSink !== null) {
			detachedStderrSink(safe);
			return true;
		}
		return raw(safe, ...rest);
	}) as typeof process.stderr.write;
}

/** Write an already-encoded control frame straight to the unguarded stderr sink or detached spool. */
export function writeEncodedControlFrame(encoded: string): void {
	const sink = detachedStderrSink ?? rawStderrWrite;
	if (sink === null) process.stderr.write(encoded);
	else {
		sink(stderrAtLineStart ? encoded : `\n${encoded}`);
		stderrAtLineStart = true;
	}
}
