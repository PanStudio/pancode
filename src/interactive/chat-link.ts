// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { canOpenBrowser, isSshSession, openableUrl, openBrowser } from "../core/open-browser.js";
import { copiedPart, extractAnsiCode, leadingCopyMark, stripTerminalSequences, visibleWidth } from "../engine/tui.js";

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
// biome-ignore lint/suspicious/noControlCharactersInRegex: terminal controls and table borders end a printed URL.
const URL_CHAR = /[^\s<>"{}|\\^`\u0000-\u001f\u007f\u2500-\u259f]/u;
const PLAIN_URL = new RegExp(`https?://${URL_CHAR.source}+`, "giu");
const TRAILING_PUNCTUATION = /[.,;:!?'"…，．：；！？（）［］｛｝“”‘’]/u;

/** Both cells of a wide grapheme refer to the same UTF-16 offset in the stripped row. */
function cellOffset(plain: string, col: number): number | null {
	let end = 0;
	for (const { segment, index } of graphemes.segment(plain)) {
		end += segment === "\t" ? 3 : visibleWidth(segment);
		if (col < end) return index;
	}
	return null;
}

/** OSC 8 labels need not show the destination. Honor the target even when the opener will refuse it (#92). */
function oscTarget(line: string, offset: number): string | null {
	if (!line.includes("\x1b]8;")) return null;
	let target: string | null = null;
	let plainOffset = 0;
	for (let at = 0; at < line.length; ) {
		const ansi = extractAnsiCode(line, at);
		if (!ansi) {
			if (plainOffset === offset) return target;
			plainOffset++;
			at++;
			continue;
		}
		if (line.startsWith("\x1b]8;", at)) {
			const code = line.slice(at, at + ansi.length);
			const separator = code.indexOf(";", 4);
			if (separator >= 0) target = code.slice(separator + 1, code.endsWith("\x07") ? -1 : -2) || null;
		}
		at += ansi.length;
	}
	return null;
}

function renderedRow(row: string) {
	const line = copiedPart(row);
	// Hanging prose can put a gutter before the mark as well as decoration after it (#453).
	const at = line.indexOf("\x1b_pancode:");
	const mark = at < 0 ? undefined : leadingCopyMark(line.slice(at));
	const gutterEnd = mark ? visibleWidth(line.slice(0, at)) + mark.cells : 0;
	const plain = stripTerminalSequences(line);
	const body = gutterEnd > 0 ? plain.slice(cellOffset(plain, gutterEnd) ?? plain.length) : plain;
	const content = body.trimStart();
	return { kind: mark?.kind, gutterEnd, plain, start: plain.length - content.length, text: content.trimEnd() };
}

type RenderedRow = ReturnType<typeof renderedRow>;

function continuesUrl(prev: RenderedRow, next: RenderedRow, width: number | undefined): boolean {
	if (next.kind !== undefined) return next.kind === "tight";
	// Only infer a hard wrap in unmarked output, and never across padding, a table border or a fresh URL.
	return (
		prev.kind === undefined &&
		width !== undefined &&
		!/\s$/u.test(prev.plain) &&
		visibleWidth(prev.plain) >= Math.max(20, width - 2) &&
		!/^[\u2500-\u259f]|[\u2500-\u259f]$/u.test(prev.text) &&
		URL_CHAR.test(next.text.charAt(0)) &&
		!/^https?:\/\//iu.test(next.text) &&
		visibleWidth(next.plain.slice(0, next.start)) <= visibleWidth(prev.plain.slice(0, prev.start)) + 2
	);
}

/** Keep closing brackets that belong to the URL, including IPv6 hosts and parenthesized wiki titles. */
function trimUrl(url: string): string {
	let round = 0;
	let square = 0;
	let end = 0;
	for (let i = 0; i < url.length; i++) {
		const char = url.charAt(i);
		if (char === "(") round++;
		else if (char === "[") square++;
		else if (char === ")") {
			if (round === 0) break;
			round--;
		} else if (char === "]") {
			if (square === 0) break;
			square--;
		} else if (TRAILING_PUNCTUATION.test(char)) continue;
		end = i + 1;
	}
	return url.slice(0, end);
}

/** Hit-test document cells, not screen coordinates. Only Ctrl+press pays to inspect the rendered rows. */
export function resolveChatLinkAt(
	lines: readonly string[],
	row: number,
	col: number,
	contentWidth?: number,
): string | null {
	if (!Number.isInteger(row) || row < 0 || row >= lines.length || !Number.isInteger(col) || col < 0) return null;
	const line = lines[row] ?? "";
	const current = renderedRow(line);
	if (col < current.gutterEnd) return null;
	const offset = cellOffset(current.plain, col);
	if (offset === null) return null;
	const target = oscTarget(line, offset);
	if (target !== null) return target;
	let clickedOffset = offset - current.start;
	if (clickedOffset < 0 || clickedOffset >= current.text.length) return null;

	const parts = [current.text];
	let edge = current;
	for (let i = row - 1; i >= 0; i--) {
		const prev = renderedRow(lines[i] ?? "");
		if (!continuesUrl(prev, edge, contentWidth)) break;
		parts.push(prev.text);
		clickedOffset += prev.text.length;
		edge = prev;
	}
	parts.reverse();
	edge = current;
	for (let i = row + 1; i < lines.length; i++) {
		const next = renderedRow(lines[i] ?? "");
		if (!continuesUrl(edge, next, contentWidth)) break;
		parts.push(next.text);
		edge = next;
	}
	const joined = parts.join("");
	const pattern = new RegExp(PLAIN_URL.source, "giu");
	for (let match = pattern.exec(joined); match !== null; match = pattern.exec(joined)) {
		if (match.index > clickedOffset) break;
		const url = trimUrl(match[0]);
		if (url.length < match[0].length) pattern.lastIndex = match.index + Math.max(1, url.length);
		if (!/^https?:\/\/./iu.test(url)) continue;
		if (clickedOffset < match.index + url.length) return url;
	}
	return null;
}

type ChatLinkOpenResult =
	| { ok: true; url: string }
	| { ok: false; reason: "unsafe" | "no-browser" | "launch-failed"; url: string };

export function openChatLink(
	rawUrl: string,
	deps?: { open?: (url: string) => boolean; canOpen?: () => boolean },
): ChatLinkOpenResult {
	const options = { allowRemoteHttp: true };
	const url = openableUrl(rawUrl, options);
	if (url === null) return { ok: false, reason: "unsafe", url: rawUrl };
	if (!deps?.open && !(deps?.canOpen ?? canOpenBrowser)()) return { ok: false, reason: "no-browser", url };
	const opened = deps?.open ? deps.open(url) : openBrowser(url, process.env, options);
	return opened ? { ok: true, url } : { ok: false, reason: "launch-failed", url };
}

export function formatChatLinkFlash(
	result: ChatLinkOpenResult,
	ssh?: boolean,
): { message: string; durationMs?: number } {
	if (result.ok) return { message: "Opened link" };
	switch (result.reason) {
		case "unsafe":
			return { message: "Blocked unsafe link", durationMs: 3000 };
		case "no-browser": {
			const remote = ssh ?? isSshSession();
			return { message: remote ? "Cannot open link over SSH" : "No local browser available", durationMs: 3000 };
		}
		case "launch-failed":
			return { message: "Could not open link", durationMs: 3000 };
	}
}
