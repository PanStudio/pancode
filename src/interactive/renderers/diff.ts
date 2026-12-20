// SPDX-License-Identifier: LicenseRef-PanCode-1.0 AND MIT
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Word-level diff rendering adapted from pi-coding-agent 0.84.0's
 * `dist/modes/interactive/components/diff.js`.
 *
 * PanCode's edit-diff producer already emits compact numbered rows, so this
 * component styles that durable result instead of recomputing a patch from
 * tool arguments. The plain mode is used for replay and export.
 */
import type { DiffViewModel, DiffViewRow, DiffViewRowKind, InlineSpan } from "../../core/views/diff-model.js";
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "../../engine/tui.js";
import { GLYPH, type PancodeTheme, pancodeTheme, type SemanticRole } from "../theme/index.js";
import { type CodeInkCarry, type CodeInkSpan, codeInkLangForPath, codeInkSpans } from "./code-ink.js";

export interface DiffRenderOptions {
	color?: boolean;
	theme?: PancodeTheme;
}

/** Narrower than this, a hanging diff row would leave too little room for its content. */
const MIN_HANGING_CONTENT = 12;
const START_CARRY: CodeInkCarry = { kind: "none" };
const NUMERIC_GUTTER_RE = /^([+\- ~])(\d+)$/u;

function expandTabs(text: string): string {
	return text.replace(/\t/gu, "   ");
}

function semanticSign(kind: DiffViewRowKind): string {
	switch (kind) {
		case "add":
			return "+";
		case "del":
			return "-";
		case "change":
			return "~";
		case "moved-out":
			return "<-";
		case "moved-in":
			return "->";
		case "elision":
			return GLYPH.ellipsis;
		case "context":
			return " ";
		case "header":
		case "notice":
			return "";
	}
}

function gutterRole(kind: DiffViewRowKind): SemanticRole {
	switch (kind) {
		case "add":
			return "success";
		case "del":
			return "error";
		case "change":
		case "moved-out":
		case "moved-in":
		case "notice":
			return "warning";
		case "context":
		case "elision":
		case "header":
			return "toolMetadata";
	}
}

function defaultTextRole(kind: DiffViewRowKind): SemanticRole | undefined {
	switch (kind) {
		case "add":
			return "success";
		case "del":
			return "error";
		case "moved-out":
		case "moved-in":
			return "warning";
		case "context":
		case "elision":
		case "header":
		case "notice":
			return "toolMetadata";
		case "change":
			return undefined;
	}
}

function computeMaxGutterDigits(rows: readonly DiffViewRow[]): number {
	let maxDigits = 0;
	for (const row of rows) {
		if (row.gutter === undefined) continue;
		const match = NUMERIC_GUTTER_RE.exec(row.gutter);
		if (match !== null) {
			const digits = match[2]?.length ?? 0;
			if (digits > maxDigits) maxDigits = digits;
		}
	}
	return maxDigits;
}

function formatGutter(row: DiffViewRow, maxDigits: number): string {
	if (row.kind === "elision" || row.kind === "header") return "";
	if (row.gutter === undefined) {
		if (row.kind === "notice") return "";
		const sign = semanticSign(row.kind);
		return sign.length > 0 ? `${sign} ` : "";
	}
	const sign = semanticSign(row.kind);
	const match = NUMERIC_GUTTER_RE.exec(row.gutter);
	if (match !== null) {
		const digits = (match[2] ?? "").padStart(maxDigits, " ");
		const effectiveSign = sign.length > 0 ? sign : (match[1] ?? " ");
		return `${effectiveSign}${digits} `;
	}
	if (row.kind === "moved-out" || row.kind === "moved-in") {
		return `${sign} `;
	}
	const raw = row.gutter.trimEnd();
	return raw.length > 0 ? `${raw} ` : `${sign} `;
}

function styleGutter(gutter: string, kind: DiffViewRowKind, color: boolean, theme: PancodeTheme): string {
	if (!color || gutter.length === 0) return gutter;
	return theme.fg(gutterRole(kind), gutter);
}

function isOrderedNonOverlapping(spans: readonly { start: number; end: number }[], maxLen: number): boolean {
	let prevEnd = 0;
	for (let i = 0; i < spans.length; i += 1) {
		const span = spans[i];
		if (span === undefined) return false;
		const { start, end } = span;
		if (!Number.isInteger(start) || !Number.isInteger(end) || start < prevEnd || end <= start || end > maxLen) {
			return false;
		}
		prevEnd = end;
	}
	return true;
}

