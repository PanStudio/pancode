// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { ToolNames } from "../../core/tool-names.js";
import { isRecord } from "../../core/type-guards.js";
import { argText } from "../../core/views/tool-words.js";
import { stripTerminalSequences, truncateToWidth, visibleWidth } from "../../engine/tui.js";
import { sanitizeCallTargetText } from "../../lib/call-target/call-target.js";
import { CLASS_NOUNS, type ToolClass } from "../../tools/presentation.js";
/** Compact transcript grouping: which settled calls fold together, the folded group row, and the body test. */
import { cardHead, cardRows } from "../card.js";
import { GLYPH, joinFacts, releaseSpaces } from "../theme/index.js";
import { previewRows } from "./preview.js";
import { fitMetricRow } from "./row-rail.js";
import {
	ARG_PREVIEW_LIMIT,
	BODY_INDENT_VISIBLE_WIDTH,
	detailsOf,
	green,
	presentedCall,
	RAIL_ERROR,
	RAIL_NORMAL,
	red,
	SEP,
	STATUS_OK_GLYPH,
	type ToolExecutionFinished,
	type ToolExecutionStart,
	theme,
	toolMeta,
	truncate,
} from "./tool-call-model.js";
import { boardCountFact, isTruncatedResult, ledgerTail, offloadPathOf, skillLoadFacts } from "./tool-facts.js";
import { changeStat } from "./tool-result-text.js";
import { classMark, objectDisplay, resolveRow, rowObject, styledVerb } from "./tool-subline.js";

/**
 * Whether rendered action rows include a nested body (arguments, output, a
 * diff, approval facts, or a preview hint) rather than only the action row and
 * its wrapped continuation. The transcript stacks body-less actions and puts a
 * gap around the rest.
 */
export function hasToolBody(lines: readonly string[]): boolean {
	return lines.some((line) => line.startsWith(RAIL_NORMAL()) || line.startsWith(RAIL_ERROR()));
}

/** Whether a call changed files or ran a command: what `/views` lists under Diffs & checks, ahead of the rest of the transcript. */
export function isChangeOrCheckCall(wire: ToolExecutionStart | ToolExecutionFinished): boolean {
	const toolClass = resolveRow(wire).spec.class;
	return toolClass === "mutate" || toolClass === "execute";
}

/**
 * Which fold a settled call can join: explorations, knowledge lookups or changes in Compact, and a run of task-board
 * calls of one action (`tasks:drop`) in Compact and Standard.
 */
export type ToolFoldFamily = "explore" | "knowledge" | "mutate" | `tasks:${string}`;

export function isTaskFold(family: ToolFoldFamily): family is `tasks:${string}` {
	return family.startsWith("tasks:");
}

/**
 * The fold a settled call joins in Compact, by class. Observations and
 * searches fold together, knowledge lookups fold, changes fold; commands,
 * fetches, delegations and questions never do. A failure, a skill load, and a
 * call whose result was cut, offloaded or evicted keep their own rows: each
 * has a fact the folded row cannot carry.
 */
export function toolFoldFamily(wire: ToolExecutionFinished): ToolFoldFamily | null {
	const call = presentedCall(wire);
	if (call.isError || call.outcome !== undefined || call.evictedReason !== undefined || call.autoApproved !== undefined)
		return null;
	if (isTruncatedResult(call) || offloadPathOf(call) !== null || skillLoadFacts(call) !== null) return null;
	const row = resolveRow(call);
	// Board housekeeping on one task: seven `dropped task tN` rows with their notes took 21 rows between two answers.
	if (row.toolName === ToolNames.Tasks) {
		const action = argText(row.args, "action");
		return action !== null && argText(row.args, "id") !== null ? `tasks:${action}` : null;
	}
	const toolClass = row.spec.class;
	if (toolClass === "observe" || toolClass === "search") return "explore";
	if (toolClass === "knowledge") return "knowledge";
	if (toolClass === "mutate") return "mutate";
	return null;
}

