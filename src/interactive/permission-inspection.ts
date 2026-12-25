// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The permission card's reading views: the standing approval terms behind the terms key, and the mutation preview
 * behind the inspect key with its window over the rows.
 */

import { visibleWidth, wrapTextWithAnsi } from "../engine/tui.js";
import type { ApprovalRequestView } from "../session-control/approval-request-view.js";
import { targetRows } from "./island-command.js";
import { MUTATION_PREVIEW_VISIBLE_ROWS, type MutationPreview, mutationFactsLine } from "./mutation-preview.js";
import { fitRow, windowRows } from "./overlay-frame.js";
import { CARD_FACT_ROWS, type CardDesk, verdictRows } from "./permission-card-rows.js";
import { actionConsequence, permissionDecisionPresentation, taskRowValue } from "./permission-overlay-model.js";
import type { Fact, PancodeTheme } from "./theme/index.js";
import { factRows, GLYPH, pancodeTheme, positionRow, sectionRule } from "./theme/index.js";

const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/**
 * Hard wrap for mutation text. Prose wraps on words; a proposed file line and a
 * diff row do not, because the column a character sits in is part of what the
 * operator is reading. The continuation marker says the row was folded rather
 * than cut, which is the difference between a wrap and unmarked truncation.
 */
function wrapMutationLine(value: string, max: number): string[] {
	const wrapMark = GLYPH.codeWrap;
	const wrapMarkWidth = Math.max(1, visibleWidth(wrapMark));
	if (max <= wrapMarkWidth || visibleWidth(value) <= max) return [value];
	const segments: Array<{ text: string; width: number }> = [];
	let remainingWidth = 0;
	for (const { segment } of GRAPHEME_SEGMENTER.segment(value)) {
		const width = visibleWidth(segment);
		segments.push({ text: segment, width });
		remainingWidth += width;
	}
	const wrapBudget = max - wrapMarkWidth;
	const lines: string[] = [];
	let index = 0;
	while (index < segments.length && remainingWidth > max) {
		let line = "";
		let lineWidth = 0;
		while (index < segments.length) {
			const seg = segments[index];
			if (seg === undefined) break;
			if (lineWidth > 0 && lineWidth + seg.width > wrapBudget) break;
			line += seg.text;
			lineWidth += seg.width;
			remainingWidth -= seg.width;
			index += 1;
		}
		lines.push(index < segments.length ? `${line}${wrapMark}` : line);
	}
	if (index < segments.length) {
		let tail = "";
		for (; index < segments.length; index += 1) {
			tail += segments[index]?.text ?? "";
		}
		lines.push(tail);
	}
	return lines;
}

type DiffLineTone = "success" | "error" | "annotation" | null;

/** A diff line's sign tone, computed before wrapping so continuation fragments keep the original line's color. */
function diffLineTone(line: string, diff: boolean): DiffLineTone {
	if (!diff) return null;
	if (line.startsWith("+")) return "success";
	if (line.startsWith("-")) return "error";
	if (line.startsWith("@@")) return "annotation";
	return null;
}

/** Paint a wrapped mutation fragment using the tone determined for its original line. */
function paintMutationRow(theme: PancodeTheme, row: string, tone: DiffLineTone): string {
	return tone === null ? row : theme.fg(tone, row);
}

/**
 * The standing terms of the decision, one sentence each. The authorization
 * sentence already opens with "Approval", so it carries no label of its own.
 */
export function permissionTermsRows(theme: PancodeTheme, view: ApprovalRequestView, width: number): string[] {
	const presentation = permissionDecisionPresentation(view);
	const wrapTerm = (text: string): string[] => wrapTextWithAnsi(theme.fg("decisionExplanation", text), width);
	return [
		...(view.task !== undefined ? wrapTerm(`Task: ${taskRowValue(view.task)}`) : []),
		...wrapTerm(presentation.authorizationCopy),
		...wrapTerm(`Consequence: ${presentation.consequenceCopy}`),
		...wrapTerm(presentation.reversibilityCopy),
		...wrapTerm(`Deny: ${actionConsequence(presentation, "deny")}`),
		...wrapTerm(`Stop: ${actionConsequence(presentation, "stop")}`),
		...wrapTerm("Hard-blocked actions remain blocked."),
	];
}

