// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { expandChainMessages } from "../../../core/tool-surface.js";
import { asRecord } from "../../../core/type-guards.js";
import { pancodeDataDir } from "../../../core/xdg.js";
import { foldWorkingSet, recallableRefs } from "../../context/index.js";
import type { ContinuityCheckpointPayload } from "../../session/continuity/contract.js";
import {
	type ContinuityProjectionInput,
	continuityPayloadFromFold,
	DEFAULT_RESERVE_TOKENS,
	estimateTokens,
	type FileOperations,
	findLastEntry,
	formatExactFacts,
	isOperatorMessage,
	OPERATOR_NOTE_ENTRY,
	operatorMessageText,
	type PreservedUserContext,
	recordPriorFileOperations,
	resolveContinuityProjection,
	type SessionEntry,
	standingOperatorNotes,
	stripEchoedExactFacts,
	summaryOutputBudget,
	summaryRoomTokens,
} from "../../session/index.js";
import { forgetTextKey, readMemoryTombstones } from "../forget.js";
import {
	containsDigestedStatement,
	detectOperatorMemoryIntent,
	normalizeOperatorStatement,
} from "../operator-statement.js";
import type { CompactInput } from "./types.js";

/**
 * Walk entries from newest to oldest and return the index of the most recent
 * `compactionSummary` entry, or -1 when none is present. Mirrors pi-coding-agent's
 * `prevCompactionIndex` discovery in compaction.ts:613-618 so iterative
 * compactions do not re-summarize content already captured in a prior summary.
 */
export function findLatestCompactionIndex(entries: ReadonlyArray<SessionEntry>): number {
	for (let i = entries.length - 1; i >= 0; i--) {
		if (entries[i]?.kind === "compactionSummary") return i;
	}
	return -1;
}

/**
 * Whether a slice carries anything the summarizer would read. Custom records,
 * worker settlements, model changes and activation receipts serialize to an
 * empty or receipt-only conversation, and a paid call over them cannot reduce
 * context (#422).
 */
export function hasConversation(slice: ReadonlyArray<SessionEntry>): boolean {
	return slice.some(
		(entry) =>
			(entry.kind === "message" && entry.role !== "checkpoint") ||
			(entry.kind === "bashExecution" && entry.excludeFromContext !== true) ||
			entry.kind === "branchSummary",
	);
}

/** The operator turn an automatic pass carries verbatim whether or not it is cut, so it compresses nothing. */
export function preservedOperatorTurnId(input: CompactInput, entries: ReadonlyArray<SessionEntry>): string | undefined {
	if (input.pendingOperatorTurn) return undefined;
	return input.preserveUserTurnId ?? findLastEntry(entries, isOperatorMessage)?.turnId;
}

/**
 * A1(b) on a native route. A native checkpoint covers the whole ledger and its size is opaque, so what an automatic
 * pass would fold is the conversation since the latest checkpoint; below the summary room the portable path uses as
 * its bar, the paid native call gains nothing (CTX-12). A pass the request needs to fit, and /compact, always run.
 */
export function nativeSkipReason(input: CompactInput): "nothing-to-summarize" | "below-summary-room" | undefined {
	if (input.automatic !== true || input.requireFit === true) return undefined;
	const checkpoint = input.entries.map((entry) => entry.kind === "compactionSummary").lastIndexOf(true);
	const preserved = preservedOperatorTurnId(input, input.entries);
	const span = input.entries.slice(checkpoint + 1).filter((entry) => entry.turnId !== preserved);
	if (!hasConversation(span)) return "nothing-to-summarize";
	const room = summaryOutputBudget(
		input.model,
		input.reserveTokens ?? DEFAULT_RESERVE_TOKENS,
		input.summaryOutputCap,
		input.summaryThinkingLevel,
	).summaryRoom;
	return span.reduce((tokens, entry) => tokens + estimateTokens(entry), 0) < room ? "below-summary-room" : undefined;
}

/**
 * Provider messages a slice replays as, the unit a context snapshot's `messageRange` counts: a tool call rides in its
 * assistant message, and bookkeeping rows send nothing.
 */
export function conversationMessages(slice: ReadonlyArray<SessionEntry>): number {
	return slice.filter(
		(entry) =>
			(entry.kind === "message" && entry.role !== "checkpoint" && entry.role !== "tool_call") ||
			(entry.kind === "bashExecution" && entry.excludeFromContext !== true) ||
			entry.kind === "branchSummary",
	).length;
}

