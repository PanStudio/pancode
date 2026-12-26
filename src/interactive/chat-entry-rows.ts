// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { performance } from "node:perf_hooks";
import { AssistantProseProjection } from "../core/assistant-prose.js";
/**
 * One transcript entry as rows: operator prompts, error segments, and the turn layout that joins thinking, tool, text
 * and receipt blocks under the prose gutter.
 */
import { clockLocal } from "../core/format-time.js";
import { UNICODE_GLYPH } from "../core/glyphs.js";
import { selfSentHeading, WORKER_RESULT_ORIGIN } from "../core/turn-origin.js";
import {
	COPY_END_MARK,
	COPY_TIGHT_MARK,
	copyMark,
	extractAnsiCode,
	leadingCopyMark,
	stripTerminalSequences,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "../engine/tui.js";
import { sanitizeCallTargetText, sanitizeMultilineDisplayText } from "../lib/call-target/call-target.js";
import {
	dimLine,
	dimText,
	GUIDANCE,
	GUTTER_ROW_MARK,
	hangProseLines,
	OSC133_PROMPT_START,
	PROSE_GUTTER,
	PROSE_GUTTER_WIDTH,
	RED_CRIT,
	RESET,
	readingWidth,
	SECONDARY,
	USER_BAR,
} from "./chat-ink.js";
import { continuationMark, isBlankRow, renderTextSegmentLines, renderTextSegmentParts } from "./chat-markdown.js";
import {
	REASON_RAIL,
	renderThinkingRail,
	streamThinkingRail,
	THINKING_NOT_RETAINED_LABEL,
	THINKING_PROVIDER_HIDDEN_LABEL,
	THINKING_PROVIDER_SUMMARIZED_LABEL,
} from "./chat-thinking-rail.js";
import {
	failedCall,
	finishedCall,
	foldFamily,
	type QueuedRows,
	renderToolSegmentLines,
	toolBlockGap,
} from "./chat-tool-rows.js";
import {
	type AssistantSegment,
	carriesOutput,
	type ErrorSegment,
	findSkillSuggestionLine,
	hasVisibleOutput,
	isStraySegment,
	skillSuggestionSplit,
	type TextSegment,
	type TextSegmentParts,
	type ToolSegment,
	type TranscriptEntry,
	type UserTurnStatus,
	type WorkerTranscriptEntry,
} from "./chat-transcript-model.js";
import { renderTurnUsageLine } from "./chat-turn-receipt.js";
import { keepRows, keptPieceRows, type RowPiece } from "./kept-rows.js";
import { renderNoticeRow } from "./renderers/notice.js";
import { previewBudget, previewRows } from "./renderers/preview.js";
import {
	presentProviderError,
	providerErrorEvidence,
	providerFailureAdvice,
	providerFailureEvidence,
	providerFailureHeadline,
} from "./renderers/provider-error.js";
import { renderRetryStatus } from "./renderers/retry-status.js";
import { renderSkillSuggestionRow } from "./renderers/skill-rows.js";
import { RAIL_NORMAL } from "./renderers/tool-call-model.js";
import { hasToolBody, isTaskFold, renderFoldedGroup, type ToolFoldFamily } from "./renderers/tool-fold.js";
import type { WorkerEntryRenderOptions } from "./renderers/worker-entry.js";
import { renderWorkerEntryLines } from "./renderers/worker-entry.js";
import { GLYPH, type PancodeTheme, pancodeTheme, SGR_BOLD, SGR_BOLD_OFF } from "./theme/index.js";
import { skinEpoch } from "./theme/tokens.js";
import type { TranscriptDetailPolicy } from "./transcript-detail.js";

/**
 * Render a terminal-error segment in the error token. Terminal markers such as
 * `[error] ...`, `[aborted] ...`, and `[stopped: length] ...` render as red
 * message text rather than plain markdown, so a failed turn is visibly a
 * failure. Each source line wraps to width and carries the error color.
 */
function renderErrorSegmentLines(seg: ErrorSegment, width: number, unbounded: boolean): string[] {
	const out: string[] = [];
	const headline = !unbounded && seg.route ? providerFailureHeadline(seg.route) : null;
	if (seg.route && headline !== null) {
		// The plain sentence and the way out read first; the row fold takes what the provider said before either.
		for (const wrapped of wrapTextWithAnsi(headline, width)) out.push(`${RED_CRIT()}${wrapped}${RESET}`);
		for (const row of [providerFailureAdvice(seg.route, seg.text), providerFailureEvidence(seg.route, seg.text)])
			for (const wrapped of wrapTextWithAnsi(row, width)) out.push(`${SECONDARY()}${wrapped}${RESET}`);
		return out;
	}
	// The row's ✗ already says it failed; `✗ [error] cannot load…` said it twice in the store's own marker. /views keeps it.
	const shown = unbounded
		? providerErrorEvidence(seg.text)
		: presentProviderError(seg.text, { remedyStated: seg.route !== undefined && seg.route !== null }).replace(
				/^\[error\] /u,
				"",
			);
	for (const line of shown.split("\n")) {
		for (const wrapped of wrapTextWithAnsi(line, width)) {
			out.push(`${RED_CRIT()}${wrapped}${RESET}`);
		}
	}
	if (seg.route) {
		for (const wrapped of wrapTextWithAnsi(providerFailureAdvice(seg.route, seg.text), width))
			out.push(`${SECONDARY()}${wrapped}${RESET}`);
	}
	return out;
}

/** Neutral assistant-message marker; byte-stable between streaming and settled frames. */
const PANCODE_PREFIX = () => `${dimText(GLYPH.agent)} `;
/** PanCode wrote this about a failure, so it never wears the mark of something the model said. */
const PANCODE_PREFIX_ERROR = () => `${RED_CRIT()}${GLYPH.error}${RESET} `;
/**
 * Operator prompts wear the accent bar on every row and bold text, so the
 * operator's words are never the same weight as the agent prose beneath them.
 */
const USER_PREFIX = () => `${GUIDANCE()}${USER_BAR}${RESET} `;
/**
 * A prompt PanCode has taken but not yet committed. The bar is dim rather than
 * the accent, the text is not bold, and the row says so, because the transcript used
 * to paint an uncommitted prompt exactly like a durable user turn while the
 * ledger still had no entry for it (issue #251).
 */
const USER_PREFIX_PENDING = () => `${SECONDARY()}${USER_BAR}${RESET} `;
/**
 * The uncommitted-row tails, stored as plain text so their width can be spent
 * against the row's budget before the dim codes go on. Both begin with the
 * separating space they carry when they ride on the end of a body line.
 */
const USER_PENDING_TAIL = ` ${GLYPH.sep} sending`;
const USER_REFUSED_RESTORED_TAIL = ` ${GLYPH.sep} not sent ${GLYPH.sep} back in the composer: edit it or press Enter`;
const USER_REFUSED_TAIL = ` ${GLYPH.sep} not sent ${GLYPH.sep} copy it from this row to send it again`;

/** The cells of the time column at a row's right end: two of room, and a clock of up to eight. */
const TIME_COLUMN = 10;
/** A narrower transcript has no time column; its rows keep those cells. */
const TIME_COLUMN_FROM = 99;

/** A step's first row, `width` wide at most, with the moment it began in the time column, which a copy leaves out. */
function stampRow(row: string, at: number, width: number, marks: boolean): string {
	const clock = clockLocal(at).replace(/^0/u, "");
	const room = " ".repeat(Math.max(1, width + TIME_COLUMN - visibleWidth(row) - clock.length));
	return `${row}${marks ? COPY_END_MARK : ""}${room}${pancodeTheme().fg("metadata", clock)}`;
}

/** The width an entry's rows take beside Detailed's time column, and what stamps a step's rows; an export has none. */
function timeColumn(
	fullWidth: number,
	detail: TranscriptDetailPolicy,
	unboundedToolBodies: boolean,
	marks: boolean,
): { timed: boolean; width: number; stamped: (lines: string[], at: number) => string[] } {
	const timed = detail.provenance && !unboundedToolBodies && fullWidth >= TIME_COLUMN_FROM;
	const width = timed ? fullWidth - TIME_COLUMN : fullWidth;
	const stamped = (lines: string[], at: number): string[] => {
		const first = lines[0];
		return timed && first !== undefined ? [stampRow(first, at, width, marks), ...lines.slice(1)] : lines;
	};
	return { timed, width, stamped };
}

/**
 * A text segment's rows under the gutter, keeping the hung row of every row
 * that has not changed since the last frame (#428). A streaming answer's rows
 * above its open tail are the same strings frame to frame, and building a new
 * string for each of them cost more than rendering the tail, then cost the
 * terminal renderer again to flatten and compare them.
 */
function hangRow(line: string, prefix: string, marks: boolean): string {
	if (!marks) return `${prefix}${line}`;
	// Every hung row is marked ahead of its gutter, so fullscreen copy drops the glyph and the gutter cells (#453).
	const mark = leadingCopyMark(line);
	return mark === undefined
		? `${GUTTER_ROW_MARK}${prefix}${line}`
		: `${copyMark(mark.kind, mark.cells + PROSE_GUTTER_WIDTH)}${prefix}${line.slice(mark.length)}`;
}

/** What a prose block's first row opens with, and the moment its time column states when it has one. */
interface ProseLead {
	prefix: string;
	at: number | undefined;
	width: number;
}

/** `rows[0, end)` hung: the first under `lead`, every later row under the prose gutter. */
function hangRows(rows: readonly string[], lead: ProseLead | null, marks: boolean, end = rows.length): string[] {
	const output: string[] = [];
	for (let index = 0; index < end; index += 1) {
		const opens = index === 0 ? lead : null;
		const row = hangRow(rows[index] ?? "", opens?.prefix ?? PROSE_GUTTER, marks);
		output.push(opens?.at === undefined ? row : stampRow(row, opens.at, opens.width, marks));
	}
	return output;
}

function hangSegmentLines(seg: TextSegment, lines: string[], lead: ProseLead, marks: boolean): string[] {
	const memo = seg.hung;
	const kept = memo?.prefix === lead.prefix && memo.at === lead.at && memo.marks === marks;
	if (kept && memo.input === lines) return memo.output;
	// The unchanged rows lead: find where they end, copy their hung rows in one native slice, and hang the rest.
	let same = 0;
	if (kept) {
		const limit = Math.min(lines.length, memo.input.length);
		while (same < limit && memo.input[same] === lines[same]) same += 1;
	}
	const hung = (index: number): string => hangRow(lines[index] ?? "", PROSE_GUTTER, marks);
	let output: string[];
	if (same > 0 && memo !== undefined) {
		// One exact-size copy: a reply's rows are a large array, and a slice grown by a push allocated it twice.
		const base = memo.output;
		if (lines.length <= base.length) output = base.slice(0, lines.length);
		else {
			const added: string[] = [];
			for (let index = base.length; index < lines.length; index += 1) added.push(hung(index));
			output = base.concat(added);
		}
		for (let index = same; index < Math.min(lines.length, base.length); index += 1) output[index] = hung(index);
	} else {
		output = hangRows(lines, lead, marks);
	}
	if (memo !== undefined) keepRows(output, memo.output, same);
	seg.hung = { input: lines, prefix: lead.prefix, at: lead.at, marks, output };
	return output;
}

/**
 * Hang a streaming segment's immutable settled chunks by raw chunk identity, so every settled chunk keeps the same
 * hung array across frames and only the small open tail is hung per delta (#428).
 */
function hangSegmentParts(
	seg: TextSegment,
	parts: TextSegmentParts,
	lead: ProseLead,
	marks: boolean,
): { chunks: readonly (readonly string[])[]; tail: string[] } {
	let cache = seg.hungChunks;
	if (cache?.prefix !== lead.prefix || cache.at !== lead.at || cache.marks !== marks) {
		cache = { prefix: lead.prefix, at: lead.at, marks, rest: new WeakMap() };
		seg.hungChunks = cache;
	}
	const hungChunks: (readonly string[])[] = [];
	for (let chunkIndex = 0; chunkIndex < parts.chunks.length; chunkIndex += 1) {
		const chunk = parts.chunks[chunkIndex] as readonly string[];
		if (chunkIndex === 0) {
			if (cache.first?.input !== chunk) cache.first = { input: chunk, output: hangRows(chunk, lead, marks) };
			hungChunks.push(cache.first.output);
			continue;
		}
		let hung = cache.rest.get(chunk);
		if (hung === undefined) {
			hung = hangRows(chunk, null, marks);
			cache.rest.set(chunk, hung);
		}
		hungChunks.push(hung);
	}
	let tail: string[];
	if (cache.tail?.input === parts.tail) {
		tail = cache.tail.output;
	} else {
		let end = parts.tail.length;
		while (end > 0 && isBlankRow(parts.tail[end - 1] ?? "")) end -= 1;
		tail = hangRows(parts.tail, null, marks, end);
		cache.tail = { input: parts.tail, output: tail };
	}
	return { chunks: hungChunks, tail };
}

/**
 * Put an uncommitted row's status tail on the row without letting it push a
 * line past the terminal. The tail used to be concatenated onto the last
 * rendered line unconditionally, so a body that had already folded near the
 * content width came out up to 12 cells past the terminal, and pi-tui's
 * `doRender` throws on an overlong line and kills the process. A `/share` of
 * a worker answer is the ordinary way to hit that: a `research-report` body is
 * JSON with no space to fold at, so an 80-column pane died on any shared body
 * over 58 columns (#257).
 *
 * The tail rides on the last body line when that line has room for it, and
 * drops to its own hanging row when it does not, so it stays whole either way
 * rather than breaking between `·` and the word.
 */
function appendUserRowTail(rendered: string[], tail: string, width: number, marks: boolean): void {
	const last = rendered.length - 1;
	const lastLine = rendered[last];
	if (lastLine !== undefined && visibleWidth(lastLine) + visibleWidth(tail) <= width) {
		rendered[last] = `${lastLine}${SECONDARY()}${tail}${RESET}`;
		return;
	}
	const contentWidth = Math.max(1, width - PROSE_GUTTER_WIDTH);
	const mark = marks ? copyMark("row", PROSE_GUTTER_WIDTH) : "";
	for (const line of wrapTextWithAnsi(tail.trimStart(), contentWidth)) {
		rendered.push(`${mark}${USER_PREFIX_PENDING()}${SECONDARY()}${line}${RESET}`);
	}
}

/** One-row speaker header (`▌ You` / `■ Panos`) fitted safely within `width`. */
function speakerHeaderRow(
	prefix: string,
	label: string,
	styleLabel: (text: string) => string,
	width: number,
	marks: boolean,
): string {
	const mark = marks ? GUTTER_ROW_MARK : "";
	if (width <= PROSE_GUTTER_WIDTH) {
		return `${mark}${truncateToWidth(`${prefix}${styleLabel(label)}`, Math.max(1, width), "", false)}`;
	}
	const contentWidth = width - PROSE_GUTTER_WIDTH;
	const fitted = visibleWidth(label) <= contentWidth ? label : truncateToWidth(label, contentWidth, "", false);
	return `${mark}${prefix}${styleLabel(fitted)}`;
}

let panosHeaderChunkCache: { theme: PancodeTheme; key: string; chunk: readonly [string] } | null = null;

/** Immutable one-row `■ Panos` speaker chunk reused across split-stream frames at matching width/marks/skin/context. */
function panosHeaderChunk(width: number, copyMarks: boolean, at: number | undefined): readonly [string] {
	const theme = pancodeTheme();
	const { surface, mode } = theme.context;
	const key = `${width}|${copyMarks ? 1 : 0}|${skinEpoch()}|${theme.depth}|${surface}|${mode}|${at}`;
	if (panosHeaderChunkCache !== null && panosHeaderChunkCache.theme === theme && panosHeaderChunkCache.key === key) {
		return panosHeaderChunkCache.chunk;
	}
	const row = speakerHeaderRow(
		`${theme.fg("annotation", GLYPH.agent)} `,
		"Panos",
		(label) => theme.style("heading", label, { bold: true }),
		width,
		copyMarks,
	);
	const chunk = Object.freeze([at === undefined ? row : stampRow(row, at, width, copyMarks)]) as readonly [string];
	panosHeaderChunkCache = { theme, key, chunk };
	return chunk;
}

function trimLeadingBlanks(rows: string[]): string[] {
	let first = 0;
	while (first < rows.length && isBlankRow(rows[first] ?? "")) first += 1;
	return first === 0 ? rows : rows.slice(first);
}

/**
 * An operator prompt: the bar on every row, the text bold once committed. The
 * bar is what separates the operator's words from the agent's, so it does not
 * stop at the first row the way a voice glyph does.
 */
const SKILL_INVOCATION = /^\/skill\s+\S+/u;
const LOOP_LABEL_CHARS = 32;

/** Render the typed body lines of an operator prompt under `prefix`, preserving blank lines and `/skill` highlighting. */
function renderUserPromptBodyLines(
	text: string,
	prefix: string,
	gutterWidth: number,
	contentWidth: number,
	committed: boolean,
	marks: boolean,
	maxWidth?: number,
): string[] {
	const rendered: string[] = [];
	const sourceLines = text.split("\n");
	// A `/skill <name>` prompt leads with the command in the slash-command
	// accent, so an explicit skill invocation reads as one rather than as prose.
	const invocation = SKILL_INVOCATION.exec(sourceLines[0] ?? "");
	if (invocation?.[0] !== undefined) {
		sourceLines[0] = `${pancodeTheme().style("guidance", invocation[0], { bold: committed })}${committed ? SGR_BOLD : ""}${(sourceLines[0] ?? "").slice(invocation[0].length)}`;
	}
	for (const sourceLine of sourceLines) {
		// With copy marks, the bar is not copied and a wrapped prompt line copies as the one line it was typed as (#453).
		let above: string | null = null;
		const wrapSource = { text: stripTerminalSequences(sourceLine), at: 0 };
		for (const rawRow of wrapTextWithAnsi(sourceLine, contentWidth)) {
			const row =
				maxWidth !== undefined && visibleWidth(rawRow) > contentWidth
					? truncateToWidth(rawRow, contentWidth, "", false)
					: rawRow;
			const styled = pancodeTheme().base(
				"userProse",
				committed && row.length > 0 ? `${SGR_BOLD}${row}${SGR_BOLD_OFF}` : row,
			);
			const rawLine = `${prefix}${styled}`;
			const line =
				maxWidth !== undefined && visibleWidth(rawLine) > maxWidth
					? truncateToWidth(rawLine, maxWidth, "", false)
					: rawLine;
			if (!marks) {
				rendered.push(line);
				continue;
			}
			const plain = stripTerminalSequences(row);
			const kind =
				above === null
					? "row"
					: continuationMark(above, plain, contentWidth, wrapSource) === COPY_TIGHT_MARK
						? "tight"
						: "join";
			rendered.push(`${copyMark(kind, gutterWidth)}${line}`);
			above = plain;
		}
	}
	return rendered;
}

/** Pending-gutter geometry at `width`: 2 cells normally, 1 bare bar at width 2, and 0 cells at width 1. */
function pendingGutter(width: number): { gutterWidth: number; contentWidth: number; prefix: string } {
	if (width > PROSE_GUTTER_WIDTH) {
		return { gutterWidth: PROSE_GUTTER_WIDTH, contentWidth: width - PROSE_GUTTER_WIDTH, prefix: USER_PREFIX_PENDING() };
	}
	if (width === PROSE_GUTTER_WIDTH) {
		return { gutterWidth: 1, contentWidth: 1, prefix: `${SECONDARY()}${USER_BAR}${RESET}` };
	}
	return { gutterWidth: 0, contentWidth: Math.max(1, width), prefix: "" };
}

/** Fit the queued/sending speaker header unstyled first, then paint spans so narrow panes degrade cleanly. */
function renderQueuedHeader(
	state: "queued" | "sending",
	kind: "steer" | "follow-up",
	held: boolean,
	prefix: string,
	gutterWidth: number,
	contentWidth: number,
	width: number,
	marks: boolean,
): string {
	const theme = pancodeTheme();
	const sepPlain = ` ${GLYPH.sep} `;
	const sepStyled = dimText(sepPlain);
	let body: string;
	if (state === "sending") {
		const full = `You${sepPlain}sending`;
		if (visibleWidth(full) <= contentWidth) {
			body = `${dimText("You")}${sepStyled}${dimText("sending")}`;
		} else if (visibleWidth("sending") <= contentWidth) {
			body = dimText("sending");
		} else {
			body = dimText(truncateToWidth("sending", contentWidth, "", false));
		}
	} else {
		const slotWord = held ? "held" : kind === "steer" ? "steer" : "later";
		const slotStyled = held ? theme.fg("warning", "held") : dimText(slotWord);
		const full = `You${sepPlain}queued${sepPlain}${slotWord}`;
		const medium = `You${sepPlain}queued`;
		const single = held ? "held" : "queued";
		const singleStyled = held ? theme.fg("warning", "held") : theme.fg("attention", "queued");
		if (visibleWidth(full) <= contentWidth) {
			body = `${dimText("You")}${sepStyled}${theme.fg("attention", "queued")}${sepStyled}${slotStyled}`;
		} else if (visibleWidth(medium) <= contentWidth) {
			body = `${dimText("You")}${sepStyled}${theme.fg("attention", "queued")}`;
		} else if (visibleWidth(single) <= contentWidth) {
			body = singleStyled;
		} else {
			const fitted = truncateToWidth(single, contentWidth, "", false);
			body = held ? theme.fg("warning", fitted) : theme.fg("attention", fitted);
		}
	}
	const raw = `${prefix}${body}`;
	const line = visibleWidth(raw) <= width ? raw : truncateToWidth(raw, width, "", false);
	return marks && gutterWidth > 0 ? `${copyMark("row", gutterWidth)}${line}` : line;
}

export interface QueuedUserRenderOptions {
	text: string;
	width: number;
	state: "queued" | "sending";
	kind?: "steer" | "follow-up";
	held?: boolean;
	note?: string;
	marks?: boolean;
}

/**
 * Render one transient queued or locally staged operator prompt block for the live queue tail.
 * Never emits OSC 133 prompt navigation stops; fits every row to `width` (#257) and applies
 * fullscreen copy marks so body selection copies the typed words without chrome (#453).
 */
export function renderQueuedUserLines(options: QueuedUserRenderOptions): string[] {
	if (Math.floor(options.width) <= 0) return [];
	const marks = options.marks === true;
	const width = readingWidth(Math.floor(options.width), marks);
	const kind = options.kind ?? "steer";
	const held = options.held === true;
	const { gutterWidth, contentWidth, prefix } = pendingGutter(width);
	const sanitizedText = sanitizeMultilineDisplayText(options.text).text;
	const rendered: string[] = [
		renderQueuedHeader(options.state, kind, held, prefix, gutterWidth, contentWidth, width, marks),
		...renderUserPromptBodyLines(sanitizedText, prefix, gutterWidth, contentWidth, false, marks, width),
	];
	if (options.note !== undefined && options.note.trim().length > 0) {
		const sanitizedNote = sanitizeMultilineDisplayText(options.note).text;
		const noteIndent = width > PROSE_GUTTER_WIDTH ? PROSE_GUTTER : width === PROSE_GUTTER_WIDTH ? " " : "";
		const noteWidth = Math.max(1, width - noteIndent.length);
		const theme = pancodeTheme();
		for (const noteLine of sanitizedNote.split("\n")) {
			for (const rawRow of wrapTextWithAnsi(noteLine, noteWidth)) {
				const fitted = visibleWidth(rawRow) <= noteWidth ? rawRow : truncateToWidth(rawRow, noteWidth, "", false);
				const raw = `${noteIndent}${theme.fg("annotation", fitted)}`;
				const line = visibleWidth(raw) <= width ? raw : truncateToWidth(raw, width, "", false);
				rendered.push(marks && noteIndent.length > 0 ? `${copyMark("row", noteIndent.length)}${line}` : line);
			}
		}
	}
	return rendered;
}

/**
 * Single-row fallback for very short viewports (budget === 1): a fitted status word plus flattened text preview
 * instead of a bare header with no prompt words.
 */
export function renderQueuedUserCompactRow(options: QueuedUserRenderOptions): string {
	const width = Math.floor(options.width);
	if (width <= 0) return "";
	const marks = options.marks === true;
	const held = options.held === true;
	const theme = pancodeTheme();
	const { gutterWidth, contentWidth, prefix } = pendingGutter(width);
	const labelWord = options.state === "sending" ? "sending" : held ? "held" : "queued";
	const styleLabel = (word: string): string =>
		options.state === "sending" ? dimText(word) : held ? theme.fg("warning", word) : theme.fg("attention", word);
	const flatText = sanitizeMultilineDisplayText(options.text).text.replace(/\s+/gu, " ").trim();
	const sepPlain = ` ${GLYPH.sep} `;
	const neededWithPreview = visibleWidth(labelWord) + visibleWidth(sepPlain) + 1;
	let body: string;
	if (flatText.length > 0 && contentWidth >= neededWithPreview) {
		const room = contentWidth - visibleWidth(labelWord) - visibleWidth(sepPlain);
		const ellipsis = visibleWidth(GLYPH.ellipsis) <= room ? GLYPH.ellipsis : "";
		const preview = visibleWidth(flatText) <= room ? flatText : truncateToWidth(flatText, room, ellipsis, false);
		body = `${styleLabel(labelWord)}${dimText(sepPlain)}${theme.base("userProse", preview)}`;
	} else {
		const fitted =
			visibleWidth(labelWord) <= contentWidth ? labelWord : truncateToWidth(labelWord, contentWidth, "", false);
		body = styleLabel(fitted);
	}
	const raw = `${prefix}${body}`;
	const line = visibleWidth(raw) <= width ? raw : truncateToWidth(raw, width, "", false);
	return marks && gutterWidth > 0 ? `${copyMark("row", gutterWidth)}${line}` : line;
}

/** Whose words a user-role row carries: a worker's result is not the person's, though they sent it. */
export function userRowSpeaker(origin: string | undefined): "You" | "PanCode" {
	return origin === WORKER_RESULT_ORIGIN || selfSentHeading(origin) !== undefined ? "PanCode" : "You";
}

export function renderUserLines(
	text: string,
	chatWidth: number,
	status: UserTurnStatus,
	origin?: string,
	marks = false,
): string[] {
	const width = readingWidth(chatWidth, marks);
	// A pending row whose submit joined the active run's queue hides here:
	// the live queue preview tail shows it until delivery commits the turn.
	if (status === "queued") return [];
	const contentWidth = Math.max(1, width - PROSE_GUTTER_WIDTH);
	if (origin?.startsWith("job ")) {
		const task = sanitizeMultilineDisplayText(text).text;
		const flat = task.replace(/\s+/gu, " ").trim();
		const label =
			flat.length <= LOOP_LABEL_CHARS
				? flat
				: `${flat.slice(0, LOOP_LABEL_CHARS - visibleWidth(GLYPH.ellipsis)).trimEnd()}${GLYPH.ellipsis}`;
		// Two loops can run at once, so the row says which one fired. A task the label holds whole needs no second row.
		// A row too narrow for the hint gives `/loop status` a row of its own, so the command is never split.
		const lead = `Scheduled loop "${label}"`;
		const hint = "/loop status";
		const oneRow = `${lead} ${GLYPH.sep} ${hint}`;
		const header = visibleWidth(oneRow) <= contentWidth ? [oneRow] : [...wrapTextWithAnsi(lead, contentWidth), hint];
		const ink = (line: string): string => pancodeTheme().fg("annotation", line);
		return [
			...hangProseLines(header.map(ink), ink(`${GLYPH.scheduled} `)),
			...(label === flat ? [] : hangProseLines(wrapTextWithAnsi(ink(task), contentWidth))),
		];
	}
	const speaker = userRowSpeaker(origin);
	const committed = status === "committed";
	const typed = committed && speaker === "You";
	const prefix = typed ? USER_PREFIX() : USER_PREFIX_PENDING();
	const rendered: string[] = [
		speakerHeaderRow(
			prefix,
			speaker,
			(label) => (typed ? pancodeTheme().style("guidance", label, { bold: true }) : dimText(label)),
			width,
			marks,
		),
		...renderUserPromptBodyLines(text, prefix, PROSE_GUTTER_WIDTH, contentWidth, typed, marks),
	];
	if (rendered[0] !== undefined) rendered[0] = `${OSC133_PROMPT_START}${rendered[0]}`;
	if (!committed) {
		const tail =
			status === "pending"
				? USER_PENDING_TAIL
				: status === "refused-restored"
					? USER_REFUSED_RESTORED_TAIL
					: USER_REFUSED_TAIL;
		appendUserRowTail(rendered, tail, width, marks);
	}
	// A worker's result names itself in its first line.
	if (origin && origin !== WORKER_RESULT_ORIGIN)
		rendered.push(...wrapTextWithAnsi(`  ${pancodeTheme().fg("annotation", sanitizeCallTargetText(origin))}`, width));
	return rendered;
}

/**
 * One visual unit of an assistant turn: a stretch of reasoning, a prose
 * paragraph run, one action (or a Compact group of observations), or the
 * terminal error. Segments render into blocks first so spacing is decided in
 * one place, by what sits on either side, instead of by each renderer.
 */
interface TurnBlock {
	kind: "thinking" | "prose" | "tool" | "error" | "receipt";
	lines: string[];
	/** Immutable settled chunks of a live prose block, each non-empty and ending on a non-blank row (#428). */
	chunks?: readonly (readonly string[])[];
	/** An action with nested rows under its action row, or a thought of more than one row. */
	body?: boolean;
}

/**
 * Trim each block's blank edges, skip empty blocks, and insert `GAP_ROW` between
 * adjacent blocks except consecutive body-less tool rows and a one-row thought over its act. A chunked block
 * contributes its settled chunks followed by its tail lines, so both flat joins
 * and the live split path share one implementation of spacing and edge trimming.
 */
function collectTurnBlockParts(
	blocks: readonly TurnBlock[],
	after?: Pick<TurnBlock, "kind" | "body">,
	trackPieces = false,
): { parts: (readonly string[])[]; pieces: RowPiece[] } {
	const parts: (readonly string[])[] = [];
	const pieces: RowPiece[] = [];
	// Rows joined to follow rows already joined, such as a live turn's settled head, open with the gap after `after`.
	let previous: Pick<TurnBlock, "kind" | "body"> | undefined = after;
	for (const block of blocks) {
		// Markdown can open or close a block on an empty row; the gap between
		// blocks is decided here, so a block's own blank edges would double it.
		const sources: readonly (readonly string[])[] =
			block.chunks === undefined ? [block.lines] : [...block.chunks, block.lines];
		let firstSource = 0;
		let firstRow = 0;
		while (firstSource < sources.length) {
			const rows = sources[firstSource] as readonly string[];
			while (firstRow < rows.length && isBlankRow(rows[firstRow] ?? "")) firstRow += 1;
			if (firstRow < rows.length) break;
			firstSource += 1;
			firstRow = 0;
		}
		if (firstSource === sources.length) continue;
		let lastSource = sources.length - 1;
		let lastRow = (sources[lastSource] as readonly string[]).length;
		while (lastSource >= firstSource) {
			const rows = sources[lastSource] as readonly string[];
			const floor = lastSource === firstSource ? firstRow : 0;
			while (lastRow > floor && isBlankRow(rows[lastRow - 1] ?? "")) lastRow -= 1;
			if (lastRow > floor) break;
			lastSource -= 1;
			lastRow = lastSource >= firstSource ? (sources[lastSource] as readonly string[]).length : 0;
		}
		if (previous !== undefined) {
			const stacked =
				block.kind === "tool" &&
				!previous.body &&
				(previous.kind === "thinking" || (previous.kind === "tool" && !block.body));
			if (!stacked) {
				parts.push(GAP_ROW);
				if (trackPieces) pieces.push({ rows: GAP_ROW, start: 0, end: 1 });
			}
		}
		for (let sourceIndex = firstSource; sourceIndex <= lastSource; sourceIndex += 1) {
			const rows = sources[sourceIndex] as readonly string[];
			const start = sourceIndex === firstSource ? firstRow : 0;
			const end = sourceIndex === lastSource ? lastRow : rows.length;
			if (start === end) continue;
			parts.push(start === 0 && end === rows.length ? rows : rows.slice(start, end));
			if (trackPieces) pieces.push({ rows, start, end });
		}
		previous = block;
	}
	return { parts, pieces };
}

/**
 * Blocks of different kinds are separated by one blank row, so the agent's
 * words, its reasoning, and the actions between them never run together.
 * Consecutive body-less actions stack as a single run, the way a list of reads
 * reads as one step, even when a narrow terminal wraps one of their rows; an
 * action with a body (arguments, output, a diff) opens a gap on both sides so
 * its body cannot be mistaken for its neighbor's. A one-row thought stands on the act it led to.
 */
function joinTurnBlocks(
	blocks: readonly TurnBlock[],
	memo?: JoinedRows,
	after?: Pick<TurnBlock, "kind" | "body">,
): string[] {
	const { parts, pieces } = collectTurnBlockParts(blocks, after, memo !== undefined);
	// One native concat: a streaming answer's block is the whole reply, and a row-by-row copy of it showed in
	// the frame time (#428). The result is a new array, which callers may keep, except for a streaming turn of one
	// whole prose block: its rows are returned as they are, since copying a reply's rows cost more than the rest of the
	// join, and the panel only reads them.
	const only = parts.length === 1 ? blocks.find((block) => block.lines === parts[0]) : undefined;
	const output = memo !== undefined && only?.kind === "prose" ? only.lines : NO_ROW_LIST.concat(...parts);
	if (memo !== undefined) {
		if (memo.output !== undefined) keepRows(output, memo.output, keptPieceRows(pieces, memo.pieces));
		memo.pieces = pieces;
		memo.output = output;
	}
	return output;
}

/** A turn's last joined rows and the stretches of block rows they were joined from. */
type JoinedRows = { pieces: RowPiece[]; output?: string[] };
/** Per streaming turn, so a frame knows how many of its rows lead unchanged from the turn's last frame. */
const joinedTurns = new WeakMap<object, JoinedRows>();

export const GAP_ROW: readonly string[] = [""];
const NO_ROW_LIST: readonly string[] = [];

/**
 * Where a worker card sits in a group of cards: `continues` when it follows a
 * card of the same council round, so the council header is not repeated.
 */
function workerGroupPosition(
	entry: WorkerTranscriptEntry,
	previous: TranscriptEntry | undefined,
): "leads" | "continues" {
	const council = entry.state.council;
	if (council === undefined || previous?.role !== "worker") return "leads";
	const before = previous.state.council;
	return before !== undefined && before.group === council.group && before.round === council.round
		? "continues"
		: "leads";
}

/**
 * Whether a worker card stacks directly under the entry before it, with no
 * blank row: a card of the same council round, a sibling from the same
 * fan-out, a helper row after a helper row, and any card after a card in
 * Compact, where cards are a list.
 */
export function stacksUnder(
	entry: TranscriptEntry,
	previous: TranscriptEntry | undefined,
	detail: TranscriptDetailPolicy,
): boolean {
	if (entry.role !== "worker") return false;
	// A dispatch's worker rows nest under the call that spawned them: the header and its rows are one card.
	if (previous?.role === "assistant") return spawnedAtTail(entry, previous);
	if (previous?.role !== "worker") return false;
	if (!detail.evidence) return true;
	if (workerGroupPosition(entry, previous) === "continues") return true;
	const parent = entry.state.parentToolCallId;
	if (parent !== undefined && parent === previous.state.parentToolCallId) return true;
	return !detail.provenance && entry.state.helper === true && previous.state.helper === true;
}

/**
 * Whether a worker entry's spawning call is the last thing its assistant entry shows, so the worker's row reads as the
 * next row of that call's card. Text after the call, or a receipt closing the entry, separates them again.
 */
function spawnedAtTail(
	entry: WorkerTranscriptEntry,
	previous: Extract<TranscriptEntry, { role: "assistant" }>,
): boolean {
	const parent = entry.state.parentToolCallId;
	if (parent === undefined || (!previous.pending && previous.turnUsage !== undefined)) return false;
	for (let index = previous.segments.length - 1; index >= 0; index -= 1) {
		const seg = previous.segments[index];
		if (seg === undefined || seg.kind === "thinking" || (seg.kind === "text" && seg.text.trim().length === 0)) continue;
		return seg.kind === "tool" && seg.id === parent;
	}
	return false;
}

/**
 * A live turn's leading segments that can no longer change how they render, joined once. A turn that streams
 * thousands of messages re-rendered and re-joined every one of them on each delta; a frame now starts after the
 * head. The head ends only after a finalized text block: reasoning is flushed there and no Compact fold reaches
 * across non-empty text, so nothing after it changes the blocks before it.
 */
export type SettledHead = {
	key: string;
	/** Per covered segment (`segments[0, marks.length)`), the facts its rows are a function of. */
	marks: SegmentMark[];
	rows: string[];
	/** The head's last visible block, which decides the gap before the next one. */
	last: Pick<TurnBlock, "kind" | "body">;
	reasoningIndex: number;
	panosHeaderEmitted: boolean;
};
/** A segment's identity and the one field a settled segment of its kind can still change by. */
type SegmentMark = { seg: AssistantSegment; text: string | undefined; revision: number | undefined };

function segmentMark(seg: AssistantSegment): SegmentMark {
	return {
		seg,
		text: seg.kind === "tool" ? undefined : seg.text,
		revision: seg.kind === "tool" ? seg.settledRevision : undefined,
	};
}

/** A settled segment renders the same rows until its text or revision moves; `segmentSettled` holds for the head. */
function segmentSettled(seg: AssistantSegment): boolean {
	if (seg.kind === "text" || seg.kind === "thinking") return seg.finalized;
	if (seg.kind === "tool") return seg.finished;
	return true;
}

function settledHeadFor(entry: Extract<TranscriptEntry, { role: "assistant" }>, key: string): SettledHead | undefined {
	const head = entry.settledHead;
	if (head === undefined) return undefined;
	let valid = head.key === key && head.marks.length <= entry.segments.length;
	for (let index = 0; valid && index < head.marks.length; index += 1) {
		const seg = entry.segments[index];
		const mark = head.marks[index] as SegmentMark;
		valid =
			seg === mark.seg &&
			segmentSettled(seg) &&
			(seg.kind === "tool" ? seg.settledRevision === mark.revision : seg.text === mark.text);
	}
	if (!valid) entry.settledHead = undefined;
	return valid ? head : undefined;
}

/**
 * Asks `renderEntryLines` for a live turn's rows apart from its settled leading pieces: `heads` is set to the
 * immutable leading row arrays (a settled turn head and/or streaming prose chunks) when the turn has any, and the rows
 * returned are the tail after them, so a caller can hold every leading piece by identity without copying it.
 */
export type LiveSplit = { heads: readonly (readonly string[])[] | undefined };

/**
 * Keep `value` as what `key`'s layout rendered to, beside the two layouts kept before it: an entry, and each finished
 * call in it, holds the three output styles at one width. With one layout kept, the styles rendered ahead each replaced
 * the one on screen, and the next frame paid for every call of the entry again.
 */
export function keepLayout<T>(held: Map<string, T> | undefined, key: string, value: T): Map<string, T> {
	const kept = held ?? new Map<string, T>();
	kept.set(key, value);
	if (kept.size > 3) kept.delete(kept.keys().next().value as string);
	return kept;
}

/** Segments walked by `renderEntryLines`; a panel frame counts its own as the rise across the frame. */
export let segmentsWalked = 0;

/**
 * The height a built-in row reads. Each bounds its rows with `previewBudget(limit, terminalRows)` for a limit of the
 * style's policy, so this budget for the policy's largest limit renders every one alike, and a terminal taller than
 * that renders them as the last one did. A caller-rendered replay block gets the raw height instead.
 */
export function rowsBudget(detail: TranscriptDetailPolicy, terminalRows: number): number {
	let ceiling = 0;
	for (const value of Object.values(detail)) if (typeof value === "number" && value > ceiling) ceiling = value;
	return previewBudget(ceiling, terminalRows);
}

export function renderEntryLines(
	entry: TranscriptEntry,
	fullWidth: number,
	nowMs: number,
	unboundedToolBodies: boolean,
	bareFences: boolean,
	copyMarks: boolean,
	detail: TranscriptDetailPolicy,
	terminalRows: number,
	previous?: TranscriptEntry,
	workerOptions?: Pick<
		WorkerEntryRenderOptions,
		"siblings" | "telemetry" | "routeFirstOutput" | "fleetOwnsLiveProgress"
	>,
	stopRequestedAt: number | null = null,
	split?: LiveSplit,
	queued?: QueuedRows,
): string[] {
	if (split !== undefined) split.heads = undefined;
	const { timed, width, stamped } = timeColumn(fullWidth, detail, unboundedToolBodies, copyMarks);
	if (entry.role === "replayBlock") {
		return stamped(entry.renderBlock(width, detail, unboundedToolBodies, terminalRows), entry.at);
	}
	if (entry.role === "user") {
		const status = entry.status?.() ?? "committed";
		return stamped(renderUserLines(entry.text, width, status, entry.origin, copyMarks), entry.at);
	}
	if (entry.role === "retryStatus") {
		const words = readingWidth(width, copyMarks);
		return stamped(renderRetryStatus(entry.status, words, detail, unboundedToolBodies, terminalRows), entry.at);
	}
	if (entry.role === "worker") {
		const card = renderWorkerEntryLines(entry.state, width, {
			...workerOptions,
			detail,
			terminalRows,
			unbounded: unboundedToolBodies,
			nowMs,
			group: workerGroupPosition(entry, previous),
		});
		const rows = stamped(card, entry.at);
		const waiting = queued?.card(entry, width, detail) ?? [];
		return waiting.length === 0 ? rows : [...rows, ...waiting];
	}
	// A settled assistant entry that rendered nothing at all contributes nothing.
	// A mid-turn notice splits the transcript, so the events after it open a
	// fresh entry that a stopped turn never fills; that entry used to reach the
	// tail below and print a lone agent bubble under the notice.
	if (!entry.pending && entry.turnUsage === undefined && !hasVisibleOutput(entry) && entry.segments.length === 0) {
		return [];
	}
	const blocks: TurnBlock[] = [];
	// The model row says which model answered when that changed: the first turn,
	// a switch, or a failover inside the turn. Repeating it on every turn cost a
	// row per answer and said nothing new.
	if (entry.models?.length && !(entry.models.length === 1 && entry.sameModelAsBefore === true))
		blocks.push({
			kind: "prose",
			lines: renderNoticeRow(
				// The recorded label joins provider and model with `·`; the chrome draws it in the mode's separator.
				`Reply from ${entry.models.map((model) => model.replace(` ${UNICODE_GLYPH.sep} `, ` ${GLYPH.sep} `)).join(` ${GLYPH.right} `)}`,
				"info",
				width,
			),
		});
	const contentWidth = Math.max(1, width - PROSE_GUTTER_WIDTH);
	const wordsWidth = readingWidth(width, copyMarks);
	// One model answered the whole turn, so its shell rows need not each name it;
	// after a failover the row says which of the turn's models asked for it.
	const nameRequester = (entry.models?.length ?? 0) > 1;
	const settledKey = settledLayoutKey(fullWidth, detail, terminalRows, unboundedToolBodies, nameRequester);
	// Reasoning stays between the prose and actions that surround it, one block
	// per run of it: stretches that nothing visible separates read as one, so a run
	// is held until the block after it. Compact shows none; `/views` keeps it.
	const showsReasoning = unboundedToolBodies || detail.reasoningRows > 0;
	let reasoning = "";
	let reasoningAt = 0;
	let reasoningOpen = false;
	let reasoningIndex = 0;
	let panosHeaderEmitted = false;
	// Only a live turn keeps a head: a settled one renders once into the panel's entry cache.
	const headKey = entry.pending
		? `${settledKey}|${bareFences}|${copyMarks}|${detail.reasoningRows}|${detail.invocationRows}|${detail.errorRows}|${entry.models?.join("\u0000") ?? ""}|${entry.sameModelAsBefore === true}`
		: undefined;
	let start = 0;
	const head = headKey === undefined ? undefined : settledHeadFor(entry, headKey);
	if (head !== undefined) {
		blocks.length = 0;
		blocks.push({
			kind: head.last.kind,
			lines: head.rows,
			...(head.last.body === undefined ? {} : { body: head.last.body }),
		});
		start = head.marks.length;
		reasoningIndex = head.reasoningIndex;
		panosHeaderEmitted = head.panosHeaderEmitted;
	}
	// Where a longer head could end: every segment before it settled, and a finalized text block last.
	let headable = true;
	let cut: { through: number; blocks: number; reasoningIndex: number; panosHeaderEmitted: boolean } | undefined;
	const flushReasoning = (): void => {
		const text = reasoning;
		reasoning = "";
		if (!showsReasoning || text.trim().length === 0) return;
		const index = reasoningIndex++;
		// A running tool's clock must not re-filter or re-wrap earlier reasoning (#428).
		entry.reasoningRenders ??= new Map();
		let cached = entry.reasoningRenders.get(index);
		if (cached?.source !== text || cached.open !== reasoningOpen || cached.epoch !== skinEpoch()) {
			const stream = reasoningOpen ? cached?.stream : undefined;
			cached = { source: text, open: reasoningOpen, epoch: skinEpoch(), layouts: new Map() };
			if (stream !== undefined) cached.stream = stream;
			entry.reasoningRenders.set(index, cached);
		}
		const limit = previewBudget(detail.reasoningRows, terminalRows);
		const key = `${width}|${limit}|${unboundedToolBodies}|${timed}`;
		let lines = cached.layouts.get(key);
		if (lines === undefined) {
			if (reasoningOpen && !unboundedToolBodies) {
				cached.stream ??= {
					prose: new AssistantProseProjection(),
					layout: "",
					head: "",
					headRows: 0,
					headTail: [],
					retryAt: 0,
				};
				lines = streamThinkingRail(cached.stream, text, wordsWidth, limit);
			} else lines = renderThinkingRail(text, wordsWidth, limit, unboundedToolBodies, reasoningOpen);
			lines = stamped(lines, reasoningAt);
			cached.layouts.set(key, lines);
			if (cached.layouts.size > 3) {
				const oldest = cached.layouts.keys().next().value;
				if (oldest !== undefined) cached.layouts.delete(oldest);
			}
		}
		blocks.push({ kind: "thinking", lines, body: lines.length > 1 });
	};
	/** The block's speaker row when it is the turn's first prose, and what its own first row opens with. */
	const leadProse = (at: number | undefined): { header?: readonly [string]; lead: ProseLead } => {
		const time = timed ? at : undefined;
		if (panosHeaderEmitted) return { lead: { prefix: PANCODE_PREFIX(), at: time, width } };
		panosHeaderEmitted = true;
		const header = panosHeaderChunk(width, copyMarks, time);
		return { header, lead: { prefix: PROSE_GUTTER, at: undefined, width } };
	};
	const buildProseBlock = (target: TextSegment): TurnBlock | null => {
		if (split !== undefined && entry.pending && !target.finalized) {
			const parts = renderTextSegmentParts(target, contentWidth, bareFences, copyMarks);
			if (parts.chunks.length === 0 && (parts.tail.length === 0 || parts.tail.every(isBlankRow))) return null;
			const { header, lead } = leadProse(target.at);
			if (parts.chunks.length === 0) {
				const body = hangSegmentLines(target, parts.tail, lead, copyMarks);
				return { kind: "prose", lines: header === undefined ? body : [header[0], ...trimLeadingBlanks(body)] };
			}
			const hung = hangSegmentParts(target, parts, lead, copyMarks);
			return {
				kind: "prose",
				chunks: header === undefined ? hung.chunks : [header, ...hung.chunks],
				lines: hung.tail,
			};
		}
		const rendered = renderTextSegmentLines(target, contentWidth, bareFences, copyMarks);
		if (rendered.length === 0 || rendered.every(isBlankRow)) return null;
		const { header, lead } = leadProse(target.at);
		const body = hangSegmentLines(target, rendered, lead, copyMarks);
		return { kind: "prose", lines: header === undefined ? body : [header[0], ...trimLeadingBlanks(body)] };
	};
	const suggestionRows = (suggestion: string, at: number | undefined): string[] => {
		const rows = markActionLead(renderSkillSuggestionRow(suggestion, width), copyMarks);
		return at === undefined ? rows : stamped(rows, at);
	};
	const toolScope: ToolBlockScope = {
		segments: entry.segments,
		blocks,
		width,
		stamped,
		nowMs,
		unboundedToolBodies,
		copyMarks,
		detail,
		terminalRows,
		stopRequestedAt,
		nameRequester,
		settledKey,
		queued,
		flushBeforeAction: (absorbed) => {
			reasoning = joinReasoning(reasoning, absorbed);
			flushReasoning();
		},
	};
	for (let segIndex = start; segIndex < entry.segments.length; segIndex += 1) {
		const seg = entry.segments[segIndex];
		if (seg === undefined) continue;
		segmentsWalked += 1;
		if (headable && !segmentSettled(seg)) headable = false;
		if (seg.kind === "thinking") {
			if (!showsReasoning) continue;
			if (seg.notRetained || seg.hiddenByProvider || seg.summarizedByProvider) {
				flushReasoning();
				const label = seg.hiddenByProvider
					? THINKING_PROVIDER_HIDDEN_LABEL
					: seg.summarizedByProvider
						? THINKING_PROVIDER_SUMMARIZED_LABEL
						: THINKING_NOT_RETAINED_LABEL;
				blocks.push({
					kind: "thinking",
					lines: stamped([`${REASON_RAIL()}${dimLine(label, Math.max(1, width - PROSE_GUTTER_WIDTH))}`], seg.at),
				});
				continue;
			}
			if (reasoning.length === 0) reasoningAt = seg.at;
			reasoning = joinReasoning(reasoning, seg.text);
			reasoningOpen = !seg.finalized;
			continue;
		}
		if (seg.kind === "tool") {
			const end = pushToolBlock(toolScope, seg, segIndex);
			// A fold covers the calls up to `end`; the head can only grow past it once every one of them settled.
			for (let member = segIndex + 1; headable && member <= end; member += 1) {
				const covered = entry.segments[member];
				if (covered !== undefined && !segmentSettled(covered)) headable = false;
			}
			segmentsWalked += end - segIndex;
			segIndex = end;
			continue;
		}
		// Every prose block carries the agent glyph on its first row, so narration
		// that resumes after a run of actions reads as the agent speaking again
		// rather than as a caption of the action above it. A skill-suggestion
		// protocol line is advisory rather than the answer: it renders in place
		// without claiming the glyph.
		if (seg.kind === "text" && seg.text.length === 0) continue;
		// A stray mark between actions (`.` or `)` left over when a model ends its
		// words in a tool call) carries nothing to read, and as its own bubble it
		// looked like a reply. A turn whose only output is that mark keeps it.
		if (seg.kind === "text" && isStraySegment(seg)) {
			if (entry.segments.some((other) => carriesOutput(other, seg))) continue;
			// Kept only while nothing else carries output, which a later segment can change.
			headable = false;
		}
		// A skill suggestion is advice for the operator, not the answer: it reads
		// `§ suggests /skill <name>` as its own row, ahead of the answer wherever
		// the model put it.
		const skillSplit = seg.kind === "text" ? skillSuggestionSplit(seg) : null;
		if (skillSplit) {
			flushReasoning();
			blocks.push({
				kind: "tool",
				lines: suggestionRows(skillSplit.suggestion, seg.at),
				body: false,
			});
			const answerBlock = buildProseBlock(skillSplit.answer);
			if (answerBlock !== null) blocks.push(answerBlock);
			if (headable) cut = { through: segIndex + 1, blocks: blocks.length, reasoningIndex, panosHeaderEmitted };
			continue;
		}
		const suggestionOnly = seg.kind === "text" ? findSkillSuggestionLine(seg) : null;
		if (seg.kind === "text" && suggestionOnly !== null) {
			flushReasoning();
			blocks.push({
				kind: "tool",
				lines: suggestionRows(seg.text.slice(suggestionOnly.start, suggestionOnly.end), seg.at),
				body: false,
			});
			continue;
		}
		if (seg.kind === "text") {
			const block = buildProseBlock(seg);
			if (block === null) continue;
			flushReasoning();
			blocks.push(block);
		} else {
			const errorWidth = Math.max(1, wordsWidth - PROSE_GUTTER_WIDTH);
			let rendered = renderErrorSegmentLines(seg, errorWidth, unboundedToolBodies);
			if (!unboundedToolBodies) {
				rendered = previewRows(rendered, previewBudget(detail.errorRows, terminalRows), errorWidth);
			}
			if (rendered.length === 0) continue;
			flushReasoning();
			blocks.push({ kind: "error", lines: stamped(hangProseLines(rendered, PANCODE_PREFIX_ERROR()), seg.at) });
		}
		if (headable) cut = { through: segIndex + 1, blocks: blocks.length, reasoningIndex, panosHeaderEmitted };
	}
	if (headKey !== undefined && cut !== undefined && cut.through > (head?.marks.length ?? 0)) {
		const headBlocks = blocks.slice(0, cut.blocks);
		const rows = joinTurnBlocks(headBlocks);
		const last = [...headBlocks].reverse().find((block) => block.lines.some((line) => !isBlankRow(line)));
		if (last !== undefined && rows.length > 0) {
			const marks = head?.marks.slice() ?? [];
			for (let index = marks.length; index < cut.through; index += 1) {
				const seg = entry.segments[index];
				if (seg !== undefined) marks.push(segmentMark(seg));
			}
			entry.settledHead = {
				key: headKey,
				marks,
				rows,
				last: { kind: last.kind, ...(last.body === undefined ? {} : { body: last.body }) },
				reasoningIndex: cut.reasoningIndex,
				panosHeaderEmitted: cut.panosHeaderEmitted,
			};
		}
	}
	// Reasoning at the tail is either still streaming or the turn's last word.
	flushReasoning();
	if (entry.turnUsage && !entry.pending) {
		blocks.push({ kind: "receipt", lines: renderTurnUsageLine(entry.turnUsage, width, detail.receipt, nowMs) });
	}
	let joined: JoinedRows | undefined;
	if (entry.pending) {
		joined = joinedTurns.get(entry);
		if (joined === undefined) {
			joined = { pieces: [] };
			joinedTurns.set(entry, joined);
		}
	}
	if (split !== undefined) {
		const tailBlocks = head !== undefined ? blocks.slice(1) : blocks;
		if (tailBlocks.some((block) => block.chunks !== undefined)) {
			const { parts } = collectTurnBlockParts(tailBlocks, head?.last);
			const heads: (readonly string[])[] = head !== undefined ? [head.rows] : [];
			for (const part of parts) heads.push(part);
			split.heads = heads;
			return [];
		}
		if (head !== undefined) {
			split.heads = [head.rows];
			return joinTurnBlocks(tailBlocks, joined, head.last);
		}
	}
	return joinTurnBlocks(blocks, joined);
}

/** The layout a finished call's rows are a function of. */
function settledLayoutKey(
	width: number,
	detail: TranscriptDetailPolicy,
	terminalRows: number,
	unboundedToolBodies: boolean,
	nameRequester: boolean,
): string {
	return `${width}|${rowsBudget(detail, terminalRows)}|${detail.style}|${unboundedToolBodies}|${nameRequester}|${skinEpoch()}`;
}

/**
 * Render a settled turn's calls at one layout until `deadline`, each kept on its segment, so the `renderEntryLines`
 * that follows only joins them. An idle step checked its few milliseconds between entries, and one turn of 167 calls
 * held the loop for 170 ms. False when time ran out with calls left; the next step picks up after the ones kept.
 */
export function renderCallsAhead(
	entry: TranscriptEntry,
	fullWidth: number,
	unboundedToolBodies: boolean,
	copyMarks: boolean,
	detail: TranscriptDetailPolicy,
	terminalRows: number,
	deadline: number,
): boolean {
	if (entry.role !== "assistant") return true;
	const nameRequester = (entry.models?.length ?? 0) > 1;
	const { width, stamped } = timeColumn(fullWidth, detail, unboundedToolBodies, copyMarks);
	const scope: ToolBlockScope = {
		segments: entry.segments,
		blocks: [],
		width,
		stamped,
		nowMs: 0,
		unboundedToolBodies,
		copyMarks,
		detail,
		terminalRows,
		stopRequestedAt: null,
		nameRequester,
		settledKey: settledLayoutKey(fullWidth, detail, terminalRows, unboundedToolBodies, nameRequester),
		queued: undefined,
		flushBeforeAction: () => {},
	};
	for (let segIndex = 0; segIndex < entry.segments.length; segIndex += 1) {
		const seg = entry.segments[segIndex];
		if (seg?.kind !== "tool") continue;
		if (performance.now() >= deadline) return false;
		segIndex = pushToolBlock(scope, seg, segIndex);
		scope.blocks.length = 0;
	}
	return true;
}

/** What `pushToolBlock` reads of the turn `renderEntryLines` is rendering, and where it puts the block. */
interface ToolBlockScope {
	segments: readonly AssistantSegment[];
	blocks: TurnBlock[];
	width: number;
	/** Rows with the moment in the time column of the first one, where the transcript has that column. */
	stamped: (lines: string[], at: number) => string[];
	nowMs: number;
	unboundedToolBodies: boolean;
	copyMarks: boolean;
	detail: TranscriptDetailPolicy;
	terminalRows: number;
	stopRequestedAt: number | null;
	nameRequester: boolean;
	settledKey: string;
	queued: QueuedRows | undefined;
	/** Flushes the reasoning held ahead of an action, after joining the reasoning a fold absorbed. */
	flushBeforeAction: (absorbed: string) => void;
}

/** Whether a settled call of `family` folds at this tier. */
function foldsAt(family: ToolFoldFamily, detail: TranscriptDetailPolicy): boolean {
	// A run of task-board calls of one action also folds in Standard, where it is housekeeping between answers;
	// Detailed keeps each call and its note.
	if (isTaskFold(family)) return !detail.provenance;
	// Clean reads and searches stack wherever the tier gives them a burst budget.
	if (family === "explore") return detail.exploreBurstRows !== null;
	return !detail.evidence;
}

/**
 * The block of the tool call at `segIndex`, pushed onto `scope.blocks`, and the index of the last segment it covers.
 * A run of one fold family (explorations, knowledge lookups, task-board calls) folds into one block where the tier
 * folds it; every other act keeps its own. A thinking model reasons before nearly every call, so the fold spans that
 * reasoning, and the reasoning inside the fold joins the marker ahead of it rather than splitting the run into
 * one-call folds.
 */
function pushToolBlock(scope: ToolBlockScope, seg: ToolSegment, segIndex: number): number {
	const { segments, blocks, width, unboundedToolBodies, copyMarks, detail, terminalRows, nameRequester, settledKey } =
		scope;
	const settled = unboundedToolBodies ? null : foldFamily(seg);
	const taskRun = settled !== null && isTaskFold(settled);
	const family = settled !== null && foldsAt(settled, detail) ? settled : null;
	const grouped: ToolSegment[] = [seg];
	let end = segIndex;
	let absorbed = "";
	if (family) {
		let between = "";
		for (let next = segIndex + 1; next < segments.length; next += 1) {
			const candidate = segments[next];
			if (candidate?.kind === "thinking") {
				// Preserve provider reasoning notices inside explore bursts without altering task/knowledge folds.
				if (
					family === "explore" &&
					detail.reasoningRows > 0 &&
					(candidate.notRetained || candidate.hiddenByProvider || candidate.summarizedByProvider)
				)
					break;
				between = joinReasoning(between, candidate.text);
				continue;
			}
			if (candidate?.kind === "text" && candidate.text.length === 0) continue;
			if (candidate?.kind !== "tool" || foldFamily(candidate) !== family) break;
			grouped.push(candidate);
			end = next;
			absorbed = joinReasoning(absorbed, between);
			between = "";
		}
	}
	// One task call or one read is its own row; only a run of them folds.
	if (family && !((taskRun || family === "explore") && grouped.length < 2)) {
		scope.flushBeforeAction(absorbed);
		// Compact's one summary row takes no preview budget, so a budget of 0 stays 0.
		const burst = detail.exploreBurstRows;
		const burstRows =
			family !== "explore" || burst === null ? null : burst === 0 ? 0 : previewBudget(burst, terminalRows);
		let revisions = 0;
		for (const call of grouped) revisions += call.settledRevision ?? 0;
		let fold = seg.settledFold?.get(settledKey);
		if (fold === undefined || fold.calls !== grouped.length || fold.revisions !== revisions) {
			const rendered = renderFoldedGroup(
				family,
				grouped.map((member) => finishedCall(member, nameRequester)),
				width,
				previewBudget(detail.invocationRows, terminalRows),
				burstRows,
			);
			const restyled = restyleFoldHeader(rendered, width);
			fold = { lines: markActionLead(restyled, copyMarks), body: hasToolBody(restyled), calls: grouped.length, revisions };
			seg.settledFold = keepLayout(seg.settledFold, settledKey, fold);
		}
		blocks.push({ kind: "tool", lines: fold.lines, body: toolBlockGap(fold.body, fold.lines, false, detail) });
		return end;
	}
	scope.flushBeforeAction("");
	let rows = seg.finished ? seg.settledRows?.get(settledKey) : undefined;
	if (rows === undefined) {
		const lines = renderToolSegmentLines(
			seg,
			width,
			scope.nowMs,
			unboundedToolBodies,
			detail,
			terminalRows,
			seg.finished ? null : scope.stopRequestedAt,
			nameRequester,
		);
		rows = { lines: scope.stamped(markActionLead(lines, copyMarks), seg.at), body: hasToolBody(lines) };
		if (seg.finished) seg.settledRows = keepLayout(seg.settledRows, settledKey, rows);
	}
	// A live dispatch lists every task from its first frame: the ones no worker has started read as queued.
	const waiting = seg.finished ? [] : (scope.queued?.call(seg, width, detail) ?? []);
	blocks.push({
		kind: "tool",
		lines: waiting.length === 0 ? rows.lines : [...rows.lines, ...waiting],
		body: toolBlockGap(rows.body, rows.lines, failedCall(seg), detail),
	});
	return segIndex;
}

/** Replace a leading 1-cell class mark and its trailing space with `replacement`, preserving ANSI sequences. */
function replaceLeadingMark(line: string, replacement: string): string {
	const plain = stripTerminalSequences(line);
	const match = /^(\S) /u.exec(plain);
	if (match?.[1] === undefined || visibleWidth(match[1]) !== 1) return line;
	const glyphLen = match[1].length;
	let index = 0;
	while (index < line.length) {
		const ansi = extractAnsiCode(line, index);
		if (!ansi) break;
		index += ansi.length;
	}
	if (line.slice(index, index + glyphLen) !== match[1]) return line;
	index += glyphLen;
	while (index < line.length) {
		const ansi = extractAnsiCode(line, index);
		if (!ansi) break;
		index += ansi.length;
	}
	if (line[index] !== " ") return line;
	index += 1;
	return `${replacement}${line.slice(index)}`;
}

/** Strip a redundant trailing `✓` and the padding spaces before it from a fold header row. */
function stripTrailingOk(line: string): string {
	const plain = stripTerminalSequences(line);
	const ok = GLYPH.ok;
	if (!plain.endsWith(ok)) return line;
	let cutPlain = plain.length - ok.length;
	let spaces = 0;
	while (cutPlain > 0 && plain[cutPlain - 1] === " ") {
		cutPlain -= 1;
		spaces += 1;
	}
	if (spaces === 0) return line;
	let index = 0;
	let seen = 0;
	while (index < line.length && seen < cutPlain) {
		const ansi = extractAnsiCode(line, index);
		if (ansi) {
			index += ansi.length;
			continue;
		}
		index += 1;
		seen += 1;
	}
	const head = line.slice(0, index);
	return head.length !== cutPlain ? `${head}${RESET}` : head;
}

/**
 * Move a folded group's `✓` outcome glyph onto the left scan edge in place of the class mark
 * without shrinking width or duplicating `✓`, leaving railed child rows untouched.
 */
function restyleFoldHeader(lines: string[], width: number): string[] {
	if (lines.length === 0) return [];
	const normalRail = RAIL_NORMAL();
	let headerEnd = lines.length;
	for (let index = 0; index < lines.length; index += 1) {
		if ((lines[index] ?? "").startsWith(normalRail)) {
			headerEnd = index;
			break;
		}
	}
	if (headerEnd === 0) return lines;
	const okPrefix = `${pancodeTheme().fg("success", GLYPH.ok)} `;
	const header = lines.slice(0, headerEnd);
	header[0] = replaceLeadingMark(header[0] ?? "", okPrefix);
	const lastHeader = header.length - 1;
	header[lastHeader] = stripTrailingOk(header[lastHeader] ?? "");
	if (header.length > 1 && stripTerminalSequences(header[lastHeader] ?? "").trim().length === 0) {
		header.pop();
	}
	const fittedHeader = header.map((row) =>
		visibleWidth(row) <= width ? row : truncateToWidth(row, Math.max(1, width), "", false),
	);
	return [...fittedHeader, ...lines.slice(headerEnd)];
}

/**
 * An action row's glyph and the space after it sit in the gutter, so a fullscreen copy of the row starts at its words
 * (#453). Rows that do not open with a one-cell glyph keep the stock copy.
 */
function markActionLead(lines: string[], marks: boolean): string[] {
	const first = lines[0];
	if (!marks || first === undefined) return lines;
	const glyph = /^(\S) /u.exec(stripTerminalSequences(first))?.[1];
	if (glyph === undefined || visibleWidth(glyph) !== 1) return lines;
	return [`${GUTTER_ROW_MARK}${first}`, ...lines.slice(1)];
}

/** Two stretches of one run of reasoning, as one text. */
function joinReasoning(before: string, next: string): string {
	if (next.length === 0) return before;
	return before.length === 0 ? next : `${before}\n${next}`;
}
