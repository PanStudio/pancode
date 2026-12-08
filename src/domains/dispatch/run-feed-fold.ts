// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * Incremental reader for each dispatched run's chronological display feed
 * (`<stateDir>/runs/<runId>/feed.jsonl`) and successor-run lookup across
 * retries and fleet steps.
 *
 * Feeds are folded incrementally: a run's fold remembers how many bytes it
 * consumed and reads only what was appended since, so polling live workers at
 * the monitor cadence costs small reads rather than whole-file reparses.
 */

import { closeSync, openSync, readSync, statSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { GLYPH } from "../../core/glyphs.js";
import { HOST_VERIFICATION_EVENT, type VerificationSlotState } from "../../core/host-verification.js";
import { pancodeStateDir } from "../../core/xdg.js";
import { sanitizeCallTargetText } from "../../lib/call-target/call-target.js";
import { redactSecretString } from "../../lib/secrets/redaction.js";
import { RUN_FEED_READ_TAIL_BYTES, type RunFeedLine, readRunFeedLine, runFeedPath } from "./run-feed.js";
import { readFleetRun, readLedgerSnapshot } from "./state.js";
import type { RunEnvelope } from "./types.js";

/** Stream rows a run keeps; the head goes first, as in a terminal's scrollback. */
const STREAM_ROW_LIMIT = 600;
/** Characters one prose row keeps of a long answer; the newest text wins. */
const TEXT_ROW_MAX_CHARS = 8000;
/** Bytes one poll folds from a single feed, so a huge backlog cannot stall a frame. */
const FOLD_READ_MAX_BYTES = 512 * 1024;

export type StreamRowKind = "tool" | "text" | "thinking" | "approval" | "decision" | "error" | "note";

/** One row of a worker's live stream, in the order it happened. */
export interface StreamRow {
	at: string;
	kind: StreamRowKind;
	/** Prose, a call's object, or a note; raw, sanitized by the renderer. */
	text: string;
	tool?: string;
	verb?: string;
	outcome?: "ok" | "error" | "blocked";
	durationMs?: number;
	reason?: string;
	/** A call that started and has not finished. */
	pending?: boolean;
}

/** `verification-queued` and `verifying` follow the worker: its checks wait for, then hold, the verification slot. */
export type WorkerPhase =
	| "starting"
	| "thinking"
	| "writing"
	| "tool"
	| "waiting"
	| "verification-queued"
	| "verifying"
	| "settled";

export interface RunFold {
	present: boolean;
	/** True when the writer dropped lines, this reader skipped a head, or rows fell off the top. */
	truncated: boolean;
	rows: StreamRow[];
	droppedRows: number;
	/** The feed lost events this fold never saw, at the writer's size cap or a head this reader skipped. */
	eventsUnread: boolean;
	/** The call running now, if any. */
	current: StreamRow | null;
	/** The call that finished last. */
	last: StreamRow | null;
	/** The permission ask the worker escalated to the operator and nobody has answered yet. */
	asking: StreamRow | null;
	phase: WorkerPhase;
	terminal: { outcome: string; detail?: string } | null;
}

interface FoldCursor {
	path: string;
	offset: number;
	decoder: StringDecoder;
	partial: string;
	/** Drop the first line read: it is the tail of a line the read started inside. */
	skipFirst: boolean;
	/** Starts still waiting for a finish, by correlation id. */
	pendingById: Map<string, StreamRow>;
	/** The next prose delta starts a new row rather than continuing the last one. */
	paragraphBreak: boolean;
	/** The prose row the worker's accepted report streamed into; its last deltas can land after the acceptance. */
	reportRow: StreamRow | null;
	fold: RunFold;
}

function emptyFold(): RunFold {
	return {
		present: false,
		truncated: false,
		rows: [],
		droppedRows: 0,
		eventsUnread: false,
		current: null,
		last: null,
		asking: null,
		phase: "starting",
		terminal: null,
	};
}

function newCursor(path: string): FoldCursor {
	return {
		path,
		offset: 0,
		decoder: new StringDecoder("utf8"),
		partial: "",
		skipFirst: false,
		pendingById: new Map(),
		paragraphBreak: true,
		reportRow: null,
		fold: emptyFold(),
	};
}

function pushRow(cursor: FoldCursor, row: StreamRow): StreamRow {
	const fold = cursor.fold;
	fold.rows.push(row);
	if (fold.rows.length > STREAM_ROW_LIMIT) {
		const dropped = fold.rows.splice(0, fold.rows.length - STREAM_ROW_LIMIT);
		fold.droppedRows += dropped.length;
		fold.truncated = true;
	}
	return row;
}

function lastPendingFor(fold: RunFold, tool: string): StreamRow | undefined {
	for (let index = fold.rows.length - 1; index >= 0; index -= 1) {
		const row = fold.rows[index];
		if (row?.kind === "tool" && row.pending === true && row.tool === tool) return row;
	}
	return undefined;
}

function latestPending(fold: RunFold): StreamRow | null {
	for (let index = fold.rows.length - 1; index >= 0; index -= 1) {
		const row = fold.rows[index];
		if (row?.kind === "tool" && row.pending === true) return row;
	}
	return null;
}

function appendText(cursor: FoldCursor, at: string, text: string): void {
	const fold = cursor.fold;
	const last = fold.rows[fold.rows.length - 1];
	if (!cursor.paragraphBreak && last?.kind === "text") {
		const joined = last.text + text;
		last.text =
			joined.length > TEXT_ROW_MAX_CHARS ? `${GLYPH.ellipsis}${joined.slice(joined.length - TEXT_ROW_MAX_CHARS)}` : joined;
	} else {
		pushRow(cursor, {
			at,
			kind: "text",
			text: text.length > TEXT_ROW_MAX_CHARS ? text.slice(-TEXT_ROW_MAX_CHARS) : text,
		});
	}
	cursor.paragraphBreak = false;
	fold.phase = "writing";
}

/**
 * Once its message ends, the accepted report's prose row becomes a note: the JSON repeats the run record, which reads
 * the same report in words. A row holding more than the one object stays the prose it is.
 */
function settleReportRow(cursor: FoldCursor): void {
	const row = cursor.reportRow;
	cursor.reportRow = null;
	if (row?.kind !== "text") return;
	try {
		const value: unknown = JSON.parse(row.text);
		if (value === null || typeof value !== "object" || Array.isArray(value)) return;
	} catch {
		// Prose that is not a single JSON report object stays as streamed prose.
		return;
	}
	row.kind = "note";
	row.text = "result submitted";
}

function applyEvent(cursor: FoldCursor, line: Extract<RunFeedLine, { kind: "event" }>): void {
	const fold = cursor.fold;
	const detail = line.detail ?? "";
	switch (line.type) {
		case "text":
			if (detail.length > 0) appendText(cursor, line.at, detail);
			return;
		case "thinking": {
			cursor.paragraphBreak = true;
			fold.phase = "thinking";
			const last = fold.rows[fold.rows.length - 1];
			if (last?.kind !== "thinking") pushRow(cursor, { at: line.at, kind: "thinking", text: "" });
			return;
		}
		case "pancode_tool_start": {
			cursor.paragraphBreak = true;
			const tool = line.tool ?? "tool";
			const row = pushRow(cursor, {
				at: line.at,
				kind: "tool",
				text: detail,
				tool,
				...(line.verb !== undefined ? { verb: line.verb } : {}),
				pending: true,
			});
			if (line.callId !== undefined) cursor.pendingById.set(line.callId, row);
			fold.current = row;
			fold.phase = "tool";
			return;
		}
		case "pancode_tool_finish": {
			cursor.paragraphBreak = true;
			const tool = line.tool ?? "tool";
			const outcome = line.outcome;
			let row = line.callId !== undefined ? cursor.pendingById.get(line.callId) : undefined;
			if (line.callId !== undefined) cursor.pendingById.delete(line.callId);
			row ??= lastPendingFor(fold, tool);
			if (row === undefined) {
				row = pushRow(cursor, {
					at: line.at,
					kind: "tool",
					text: detail,
					tool,
					...(line.verb !== undefined ? { verb: line.verb } : {}),
				});
			}
			row.pending = false;
			if (outcome !== undefined) row.outcome = outcome;
			if (line.durationMs !== undefined) row.durationMs = line.durationMs;
			if (line.reason !== undefined) row.reason = line.reason;
			fold.last = row;
			fold.current = latestPending(fold);
			fold.phase = fold.current === null ? "waiting" : "tool";
			return;
		}
		case "message_end":
			settleReportRow(cursor);
			cursor.paragraphBreak = true;
			// Only a message that streamed no prose carries its text here (an ACP peer).
			if (detail.length > 0) {
				appendText(cursor, line.at, detail);
				cursor.paragraphBreak = true;
			}
			if (fold.phase === "writing" || fold.phase === "thinking") fold.phase = "waiting";
			return;
		case "pancode_permission_escalated":
			fold.asking = pushRow(cursor, {
				at: line.at,
				kind: "approval",
				text: detail,
				...(line.tool ? { tool: line.tool } : {}),
			});
			return;
		case "pancode_permission_resolved":
			fold.asking = null;
			pushRow(cursor, {
				at: line.at,
				kind: "decision",
				text: detail,
				...(line.tool ? { tool: line.tool } : {}),
				outcome: line.outcome ?? "blocked",
				...(line.reason ? { reason: line.reason } : {}),
			});
			return;
		case "pancode_run_outcome":
			pushRow(cursor, { at: line.at, kind: "error", text: detail, ...(line.reason ? { reason: line.reason } : {}) });
			return;
		case "pancode_helper_result": {
			const last = fold.rows[fold.rows.length - 1];
			cursor.reportRow = last?.kind === "text" ? last : null;
			return;
		}
		case "pancode_helper_result_rejected":
			pushRow(cursor, {
				at: line.at,
				kind: "error",
				text: `result rejected${line.reason ? `: ${line.reason}` : ""}`,
				...(detail.length > 0 ? { reason: `submitted ${detail}` } : {}),
			});
			return;
		case "pancode_steer_received":
			pushRow(cursor, { at: line.at, kind: "note", text: `steering received${detail ? ` (${detail})` : ""}` });
			return;
		case "agent_start":
			fold.phase = "starting";
			return;
		case "agent_end":
			settleReportRow(cursor);
			fold.current = null;
			fold.phase = "waiting";
			return;
		case HOST_VERIFICATION_EVENT:
			fold.current = null;
			fold.phase =
				detail === ("waiting for a verification slot" satisfies VerificationSlotState)
					? "verification-queued"
					: "verifying";
			if (detail.length > 0) pushRow(cursor, { at: line.at, kind: "note", text: detail });
			return;
		default:
			if (detail.length > 0) pushRow(cursor, { at: line.at, kind: "note", text: `${line.type}: ${detail}` });
	}
}

function applyLine(cursor: FoldCursor, line: RunFeedLine): void {
	const fold = cursor.fold;
	switch (line.kind) {
		case "open":
			return;
		case "event":
			applyEvent(cursor, line);
			return;
		case "journal_truncated":
			fold.truncated = true;
			fold.eventsUnread = true;
			pushRow(cursor, { at: line.at, kind: "note", text: "the feed reached its size cap; later events were dropped" });
			return;
		case "result":
			return;
		case "terminal":
			settleReportRow(cursor);
			fold.terminal =
				line.detail === undefined ? { outcome: line.outcome } : { outcome: line.outcome, detail: line.detail };
			for (const row of fold.rows) {
				if (row.pending === true) row.pending = false;
			}
			cursor.pendingById.clear();
			fold.current = null;
			fold.asking = null;
			fold.phase = "settled";
	}
}

/**
 * Fold what was appended to a run's feed since the last call. A file that
 * shrank was replaced, and its fold starts over; a first read of a large file
 * starts at the reader tail like `readRunFeed` does.
 */
function advance(cursor: FoldCursor): FoldCursor {
	let size: number;
	try {
		size = statSync(cursor.path).size;
	} catch {
		// Feed file not created yet or removed; keep cursor clean and mark absent.
		cursor.fold.present = false;
		return cursor;
	}
	let current = cursor;
	if (size < current.offset) current = newCursor(current.path);
	current.fold.present = true;
	if (size === current.offset) return current;
	if (current.offset === 0 && size > RUN_FEED_READ_TAIL_BYTES) {
		current.offset = size - RUN_FEED_READ_TAIL_BYTES;
		current.skipFirst = true;
		current.fold.truncated = true;
		current.fold.eventsUnread = true;
	}
	const length = Math.min(size - current.offset, FOLD_READ_MAX_BYTES);
	const buffer = Buffer.allocUnsafe(length);
	let read = 0;
	try {
		const fd = openSync(current.path, "r");
		try {
			read = readSync(fd, buffer, 0, length, current.offset);
		} finally {
			closeSync(fd);
		}
	} catch {
		// Transient read error while the writer rotates or closes; retry on next poll.
		return current;
	}
	current.offset += read;
	const lines = (current.partial + current.decoder.write(buffer.subarray(0, read))).split("\n");
	current.partial = lines.pop() ?? "";
	if (current.skipFirst) {
		lines.shift();
		current.skipFirst = false;
	}
	for (const raw of lines) {
		if (raw.length === 0) continue;
		const line = readRunFeedLine(raw);
		if (line !== null) applyLine(current, line);
	}
	return current;
}

/** Folds for every run the surface has looked at, advanced on each poll. */
export interface RunFoldCache {
	fold(runId: string): RunFold;
	/** Read the last folded state from memory without touching the filesystem. */
	peek(runId: string): RunFold;
	/** Forget runs no longer tracked, so a long session does not keep every fold. */
	retain(runIds: ReadonlySet<string>): void;
}

export function createRunFoldCache(stateDir = pancodeStateDir()): RunFoldCache {
	const cursors = new Map<string, FoldCursor>();
	return {
		fold(runId: string): RunFold {
			const cursor = cursors.get(runId) ?? newCursor(runFeedPath(runId, stateDir));
			const advanced = advance(cursor);
			cursors.set(runId, advanced);
			return advanced.fold;
		},
		peek(runId: string): RunFold {
			return cursors.get(runId)?.fold ?? emptyFold();
		},
		retain(runIds: ReadonlySet<string>): void {
			for (const runId of cursors.keys()) {
				if (!runIds.has(runId)) cursors.delete(runId);
			}
		},
	};
}

/** The descriptor vocabulary's progressive verbs in the past tense. */
const FINISHED_VERBS: Readonly<Record<string, string>> = {
	reading: "read",
	editing: "edited",
	writing: "wrote",
	listing: "listed",
	running: "ran",
	searching: "searched",
	finding: "found",
	fetching: "fetched",
	verifying: "checked",
	navigating: "navigated",
	inspecting: "inspected",
	monitoring: "monitored",
	steering: "steered",
	dispatching: "dispatched",
	deleting: "deleted",
	moving: "moved",
	thinking: "thought",
	calling: "called",
};

/** Worker-adjacent text crosses a trust boundary: one line, no control bytes, no secrets. */
export function cleanStreamText(text: string): string {
	return sanitizeCallTargetText(redactSecretString(text));
}

/** A call as `verb object`, present tense while it runs and past once it finished. */
export function formatStreamCallText(row: Pick<StreamRow, "tool" | "verb" | "text" | "pending">): string {
	const verb =
		row.verb === undefined ? (row.tool ?? "tool") : row.pending ? row.verb : (FINISHED_VERBS[row.verb] ?? row.verb);
	const object = cleanStreamText(row.text);
	return object.length > 0 ? `${cleanStreamText(verb)} ${object}` : cleanStreamText(verb);
}

/** `+m:ss` from the run's start, the chronological stream's time column. */
export function formatStreamOffset(ms: number): string {
	const seconds = Math.max(0, Math.floor(ms / 1000));
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `+${minutes}:${String(seconds % 60).padStart(2, "0")}`;
	return `+${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}`;
}

export interface FleetRunContext {
	rootId: string;
	name: string;
	plannedSteps: number;
	settledSteps: number;
	running: boolean;
}

export function readFleetRunContext(rootId: string, stateDir?: string): FleetRunContext | null {
	try {
		const record = readFleetRun(rootId, stateDir);
		if (record === null) return null;
		return {
			rootId,
			name: record.fleet,
			plannedSteps: record.stepIds?.length ?? 0,
			settledSteps: record.steps?.length ?? 0,
			running: record.endedAt === null,
		};
	} catch {
		// Fleet run record absent or unreadable; callers treat fleet context as optional.
		return null;
	}
}

/**
 * The run that carries a finished run's work on: a retry of it, or the next
 * step of the fleet run it belonged to. A live one is preferred, then the
 * newest started. Takeover follows it so watching a fleet run or a retried
 * worker never ends on a run that already finished.
 */
function findSuccessorRun(runs: ReadonlyArray<RunEnvelope>, runId: string): string | null {
	const run = runs.find((entry) => entry.id === runId);
	if (run === undefined || run.endedAt === null) return null;
	const startedMs = Date.parse(run.startedAt);
	const fleetRoot = run.lineage?.rootRunId?.startsWith("fleet-") ? run.lineage.rootRunId : null;
	const candidates = runs.filter(
		(entry) =>
			entry.id !== run.id &&
			Date.parse(entry.startedAt) >= startedMs &&
			(entry.lineage?.parentRunId === run.id || (fleetRoot !== null && entry.lineage?.rootRunId === fleetRoot)),
	);
	if (candidates.length === 0) return null;
	const live = candidates.filter((entry) => entry.endedAt === null);
	const pool = live.length > 0 ? live : candidates;
	pool.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
	return pool[0]?.id ?? null;
}

export function successorRunFromLedger(runId: string, stateDir?: string): string | null {
	try {
		return findSuccessorRun(readLedgerSnapshot(null, stateDir).runs, runId);
	} catch {
		// Ledger unreadable; successor lookup is best effort.
		return null;
	}
}
