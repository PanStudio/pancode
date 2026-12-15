// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Pure interactive renderer for the bounded read-only PanTerm worker view (#69).
 *
 * Uses PanCode's existing chat-markdown, chat-ink, thinking-rail, notice and theme modules.
 * Contains zero raw SGR escapes or hex colors outside `theme/`, and never sums token or cost fields.
 */

import { sanitizeAssistantProse } from "../../core/assistant-prose.js";
import { escapeTerminalControls } from "../../core/terminal-controls.js";
import {
	balanceMarkdownFences,
	type WorkerHeaderFacts,
	type WorkerNoticeSegment,
	type WorkerProseSegment,
	type WorkerSummaryFacts,
	type WorkerThinkingSegment,
	type WorkerToolSegment,
	type WorkerTransitionSegment,
	type WorkerViewSegment,
	type WorkerViewState,
} from "../../core/views/worker-view-model.js";
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "../../engine/tui.js";
import { sanitizeCallTargetText } from "../../lib/call-target/call-target.js";
import { redactSecretString } from "../../lib/secrets/redaction.js";
import {
	assistantAccentText,
	dimLine,
	dimText,
	hangProseLines,
	PROSE_GUTTER,
	PROSE_GUTTER_WIDTH,
} from "../chat-ink.js";
import { isBlankRow, renderTextSegmentLines } from "../chat-markdown.js";
import { REASON_RAIL, renderSettledThinkingMarker } from "../chat-thinking-rail.js";
import type { TextSegment } from "../chat-transcript-model.js";
import { renderNoticeRow } from "../renderers/notice.js";
import { UNMEASURED_REASONING } from "../status/index.js";
import { assistantMarkerGlyph, GLYPH, pancodeTheme, RAIL_MARKS, rule } from "../theme/index.js";

const COMPACT_HEIGHT_THRESHOLD = 20;

function sanitizeInline(value: string): string {
	return redactSecretString(escapeTerminalControls(sanitizeCallTargetText(value)));
}

function sanitizeProse(value: string): string {
	return redactSecretString(escapeTerminalControls(sanitizeAssistantProse(value)));
}

function clockOf(iso: string): string {
	const time = iso.slice(11, 19);
	return time.length === 8 ? time : iso.slice(0, 8);
}

function wrapPrefixed(prefix: string, value: string, width: number, style: (text: string) => string): string[] {
	const prefixWidth = visibleWidth(prefix);
	const innerWidth = Math.max(1, width - prefixWidth);
	const indent = " ".repeat(prefixWidth);
	const wrapped = wrapTextWithAnsi(style(value), innerWidth);
	if (wrapped.length === 0) return [truncateToWidth(prefix, width, GLYPH.ellipsis, false)];
	return wrapped.map((line, index) => `${index === 0 ? prefix : indent}${line}`);
}

/**
 * Render the pinned 2-3 row worker header + divider rule.
 * Task wraps to 1 line when `< 20` terminal rows, up to 2 lines otherwise, or full wrapped lines when `taskExpanded` is true.
 */
export function renderWorkerHeader(
	header: WorkerHeaderFacts,
	width: number,
	rows: number,
	taskExpanded: boolean,
): string[] {
	const theme = pancodeTheme();
	const safeWidth = Math.max(20, width);
	const mark = RAIL_MARKS[header.state];
	const glyph = theme.fg(mark.tone, mark.glyph);
	const agent = theme.style("transcriptHeading", sanitizeInline(header.agentId), { bold: true });
	const stateWord = theme.fg(mark.tone, header.state);
	const metaParts: string[] = [
		sanitizeInline(header.model),
		sanitizeInline(header.host),
		sanitizeInline(header.elapsed),
	];
	if (header.cost !== null) {
		metaParts.push(sanitizeInline(header.cost));
	}
	if (header.attempt !== null && header.attempt > 0) {
		metaParts.push(`attempt #${header.attempt + 1}`);
	}
	const sep = dimText(` ${GLYPH.sep} `);
	const row1 = truncateToWidth(
		`${glyph} ${agent} ${stateWord}${sep}${metaParts.map((part) => dimText(part)).join(sep)}`,
		safeWidth,
		GLYPH.ellipsis,
		false,
	);

	const out: string[] = [row1];
	if (header.task !== undefined) {
		const cleanTask = sanitizeInline(header.task).trim();
		if (cleanTask.length > 0) {
			const taskPrefix = dimText("task ");
			const prefixWidth = visibleWidth(taskPrefix);
			const taskWidth = Math.max(1, safeWidth - prefixWidth);
			const wrapped = wrapTextWithAnsi(theme.fg("body", cleanTask), taskWidth);
			const maxTaskLines = taskExpanded ? wrapped.length : rows < COMPACT_HEIGHT_THRESHOLD ? 1 : 2;
			const visible = wrapped.slice(0, maxTaskLines);
			for (let i = 0; i < visible.length; i += 1) {
				const isLastClipped = !taskExpanded && i === visible.length - 1 && wrapped.length > maxTaskLines;
				const body = isLastClipped
					? truncateToWidth(`${visible[i] ?? ""}${GLYPH.ellipsis}`, taskWidth, GLYPH.ellipsis, false)
					: (visible[i] ?? "");
				out.push(`${i === 0 ? taskPrefix : " ".repeat(prefixWidth)}${body}`);
			}
		}
	}
	out.push(rule(theme, safeWidth));
	return out;
}