/** The fewest diff rows a window should open with before the facts above it give way. */
const MIN_INSPECTION_ROWS = 4;

function splitFirstRow(rows: ReadonlyArray<string>): [string[], string[]] {
	return [rows.slice(0, 1), rows.slice(1)];
}

/** The card with the mutation open: pins identity/target/rule as room allows and windows the diff inside `bodyRows`. */
export function permissionInspectionLines(
	view: ApprovalRequestView,
	preview: MutationPreview,
	width: number,
	scroll: number,
	bodyRows: number,
	desk: CardDesk,
) {
	const theme = pancodeTheme();
	const content = Math.max(8, Math.floor(width));
	const diff = preview.heading.startsWith("Effective diff") || preview.heading.startsWith("Requested replacements");
	const wrapped = preview.body.flatMap((line) => {
		const tone = diffLineTone(line, diff);
		return wrapMutationLine(line, content).map((row) => paintMutationRow(theme, row, tone));
	});
	const notes: string[] = [];
	if (preview.neutralized) notes.push(`control characters shown as ${GLYPH.sep}`);
	if (preview.tabsExpanded) notes.push("tabs shown as spaces");
	const [verdictLead, verdictRest] = splitFirstRow(verdictRows(theme, view, content, desk));
	const target = view.target !== undefined && view.target.length > 0 ? targetRows(theme, view.target, content) : [];
	const rule = sectionRule(theme, content, previewLabel(preview.heading));
	const facts: Fact[] = [
		...(view.netReason ? [{ label: "why", value: view.netReason }] : []),
		{ label: "mutation", value: mutationFactsLine(preview.facts) },
	];
	const factsRows = factRows(theme, facts, content, CARD_FACT_ROWS);
	const reasonRows = previewReason(theme, preview.heading, content);
	const belowLead = [...verdictRest, ...target, ...factsRows, rule, ...reasonRows];
	const tail =
		notes.length > 0 ? [fitRow(theme.fg("annotation", `Rendered safely: ${notes.join(", ")}.`), content)] : [];
	const [targetLead, targetRest] = splitFirstRow(target);
	const compact = [...verdictLead, ...targetLead, rule];
	const detailOverflow = [...verdictRest, ...targetRest, ...factsRows, ...reasonRows];
	const fullNeed = Math.min(wrapped.length, MIN_INSPECTION_ROWS) + (wrapped.length > MIN_INSPECTION_ROWS ? 1 : 0);
	const extra: PinRung[] = [
		{ head: [...verdictLead, ...belowLead], tail, minRoom: fullNeed },
		{ head: compact, overflow: detailOverflow, tail },
		{ head: compact, overflow: detailOverflow },
		{ head: [...verdictLead, rule], overflow: [...verdictRest, ...target, ...factsRows, ...reasonRows] },
	];
	return windowReadingRows(verdictLead, belowLead, wrapped, scroll, bodyRows, content, {
		unit: "lines",
		unboundedRows: MUTATION_PREVIEW_VISIBLE_ROWS,
		tail,
		extra,
	});
}

/**
 * The preview's own name for what it shows, without the path the target block
 * above already carries: `Proposed content`, `Effective diff`, `Requested
 * replacements`, or the whole heading when it names no file.
 */
function previewLabel(heading: string): string {
	const at = heading.indexOf(" for ");
	return at === -1 ? heading : heading.slice(0, at);
}

/** A heading's parenthesised reason (`the file could not be read: …`), on its own wrapped rows. */
function previewReason(theme: PancodeTheme, heading: string, width: number): string[] {
	const open = heading.indexOf(" (");
	if (open === -1 || !heading.endsWith(")")) return [];
	return wrapTextWithAnsi(theme.fg("warning", heading.slice(open + 2, -1)), width);
}

