// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The diff surface. Every decision lives in `diff-model.ts`; this file is the grid
 * and the disclosure.
 *
 * Two properties are load-bearing:
 *
 * 1. The block is a grid, not a table, and the marker glyph is a `::before`
 *    that is `user-select: none`, so selecting the block and copying yields the
 *    code and not the gutters.
 * 2. Truncation is stated, never implied. When a producer cut the payload the
 *    header says which one did and the block ends in an explicit row, because a
 *    diff that merely stops looks complete.
 */

import { memo, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import {
	type DiffCodeRow,
	type DiffDocument,
	type DiffTableRow,
	type DiffViewModel,
	type DiffViewRow,
	decodeInlineSpans,
	fromPlainTextDiff,
	type InlineSpan,
	type InlineSpanKind,
} from "../../../../src/core/views/diff-model.js";
import { projectDiff } from "../../../../src/core/views/diff-presentation.js";
import { StatusMark } from "../design/status.js";
import type { HighlightToken } from "../render/highlight.js";
import { CopyButton } from "../render/Markdown.js";
import { type DiffPanel, type DiffRow, diffCounts, type ParsedDiff } from "./diff-model.js";
import type { OutputDetail } from "./output-detail-model.js";

const DIFF_HIGHLIGHT_MAX_CHARS = 64_000;
/** Above this many rows the view opens collapsed around the first change. */
const COLLAPSE_THRESHOLD_ROWS = 40;
/** Context rows kept either side of the first change when collapsed. */
const COLLAPSE_CONTEXT_ROWS = 3;
/** Past this many lines a run is a rewrite, and pairing its lines by position would be a guess. */
const PAIRED_RUN_MAX = 40;

interface CollapsePlan {
	/** Inclusive row index range to render when collapsed. */
	readonly start: number;
	readonly end: number;
	readonly collapsed: boolean;
	readonly hiddenRows: number;
}

/**
 * A diff of more than COLLAPSE_THRESHOLD_ROWS rows opens around the first
 * change; anything shorter opens whole. Returned as indices so the component
 * slices without re-deriving the policy.
 */
function collapsePlan(diff: ParsedDiff, firstChangedLine: number | null): CollapsePlan {
	const total = diff.rows.length;
	if (total <= COLLAPSE_THRESHOLD_ROWS)
		return { start: 0, end: Math.max(0, total - 1), collapsed: false, hiddenRows: 0 };
	let anchor = diff.rows.findIndex((entry) => entry.kind === "add" || entry.kind === "del");
	if (firstChangedLine !== null) {
		const exact = diff.rows.findIndex((entry) => entry.newLine === firstChangedLine);
		if (exact >= 0) anchor = exact;
	}
	if (anchor < 0) anchor = 0;
	const half = Math.floor(COLLAPSE_THRESHOLD_ROWS / 2);
	let start = Math.max(0, anchor - COLLAPSE_CONTEXT_ROWS);
	let end = Math.min(total - 1, start + COLLAPSE_THRESHOLD_ROWS - 1);
	if (end - start + 1 < COLLAPSE_THRESHOLD_ROWS) start = Math.max(0, end - COLLAPSE_THRESHOLD_ROWS + 1);
	if (anchor > end) {
		start = Math.max(0, anchor - half);
		end = Math.min(total - 1, start + COLLAPSE_THRESHOLD_ROWS - 1);
	}
	return { start, end, collapsed: true, hiddenRows: total - (end - start + 1) };
}

/** The part of one changed line that differs from the line it replaced, or that replaced it. */
interface ChangeSpan {
	readonly start: number;
	readonly end: number;
}

/**
 * Where a rewritten line actually changed. A run of removed lines followed by as many added lines is
 * read as line-for-line edits: each pair keeps its common start and end, and the middle is the change.
 * A pair that shares less than a third of its shorter line is two different lines, not an edit, and
 * gets no span, so the emphasis never claims a relation the text does not show.
 */
function changeSpans(rows: readonly DiffRow[]): ReadonlyMap<string, ChangeSpan> {
	const spans = new Map<string, ChangeSpan>();
	let index = 0;
	while (index < rows.length) {
		if (rows[index]?.kind !== "del") {
			index += 1;
			continue;
		}
		let adds = index;
		while (rows[adds]?.kind === "del") adds += 1;
		let end = adds;
		while (rows[end]?.kind === "add") end += 1;
		const count = adds - index;
		if (count === end - adds && count <= PAIRED_RUN_MAX)
			for (let offset = 0; offset < count; offset += 1) {
				const before = rows[index + offset];
				const after = rows[adds + offset];
				if (before === undefined || after === undefined || before.lineCapped || after.lineCapped) continue;
				const shorter = Math.min(before.text.length, after.text.length);
				let prefix = 0;
				while (prefix < shorter && before.text[prefix] === after.text[prefix]) prefix += 1;
				let suffix = 0;
				while (
					suffix < shorter - prefix &&
					before.text[before.text.length - 1 - suffix] === after.text[after.text.length - 1 - suffix]
				)
					suffix += 1;
				if (before.text.trim() === "" || after.text.trim() === "") continue;
				const shared =
					before.text.slice(0, prefix).trim().length + before.text.slice(before.text.length - suffix).trim().length;
				if (shared * 3 < Math.min(before.text.trim().length, after.text.trim().length)) continue;
				if (before.text.length - suffix > prefix) spans.set(before.id, { start: prefix, end: before.text.length - suffix });
				if (after.text.length - suffix > prefix) spans.set(after.id, { start: prefix, end: after.text.length - suffix });
			}
		index = Math.max(end, index + 1);
	}
	return spans;
}

/** The text an operator copies: code only, no markers, no line numbers. */
function diffCopyText(diff: ParsedDiff): string {
	return diff.rows
		.filter((entry) => entry.kind !== "elision" && entry.kind !== "hunk")
		.map((entry) => `${entry.kind === "add" ? "+" : entry.kind === "del" ? "-" : " "}${entry.text}`)
		.join("\n");
}

function flattenTokens(
	tokens: readonly HighlightToken[],
	inheritedType: string | null,
	out: Array<{ type: string | null; text: string }>,
): void {
	for (const token of tokens) {
		const effectiveType = token.type ?? inheritedType;
		if (typeof token.content === "string") {
			if (token.content.length > 0) out.push({ type: effectiveType, text: token.content });
		} else {
			flattenTokens(token.content, effectiveType, out);
		}
	}
}

function splitHighlightTokensByLine(tokens: readonly HighlightToken[]): HighlightToken[][] {
	const flat: Array<{ type: string | null; text: string }> = [];
	flattenTokens(tokens, null, flat);
	const linesOut: HighlightToken[][] = [[]];
	let current = linesOut[0] as HighlightToken[];
	for (const leaf of flat) {
		const parts = leaf.text.split("\n");
		for (let i = 0; i < parts.length; i += 1) {
			if (i > 0) {
				current = [];
				linesOut.push(current);
			}
			const part = parts[i] ?? "";
			if (part.length > 0) current.push({ type: leaf.type, content: part });
		}
	}
	return linesOut;
}

function projectDiffPanel(panel: DiffPanel, detail: OutputDetail): DiffViewModel | null {
	if (panel.doc !== undefined && panel.doc !== null) {
		return projectDiff(panel.doc, detail);
	}
	if (panel.diff !== null) {
		const fallbackDoc = fromPlainTextDiff(diffCopyText(panel.diff), panel.path ?? undefined);
		return projectDiff(fallbackDoc, detail);
	}
	return null;
}

function codeRowsCopyLines(rows: readonly DiffCodeRow[]): string[] {
	const out: string[] = [];
	for (const entry of rows) {
		if (entry.kind === "elision") continue;
		const prefix =
			entry.kind === "add" || entry.kind === "moved-in"
				? "+"
				: entry.kind === "del" || entry.kind === "moved-out"
					? "-"
					: " ";
		out.push(`${prefix}${entry.text}`);
	}
	return out;
}

function tableRowsCopyLines(headers: readonly string[], rows: readonly DiffTableRow[]): string[] {
	const out: string[] = [];
	if (headers.length > 0) out.push(headers.join(" | "));
	for (const entry of rows) {
		if (entry.kind === "elision") continue;
		if (entry.kind === "add") out.push(`+${(entry.cells ?? []).join(" | ")}`);
		else if (entry.kind === "del") out.push(`-${(entry.cells ?? []).join(" | ")}`);
		else if (entry.kind === "context") out.push(` ${(entry.cells ?? []).join(" | ")}`);
		else if (entry.kind === "change") {
			for (const change of entry.changes ?? []) {
				const col = change.header ?? `col ${change.col + 1}`;
				out.push(`~${col}: ${change.before} -> ${change.after}`);
			}
		}
	}
	return out;
}

function diffDocCopyText(doc: DiffDocument): string {
	switch (doc.body.kind) {
		case "code":
			return codeRowsCopyLines(doc.body.rows).join("\n");
		case "fallback":
			if (doc.body.rows !== undefined && doc.body.rows.length > 0) {
				return codeRowsCopyLines(doc.body.rows).join("\n");
			}
			return doc.body.message ?? "";
		case "structured": {
			const linesOut: string[] = [];
			for (const entry of doc.body.entries) {
				if (entry.kind === "add") linesOut.push(`+${entry.path}: ${entry.after ?? ""}`);
				else if (entry.kind === "del") linesOut.push(`-${entry.path}: ${entry.before ?? ""}`);
				else if (entry.kind === "move") linesOut.push(`~${entry.fromPath ?? ""} -> ${entry.path}`);
				else {
					linesOut.push(`-${entry.path}: ${entry.before ?? ""}`);
					linesOut.push(`+${entry.path}: ${entry.after ?? ""}`);
				}
			}
			return linesOut.join("\n");
		}
		case "table":
			return tableRowsCopyLines(doc.body.headers, doc.body.rows).join("\n");
		case "prose": {
			const linesOut: string[] = [];
			for (const block of doc.body.blocks) {
				if (block.kind === "elision") continue;
				if (block.kind === "code-fence" && block.codeRows !== undefined) {
					linesOut.push(`\`\`\`${block.language ?? ""}`);
					linesOut.push(...codeRowsCopyLines(block.codeRows));
					linesOut.push("```");
				} else if (block.kind === "table" && block.tableRows !== undefined) {
					linesOut.push(...tableRowsCopyLines(block.tableHeaders ?? [], block.tableRows));
				} else if (block.change === "add") {
					linesOut.push(`+${block.after ?? block.text ?? ""}`);
				} else if (block.change === "del") {
					linesOut.push(`-${block.before ?? block.text ?? ""}`);
				} else if (block.change === "change") {
					linesOut.push(`-${block.before ?? ""}`);
					linesOut.push(`+${block.after ?? ""}`);
				} else if (block.text !== undefined) {
					linesOut.push(` ${block.text}`);
				}
			}
			return linesOut.join("\n");
		}
	}
}

interface HighlightedSegment {
	readonly text: string;
	readonly tokenType: string | null;
	readonly spanKind: InlineSpanKind | null;
}

function intersectTokensAndSpans(
	lineText: string,
	tokens: readonly HighlightToken[] | null,
	rawSpans: readonly InlineSpan[] | readonly number[] | undefined,
): HighlightedSegment[] {
	if (lineText.length === 0) return [];
	const spans: readonly InlineSpan[] =
		rawSpans === undefined || rawSpans.length === 0
			? []
			: typeof rawSpans[0] === "number"
				? decodeInlineSpans(rawSpans)
				: (rawSpans as readonly InlineSpan[]);

	const tokenSlices: Array<{ start: number; end: number; type: string | null }> = [];
	if (tokens !== null && tokens.length > 0) {
		const flat: Array<{ type: string | null; text: string }> = [];
		flattenTokens(tokens, null, flat);
		let cursor = 0;
		for (const leaf of flat) {
			const end = Math.min(lineText.length, cursor + leaf.text.length);
			if (end > cursor) {
				tokenSlices.push({ start: cursor, end, type: leaf.type });
			}
			cursor = end;
			if (cursor >= lineText.length) break;
		}
		if (cursor < lineText.length) {
			tokenSlices.push({ start: cursor, end: lineText.length, type: null });
		}
	} else {
		tokenSlices.push({ start: 0, end: lineText.length, type: null });
	}

	const validSpans: InlineSpan[] = [];
	for (const span of spans) {
		const start = Math.max(0, Math.min(lineText.length, Math.trunc(span.start)));
		const end = Math.max(0, Math.min(lineText.length, Math.trunc(span.end)));
		if (end > start) validSpans.push({ start, end, kind: span.kind });
	}

	if (validSpans.length === 0) {
		return tokenSlices.map((slice) => ({
			text: lineText.slice(slice.start, slice.end),
			tokenType: slice.type,
			spanKind: null,
		}));
	}

	const boundarySet = new Set<number>([0, lineText.length]);
	for (const slice of tokenSlices) {
		boundarySet.add(slice.start);
		boundarySet.add(slice.end);
	}
	for (const span of validSpans) {
		boundarySet.add(span.start);
		boundarySet.add(span.end);
	}
	const boundaries = [...boundarySet].sort((a, b) => a - b);

	const segments: HighlightedSegment[] = [];
	let tokenIdx = 0;
	for (let i = 0; i + 1 < boundaries.length; i += 1) {
		const start = boundaries[i] as number;
		const end = boundaries[i + 1] as number;
		if (end <= start) continue;
		while (tokenIdx < tokenSlices.length && (tokenSlices[tokenIdx] as { end: number }).end <= start) {
			tokenIdx += 1;
		}
		const tok = tokenSlices[tokenIdx];
		const tokenType = tok !== undefined && tok.start <= start && tok.end >= end ? tok.type : null;
		let spanKind: InlineSpanKind | null = null;
		for (const span of validSpans) {
			if (span.start <= start && span.end >= end) {
				spanKind = span.kind;
				break;
			}
		}
		const piece = lineText.slice(start, end);
		const prev = segments[segments.length - 1];
		if (prev !== undefined && prev.tokenType === tokenType && prev.spanKind === spanKind) {
			segments[segments.length - 1] = { text: prev.text + piece, tokenType, spanKind };
		} else {
			segments.push({ text: piece, tokenType, spanKind });
		}
	}
	return segments;
}

/** Render one line of text combining optional Prism tokens and inline change spans (`<mark>`). */
function renderSegmentedText(
	text: string,
	tokens: readonly HighlightToken[] | null,
	spans: readonly InlineSpan[] | undefined,
): ReactNode {
	const hasTokens = tokens !== null && tokens.length > 0;
	const hasSpans = spans !== undefined && spans.length > 0;
	if (!hasTokens && !hasSpans) return text;
	const segments = intersectTokensAndSpans(text, tokens, spans);
	return segments.map((seg, index) => {
		if (seg.spanKind !== null) {
			return (
				// biome-ignore lint/suspicious/noArrayIndexKey: segments partition a single line deterministically.
				<mark key={index} className={`diff__change is-span-${seg.spanKind}`}>
					{seg.tokenType !== null ? <span className={`token ${seg.tokenType}`}>{seg.text}</span> : seg.text}
				</mark>
			);
		}
		if (seg.tokenType !== null) {
			return (
				// biome-ignore lint/suspicious/noArrayIndexKey: segments partition a single line deterministically.
				<span key={index} className={`token ${seg.tokenType}`}>
					{seg.text}
				</span>
			);
		}
		return seg.text;
	});
}

function isOldSideRow(kind: DiffViewRow["kind"]): boolean {
	return kind === "context" || kind === "del" || kind === "moved-out";
}

function isNewSideRow(kind: DiffViewRow["kind"]): boolean {
	return kind === "context" || kind === "add" || kind === "moved-in";
}

function isRunBreakRow(kind: DiffViewRow["kind"]): boolean {
	return kind === "elision" || kind === "header" || kind === "notice";
}

/**
 * Lazy Prism highlighting for visible code/fallback diff rows: tokenizes old-side
 * (context + del + moved-out) and new-side (context + add + moved-in) independently
 * and splits across elision/header/notice boundaries so syntax state never bleeds
 * across removed/added lines or skipped hunks.
 */
function useDiffCodeHighlight(
	rows: readonly DiffViewRow[],
	path: string | null,
	languageHint: string | null | undefined,
): ReadonlyMap<number, readonly HighlightToken[]> | null {
	const [result, setResult] = useState<{
		rows: readonly DiffViewRow[];
		path: string | null;
		languageHint: string | null | undefined;
		byIndex: ReadonlyMap<number, readonly HighlightToken[]>;
	} | null>(null);

	useEffect(() => {
		if (rows.length === 0 || (path === null && (languageHint === null || languageHint === undefined))) return;
		let totalChars = 0;
		for (const row of rows) totalChars += row.text.length;
		if (totalChars > DIFF_HIGHLIGHT_MAX_CHARS) return;

		let cancelled = false;

		void (async () => {
			let highlighter: typeof import("../render/highlight.js");
			try {
				highlighter = await import("../render/highlight.js");
			} catch {
				return;
			}
			if (cancelled) return;
			const grammar = highlighter.languageForPath(path, languageHint);
			if (grammar === null || grammar === "diff") return;

			const runs: Array<{ oldIdx: number[]; newIdx: number[] }> = [];
			let current: { oldIdx: number[]; newIdx: number[] } | null = null;
			for (let i = 0; i < rows.length; i += 1) {
				const row = rows[i];
				if (row === undefined || isRunBreakRow(row.kind)) {
					current = null;
					continue;
				}
				if (current === null) {
					current = { oldIdx: [], newIdx: [] };
					runs.push(current);
				}
				if (isOldSideRow(row.kind)) current.oldIdx.push(i);
				if (isNewSideRow(row.kind)) current.newIdx.push(i);
			}

			const byIndex = new Map<number, readonly HighlightToken[]>();
			for (const run of runs) {
				if (cancelled) return;
				if (run.oldIdx.length > 0) {
					const oldCode = run.oldIdx.map((idx) => rows[idx]?.text ?? "").join("\n");
					const oldTokens = await highlighter.highlightCode(oldCode, grammar);
					if (cancelled) return;
					if (oldTokens !== null) {
						const lines = splitHighlightTokensByLine(oldTokens);
						for (let k = 0; k < run.oldIdx.length; k += 1) {
							const idx = run.oldIdx[k];
							const lineToks = lines[k];
							if (idx !== undefined && lineToks !== undefined) byIndex.set(idx, lineToks);
						}
					}
				}
				if (run.newIdx.length > 0) {
					const newCode = run.newIdx.map((idx) => rows[idx]?.text ?? "").join("\n");
					const newTokens = await highlighter.highlightCode(newCode, grammar);
					if (cancelled) return;
					if (newTokens !== null) {
						const lines = splitHighlightTokensByLine(newTokens);
						for (let k = 0; k < run.newIdx.length; k += 1) {
							const idx = run.newIdx[k];
							const lineToks = lines[k];
							if (idx !== undefined && lineToks !== undefined) byIndex.set(idx, lineToks);
						}
					}
				}
			}
			if (!cancelled) setResult({ rows, path, languageHint, byIndex });
		})();

		return () => {
			cancelled = true;
		};
	}, [rows, path, languageHint]);

	if (result !== null && result.rows === rows && result.path === path && result.languageHint === languageHint) {
		return result.byIndex;
	}
	return null;
}

const DiffDocCopy = memo(function DiffDocCopy({ doc }: { doc: DiffDocument }) {
	const text = useMemo(() => diffDocCopyText(doc), [doc]);
	return <CopyButton text={text} label="Copy diff" />;
});

const ParsedDiffCopy = memo(function ParsedDiffCopy({ diff }: { diff: ParsedDiff }) {
	const text = useMemo(() => diffCopyText(diff), [diff]);
	return <CopyButton text={text} label="Copy diff" />;
});

function DiffCodeRows({
	rows,
	path,
	languageHint,
	ariaLabel,
}: {
	rows: readonly DiffViewRow[];
	path: string | null;
	languageHint: string | null | undefined;
	ariaLabel: string;
}) {
	const highlighted = useDiffCodeHighlight(rows, path, languageHint);
	return (
		// biome-ignore lint/a11y/noNoninteractiveTabindex: Scrollable diff grid accepts keyboard focus for two-axis scrolling.
		<section className="diff__grid diff__grid--code" tabIndex={0} aria-label={ariaLabel}>
			{rows.map((row, index) => {
				const lineTokens = highlighted?.get(index) ?? null;
				return (
					// biome-ignore lint/suspicious/noArrayIndexKey: projected view rows are positional and rebuilt whole.
					<div key={index} className={`diff__row diff__row--doc is-${row.kind}`}>
						<span className="diff__gutter" aria-hidden="true">
							{row.gutter ?? ""}
						</span>
						<code className="diff__text">
							{renderSegmentedText(row.text, lineTokens, row.spans)}
							{row.note !== undefined ? <span className="diff__row-note">{row.note}</span> : null}
						</code>
					</div>
				);
			})}
		</section>
	);
}

function DiffPairedOrSingleRows({
	rows,
	variant,
	ariaLabel,
}: {
	rows: readonly DiffViewRow[];
	variant: "prose" | "structured" | "table";
	ariaLabel: string;
}) {
	return (
		// biome-ignore lint/a11y/noNoninteractiveTabindex: Scrollable diff grid accepts keyboard focus for two-axis scrolling.
		<section className={`diff__grid diff__grid--${variant}`} tabIndex={0} aria-label={ariaLabel}>
			{rows.map((row, index) => {
				if (row.kind === "change" && row.secondaryText !== undefined) {
					return (
						// biome-ignore lint/suspicious/noArrayIndexKey: projected view rows are positional and rebuilt whole.
						<div key={index} className="diff__pair">
							{row.keyPath !== undefined ? <div className="diff__keypath">{row.keyPath}</div> : null}
							<div className="diff__row diff__row--doc is-del">
								<span className="diff__gutter" aria-hidden="true">
									{row.gutter ?? "−"}
								</span>
								<code className="diff__text">{renderSegmentedText(row.text, null, row.spans)}</code>
							</div>
							<div className="diff__row diff__row--doc is-add">
								<span className="diff__gutter" aria-hidden="true">
									+
								</span>
								<code className="diff__text">{renderSegmentedText(row.secondaryText, null, row.secondarySpans)}</code>
							</div>
							{row.note !== undefined ? <div className="diff__row-note">{row.note}</div> : null}
						</div>
					);
				}
				return (
					// biome-ignore lint/suspicious/noArrayIndexKey: projected view rows are positional and rebuilt whole.
					<div key={index} className={`diff__row diff__row--doc is-${row.kind}`}>
						<span className="diff__gutter" aria-hidden="true">
							{row.gutter ?? ""}
						</span>
						<code className="diff__text">
							{renderSegmentedText(row.text, null, row.spans)}
							{row.secondaryText !== undefined ? <span className="diff__secondary"> {row.secondaryText}</span> : null}
							{row.note !== undefined ? <span className="diff__row-note">{row.note}</span> : null}
						</code>
					</div>
				);
			})}
		</section>
	);
}

function DiffDocumentView({ panel, doc, detail }: { panel: DiffPanel; doc: DiffDocument; detail: OutputDetail }) {
	const view = useMemo(() => projectDiffPanel(panel, detail), [panel, detail]);
	const tone = panel.provenance === "applied" ? "success" : panel.provenance === "rejected" ? "fail" : "warn";
	const pathDetail = panel.path ?? doc.filePath ?? null;
	const languageHint = doc.language ?? (doc.body.kind === "code" ? doc.body.language : undefined);

	if (view === null) return null;

	if (detail === "compact") {
		return (
			<div className={`diff is-${panel.provenance} is-compact`}>
				<div className="diff__head">
					{pathDetail === null ? (
						<StatusMark tone={tone} label={panel.label} />
					) : (
						<StatusMark tone={tone} label={panel.label} detail={pathDetail} title={pathDetail} />
					)}
					<span className="diff__counts" title={view.headline}>
						{view.headline}
					</span>
				</div>
				{view.subline !== undefined ? (
					<p className="diff__subline" title={view.subline}>
						{view.subline}
					</p>
				) : null}
			</div>
		);
	}

	const isCodeLike = doc.body.kind === "code" || doc.body.kind === "fallback";
	const variant = doc.body.kind === "prose" ? "prose" : doc.body.kind === "structured" ? "structured" : "table";
	const gridLabel = pathDetail ? `Diff for ${pathDetail}` : "Diff";

	return (
		<div className={`diff is-${panel.provenance} is-kind-${doc.kind}`}>
			<div className="diff__head">
				{pathDetail === null ? (
					<StatusMark tone={tone} label={panel.label} />
				) : (
					<StatusMark tone={tone} label={panel.label} detail={pathDetail} />
				)}
				<span className="diff__counts">{view.headline}</span>
				<DiffDocCopy doc={doc} />
			</div>
			{panel.note === null ? null : <p className="diff__note">{panel.note}</p>}
			{view.rows.length > 0 ? (
				isCodeLike ? (
					<DiffCodeRows rows={view.rows} path={pathDetail} languageHint={languageHint} ariaLabel={gridLabel} />
				) : (
					<DiffPairedOrSingleRows rows={view.rows} variant={variant} ariaLabel={gridLabel} />
				)
			) : null}
			{view.truncated ? (
				<p className="diff__truncation">{view.truncationNote ?? "This diff was cut short by a cap."}</p>
			) : null}
		</div>
	);
}

/** One rewritten line with the part that changed marked, so a one-word edit does not read as a new line. */
function ChangedText({ text, span }: { text: string; span: ChangeSpan | undefined }) {
	if (span === undefined) return text;
	return (
		<>
			{text.slice(0, span.start)}
			<span className="diff__change">{text.slice(span.start, span.end)}</span>
			{text.slice(span.end)}
		</>
	);
}

function DiffRows({ diff, plan, ariaLabel }: { diff: ParsedDiff; plan: CollapsePlan; ariaLabel: string }) {
	const rows = diff.rows.slice(plan.start, plan.end + 1);
	// Over the whole diff, so a pair split by the collapsed window keeps its emphasis.
	const spans = useMemo(() => changeSpans(diff.rows), [diff.rows]);
	return (
		// biome-ignore lint/a11y/noNoninteractiveTabindex: Scrollable diff grid accepts keyboard focus for two-axis scrolling.
		<section className="diff__grid" tabIndex={0} aria-label={ariaLabel}>
			{rows.map((row) => (
				// `row.id` is assigned by the parser, which is where the identity
				// decision belongs. See DiffRow in diff-model.ts.
				<div key={row.id} className={`diff__row is-${row.kind}`}>
					<span className="diff__num" aria-hidden="true">
						{row.oldLine ?? ""}
					</span>
					<span className="diff__num" aria-hidden="true">
						{row.newLine ?? ""}
					</span>
					<code className="diff__text">
						{spans.has(row.id) ? <ChangedText text={row.text} span={spans.get(row.id)} /> : row.text}
					</code>
				</div>
			))}
		</section>
	);
}

export const DiffView = memo(function DiffView({
	panel,
	detail = "standard",
}: {
	panel: DiffPanel;
	detail?: OutputDetail;
}) {
	const [expanded, setExpanded] = useState(false);
	const toggleRef = useRef<HTMLButtonElement>(null);
	if (panel.doc !== undefined && panel.doc !== null) {
		return <DiffDocumentView panel={panel} doc={panel.doc} detail={detail} />;
	}
	const diff = panel.diff;
	if (diff === null)
		return (
			<div className="diff is-empty">
				<StatusMark tone="warn" label={panel.label} />
				{panel.note === null ? null : <p className="diff__note">{panel.note}</p>}
			</div>
		);

	const counts = diffCounts(diff);
	if (detail === "compact") {
		return (
			<div className={`diff is-${panel.provenance} is-compact`}>
				<div className="diff__head">
					{panel.path === null ? (
						<StatusMark
							tone={panel.provenance === "applied" ? "success" : panel.provenance === "rejected" ? "fail" : "warn"}
							label={panel.label}
						/>
					) : (
						<StatusMark
							tone={panel.provenance === "applied" ? "success" : panel.provenance === "rejected" ? "fail" : "warn"}
							label={panel.label}
							detail={panel.path}
							title={panel.path}
						/>
					)}
					{counts === null ? null : (
						<span className="diff__counts" title={counts}>
							{counts}
						</span>
					)}
				</div>
				{panel.note === null ? null : (
					<p className="diff__subline" title={panel.note}>
						{panel.note}
					</p>
				)}
			</div>
		);
	}

	const plan = collapsePlan(diff, panel.firstChangedLine);
	const showAll = expanded || !plan.collapsed;
	const rendered: CollapsePlan = showAll
		? { start: 0, end: Math.max(0, diff.rows.length - 1), collapsed: false, hiddenRows: 0 }
		: plan;

	return (
		<div className={`diff is-${panel.provenance}`}>
			<div className="diff__head">
				{panel.path === null ? (
					<StatusMark
						tone={panel.provenance === "applied" ? "success" : panel.provenance === "rejected" ? "fail" : "warn"}
						label={panel.label}
					/>
				) : (
					<StatusMark
						tone={panel.provenance === "applied" ? "success" : panel.provenance === "rejected" ? "fail" : "warn"}
						label={panel.label}
						detail={panel.path}
					/>
				)}
				{counts === null ? null : <span className="diff__counts">{counts}</span>}
				<ParsedDiffCopy diff={diff} />
			</div>
			{panel.note === null ? null : <p className="diff__note">{panel.note}</p>}
			{diff.format === "unparsed" ? (
				<p className="diff__note">
					This payload is not a diff this view can read. It is shown verbatim, and the raw bytes are in the disclosure below.
				</p>
			) : null}
			{diff.noNewlineAtEof ? <p className="diff__note">The file does not end with a newline.</p> : null}
			<DiffRows diff={diff} plan={rendered} ariaLabel={panel.path ? `Diff for ${panel.path}` : "Diff"} />
			{plan.collapsed ? (
				<button
					ref={toggleRef}
					type="button"
					className="diff__more"
					aria-expanded={expanded}
					onClick={() => {
						const collapsing = expanded;
						setExpanded(!collapsing);
						requestAnimationFrame(() => {
							if (collapsing) toggleRef.current?.scrollIntoView({ block: "nearest" });
							if (document.activeElement === document.body || document.activeElement === toggleRef.current) {
								toggleRef.current?.focus();
							}
						});
					}}
				>
					{expanded ? "Show fewer lines" : `Show all ${diff.rows.length} lines`}
				</button>
			) : null}
			{diff.truncated ? (
				<p className="diff__truncation">{panel.diff?.truncationNote ?? "This diff was cut short by a cap."}</p>
			) : null}
			{diff.rowsDropped > 0 ? (
				<p className="diff__truncation">
					{diff.rowsDropped} further rows are not drawn. This view stops before the browser does.
				</p>
			) : null}
		</div>
	);
});