function countNouns(calls: readonly ToolExecutionFinished[]): string {
	const counts = new Map<string, { singular: string; plural: string; count: number }>();
	for (const wire of calls) {
		const row = resolveRow(presentedCall(wire));
		const [singular, plural] = row.spec.nouns ?? CLASS_NOUNS[row.spec.class];
		const entry = counts.get(singular) ?? { singular, plural, count: 0 };
		entry.count += 1;
		counts.set(singular, entry);
	}
	return [...counts.values()]
		.map((entry) => `${entry.count} ${entry.count === 1 ? entry.singular : entry.plural}`)
		.join(", ");
}

/**
 * A run of task-board calls of one action as one row: `◆ dropped 7 tasks · t2, t3 · 1/8 done ✓`. Each call restates
 * the board, so the count is the last call's. The notes stay in Detailed and `/views`.
 */
function renderTaskRun(calls: readonly ToolExecutionFinished[], width: number): string[] {
	const rows = calls.map((wire) => resolveRow(presentedCall(wire)));
	const first = rows[0];
	const last = calls.at(-1);
	if (first === undefined || last === undefined) return [];
	const verb = (first.spec.verbsFor?.(first.args, null) ?? first.spec.verbs)[1];
	const ids = rows.flatMap((row) => argText(row.args, "id") ?? []).join(", ");
	const facts = [
		`${calls.length} tasks`,
		sanitizeCallTargetText(ids),
		boardCountFact(detailsOf(presentedCall(last).result)),
	].filter((fact): fact is string => fact !== null);
	const summary = theme.fg("toolSummary", joinFacts(facts, toolMeta));
	const head = `${classMark(first.spec.class)}${styledVerb(verb)} ${summary} ${green(STATUS_OK_GLYPH)}`;
	return cardHead(head, "", width);
}

/**
 * `words` cut to leave ` status` at the right end of `width`, or cut alone when even one column of words and the
 * status do not fit. The row never exceeds `width`.
 */
function packWithStatus(words: string, status: string, width: number): string {
	const statusWidth = visibleWidth(status);
	if (width > statusWidth + 1) return `${truncateToWidth(words, width - 1 - statusWidth, GLYPH.ellipsis)} ${status}`;
	return truncateToWidth(words, width, GLYPH.ellipsis);
}

/**
 * A child row behind the body rail. `content` was laid out for `width` less the rail; a pane no wider than the rail
 * gets the railed row cut to `width`, so the row never exceeds it.
 */
function railedChild(content: string, width: number): string {
	if (width > BODY_INDENT_VISIBLE_WIDTH) return `${RAIL_NORMAL()}${content}`;
	return width < 1 ? "" : truncateToWidth(`${RAIL_NORMAL()}${content}`, width, GLYPH.ellipsis);
}

/**
 * `words` with `rail` flush to the right edge of `width`, or the words cut ahead of the rail when it leaves too little
 * room. The row is painted as a wrapped card row is, its held spaces released.
 */
function railRow(words: string, rail: string, width: number): string {
	const left = releaseSpaces(words);
	const right = releaseSpaces(rail);
	const row = fitMetricRow(left, right, width) ?? packWithStatus(left, right, width);
	return theme.base("toolSummary", row);
}

/** A call's ledger facts without the separator `ledgerTail` leads them with: the rail's gutter sets them apart. */
function railFacts(facts: string): string {
	const separator = ` ${GLYPH.sep} `;
	const at = facts.indexOf(separator);
	return at >= 0 && visibleWidth(facts.slice(0, at)) === 0
		? `${facts.slice(0, at)}${facts.slice(at + separator.length)}`
		: facts;
}

/** Narrow child-content threshold below which a whole path outranks optional ledger facts (76-col pane minus rail). */
const NARROW_BURST_CONTENT_WIDTH = 72;

const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/**
 * Grapheme- and cell-aware right-aligned path tail fitting in `cellBudget` visible columns, preserving the filename
 * (and starting on a `/` boundary when one sits inside the tail). Returns null when even an ellipsis plus one cluster
 * cannot fit.
 */
