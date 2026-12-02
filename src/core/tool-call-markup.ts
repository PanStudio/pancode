// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Dead tool-call markup a model can emit as plain text: the chat template's call syntax arrives as prose or reasoning
 * because the runtime did not parse it into a structured call, so nothing runs. Measured on a local model connection,
 * roughly one locked turn in three answered the forced text-only round this way. Complete blocks are stripped wherever
 * they appear; unterminated trailing blocks (a length stop mid-markup) are stripped only when followed by a call body
 * (`<function=` or a JSON opener), so prose that merely quotes the "<tool_call>" phrase survives. The opener may carry
 * attributes, as in `<tool_call id="x" name="read">{...}</tool_call>`.
 */
const DEAD_TOOL_CALL_MARKUP_PATTERNS: ReadonlyArray<RegExp> = [
	/<tool_call(?:\s[^<>]*)?>[\s\S]*?<\/tool_call>/gi,
	/<function=[\w.-]+>[\s\S]*?<\/function>/gi,
	/<tool_call(?:\s[^<>]*)?>\s*(?:<function=|[{[])[\s\S]*$/i,
	/<function=[\w.-]+>[\s\S]*$/i,
];

/** Strip dead tool-call markup from model text; trims only when something was stripped. */
export function stripDeadToolCallMarkup(text: string): string {
	let out = text;
	for (const pattern of DEAD_TOOL_CALL_MARKUP_PATTERNS) {
		out = out.replace(pattern, "");
	}
	// Strip Anthropic-style <invoke>/<function_calls> only when trailing and outside fences so mid-answer quotes survive.
	const trailingInvoke = readTrailingCalls(out, lastInvokeBlockStart, invokeCallNames, () => true);
	if (trailingInvoke !== null) out = trailingInvoke.prose;
	return out === text ? text : out.trim();
}

function parseInvokeSequence(inner: string, allowUnterminatedLast: boolean): string[] | null {
	const names: string[] = [];
	let rest = inner.trim();
	while (rest.length > 0) {
		const opener = /^<(?:antml:)?invoke(\s[^<>]*)>/iu.exec(rest);
		if (opener === null) return null;
		const name = /\bname\s*=\s*["']([\w.-]+)["']/iu.exec(opener[1] ?? "")?.[1];
		if (name === undefined) return null;
		const afterOpener = rest.slice(opener[0].length);
		const close = /<\/(?:antml:)?invoke>/iu.exec(afterOpener);
		if (close === null) {
			if (allowUnterminatedLast && /<(?:antml:)?parameter\b/iu.test(afterOpener)) {
				names.push(name);
				return names;
			}
			return null;
		}
		names.push(name);
		rest = afterOpener.slice(close.index + close[0].length).trimStart();
	}
	return names.length > 0 ? names : null;
}

function invokeCallNames(block: string): string[] | null {
	const fcOpener = /^<(?:antml:)?function_calls(?:\s[^<>]*)?>/iu.exec(block);
	if (fcOpener !== null) {
		const body = block.slice(fcOpener[0].length);
		const close = /<\/(?:antml:)?function_calls>/iu.exec(body);
		if (close !== null) {
			if (close.index + close[0].length !== body.length) return null;
			return parseInvokeSequence(body.slice(0, close.index), false);
		}
		return parseInvokeSequence(body, true);
	}
	const opener = /^<(?:antml:)?invoke(\s[^<>]*)>/iu.exec(block);
	if (opener === null) return null;
	const name = /\bname\s*=\s*["']([\w.-]+)["']/iu.exec(opener[1] ?? "")?.[1];
	if (name === undefined) return null;
	const body = block.slice(opener[0].length);
	const close = /<\/(?:antml:)?invoke>/iu.exec(body);
	if (close !== null) return close.index + close[0].length === body.length ? [name] : null;
	return /<(?:antml:)?parameter\b/iu.test(body) ? [name] : null;
}

function writtenCallNames(block: string): string[] | null {
	const invoke = invokeCallNames(block);
	if (invoke !== null) return invoke;
	const opener = /^<tool_call(\s[^<>]*)?>\s*/iu.exec(block);
	// An opener that names the tool takes the JSON body as that call's arguments (c2b-2b).
	const named = /\bname\s*=\s*["']([\w.-]+)["']/iu.exec(opener?.[1] ?? "")?.[1];
	const inner = block
		.slice(opener?.[0].length ?? 0)
		.replace(/\s*<\/tool_call>$/iu, "")
		.trim();
	const fn = /^<function=([\w.-]+)>/iu.exec(inner);
	if (fn?.[1] !== undefined) {
		// A close that is not the block's last token means something follows the call, so this is not a call on its own.
		const close = inner.search(/<\/function>/iu);
		return close === -1 || close === inner.length - "</function>".length ? [fn[1]] : null;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(inner);
	} catch {
		// Text that only resembles a call is a quote.
		return null;
	}
	if (named !== undefined)
		return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? [named] : null;
	const calls = Array.isArray(parsed) ? parsed : [parsed];
	const names: string[] = [];
	for (const call of calls) {
		const { name, arguments: args, parameters } = (call ?? {}) as Record<string, unknown>;
		const body = args ?? parameters;
		if (typeof name !== "string" || body === null || typeof body !== "object") return null;
		names.push(name);
	}
	return names.length > 0 ? names : null;
}

function lastIndexOfPattern(text: string, pattern: RegExp): number {
	let last = -1;
	for (const match of text.matchAll(pattern)) last = match.index;
	return last;
}

function lastInvokeBlockStart(text: string): number {
	const fc = lastIndexOfPattern(text, /<(?:antml:)?function_calls(?=[\s>])/giu);
	const inv = lastIndexOfPattern(text, /<(?:antml:)?invoke(?=\s)/giu);
	if (fc !== -1 && inv > fc && invokeCallNames(text.slice(fc)) !== null) return fc;
	return Math.max(fc, inv);
}

/** Where the last call block starts, taking a `<tool_call>` or `<function_calls>` wrapper as that block's opener. */
function lastCallBlockStart(text: string): number {
	const tag = lastIndexOfPattern(text, /<tool_call(?=[\s>])/giu);
	const fn = text.toLowerCase().lastIndexOf("<function=");
	const base = fn > tag && !/<tool_call(?:\s[^<>]*)?>\s*$/iu.test(text.slice(0, fn)) ? fn : tag;
	return Math.max(base, lastInvokeBlockStart(text));
}

function readTrailingCalls(
	text: string,
	findStart: (value: string) => number,
	parseNames: (block: string) => string[] | null,
	onSurface: (tool: string) => boolean,
): { prose: string; tools: string[] } | null {
	let prose = text.trimEnd();
	const tools: string[] = [];
	let openedLine = false;
	for (;;) {
		const start = findStart(prose);
		if (start === -1) break;
		const names = parseNames(prose.slice(start));
		if (names === null || !names.every(onSurface)) break;
		tools.unshift(...names);
		openedLine = /\n\s*$/u.test(prose.slice(0, start));
		prose = prose.slice(0, start).trimEnd();
	}
	if (tools.length === 0) return null;
	if (prose.length > 0 && !openedLine && !/[.!?:…]$/u.test(prose)) return null;
	if ((prose.match(/```/gu)?.length ?? 0) % 2 === 1) return null;
	return { prose, tools };
}

/**
 * The calls a reply ended on but only wrote out, and the prose before them. Prose can quote markup, so a block counts
 * only when all of this holds: nothing follows it, it parses as a call, every call names a tool the session has, it
 * starts a line or a sentence rather than finishing one, and it sits outside an open code fence. Everything else is a
 * quote and stays the model's text.
 */
export function readTrailingWrittenCalls(
	text: string,
	onSurface: (tool: string) => boolean,
): { prose: string; tools: string[] } | null {
	return readTrailingCalls(text, lastCallBlockStart, writtenCallNames, onSurface);
}

const ANNOUNCED_ACTION =
	/\b(?:i will|i'll|i am going to|i'm going to|i need to|i should|let me|let's|now i|next i|first i|going to)\b|^(?:now|next|then)\b|^(?:applying|calling|checking|creating|editing|fixing|looking|proceeding|reading|running|searching|trying|updating|using|writing)\b/iu;

/** Whether the prose ahead of a written call leads into it, which leaves the request unanswered. */
export function proseAnnouncesCall(prose: string): boolean {
	const trimmed = prose.trim();
	if (trimmed.length === 0 || trimmed.endsWith(":")) return true;
	const sentences = trimmed.split(/(?<=[.!?…])\s+|\n+/u);
	return ANNOUNCED_ACTION.test((sentences.at(-1) ?? "").trim());
}