function paintInterval(
	chunk: string,
	syntaxRole: SemanticRole | undefined,
	inlineKind: InlineSpan["kind"] | undefined,
	fallbackRole: SemanticRole | undefined,
	theme: PancodeTheme,
): string {
	const fgRole: SemanticRole | undefined =
		syntaxRole ??
		(inlineKind === "add"
			? "success"
			: inlineKind === "del"
				? "error"
				: inlineKind === "change"
					? (fallbackRole ?? "warning")
					: fallbackRole);
	if (inlineKind !== undefined) {
		return theme.paint(chunk, {
			...(fgRole !== undefined ? { fg: fgRole } : {}),
			bold: true,
			underline: true,
		});
	}
	return fgRole !== undefined ? theme.fg(fgRole, chunk) : chunk;
}

function paintAnnotatedTextFallback(
	text: string,
	syntaxSpans: readonly CodeInkSpan[],
	inlineSpans: readonly InlineSpan[],
	fallbackRole: SemanticRole | undefined,
	theme: PancodeTheme,
): string {
	const pointSet = new Set<number>([0, text.length]);
	for (const span of syntaxSpans) {
		const s = Math.max(0, Math.min(text.length, span.start));
		const e = Math.max(0, Math.min(text.length, span.end));
		if (e > s) {
			pointSet.add(s);
			pointSet.add(e);
		}
	}
	for (const span of inlineSpans) {
		const s = Math.max(0, Math.min(text.length, span.start));
		const e = Math.max(0, Math.min(text.length, span.end));
		if (e > s) {
			pointSet.add(s);
			pointSet.add(e);
		}
	}
	const points = [...pointSet].sort((a, b) => a - b);

	let out = "";
	for (let i = 0; i + 1 < points.length; i += 1) {
		const start = points[i] ?? 0;
		const end = points[i + 1] ?? start;
		if (end <= start) continue;
		const chunk = expandTabs(text.slice(start, end));
		let syntaxRole: SemanticRole | undefined;
		for (const span of syntaxSpans) {
			if (span.start <= start && span.end >= end) {
				syntaxRole = span.role;
				break;
			}
		}
		let inlineKind: InlineSpan["kind"] | undefined;
		for (const span of inlineSpans) {
			if (span.start <= start && span.end >= end) {
				inlineKind = span.kind;
				break;
			}
		}
		out += paintInterval(chunk, syntaxRole, inlineKind, fallbackRole, theme);
	}
	return out;
}

/**
 * Intersect syntax token spans with inline change spans on `text`, painting each
 * atomic interval with `PancodeTheme`. Inline changed spans receive non-color
 * emphasis (`bold: true, underline: true`) so word diffs remain distinct without
 * background fills. Plain mode (`color === false`) emits zero ANSI sequences.
 */
function paintAnnotatedText(
	text: string,
	syntaxSpans: readonly CodeInkSpan[],
	inlineSpans: readonly InlineSpan[],
	rowKind: DiffViewRowKind,
	color: boolean,
	theme: PancodeTheme,
): string {
	if (!color) return expandTabs(text);
	if (text.length === 0) return "";
	const fallbackRole = defaultTextRole(rowKind);
	if (syntaxSpans.length === 0 && inlineSpans.length === 0) {
		const expanded = expandTabs(text);
		return fallbackRole !== undefined ? theme.fg(fallbackRole, expanded) : expanded;
	}
	if (!isOrderedNonOverlapping(syntaxSpans, text.length) || !isOrderedNonOverlapping(inlineSpans, text.length)) {
		return paintAnnotatedTextFallback(text, syntaxSpans, inlineSpans, fallbackRole, theme);
	}

	let out = "";
	let pos = 0;
	let si = 0;
	let ii = 0;
	const len = text.length;
	while (pos < len) {
		while (si < syntaxSpans.length && (syntaxSpans[si] as CodeInkSpan).end <= pos) si += 1;
		while (ii < inlineSpans.length && (inlineSpans[ii] as InlineSpan).end <= pos) ii += 1;
		const sSpan = si < syntaxSpans.length ? syntaxSpans[si] : undefined;
		const iSpan = ii < inlineSpans.length ? inlineSpans[ii] : undefined;
		const sActive = sSpan !== undefined && sSpan.start <= pos;
		const iActive = iSpan !== undefined && iSpan.start <= pos;
		let next = len;
		if (sSpan !== undefined) {
			const sBound = sActive ? sSpan.end : sSpan.start;
			if (sBound < next) next = sBound;
		}
		if (iSpan !== undefined) {
			const iBound = iActive ? iSpan.end : iSpan.start;
			if (iBound < next) next = iBound;
		}
		if (next <= pos) break;
		const chunk = expandTabs(text.slice(pos, next));
		out += paintInterval(chunk, sActive ? sSpan.role : undefined, iActive ? iSpan.kind : undefined, fallbackRole, theme);
		pos = next;
	}
	return out;
}