function cellPathTail(full: string, cellBudget: number): string | null {
	const ellipsisWidth = visibleWidth(GLYPH.ellipsis);
	const leaf =
		full
			.replace(/[\\/]+$/u, "")
			.split(/[\\/]/u)
			.at(-1) ?? "";
	const tailBudget = cellBudget - ellipsisWidth;
	if (tailBudget < 1) return leaf.length > 0 && visibleWidth(leaf) <= cellBudget ? leaf : null;
	const graphemes = Array.from(GRAPHEME_SEGMENTER.segment(full), (seg) => seg.segment);
	let used = 0;
	let start = graphemes.length;
	for (let i = graphemes.length - 1; i >= 0; i -= 1) {
		const cluster = graphemes[i] ?? "";
		const w = visibleWidth(cluster);
		if (used + w > tailBudget) break;
		used += w;
		start = i;
	}
	if (start >= graphemes.length) return leaf.length > 0 && visibleWidth(leaf) <= cellBudget ? leaf : null;
	const tail = graphemes.slice(start).join("");
	const sep = tail.search(/[\\/]/u);
	const ellipsized = `${GLYPH.ellipsis}${sep > 0 && sep < tail.length - 1 ? tail.slice(sep) : tail}`;
	// When the bare leaf fits whole but reserving an ellipsis would cut it, keep the intact leaf.
	if (leaf.length > 0 && !ellipsized.includes(leaf) && visibleWidth(leaf) <= cellBudget) return leaf;
	return ellipsized;
}

/**
 * Fits a burst call's rendered object (including any backticks or ANSI styling) into `cellBudget` visible terminal
 * cells. Returns null when the budget cannot fit even a minimal abbreviated object.
 */
function fitBurstObject(row: ReturnType<typeof resolveRow>, wholeObject: string, cellBudget: number): string | null {
	if (wholeObject.length === 0) return "";
	if (visibleWidth(wholeObject) <= cellBudget) return wholeObject;
	const ellipsisWidth = visibleWidth(GLYPH.ellipsis);
	const display = objectDisplay(row, undefined, Number.MAX_SAFE_INTEGER);
	if (display !== null && display.style === "path") {
		const tail = cellPathTail(display.full, cellBudget);
		return tail === null ? null : theme.fg("toolTarget", tail);
	}
	if (display !== null && display.style === "code") {
		const innerBudget = cellBudget - 2;
		if (innerBudget < ellipsisWidth + 1) return null;
		const inner = truncateToWidth(display.full, innerBudget, GLYPH.ellipsis);
		return visibleWidth(inner) <= innerBudget ? theme.fg("toolCommand", `\`${inner}\``) : null;
	}
	if (cellBudget < ellipsisWidth + 1) return null;
	const cut = truncateToWidth(wholeObject, cellBudget, GLYPH.ellipsis);
	return visibleWidth(cut) <= cellBudget ? cut : null;
}