function renderProseSegment(seg: WorkerProseSegment, width: number): string[] {
	const safeText = balanceMarkdownFences(sanitizeProse(seg.text));
	if (safeText.trim().length === 0) return [];
	const innerWidth = Math.max(1, width - PROSE_GUTTER_WIDTH);
	const textSeg: TextSegment = {
		kind: "text",
		text: safeText,
		finalized: seg.finalized,
	};
	const rendered = renderTextSegmentLines(textSeg, innerWidth, false);
	let start = 0;
	let end = rendered.length;
	while (start < end && isBlankRow(rendered[start] ?? "")) start += 1;
	while (end > start && isBlankRow(rendered[end - 1] ?? "")) end -= 1;
	const trimmed = rendered.slice(start, end);
	if (trimmed.length === 0) return [];
	const prefix = `${assistantAccentText(assistantMarkerGlyph())} `;
	return hangProseLines(trimmed, prefix);
}

function renderThinkingSegment(seg: WorkerThinkingSegment, width: number): string[] {
	if (seg.settled) {
		return [renderSettledThinkingMarker(UNMEASURED_REASONING, width)];
	}
	return [`${REASON_RAIL()}${dimLine(`Thinking${GLYPH.ellipsis}`, Math.max(1, width - PROSE_GUTTER_WIDTH))}`];
}

function renderToolSegment(seg: WorkerToolSegment, width: number): string[] {
	const theme = pancodeTheme();
	const safeWidth = Math.max(20, width);
	const toolName = sanitizeInline(seg.tool);
	const verb = seg.verb !== undefined ? sanitizeInline(seg.verb) : "";
	const detail = seg.detail !== undefined ? sanitizeInline(seg.detail) : "";
	const callDesc = [verb, detail].filter((part) => part.length > 0).join(" ");

	let markGlyph: string;
	let markTone: "accent" | "success" | "warning" | "error" | "annotation";
	if (seg.state === "running") {
		markGlyph = seg.unresolved ? GLYPH.warn : GLYPH.running;
		markTone = seg.unresolved ? "warning" : "accent";
	} else if (seg.outcome === "ok") {
		markGlyph = GLYPH.ok;
		markTone = "success";
	} else if (seg.outcome === "blocked") {
		markGlyph = GLYPH.warn;
		markTone = "warning";
	} else if (seg.outcome === "error") {
		markGlyph = GLYPH.error;
		markTone = "error";
	} else {
		markGlyph = GLYPH.dot;
		markTone = "annotation";
	}

	const tags: string[] = [];
	if (seg.state === "running") {
		tags.push(seg.unresolved ? "unresolved" : "running");
	} else {
		if (seg.notExecuted === "observation_budget") {
			tags.push("not executed (observation budget)");
		} else if (seg.outcome !== undefined && seg.outcome !== "ok") {
			tags.push(seg.outcome);
		}
		if (seg.durationMs !== undefined) {
			tags.push(`${seg.durationMs}ms`);
		}
	}
	if (seg.pairing === "unpaired_finish") {
		tags.push("start not in retained feed");
	} else if (seg.pairing === "ambiguous") {
		tags.push("unpaired finish");
	}

	const headParts = [
		`${theme.fg(markTone, markGlyph)} ${theme.style("body", toolName, { bold: true })}`,
		...(callDesc.length > 0 ? [theme.fg("body", callDesc)] : []),
		...(tags.length > 0 ? [dimText(`${GLYPH.sep} ${tags.join(` ${GLYPH.sep} `)}`)] : []),
	];
	const lines: string[] = [truncateToWidth(headParts.join(" "), safeWidth, GLYPH.ellipsis, false)];

	if (seg.reason !== undefined && seg.reason.trim().length > 0) {
		const cleanReason = sanitizeInline(seg.reason);
		const reasonStyle =
			seg.outcome === "error"
				? (text: string) => theme.fg("error", text)
				: seg.outcome === "blocked"
					? (text: string) => theme.fg("warning", text)
					: dimText;
		lines.push(...wrapPrefixed(PROSE_GUTTER, cleanReason, safeWidth, reasonStyle));
	}

	if (seg.state === "settled" && seg.unretainedNote !== undefined) {
		const noteText =
			seg.unretainedNote === "diff" ? "diff not retained in saved feed" : "command output not retained in saved feed";
		lines.push(`${PROSE_GUTTER}${dimLine(noteText, Math.max(1, safeWidth - PROSE_GUTTER_WIDTH))}`);
	}

	if (seg.unresolved) {
		lines.push(
			`${PROSE_GUTTER}${dimLine("no finish recorded before run ended", Math.max(1, safeWidth - PROSE_GUTTER_WIDTH))}`,
		);
	}

	return lines;
}