/**
 * Recover the context that the latest compaction left live. A compaction
 * summary is appended after the retained suffix, so on the next pass that
 * suffix sits immediately before the summary entry and is otherwise outside
 * `boundaryStart`. Replay drops both the older summary and that suffix once a
 * newer summary is appended; feeding them to every applicable prompt branch
 * lets the model produce a genuinely cumulative replacement checkpoint.
 */
export function priorCompactionContextEntries(
	entries: ReadonlyArray<SessionEntry>,
	compactionIndex: number,
): SessionEntry[] {
	const compaction = entries[compactionIndex];
	if (compaction?.kind !== "compactionSummary") return [];

	if (!compaction.firstKeptTurnId) return [compaction];
	const first = entries.findIndex((entry) => entry.turnId === compaction.firstKeptTurnId);
	if (first < 0) return [compaction];
	// A portable cut over the original ledger can straddle a native checkpoint.
	// Replay keeps only the latest summary, so the next paid pass must do the same.
	const retainedSuffix = entries.slice(first, compactionIndex).filter((entry) => entry.kind !== "compactionSummary");
	// Put the summary first: semantically it precedes the retained suffix even
	// though append-only session order stores the summary after that suffix.
	return [compaction, ...retainedSuffix];
}

/**
 * Sentences where the operator asked PanCode to remember something. A summarizing
 * model may drop such a value when the assistant declined to store it as
 * memory (p6/U1: `MARBLE-OTTER` survived live replay and not a resume), so
 * these sentences are carried verbatim next to the generated summary instead
 * of trusting it to keep them.
 */
