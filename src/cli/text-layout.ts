// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Width-aware layout for the plain-stdout CLI surfaces.
 *
 * The TUI measures the terminal on every frame; the command-line surfaces did
 * not measure it at all. `pancode configure --list` and the first-run runtime
 * menu wrote fixed-width rows assuming roughly 88 columns, so at 80, the
 * oldest default there is, the model column ran past the edge and the terminal
 * wrapped it into a second line that no longer lined up with anything. The
 * first thing a new user sees was the surface that handled width worst.
 *
 * Display-cell measurement is grapheme- and East-Asian-width aware so wide
 * Unicode folder names, session titles, and long paths stay inside the column
 * budget without importing the TUI engine into Stage 0.
 */

const ESC = "\u001B";
const ANSI_ESCAPE_RE = new RegExp(
	`${ESC}(?:\\[[0-9;?]*[ -/]*[@-~]|\\][^${ESC}\\u0007]*(?:\\u0007|${ESC}\\\\)|[@-Z\\\\-_])`,
	"gu",
);
const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const EXTENDED_PICTOGRAPHIC_RE = /\p{Extended_Pictographic}/u;
const EMOJI_PRESENTATION_RE = /\p{Emoji_Presentation}/u;
const COMBINING_MARK_RE = /^\p{Mark}$/u;

function isZeroWidthCodePoint(cp: number): boolean {
	return (
		cp <= 0x1f ||
		(cp >= 0x7f && cp <= 0x9f) ||
		(cp >= 0x200b && cp <= 0x200f) ||
		cp === 0x2060 ||
		(cp >= 0xfe00 && cp <= 0xfe0f) ||
		cp === 0xfeff
	);
}

function isZeroWidthCluster(segment: string): boolean {
	for (const ch of segment) {
		const cp = ch.codePointAt(0);
		if (cp === undefined || !isZeroWidthCodePoint(cp)) return false;
	}
	return segment.length > 0;
}

function isFullwidthCodePoint(cp: number): boolean {
	return (
		cp >= 0x1100 &&
		(cp <= 0x115f ||
			cp === 0x2329 ||
			cp === 0x232a ||
			(cp >= 0x2e80 && cp <= 0x3247 && cp !== 0x303f) ||
			(cp >= 0x3250 && cp <= 0x4dbf) ||
			(cp >= 0x4e00 && cp <= 0xa4c6) ||
			(cp >= 0xa960 && cp <= 0xa97c) ||
			(cp >= 0xac00 && cp <= 0xd7a3) ||
			(cp >= 0xf900 && cp <= 0xfaff) ||
			(cp >= 0xfe10 && cp <= 0xfe19) ||
			(cp >= 0xfe30 && cp <= 0xfe6b) ||
			(cp >= 0xff01 && cp <= 0xff60) ||
			(cp >= 0xffe0 && cp <= 0xffe6) ||
			(cp >= 0x1b000 && cp <= 0x1b001) ||
			(cp >= 0x1f200 && cp <= 0x1f251) ||
			(cp >= 0x20000 && cp <= 0x3fffd))
	);
}

function graphemeCellWidth(segment: string): number {
	if (segment.length === 0) return 0;
	if (segment.length === 1) {
		const code = segment.charCodeAt(0);
		if (code >= 0x20 && code < 0x7f) return 1;
		if (code < 0x20 || code === 0x7f) return 0;
	}
	if (isZeroWidthCluster(segment)) return 0;
	const firstCp = segment.codePointAt(0) ?? 0;
	if (firstCp >= 0x1f1e6 && firstCp <= 0x1f1ff) return 2;
	if (segment.includes("\u20E3")) return 2;
	if (EMOJI_PRESENTATION_RE.test(segment)) return 2;
	if (EXTENDED_PICTOGRAPHIC_RE.test(segment) && (segment.includes("\uFE0F") || segment.includes("\u200D"))) return 2;
	if (COMBINING_MARK_RE.test(segment)) return 0;
	for (const ch of segment) {
		const cp = ch.codePointAt(0) ?? 0;
		if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f)) continue;
		if (COMBINING_MARK_RE.test(ch)) continue;
		return isFullwidthCodePoint(cp) ? 2 : 1;
	}
	return 0;
}

/** Printed terminal cell width of `text` (ANSI-stripped, grapheme- and East-Asian-width aware). */
export function displayWidth(text: string): number {
	const plain = text.includes(ESC) ? text.replace(ANSI_ESCAPE_RE, "") : text;
	let asciiOnly = true;
	for (let i = 0; i < plain.length; i += 1) {
		const c = plain.charCodeAt(i);
		if (c < 0x20 || c >= 0x7f) {
			asciiOnly = false;
			break;
		}
	}
	if (asciiOnly) return plain.length;
	let width = 0;
	for (const { segment } of GRAPHEME_SEGMENTER.segment(plain)) {
		width += graphemeCellWidth(segment);
	}
	return width;
}