function renderNoticeSegment(seg: WorkerNoticeSegment, width: number): string[] {
	const label = sanitizeInline(seg.label);
	const detail = seg.detail !== undefined ? sanitizeInline(seg.detail) : "";
	const text = detail.length > 0 ? `${label}: ${detail}` : label;
	return renderNoticeRow(text, seg.level, width);
}

function renderTransitionSegment(seg: WorkerTransitionSegment, width: number): string[] {
	const theme = pancodeTheme();
	const safeWidth = Math.max(20, width);
	const title = `Retry attempt #${seg.attempt + 1} ${GLYPH.sep} ${sanitizeInline(seg.fromRunId)} -> ${sanitizeInline(seg.toRunId)}`;
	const detail = seg.reason !== undefined ? ` (${sanitizeInline(seg.reason)})` : "";
	return [rule(theme, safeWidth), ...renderNoticeRow(`${clockOf(seg.at)} ${title}${detail}`, "retry", safeWidth)];
}

function renderSegment(seg: WorkerViewSegment, width: number): string[] {
	switch (seg.kind) {
		case "prose":
			return renderProseSegment(seg, width);
		case "thinking":
			return renderThinkingSegment(seg, width);
		case "tool":
			return renderToolSegment(seg, width);
		case "notice":
			return renderNoticeSegment(seg, width);
		case "transition":
			return renderTransitionSegment(seg, width);
	}
}

function renderSummaryCard(summary: WorkerSummaryFacts, width: number): string[] {
	const theme = pancodeTheme();
	const safeWidth = Math.max(20, width);
	const lines: string[] = ["", rule(theme, safeWidth), assistantAccentText("Run Summary", true)];

	const evidenceText = sanitizeInline(summary.evidence);
	if (summary.sealFailed) {
		lines.push(
			...wrapPrefixed(`${theme.fg("error", GLYPH.error)} `, evidenceText, safeWidth, (text) =>
				theme.style("error", text, { bold: true }),
			),
		);
	} else if (summary.sealed) {
		lines.push(
			...wrapPrefixed(`${theme.fg("success", GLYPH.ok)} `, evidenceText, safeWidth, (text) => theme.fg("body", text)),
		);
	} else {
		lines.push(...wrapPrefixed(`${theme.fg("annotation", GLYPH.info)} `, evidenceText, safeWidth, dimText));
	}

	if (summary.sealed && !summary.sealFailed) {
		if (summary.modelObservation !== undefined) {
			lines.push(
				...wrapPrefixed(dimText("model    "), sanitizeInline(summary.modelObservation), safeWidth, (text) =>
					theme.fg("body", text),
				),
			);
		}
		if (summary.cost !== undefined) {
			lines.push(
				...wrapPrefixed(dimText("cost     "), sanitizeInline(summary.cost), safeWidth, (text) => theme.fg("body", text)),
			);
		}
		if (summary.settledLabel !== undefined) {
			lines.push(
				...wrapPrefixed(dimText("settled  "), sanitizeInline(summary.settledLabel), safeWidth, (text) =>
					theme.fg("body", text),
				),
			);
		}
	}

	const outcomeText =
		summary.outcome === null
			? "terminal, outcome not recorded"
			: summary.outcomeDetail !== null && summary.outcomeDetail.trim().length > 0
				? `${sanitizeInline(summary.outcome)} (${sanitizeInline(summary.outcomeDetail)})`
				: sanitizeInline(summary.outcome);
	lines.push(...wrapPrefixed(dimText("outcome  "), outcomeText, safeWidth, (text) => theme.fg("body", text)));

	if (summary.gate !== undefined) {
		lines.push(
			...wrapPrefixed(
				`${theme.fg("error", GLYPH.error)} ${theme.fg("error", "gate   ")}`,
				`verdict_failed: ${sanitizeInline(summary.gate.message)}`,
				safeWidth,
				(text) => theme.fg("error", text),
			),
		);
	}

	return lines;
}