function formatElisionText(row: DiffViewRow): string {
	if (row.note !== undefined && row.note.length > 0) {
		return row.note.startsWith(GLYPH.ellipsis) ? row.note : `${GLYPH.ellipsis} ${row.note}`;
	}
	const trimmed = row.text.trim();
	if (trimmed.length === 0 || trimmed === "..." || trimmed === GLYPH.ellipsis) {
		return GLYPH.ellipsis;
	}
	return trimmed.startsWith(GLYPH.ellipsis) ? trimmed : `${GLYPH.ellipsis} ${trimmed}`;
}

function paintKeyPrefixedText(
	keyPath: string,
	text: string,
	kind: DiffViewRowKind,
	color: boolean,
	theme: PancodeTheme,
): string {
	const prefix = `${keyPath}: `;
	const rest = text.slice(prefix.length);
	if (!color) return expandTabs(text);
	const valueRole = defaultTextRole(kind);
	const paintedKey = theme.fg("syntaxKey", expandTabs(keyPath));
	const paintedSep = theme.fg("toolMetadata", ": ");
	const paintedRest = valueRole !== undefined ? theme.fg(valueRole, expandTabs(rest)) : expandTabs(rest);
	return `${paintedKey}${paintedSep}${paintedRest}`;
}

function paintRowContent(
	row: DiffViewRow,
	syntaxSpans: readonly CodeInkSpan[],
	color: boolean,
	theme: PancodeTheme,
): string {
	if (row.kind === "elision") {
		const text = expandTabs(formatElisionText(row));
		return color ? theme.fg("toolMetadata", text) : text;
	}
	if (row.kind === "header") {
		const text = expandTabs(row.text);
		return color ? theme.style("toolMetadata", text, { bold: true }) : text;
	}
	if (row.kind === "notice") {
		const body = expandTabs(row.text);
		const note = row.note !== undefined && row.note.length > 0 ? expandTabs(row.note) : null;
		if (!color) {
			if (body.length > 0 && note !== null) return `${body} (${note})`;
			return body.length > 0 ? body : (note ?? "");
		}
		if (body.length > 0 && note !== null) {
			return `${theme.fg("toolMetadata", body)} ${theme.fg("warning", `(${note})`)}`;
		}
		return note !== null ? theme.fg("warning", note) : theme.fg("toolMetadata", body);
	}

	if (row.kind === "change" && row.secondaryText !== undefined) {
		const keyPrefix =
			row.keyPath !== undefined && row.keyPath.length > 0
				? color
					? `${theme.fg("syntaxKey", expandTabs(row.keyPath))}${theme.fg("toolMetadata", ": ")}`
					: `${expandTabs(row.keyPath)}: `
				: "";
		const before = paintAnnotatedText(row.text, [], row.spans ?? [], "del", color, theme);
		const arrow = color ? theme.fg("toolMetadata", " -> ") : " -> ";
		const after = paintAnnotatedText(row.secondaryText, [], row.secondarySpans ?? [], "add", color, theme);
		const noteSuffix =
			row.note !== undefined && row.note.length > 0
				? color
					? ` ${theme.fg("toolMetadata", `(${expandTabs(row.note)})`)}`
					: ` (${expandTabs(row.note)})`
				: "";
		return `${keyPrefix}${before}${arrow}${after}${noteSuffix}`;
	}

	let body: string;
	if (
		syntaxSpans.length === 0 &&
		(row.spans === undefined || row.spans.length === 0) &&
		row.keyPath !== undefined &&
		row.keyPath.length > 0 &&
		row.text.startsWith(`${row.keyPath}: `)
	) {
		body = paintKeyPrefixedText(row.keyPath, row.text, row.kind, color, theme);
	} else {
		body = paintAnnotatedText(row.text, syntaxSpans, row.spans ?? [], row.kind, color, theme);
	}

	if (row.secondaryText !== undefined && row.secondaryText.length > 0) {
		const sep = color ? theme.fg("toolMetadata", ": ") : ": ";
		const sec = paintAnnotatedText(row.secondaryText, [], row.secondarySpans ?? [], row.kind, color, theme);
		body = `${body}${sep}${sec}`;
	}
	if (row.note !== undefined && row.note.length > 0) {
		const noteText = ` (${expandTabs(row.note)})`;
		body += color ? theme.fg("warning", noteText) : noteText;
	}
	return body;
}

