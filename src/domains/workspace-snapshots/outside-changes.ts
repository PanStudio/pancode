// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { lstatSync, type Stats } from "node:fs";
import path from "node:path";
import { canonicalizeRawPath } from "../../core/path-canonical.js";
import { asRecord } from "../../core/type-guards.js";

/** Epoch milliseconds between which PanCode itself may have written files. */
export interface WriteSpan {
	from: number;
	to: number;
}

/** A file as `write` and `edit` record it on both sides of what they publish. */
interface FileState {
	bytes: number;
	mtimeMs: number;
}

/** The kernel stamps a file with the clock of its last tick, a little behind the clock the session file is written by. */
const TICK_MS = 20;

/** The file at `target`, or null where none is, a folder stands, or a file took the place of a folder above it. */
function fileAt(target: string): Stats | null {
	try {
		const stat = lstatSync(target);
		return stat.isDirectory() ? null : stat;
	} catch {
		return null;
	}
}

const holds = (span: WriteSpan, at: number): boolean => at >= span.from - TICK_MS && at <= span.to + TICK_MS;

/**
 * The files among `paths` that something other than this session's tool calls changed after `since`: the person's
 * editor or shell, a command left in the background, another session. Read from what the session file holds, the time
 * each call ran and the state each write and edit replaced and left, against the time of the file's last change, which
 * no program can set. So it is certain for a file it names, and silent on what these cannot show: a change made while a
 * call ran, one that a later command, unlike a later write or edit, wrote over, and one that a rewind put back.
 */
export function changedOutsideCalls(
	files: { root: string; cwd: string; paths: ReadonlyArray<string> },
	since: number,
	entries: ReadonlyArray<unknown>,
	rewinds: ReadonlyArray<WriteSpan>,
): string[] {
	const spans: WriteSpan[] = [...rewinds];
	const running = new Map<unknown, WriteSpan & { path: unknown }>();
	const left = new Map<string, FileState>();
	const replaced = new Map<string, number[]>();
	for (const raw of entries) {
		const entry = asRecord(raw);
		const payload = asRecord(entry?.payload);
		const at = Date.parse(String(entry?.timestamp));
		if (entry?.role === "tool_call") {
			const call = { from: at, to: Number.POSITIVE_INFINITY, path: asRecord(payload?.args)?.path };
			spans.push(call);
			running.set(payload?.toolCallId, call);
		} else if (entry?.role === "user") {
			// A call that died with its process has no result; it ended before the next message at the latest.
			for (const call of running.values()) call.to = Math.min(call.to, at);
		} else if (entry?.role === "tool_result") {
			const call = running.get(payload?.toolCallId);
			if (call === undefined) continue;
			running.delete(payload?.toolCallId);
			call.to = at;
			const file = asRecord(asRecord(asRecord(payload?.result)?.details)?.file);
			if (!file?.after || typeof call.path !== "string") continue;
			const [before, after] = [file.before as FileState | null, file.after as FileState];
			// The files are on a disk with another clock, such as a file server's: no time on them tells anything.
			if (!holds(call, after.mtimeMs)) return [];
			const target = canonicalizeRawPath(call.path, files.cwd);
			if (target === null) continue;
			const mine = left.get(target);
			if (before && (before.bytes !== mine?.bytes || before.mtimeMs !== mine.mtimeMs))
				replaced.set(target, [...(replaced.get(target) ?? []), before.mtimeMs]);
			left.set(target, after);
		}
	}
	const later = spans.filter((span) => span.to >= since);
	return files.paths.filter((rel) => {
		const target = path.join(files.root, rel);
		const stat = fileAt(target);
		const mine = left.get(target);
		const times = [...(replaced.get(target) ?? [])];
		if (stat && (stat.size !== mine?.bytes || stat.mtimeMs !== mine.mtimeMs)) times.push(stat.ctimeMs);
		return times.some((at) => at > since && !later.some((span) => holds(span, at)));
	});
}