/**
 * Render the scrollable transcript body and, when terminal, the settled Run Summary Card.
 */
export function renderWorkerBody(state: WorkerViewState, width: number): string[] {
	const safeWidth = Math.max(20, width);
	const lines: string[] = [];

	if (!state.journalPresent) {
		lines.push(...renderNoticeRow("No display feed was recorded or retained for this run.", "info", safeWidth));
		if (state.journalUnavailableReason !== undefined) {
			lines.push(...wrapPrefixed(PROSE_GUTTER, sanitizeInline(state.journalUnavailableReason), safeWidth, dimText));
		}
		lines.push(...wrapPrefixed(PROSE_GUTTER, `expected ${sanitizeInline(state.journalPath)}`, safeWidth, dimText));
	} else if (state.segments.length === 0) {
		lines.push(dimLine("No events recorded yet.", safeWidth));
	} else {
		if (state.incompleteHistoryNotice !== undefined) {
			lines.push(...renderNoticeRow(state.incompleteHistoryNotice, "info", safeWidth));
		}
		for (let i = 0; i < state.segments.length; i += 1) {
			const seg = state.segments[i];
			if (seg === undefined) continue;
			const rendered = renderSegment(seg, safeWidth);
			if (rendered.length === 0) continue;
			if (lines.length > 0 && seg.kind === "prose") {
				lines.push("");
			}
			lines.push(...rendered);
		}
	}

	if (state.terminal || state.summary.sealed || state.summary.sealFailed) {
		lines.push(...renderSummaryCard(state.summary, safeWidth));
	}

	return lines;
}

export interface WorkerFooterOptions {
	readonly width: number;
	readonly parentTabId: string | null;
	readonly transientNote: string | null;
	readonly scrollIndicator: string | null;
}

/**
 * Single-row read-only footer rail (#56). Never renders a composer or inline steer bar.
 */
export function renderWorkerFooter(options: WorkerFooterOptions): string {
	const theme = pancodeTheme();
	const safeWidth = Math.max(20, options.width);

	if (options.transientNote !== null && options.transientNote.length > 0) {
		return truncateToWidth(theme.fg("warning", sanitizeInline(options.transientNote)), safeWidth, GLYPH.ellipsis, false);
	}

	const sep = ` ${GLYPH.sep} `;
	const candidates =
		options.parentTabId !== null
			? [
					`p return to Panos (stop/steer in Agents board)${sep}↑/↓ scroll${sep}G live${sep}t task${sep}q close`,
					`p return to Panos${sep}↑/↓ scroll${sep}G live${sep}t task${sep}q close`,
					`p Panos${sep}↑/↓${sep}G${sep}t${sep}q`,
				]
			: [`read-only${sep}↑/↓ scroll${sep}G live${sep}t task${sep}q close`, `read-only${sep}↑/↓${sep}G${sep}t${sep}q`];

	const indicator = options.scrollIndicator !== null ? `  ${options.scrollIndicator}` : "";
	const indicatorWidth = visibleWidth(indicator);
	const budget = Math.max(1, safeWidth - indicatorWidth);

	const chosen = candidates.find((text) => visibleWidth(text) <= budget) ?? candidates.at(-1) ?? "q close";
	const left = dimText(truncateToWidth(chosen, budget, GLYPH.ellipsis, false));
	const right = options.scrollIndicator !== null ? theme.fg("accent", indicator) : "";
	return truncateToWidth(`${left}${right}`, safeWidth, GLYPH.ellipsis, false);
}

/**
 * Clean fallback screen when a run is not found or outside the visibility scope.
 */
export function renderMissingRunView(
	runId: string,
	reason: string,
	width: number,
	rows: number,
	parentTabId: string | null,
): string[] {
	const theme = pancodeTheme();
	const safeWidth = Math.max(20, width);
	const safeRows = Math.max(4, rows);
	const header = [
		truncateToWidth(
			`${theme.fg("error", GLYPH.error)} ${assistantAccentText("Worker view", true)} ${dimText(GLYPH.sep)} ${dimText(sanitizeInline(runId))}`,
			safeWidth,
			GLYPH.ellipsis,
			false,
		),
		rule(theme, safeWidth),
	];
	const body = renderNoticeRow(sanitizeInline(reason), "warning", safeWidth);
	const footer = renderWorkerFooter({
		width: safeWidth,
		parentTabId,
		transientNote: null,
		scrollIndicator: null,
	});
	const bodyBudget = Math.max(1, safeRows - header.length - 1);
	const paddedBody = body.slice(0, bodyBudget);
	while (paddedBody.length < bodyBudget) paddedBody.push("");
	return [...header, ...paddedBody, footer];
}