interface HangCacheEntry {
	readonly styledHang: string;
	readonly hangWidth: number;
}

const HANG_MEMO_LIMIT = 32;
const MAX_CACHED_SCAN_LENGTH = 1024;

function carriesEqual(a: CodeInkCarry, b: CodeInkCarry): boolean {
	if (a.kind !== b.kind) return false;
	return a.kind !== "triple" || (b.kind === "triple" && a.quote === b.quote);
}

function resolveHang(
	kind: DiffViewRowKind,
	gutterWidth: number,
	color: boolean,
	theme: PancodeTheme,
	codeWrapWidth: number,
	hangMemo: Map<string, HangCacheEntry>,
): HangCacheEntry {
	const key = `${kind}:${gutterWidth}`;
	const hit = hangMemo.get(key);
	if (hit !== undefined) return hit;
	const hangSign = semanticSign(kind);
	const hangSignWidth = visibleWidth(hangSign);
	const pad = Math.max(0, gutterWidth - hangSignWidth - codeWrapWidth - 1);
	const spaces = " ".repeat(pad);
	let styledHang: string;
	if (color) {
		const styledSign = hangSign.length > 0 ? theme.fg(gutterRole(kind), hangSign) : "";
		styledHang = `${styledSign}${spaces}${theme.fg("annotation", GLYPH.codeWrap)} `;
	} else {
		styledHang = `${hangSign}${spaces}${GLYPH.codeWrap} `;
	}
	const entry: HangCacheEntry = {
		styledHang,
		hangWidth: Math.max(gutterWidth, hangSignWidth + pad + codeWrapWidth + 1),
	};
	if (hangMemo.size < HANG_MEMO_LIMIT) hangMemo.set(key, entry);
	return entry;
}

function pushWrappedDiffRow(
	out: string[],
	plainGutter: string,
	styledContent: string,
	kind: DiffViewRowKind,
	bounded: number,
	color: boolean,
	theme: PancodeTheme,
	codeWrapWidth: number,
	hangMemo: Map<string, HangCacheEntry>,
): void {
	const gutterWidth = visibleWidth(plainGutter);
	const styledGutter = styleGutter(plainGutter, kind, color, theme);
	if (gutterWidth === 0 || bounded - gutterWidth < MIN_HANGING_CONTENT) {
		const wrapped = wrapTextWithAnsi(`${styledGutter}${styledContent}`, bounded);
		for (let i = 0; i < wrapped.length; i += 1) out.push(wrapped[i] ?? "");
		return;
	}
	const hang = resolveHang(kind, gutterWidth, color, theme, codeWrapWidth, hangMemo);
	const contentWidth = Math.max(1, bounded - Math.max(gutterWidth, hang.hangWidth));
	const wrapped = wrapTextWithAnsi(styledContent, contentWidth);
	for (let i = 0; i < wrapped.length; i += 1) {
		out.push(`${i === 0 ? styledGutter : hang.styledHang}${wrapped[i] ?? ""}`);
	}
}

/**
 * Render a projected `DiffViewModel` as width-bounded terminal transcript rows.
 * Supports every `DiffViewRowKind` with syntax highlighting + non-color inline
 * emphasis when `color !== false`, and zero-ANSI plain output when `color === false`.
 */