const OPERATOR_NOTE_SENTENCE = /^(?:please\s+)?(?:remember|keep in mind|don'?t forget)\b/iu;
const OPERATOR_NOTE_MAX_CHARS = 400;
// The `/compact` instruction is the operator's own standing text: kept whole up to a hard bound.
const COMPACT_NOTE_PREFIX = "/compact: ";
const COMPACT_NOTE_MAX_CHARS = 8000;
const OPERATOR_NOTE_MAX_COUNT = 30;
const OPERATOR_NOTES_BLOCK = /<operator-notes\b([^>]*)>\s*\n([\s\S]*?)\n\s*<\/operator-notes\s*>/giu;

function escapeOperatorNote(note: string): string {
	// Newlines are encoded so a multi-line note stays one `- ` line in the block.
	return note
		.replace(/&/gu, "&amp;")
		.replace(/</gu, "&lt;")
		.replace(/>/gu, "&gt;")
		.replace(/\r/gu, "&#13;")
		.replace(/\n/gu, "&#10;");
}

function unescapeOperatorNote(note: string): string {
	return note
		.replace(/&lt;/gu, "<")
		.replace(/&gt;/gu, ">")
		.replace(/&#13;/gu, "\r")
		.replace(/&#10;/gu, "\n")
		.replace(/&amp;/gu, "&");
}

export function extractOperatorNotes(
	entries: ReadonlyArray<SessionEntry>,
	latest?: string,
	ledger = entries,
): string[] {
	// A withdrawal after the cut also retires a note copied into an earlier summary.
	const pinned = standingOperatorNotes(ledger);
	const withdrawn = new Set<string>();
	const digests = new Set<string>();
	for (const entry of ledger) {
		if (entry.kind !== "custom" || entry.customType !== OPERATOR_NOTE_ENTRY) continue;
		const data = asRecord(entry.data);
		if (typeof data?.text === "string" && !pinned.some((note) => note.id === data.id)) {
			const text = normalizeOperatorStatement(data.text);
			if (text) withdrawn.add(text);
		}
		if (typeof data?.digest === "string") digests.add(data.digest);
	}
	const notes = new Set<string>();
	const add = (note: string): void => {
		const trimmed = note.trim();
		if (trimmed.length === 0) return;
		const max = trimmed.startsWith(COMPACT_NOTE_PREFIX) ? COMPACT_NOTE_MAX_CHARS : OPERATOR_NOTE_MAX_CHARS;
		notes.add(trimmed.length > max ? `${trimmed.slice(0, max - 3)}...` : trimmed);
	};
	for (const entry of entries) {
		if (entry.kind === "compactionSummary") {
			for (const [, attributes, body] of entry.summary.matchAll(OPERATOR_NOTES_BLOCK)) {
				const escaped = /\bencoding=["']xml["']/iu.test(attributes ?? "");
				for (const line of (body ?? "").split("\n")) {
					const note = line.replace(/^- /u, "").trim();
					add(escaped ? unescapeOperatorNote(note) : note);
				}
			}
			continue;
		}
		const text = operatorMessageText(entry);
		if (text === null) continue;
		for (const sentence of text.split(/\n+|(?<=[.!?])\s+/u)) {
			const trimmed = sentence.trim();
			if (!OPERATOR_NOTE_SENTENCE.test(trimmed)) continue;
			add(trimmed);
		}
	}
	if (latest !== undefined) add(latest);
	if (notes.size) {
		const tombstones = readMemoryTombstones(pancodeDataDir());
		for (const note of notes) {
			const normalized = normalizeOperatorStatement(note);
			if (
				[...withdrawn].some((text) => normalized.includes(text)) ||
				[...digests].some((digest) => containsDigestedStatement(normalized, digest))
			)
				notes.delete(note);
			if (!tombstones.size) continue;
			const intent = detectOperatorMemoryIntent(note);
			if (
				tombstones.has(forgetTextKey(note)) ||
				(intent?.action === "remember" && tombstones.has(forgetTextKey(intent.text)))
			)
				notes.delete(note);
		}
	}
	for (const note of pinned) notes.add(note.text.trim());
	return [...notes].slice(-OPERATOR_NOTE_MAX_COUNT);
}

export function formatOperatorNotes(notes: ReadonlyArray<string>): string {
	if (notes.length === 0) return "";
	// Encode delimiters before promoting operator text into checkpoint context (p6/U1).
	return `\n\n<operator-notes encoding="xml">\n${notes.map((note) => `- ${escapeOperatorNote(note)}`).join("\n")}\n</operator-notes>`;
}

function createFileOps(): FileOperations {
	return { read: new Set(), modified: new Set() };
}

function recordFileOperation(fileOps: FileOperations, operation: unknown, filePath: unknown): void {
	if (typeof filePath !== "string" || filePath.trim().length === 0) return;
	const normalized = filePath.trim();
	if (operation === "read") {
		fileOps.read.add(normalized);
		return;
	}
	if (operation === "write" || operation === "edit" || operation === "create" || operation === "delete") {
		fileOps.modified.add(normalized);
	}
}

export function contentBlocks(payload: unknown): ReadonlyArray<Record<string, unknown>> {
	const content = asRecord(payload)?.content;
	if (!Array.isArray(content)) return [];
	return content.filter((block): block is Record<string, unknown> => !!block && typeof block === "object");
}

function extractPathArg(args: unknown): string | null {
	const obj = asRecord(args);
	if (!obj) return null;
	const candidate = obj.path ?? obj.file_path ?? obj.filePath;
	return typeof candidate === "string" && candidate.trim().length > 0 ? candidate.trim() : null;
}

function extractFileOpsFromMessage(entry: SessionEntry, fileOps: FileOperations): void {
	if (entry.kind !== "message") return;
	if (entry.role === "tool_call") {
		const obj = asRecord(entry.payload);
		if (!obj) return;
		const name = typeof obj.name === "string" ? obj.name : typeof obj.toolName === "string" ? obj.toolName : "";
		recordFileOperation(fileOps, name, extractPathArg(obj.args ?? obj.arguments ?? obj.input));
		return;
	}
	if (entry.role !== "assistant") return;
	for (const block of contentBlocks(entry.payload)) {
		if (block.type !== "toolCall") continue;
		const name = typeof block.name === "string" ? block.name : "";
		recordFileOperation(fileOps, name, extractPathArg(block.arguments ?? block.args ?? block.input));
	}
}

export function extractFileOps(entries: ReadonlyArray<SessionEntry>): FileOperations {
	const fileOps = createFileOps();
	// Chained read, write and edit steps touch files the summary must name.
	for (const entry of expandChainMessages(entries)) {
		if (entry.kind === "fileEntry") {
			recordFileOperation(fileOps, entry.operation, entry.path);
			continue;
		}
		if (entry.kind === "compactionSummary") {
			recordPriorFileOperations(entry.summary, (operation, filePath) => recordFileOperation(fileOps, operation, filePath));
			continue;
		}
		extractFileOpsFromMessage(entry, fileOps);
	}
	return fileOps;
}

/**
 * The continuity payload a checkpoint written now carries: the latest validated
 * fold over the full active path before the cut. A suppressed projection carries
 * nothing, and `continuityPayloadFromFold` refuses an unvalidated fold. The
 * summary flow and the step checkpoint both carry this.
 */
export function checkpointContinuityCarry(input: ContinuityProjectionInput): ContinuityCheckpointPayload | null {
	const fold = resolveContinuityProjection(input).current;
	return fold === null ? null : continuityPayloadFromFold(fold);
}

/**
 * The prior checkpoint's preserved request, carried while it is still the
 * latest operator turn in `entries`. A summary and a step checkpoint carry it by
 * this one rule; a summary may then replace it with the active request its cut
 * removes.
 */
export function carriedUserContext(
	entries: ReadonlyArray<SessionEntry>,
	prior: SessionEntry | undefined,
): PreservedUserContext | undefined {
	if (prior?.kind !== "compactionSummary" || !prior.userContext) return undefined;
	const latestOperator = findLastEntry(entries, isOperatorMessage);
	return !latestOperator || latestOperator.turnId === prior.userContext.turnId ? prior.userContext : undefined;
}

/** Only reassert an operator turn when the cut removes it from replay. */
export function cutUserContext(
	input: CompactInput,
	entries: ReadonlyArray<SessionEntry>,
	cut: number,
): PreservedUserContext | undefined {
	const id = preservedOperatorTurnId(input, entries);
	if (!id) return undefined;
	const index = entries.findIndex((entry) => entry.turnId === id);
	const entry = entries[index];
	if (!entry || index >= cut) return undefined;
	const text = operatorMessageText(entry);
	return text ? { turnId: id, text } : undefined;
}

/** Blocks a host checkpoint rebuilds from the entries. */
const CHECKPOINT_BUILT_BLOCK = /\n*<(operator-notes)\b[^>]*>[\s\S]*?<\/\1\s*>\n*/giu;

/**
 * A checkpoint the host writes without a model call. Its summary is the
 * latest summarized checkpoint's body (its goal and decisions, without the
 * blocks this one rebuilds, held to the summary's token room by dropping its
 * start), then `lead`, then the
 * operator notes and file facts with recall refs the entries
 * carry, exactly as a native checkpoint appends them, so a later summary and
 * `context(scope="recall")` still reach what the cut removed from replay. An
 * earlier step checkpoint is not carried: its body is that same summarized
 * checkpoint plus a lead the next lead supersedes, so a step chain holds one
 * body and one lead (x2-1). The previous checkpoint's preserved request
 * carries while it is still the latest operator turn, as in native compaction.
 */
export function hostCheckpoint(
	entries: ReadonlyArray<SessionEntry>,
	lead: string,
	cwd?: string,
): { summary: string; userContext?: PreservedUserContext } {
	const prior = entries[findLatestCompactionIndex(entries)];
	let carried = "";
	let userContext: PreservedUserContext | undefined;
	if (prior?.kind === "compactionSummary") {
		const summarized = findLastEntry(entries, (entry) => entry.kind === "compactionSummary" && entry.trigger !== "step");
		if (summarized?.kind === "compactionSummary")
			carried = stripEchoedExactFacts(summarized.summary.replace(CHECKPOINT_BUILT_BLOCK, "\n\n")).trim();
		const maxChars = summaryRoomTokens() * 4;
		if (carried.length > maxChars) {
			const marker = (dropped: number) => `[earlier checkpoint start truncated: ${dropped} characters dropped]\n`;
			const kept = maxChars - marker(carried.length).length;
			carried = `${marker(carried.length - kept)}${carried.slice(-kept)}`;
		}
		userContext = carriedUserContext(entries, prior);
	}
	const summary = `${carried.length > 0 ? `${carried}\n\n---\n\n` : ""}${lead}${formatOperatorNotes(extractOperatorNotes(entries))}${formatExactFacts(extractFileOps(entries), entries, cwd, recallableRefs(entries, foldWorkingSet(entries), { keptFrom: entries.length }))}`;
	return { summary, ...(userContext !== undefined ? { userContext } : {}) };
}
