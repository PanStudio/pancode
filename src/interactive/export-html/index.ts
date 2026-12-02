// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { clockLocal } from "../format-time.js";
import { escapeHtml } from "./ansi-to-html.js";
import { htmlTemplate } from "./template.js";
import { renderTranscriptHtml, transcriptHtmlBlocks } from "./tool-renderer.js";

const MAX_HTML_EXPORT_BYTES = 2 * 1024 * 1024;
const TEMPLATE_RESERVE_BYTES = 8 * 1024;
/** Lines or blocks converted between two hand-backs of the event loop in {@link renderSessionHtmlAsync}. */
const EXPORT_CHUNK = 256;

export interface HtmlSessionExportTurn {
	lines: ReadonlyArray<string>;
	at?: string;
}

export interface HtmlSessionExportInput {
	sessionId: string;
	exportedAt: string;
	ansiLines: ReadonlyArray<string>;
	maxBytes?: number;
	/** Turn slices (first user prompt + subsequent turns) used to keep head + newest turns when size-capped. */
	turns?: ReadonlyArray<HtmlSessionExportTurn>;
}

export interface HtmlSessionExportResult {
	html: string;
	truncated: boolean;
	keptTurns?: number;
	totalTurns?: number;
	omittedNotice?: string;
}

/**
 * Build the bounded, self-contained HTML document used by `/export`.
 * Whole rendered rows are admitted until the byte budget is full, so the
 * result never cuts an ANSI sequence, Unicode scalar, span, or tool section.
 */
export function renderSessionHtml(input: HtmlSessionExportInput): string {
	const steps = sessionHtmlSteps(input);
	for (;;) {
		const step = steps.next();
		if (step.done) return step.value.html;
	}
}

/**
 * {@link renderSessionHtml}, handing the event loop back every {@link EXPORT_CHUNK} lines or blocks, so `/export` of a
 * long session does not hold the prompt for the whole conversion (TUI-10). The document is byte-for-byte the same.
 */
export async function renderSessionHtmlAsync(input: HtmlSessionExportInput): Promise<string> {
	return (await renderSessionHtmlWithStatsAsync(input)).html;
}

/** Like {@link renderSessionHtmlAsync}, also reporting truncation and turn counts for the `/export` confirmation. */
export async function renderSessionHtmlWithStatsAsync(input: HtmlSessionExportInput): Promise<HtmlSessionExportResult> {
	const steps = sessionHtmlSteps(input);
	for (;;) {
		const step = steps.next();
		if (step.done) return step.value;
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
}

function elisionClock(at: string | undefined): string | null {
	if (!at) return null;
	const ms = Date.parse(at);
	return Number.isNaN(ms) ? null : clockLocal(ms);
}

function formatElisionNotice(omitted: number, firstAt: string | undefined, lastAt: string | undefined): string {
	const from = elisionClock(firstAt);
	const to = elisionClock(lastAt);
	const span = from !== null && to !== null ? ` from ${from} to ${to}` : "";
	return `${omitted.toLocaleString("en-US")} ${omitted === 1 ? "turn" : "turns"}${span} omitted`;
}

/** The conversion, pausing (a `yield`) after each chunk; whoever drives it decides whether a pause yields the loop. */
function* sessionHtmlSteps(input: HtmlSessionExportInput): Generator<void, HtmlSessionExportResult, undefined> {
	const maxBytes = input.maxBytes ?? MAX_HTML_EXPORT_BYTES;
	if (!Number.isSafeInteger(maxBytes) || maxBytes < TEMPLATE_RESERVE_BYTES * 2) {
		throw new Error(`HTML export size limit must be at least ${TEMPLATE_RESERVE_BYTES * 2} bytes`);
	}
	const lineBudget = maxBytes - TEMPLATE_RESERVE_BYTES;
	if (input.turns !== undefined && input.turns.length > 0) {
		const turns = input.turns;
		const turnHtml = (lines: ReadonlyArray<string>): { blocks: string[]; bytes: number } => {
			const blocks = [...transcriptHtmlBlocks(lines)];
			const joined = blocks.join("\n");
			return { blocks, bytes: Buffer.byteLength(joined, "utf8") + 1 };
		};
		const headBudget = Math.floor(lineBudget / 4);
		const firstLines: string[] = [];
		let headBytes = 0;
		for (const line of turns[0]?.lines ?? []) {
			const bytes = Buffer.byteLength(renderTranscriptHtml([line]), "utf8") + 1;
			if (headBytes + bytes > headBudget) break;
			firstLines.push(line);
			headBytes += bytes;
		}
		const head = turnHtml(firstLines);
		const markerReserve = 256;
		const tailBudget = Math.max(0, lineBudget - head.bytes - markerReserve);
		const keptTail: Array<{ index: number; blocks: string[] }> = [];
		let tailBytes = 0;
		for (let i = turns.length - 1; i >= 1; i -= 1) {
			const rendered = turnHtml(turns[i]?.lines ?? []);
			if (tailBytes + rendered.bytes > tailBudget) break;
			keptTail.push({ index: i, blocks: rendered.blocks });
			tailBytes += rendered.bytes;
			if (keptTail.length % 16 === 0) yield;
		}
		keptTail.reverse();
		const keptTurns = (firstLines.length > 0 ? 1 : 0) + keptTail.length;
		const omitted = Math.max(0, turns.length - keptTurns);
		const firstOmittedAt = turns[1]?.at;
		const lastOmittedIdx = keptTail[0] !== undefined ? keptTail[0].index - 1 : turns.length - 1;
		const lastOmittedAt = turns[lastOmittedIdx]?.at;
		const omittedNotice = omitted > 0 ? formatElisionNotice(omitted, firstOmittedAt, lastOmittedAt) : undefined;
		const blocks = [
			...head.blocks,
			...(omittedNotice !== undefined ? [`<p class="truncated">${escapeHtml(omittedNotice)}</p>`] : []),
			...keptTail.flatMap((entry) => entry.blocks),
		];
		const html = htmlTemplate({
			sessionId: input.sessionId,
			exportedAt: input.exportedAt,
			transcriptHtml: blocks.join("\n"),
			truncated: false,
		});
		if (Buffer.byteLength(html, "utf8") > maxBytes) {
			throw new Error(`HTML export exceeded its ${maxBytes}-byte size limit`);
		}
		return {
			html,
			truncated: omitted > 0,
			keptTurns,
			totalTurns: turns.length,
			...(omittedNotice !== undefined ? { omittedNotice } : {}),
		};
	}
	const selected: string[] = [];
	let renderedBytes = 0;
	let truncated = false;
	for (const line of input.ansiLines) {
		const rendered = renderTranscriptHtml([line]);
		const bytes = Buffer.byteLength(rendered, "utf8") + 1;
		if (renderedBytes + bytes > lineBudget) {
			truncated = true;
			break;
		}
		selected.push(line);
		renderedBytes += bytes;
		if (selected.length % EXPORT_CHUNK === 0) yield;
	}
	const blocks: string[] = [];
	for (const block of transcriptHtmlBlocks(selected)) {
		blocks.push(block);
		if (blocks.length % EXPORT_CHUNK === 0) yield;
	}
	const html = htmlTemplate({
		sessionId: input.sessionId,
		exportedAt: input.exportedAt,
		transcriptHtml: blocks.join("\n"),
		truncated,
	});
	if (Buffer.byteLength(html, "utf8") > maxBytes) {
		throw new Error(`HTML export exceeded its ${maxBytes}-byte size limit`);
	}
	return { html, truncated };
}