export function renderDiffViewModel(view: DiffViewModel, width: number, options: DiffRenderOptions = {}): string[] {
	const color = options.color ?? true;
	const theme = options.theme ?? pancodeTheme();
	const bounded = Math.max(1, width);

	if (view.style === "compact") {
		const out: string[] = [];
		const headline = expandTabs(view.headline).replace(/[\r\n]+/gu, " ");
		if (headline.length > 0) {
			const styled = color ? theme.fg("toolMetadata", headline) : headline;
			out.push(truncateToWidth(styled, bounded, GLYPH.ellipsis, false));
		}
		if (view.subline !== undefined && view.subline.length > 0) {
			const subline = expandTabs(view.subline).replace(/[\r\n]+/gu, " ");
			const styled = color ? theme.fg("toolMetadata", subline) : subline;
			out.push(truncateToWidth(styled, bounded, GLYPH.ellipsis, false));
		}
		return out;
	}

	if (view.rows.length === 0) return [];

	const maxDigits = computeMaxGutterDigits(view.rows);
	const codeLanguage =
		view.kind === "code"
			? (view.language ?? (view.filePath !== undefined ? codeInkLangForPath(view.filePath) : undefined))
			: undefined;
	const codeWrapWidth = visibleWidth(GLYPH.codeWrap);
	const hangMemo = new Map<string, HangCacheEntry>();
	let oldCarry: CodeInkCarry = START_CARRY;
	let newCarry: CodeInkCarry = START_CARRY;
	let fenceLanguage: string | undefined;
	let lastScan: {
		text: string;
		language: string;
		carryKind: CodeInkCarry["kind"];
		carryQuote: string;
		result: { spans: readonly CodeInkSpan[]; carry: CodeInkCarry };
	} | null = null;
	const scanLine = (
		text: string,
		language: string,
		carry: CodeInkCarry,
	): { spans: readonly CodeInkSpan[]; carry: CodeInkCarry } => {
		if (text.length > MAX_CACHED_SCAN_LENGTH) return codeInkSpans(text, language, carry);
		const carryQuote = carry.kind === "triple" ? carry.quote : "";
		if (
			lastScan !== null &&
			lastScan.text === text &&
			lastScan.language === language &&
			lastScan.carryKind === carry.kind &&
			lastScan.carryQuote === carryQuote
		) {
			return lastScan.result;
		}
		const result = codeInkSpans(text, language, carry);
		lastScan = { text, language, carryKind: carry.kind, carryQuote, result };
		return result;
	};

	const out: string[] = [];
	for (const row of view.rows) {
		if (row.kind === "elision" || row.kind === "header" || row.kind === "notice") {
			oldCarry = START_CARRY;
			newCarry = START_CARRY;
			lastScan = null;
			if (view.kind === "prose") {
				if (row.kind === "header" && row.text.startsWith("```")) {
					const tag = row.text.slice(3).trim();
					fenceLanguage = tag.length > 0 ? tag : undefined;
				} else {
					fenceLanguage = undefined;
				}
			}
		}

		let syntaxSpans: readonly CodeInkSpan[] = [];
		const activeLanguage = view.kind === "code" ? codeLanguage : view.kind === "prose" ? fenceLanguage : undefined;
		if (color && activeLanguage !== undefined) {
			if (row.kind === "del" || row.kind === "moved-out") {
				const scanned = scanLine(row.text, activeLanguage, oldCarry);
				syntaxSpans = scanned.spans;
				oldCarry = scanned.carry;
			} else if (row.kind === "add" || row.kind === "moved-in") {
				const scanned = scanLine(row.text, activeLanguage, newCarry);
				syntaxSpans = scanned.spans;
				newCarry = scanned.carry;
			} else if (row.kind === "context") {
				if (carriesEqual(oldCarry, newCarry)) {
					const scanned = scanLine(row.text, activeLanguage, oldCarry);
					syntaxSpans = scanned.spans;
					oldCarry = scanned.carry;
					newCarry = scanned.carry;
				} else {
					const scannedOld = scanLine(row.text, activeLanguage, oldCarry);
					const scannedNew = scanLine(row.text, activeLanguage, newCarry);
					syntaxSpans = scannedOld.spans;
					oldCarry = scannedOld.carry;
					newCarry = scannedNew.carry;
				}
			}
		}

		const plainGutter = formatGutter(row, maxDigits);
		const styledContent = paintRowContent(row, syntaxSpans, color, theme);
		pushWrappedDiffRow(out, plainGutter, styledContent, row.kind, bounded, color, theme, codeWrapWidth, hangMemo);
	}
	return out;
}