/** One call of a stacked run as a child row's content: its verb and object, then its own facts and `✓` on the rail. */
function burstChildRow(wire: ToolExecutionFinished, width: number): string {
	const call = presentedCall(wire);
	const row = resolveRow(call);
	const verb = (row.spec.verbsFor?.(row.args, detailsOf(call.result) ?? null) ?? row.spec.verbs)[1];
	const verbText = styledVerb(verb, row);
	const scope = row.spec.scope?.(row.args, row.context) ?? null;
	const cleanScope = scope === null ? null : sanitizeCallTargetText(scope);
	const fullScopeText = cleanScope === null ? "" : ` in ${cleanScope}`;
	const shortScopeText =
		cleanScope === null ? "" : ` in ${truncateToWidth(cleanScope, ARG_PREVIEW_LIMIT, GLYPH.ellipsis)}`;
	const wordsFor = (object: string, scopeText: string): string =>
		releaseSpaces(`${verbText}${object.length > 0 ? ` ${object}` : ""}${scopeText}`);
	const ok = green(STATUS_OK_GLYPH);
	const facts = railFacts(ledgerTail(call, row, false).facts);
	const fullRail = releaseSpaces(`${facts}${facts.length > 0 ? " " : ""}${ok}`);
	const wholeObject = rowObject(row, call, undefined, Number.MAX_SAFE_INTEGER);
	const wholeWords = wordsFor(wholeObject, fullScopeText);
	const wholeWidth = visibleWidth(wholeWords);
	const sepGap = wholeObject.length > 0 ? 1 : 0;
	// Fit any decorated/grapheme object to the exact visible cell budget remaining beside `rail` and `scopeText`.
	const fitObjectFor = (rail: string, scopeText: string): { row: string; obj: string } | null => {
		const objRoom = width - visibleWidth(rail) - 2 - visibleWidth(verbText) - sepGap - visibleWidth(scopeText);
		const obj = fitBurstObject(row, wholeObject, objRoom);
		if (obj === null) return null;
		const words = wordsFor(obj, scopeText);
		const fitted = fitMetricRow(words, rail, width, visibleWidth(words));
		return fitted === null ? null : { row: fitted, obj };
	};
	const display = objectDisplay(row, undefined, Number.MAX_SAFE_INTEGER);
	const fitCutScope = (rail: string): { row: string; obj: string } | null => {
		if (cleanScope === null) return null;
		const scopeRoom = width - visibleWidth(rail) - 2 - visibleWidth(verbText) - sepGap - visibleWidth(wholeObject) - 4;
		if (scopeRoom < visibleWidth(GLYPH.ellipsis) + 1) return null;
		return fitObjectFor(rail, ` in ${truncateToWidth(cleanScope, scopeRoom, GLYPH.ellipsis)}`);
	};
	// When both object and scope exceed the remaining rail room, split the budget between them before dropping the rail.
	const fitJointObjectAndScope = (rail: string): { row: string; obj: string } | null => {
		if (cleanScope === null || wholeObject.length === 0) return null;
		const ellipsisWidth = visibleWidth(GLYPH.ellipsis);
		const minObj = display?.style === "code" ? 2 + ellipsisWidth + 1 : ellipsisWidth + 1;
		const scopeFullWidth = visibleWidth(cleanScope);
		const minScope = Math.min(scopeFullWidth, ellipsisWidth + 1);
		const jointRoom = width - visibleWidth(rail) - 2 - visibleWidth(verbText) - sepGap - 4;
		if (jointRoom < minObj + minScope) return null;
		const scopeShare = Math.min(scopeFullWidth, jointRoom - minObj, Math.max(minScope, Math.floor(jointRoom / 3)));
		const cutScope = scopeShare >= scopeFullWidth ? cleanScope : truncateToWidth(cleanScope, scopeShare, GLYPH.ellipsis);
		return fitObjectFor(rail, ` in ${cutScope}`);
	};
	const wholeFull = fitMetricRow(wholeWords, fullRail, width, wholeWidth);
	const wholeOk = fitMetricRow(wholeWords, ok, width, wholeWidth);
	// Try the exact remaining scope budget before the fixed preview cap, then a joint object+scope split.
	const railFit = fitCutScope(fullRail) ?? fitObjectFor(fullRail, shortScopeText) ?? fitJointObjectAndScope(fullRail);
	// Shorten or drop scope before truncating a quoted pattern or path when fitting beside `✓`.
	const okFit =
		fitCutScope(ok) ??
		fitObjectFor(ok, shortScopeText) ??
		fitJointObjectAndScope(ok) ??
		(shortScopeText.length > 0 ? fitObjectFor(ok, "") : null);
	// On narrow panes (<76 cols), drop optional metrics whenever they cut a path's leaf that `✓` alone preserves intact.
	const leaf =
		display?.style === "path"
			? (display.full
					.replace(/[\\/]+$/u, "")
					.split(/[\\/]/u)
					.at(-1) ?? "")
			: "";
	const narrowRailRow =
		width < NARROW_BURST_CONTENT_WIDTH &&
		leaf.length > 0 &&
		railFit !== null &&
		okFit !== null &&
		!stripTerminalSequences(railFit.obj).includes(leaf) &&
		stripTerminalSequences(okFit.obj).includes(leaf)
			? null
			: (railFit?.row ?? null);
	const okElided = wordsFor(rowObject(row, call, width), shortScopeText);
	// Wide/split panes (>=76 cols) elide long targets beside full metrics first, then retry the whole target beside `✓`;
	// narrow panes (<76 cols) drop optional metrics before cutting a whole target or path leaf that fits beside `✓`.
	const rowText =
		wholeFull ??
		(width < NARROW_BURST_CONTENT_WIDTH ? (wholeOk ?? narrowRailRow) : (railFit?.row ?? null ?? wholeOk)) ??
		okFit?.row ??
		fitMetricRow(okElided, ok, width) ??
		packWithStatus(okElided, ok, width);
	return theme.base("toolSummary", rowText);
}