/** Columns to lay out for, with a floor that keeps arithmetic non-negative. */
export function terminalColumns(
	stream: { columns?: number | undefined } = process.stdout,
	env: { COLUMNS?: string | undefined } = process.env,
): number {
	const columns = stream.columns;
	if (typeof columns === "number" && Number.isFinite(columns) && columns > 0) return Math.max(20, Math.floor(columns));
	// A pipe reports no width, and the fallback used to end there: `pancode
	// connections | less` was pinned to 80 with no way to widen it, which cut the
	// port off every url and ellipsized the model column, the two the table
	// exists to tell apart. $COLUMNS is what a shell exports for exactly this,
	// so an operator or a CI job can say how wide the capture is.
	const declared = Number(env.COLUMNS);
	if (Number.isFinite(declared) && declared > 0) return Math.max(20, Math.floor(declared));
	// 80 is the conventional answer and is also the width the fixed-width rows
	// were implicitly written for.
	return 80;
}

/** Shorten to `width` display cells, marking the cut so a truncated value never reads as complete. */
export function truncate(text: string, width: number): string {
	if (width <= 0) return "";
	if (displayWidth(text) <= width) return text;
	if (width === 1) return "…";
	const budget = width - 1;
	let used = 0;
	let out = "";
	for (const { segment } of GRAPHEME_SEGMENTER.segment(text)) {
		const w = graphemeCellWidth(segment);
		if (used + w > budget) break;
		out += segment;
		used += w;
	}
	return `${out}…`;
}

/** Pad to exactly `width` display cells, truncating anything longer so the next column still starts where it should. */
export function column(text: string, width: number): string {
	const clipped = truncate(text, width);
	const pad = Math.max(0, width - displayWidth(clipped));
	return pad > 0 ? `${clipped}${" ".repeat(pad)}` : clipped;
}

/**
 * Wrap on whitespace to `width` display cells, hard-splitting any single token (such as a long path or CJK label)
 * that exceeds `width` cells so no emitted row overflows the terminal width.
 */
export function wrapCells(text: string, width: number): string[] {
	const safeWidth = Math.max(1, Math.floor(width));
	const words = text.split(/\s+/u).filter((word) => word.length > 0);
	if (words.length === 0) return [""];
	const lines: string[] = [];
	let current = "";
	let currentWidth = 0;
	const flush = (): void => {
		if (current.length > 0) {
			lines.push(current);
			current = "";
			currentWidth = 0;
		}
	};
	for (const word of words) {
		const wordWidth = displayWidth(word);
		if (wordWidth > safeWidth) {
			flush();
			let chunk = "";
			let chunkWidth = 0;
			for (const { segment } of GRAPHEME_SEGMENTER.segment(word)) {
				const w = graphemeCellWidth(segment);
				if (chunkWidth > 0 && chunkWidth + w > safeWidth) {
					lines.push(chunk);
					chunk = segment;
					chunkWidth = w;
				} else {
					chunk += segment;
					chunkWidth += w;
				}
			}
			if (chunk.length > 0) {
				current = chunk;
				currentWidth = chunkWidth;
			}
			continue;
		}
		if (currentWidth === 0) {
			current = word;
			currentWidth = wordWidth;
		} else if (currentWidth + 1 + wordWidth <= safeWidth) {
			current = `${current} ${word}`;
			currentWidth += 1 + wordWidth;
		} else {
			lines.push(current);
			current = word;
			currentWidth = wordWidth;
		}
	}
	flush();
	return lines;
}

/**
 * Wrap on whitespace to `width`, indenting every line after the first by
 * `hangingIndent`. A single word longer than the available room is emitted
 * whole rather than split, because runtime ids and URLs are worse broken.
 */
export function wrapPlain(text: string, width: number, hangingIndent = 0): string[] {
	const words = text.split(/\s+/).filter((word) => word.length > 0);
	if (words.length === 0) return [""];
	const indent = " ".repeat(hangingIndent);
	const lines: string[] = [];
	// `width` is the room for text on every line. The indent is added only when
	// a line is emitted, so it never eats into the budget the next word is
	// measured against.
	let current = "";
	const emit = (line: string): void => {
		lines.push(lines.length === 0 ? line : `${indent}${line}`);
	};
	for (const word of words) {
		if (current.length === 0) {
			current = word;
			continue;
		}
		if (current.length + 1 + word.length <= width) {
			current = `${current} ${word}`;
			continue;
		}
		emit(current);
		current = word;
	}
	emit(current);
	return lines;
}

interface TwoColumnOptions {
	/** Leading spaces before the left column. */
	indent: number;
	/** Width reserved for the left column, including its trailing gap. */
	leftWidth: number;
	width: number;
	/** Below this much room for the right column, stack instead of aligning. */
	minRight?: number;
}

/**
 * A label beside its description, degrading to the label on its own line with
 * the description indented beneath when the terminal cannot hold both.
 */
export function twoColumnRow(left: string, right: string, options: TwoColumnOptions): string[] {
	const { indent, leftWidth, width } = options;
	const minRight = options.minRight ?? 24;
	const pad = " ".repeat(indent);
	const rightRoom = width - indent - leftWidth;
	if (rightRoom >= minRight) {
		const wrapped = wrapPlain(right, rightRoom, indent + leftWidth);
		const [first = "", ...rest] = wrapped;
		return [`${pad}${column(left, leftWidth)}${first}`, ...rest];
	}
	const stackIndent = indent + 2;
	return [
		`${pad}${left}`,
		...wrapPlain(right, Math.max(8, width - stackIndent), stackIndent).map((line, index) =>
			index === 0 ? `${" ".repeat(stackIndent)}${line}` : line,
		),
	];
}