interface PinRung {
	head: ReadonlyArray<string>;
	overflow?: ReadonlyArray<string>;
	tail?: ReadonlyArray<string>;
	minRoom?: number;
}

/** Window a reading view inside `budget` on a verdict-first pin ladder; drops the 1-row cue rather than cutting content. */
export function windowReadingRows(
	verdict: ReadonlyArray<string>,
	sub: ReadonlyArray<string>,
	body: ReadonlyArray<string>,
	scroll: number,
	budget: number,
	width: number,
	opts: {
		unit?: string;
		unboundedRows?: number;
		tail?: ReadonlyArray<string>;
		extra?: ReadonlyArray<PinRung>;
		/** The same view in blocks: where all of it fits with a free row between them, it stands so. */
		blocks?: ReadonlyArray<ReadonlyArray<string>>;
	} = {},
) {
	const free = (opts.blocks ?? []).flatMap((block, at) => (at === 0 ? block : ["", ...block]));
	if (free.length > 0 && free.length <= budget) {
		return { lines: free, shown: free, verdictVisible: true, lineCount: 0, visibleRows: 0, start: 0, maxScroll: 0 };
	}
	const theme = pancodeTheme();
	const [verdictLead, verdictRest] = splitFirstRow(verdict);
	const fullHead = [...verdict, ...sub];
	const belowLead = [...verdictRest, ...sub];
	const rungs: PinRung[] = [
		...(opts.extra ?? [
			{ head: fullHead },
			{ head: [...verdictLead, ...sub], overflow: verdictRest },
			{ head: verdict, overflow: sub },
		]),
		{ head: verdictLead, overflow: belowLead },
		{ head: verdictLead, overflow: belowLead, minRoom: 1 },
		{ head: [], overflow: fullHead },
	];
	const { tail } = opts;
	const unbounded = budget <= 0;
	const fits = ({ head: h, overflow: ov = [], tail: tl = [], minRoom }: PinRung) =>
		budget - h.length - tl.length >=
		(minRoom ?? Math.min(ov.length + body.length + (tail && !tl.length ? tail.length : 0), 2));
	const {
		head,
		overflow = [],
		tail: pinnedTail = [],
	} = (unbounded ? rungs[0] : rungs.find(fits)) ?? rungs.at(-1) ?? { head: [] };
	const source = [...overflow, ...body, ...(tail && !pinnedTail.length ? tail : [])];
	const room = unbounded ? (opts.unboundedRows ?? source.length) : Math.max(1, budget - head.length - pinnedTail.length);
	const visibleRows = unbounded ? room : source.length <= room ? room : Math.max(1, room - 1);
	const pane = windowRows(source, scroll, visibleRows);
	const pos = pane.position;
	const showPos = pos !== null && (unbounded || room >= 2);
	let rows = pane.window;
	if (pos && !showPos && rows.length === 1) {
		const cue = theme.fg("annotation", `${pos.start}/${pos.total} ${GLYPH.upDown}`);
		const row = rows[0] ?? "";
		const gap = width - visibleWidth(row) - visibleWidth(cue);
		// Append the inline cue only when the row stays whole; never cut content that scrolling cannot recover.
		if (gap >= 2) rows = [`${row}${" ".repeat(gap)}${cue}`];
	}
	const footer =
		showPos && pos
			? [
					positionRow(theme, { ...pos, ...(opts.unit ? { unit: opts.unit } : {}), keys: [`${GLYPH.upDown} scroll`] }, width),
				]
			: [];
	const shown = [...head, ...pane.window];
	return {
		lines: [...head, ...rows, ...footer, ...pinnedTail],
		shown,
		verdictVisible: verdict[0] === undefined || shown.includes(verdict[0]),
		lineCount: source.length,
		visibleRows,
		start: pane.start,
		maxScroll: pane.maxScroll,
	};
}