/**
 * A run of clean reads and searches. A budget of 0 (Compact) is one row that counts them: `▸ explored 3 files ✓`.
 * A positive budget (Standard) heads the run with `▸ inspected 3 files` and lists each call beneath it with its own
 * facts on the rail; a run longer than the budget lists one call fewer and ends on how many more `/views` holds.
 */
function renderExploreBurst(calls: readonly ToolExecutionFinished[], width: number, burstRows: number): string[] {
	const ok = green(STATUS_OK_GLYPH);
	const lead = releaseSpaces(
		`${classMark("observe")}${styledVerb(burstRows === 0 ? "explored" : "inspected")} ${theme.fg("toolSummary", countNouns(calls))}`,
	);
	// The head is always one row, even where the rail does not fit: a cut lead keeps `✓` when there is room for it.
	const head = [theme.base("toolSummary", fitMetricRow(lead, ok, width) ?? packWithStatus(lead, ok, width))];
	if (burstRows === 0) return head;
	const childWidth = Math.max(1, width - BODY_INDENT_VISIBLE_WIDTH);
	const shown = calls.length > burstRows ? calls.slice(0, Math.max(0, burstRows - 1)) : calls;
	const rows = [...head, ...shown.map((wire) => railedChild(burstChildRow(wire, childWidth), width))];
	const hidden = calls.length - shown.length;
	if (hidden > 0) {
		rows.push(
			railedChild(railRow(toolMeta(`${GLYPH.ellipsis} ${hidden} more calls`), toolMeta("/views"), childWidth), width),
		);
	}
	return rows;
}

/**
 * A run of settled calls of one fold family, in Compact: one row that counts
 * them, and their targets nested beneath it. Changes keep each file's change
 * facts, since those are what a change is. Durations and byte counts stay in
 * `/views`. A run of reads and searches stacks by `burstRows` instead (see
 * `renderExploreBurst`).
 */
export function renderFoldedGroup(
	family: ToolFoldFamily,
	calls: readonly ToolExecutionFinished[],
	width: number,
	maxRows: number,
	burstRows: number | null,
): string[] {
	if (isTaskFold(family)) return renderTaskRun(calls, width);
	if (family === "explore" && burstRows !== null) return renderExploreBurst(calls, width, burstRows);
	const targets: string[] = [];
	let added = 0;
	let removed = 0;
	let complete = true;
	for (const wire of calls) {
		const call = presentedCall(wire);
		const row = resolveRow(call);
		const scope = row.spec.scope?.(row.args, row.context) ?? null;
		const target = `${rowObject(row, call, width)}${scope === null ? "" : ` in ${truncate(sanitizeCallTargetText(scope), ARG_PREVIEW_LIMIT)}`}`;
		if (family !== "mutate") {
			// A call whose spec names no single object (a multi-path read) adds nothing, rather than a bare separator.
			if (visibleWidth(target) > 0) targets.push(target);
			continue;
		}
		const stat = changeStat(call.result);
		if (stat === null) complete = false;
		else {
			added += stat.added;
			removed += stat.removed;
		}
		const file = detailsOf(call.result)?.file;
		const created = isRecord(file) && "before" in file && file.before === null;
		targets.push(
			`${target}${stat === null ? "" : ` ${green(`+${stat.added}`)} ${red(`-${stat.removed}`)}`}${created ? toolMeta(" new") : ""}`,
		);
	}
	const toolClass: ToolClass = family === "explore" ? "observe" : family;
	const verb = family === "explore" ? "explored" : family === "knowledge" ? "consulted" : "edited";
	const totals = family === "mutate" && complete ? `${toolMeta(SEP)}${green(`+${added}`)} ${red(`-${removed}`)}` : "";
	const head = `${classMark(toolClass)}${styledVerb(verb)} ${theme.fg("toolSummary", countNouns(calls))}${totals} ${green(STATUS_OK_GLYPH)}`;
	const body = cardRows(joinFacts(targets, toolMeta), width, false);
	return [
		...cardHead(head, "", width),
		...previewRows(body, maxRows, width, false, RAIL_NORMAL(), BODY_INDENT_VISIBLE_WIDTH),
	];
}
