// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The values a diff and the arguments of its call hide by the name they are given, such as `DB_PASSWORD=x`, before they
 * leave the person's own terminal for an ACP client, a headless stream or an export. `isSecretName` alone decides which names are secret.
 */

import { CODE_EXTENSION } from "../../core/test-paths.js";
import { isRecord } from "../../core/type-guards.js";
import type { DiffBody, DiffCodeRow, DiffDocument } from "../../core/views/diff-model.js";
import { capDiffLine } from "../../core/views/diff-rows.js";
import { isSecretName, redactAllSecrets as scrub } from "../../lib/secrets/redact.js";
import { isEnvReference } from "../../lib/secrets/redaction.js";
import { redactMultilinePemBlocks } from "./budget.js";

export const HIDDEN = "[redacted:assignment]";

/** Files whose secret names are mostly variables and words. Every file that is neither, `.env` and `.tfvars` included, is data. */
const CODE = new RegExp(
	`${CODE_EXTENSION.source}|\\.(?:[ch]pp|h|css|scss|html?|vue|svelte|sql|lua|bash|zsh|ipynb)$`,
	"iu",
);
const PROSE = /\.(?:mdx?|markdown|rst|adoc|tex|txt)$/iu;

export function isDataFile(filePath: string): boolean {
	return !CODE.test(filePath) && !PROSE.test(filePath);
}

/** A plural (`tokens`) counts too, unless its value is a number, as in `maxTokens: 4096`. */
export function hidesValue(name: string, value: string): boolean {
	return isSecretName(name) || (!/^\d+(?![\w.-])/u.test(value) && isSecretName(name.replace(/s$/u, "")));
}

const NAME_RE = /[\w.-]+/gu;
/** The names that can hide their value: `isSecretName` accepts no other, and `data` counts in a Kubernetes Secret. */
const TELLING_NAME_RE =
	/(?<![\w.-])(?=[\w.-]*?(?:pass|pwd|secret|token|auth|credential|sig|data|(?:access|api|private)[\d_.-]*key))[\w.-]+/gi;

/** Finds the first of `names` at or after an offset. It keeps one that is further on, so `text` is read once. */
function nameFinder(text: string, names: RegExp): (from: number) => RegExpExecArray | null {
	const search = new RegExp(names);
	let found: RegExpExecArray | null | undefined;
	return (from) => {
		if (found === undefined || (found !== null && found.index < from)) {
			search.lastIndex = from;
			found = search.exec(text);
		}
		return found;
	};
}

/** What joins a name to its value: `=`, `:`, `=>`, `:=` or the end of an XML tag, past the quote or the emphasis around the name. */
const JOIN_RE = /^["'`*_\]]*\s*(?:=>|:=|[:=>])[*_]*[ \t]*/u;
/** A value on its own after the name, as `.netrc` writes one, or the block a Terraform label opens. */
const BARE_JOIN_RE = /^["']?[ \t]+(?=\S+$|\{)/u;

/** Whether `text` names a secret, be it as a key, a CSV header or a Terraform label. */
export function holdsSecretName(text: string): boolean {
	for (const { 0: name, index } of text.matchAll(NAME_RE)) {
		const rest = text.slice(index + name.length, index + name.length + 32);
		if (hidesValue(name, rest.slice(JOIN_RE.exec(rest)?.[0].length ?? rest.length))) return true;
	}
	return false;
}

type Scrub = (text: string) => string;
const indentOf = (line: string): number => /^\s*(?:-\s+)*/u.exec(line)?.[0].length ?? 0;
const depthOf = (text: string): number => (text.match(/[[{(]/gu)?.length ?? 0) - (text.match(/[\])}]/gu)?.length ?? 0);

/** The last word of `text`, which is the name in `the DB_PASSWORD`. */
export const lastWord = (text: string): string => /(?<![\w.-])[\w.-]+$/u.exec(text.trimEnd())?.[0] ?? "";

/** A line that hides something: the column it hides from, and what it shows. */
interface HiddenLine {
	readonly from: number;
	readonly show: (scrub: Scrub) => string;
}

const hiddenFrom = (line: string, from: number, tail = ""): HiddenLine => ({
	from,
	show: (scrub) => `${scrub(line.slice(0, from))}${HIDDEN}${scrub(tail)}`,
});
const indentation = (line: string): number => /^\s*/u.exec(line)?.[0].length ?? 0;

/** Whether `value` only names a variable, as `${DB_PASSWORD}` does. */
const namesVariable = (value: string): boolean => /^"?\$/u.test(value) && isEnvReference(value.replace(/[,;]$/u, ""));

/** What a line below a hidden value is: more of it, its last line, or no longer part of it. */
type Rest = (line: string) => "more" | "last" | "over";

const OPEN_QUOTE_RE = /^\w{0,2}("""|'''|["'`])/u;
const TRIPLE_QUOTE_RE = /^\w{0,2}(?:"""|''')/u;
const HEREDOC_RE = /^<<[-~]?\s*["']?(\w+)/u;
const BLOCK_SCALAR_RE = /^[|>][+-]?\d?$/u;
/** A line that only opens or closes a value. It holds nothing to hide. */
const NO_VALUE_RE = /^(?:[|>][+-]?\d?|<<\S*|[\s[\](){}"'`,;]*)$/u;

/** Whether `text` holds a `quote` that no backslash escapes. */
function closes(text: string, quote: string, from = 0): boolean {
	for (let at = text.indexOf(quote, from); at !== -1; at = text.indexOf(quote, at + 1)) {
		if (text[at - 1] !== "\\") return true;
	}
	return false;
}

/** The quote `value` opens and leaves open. */
function openQuote(value: string): string | undefined {
	const quote = OPEN_QUOTE_RE.exec(value);
	return quote?.[1] && !closes(value, quote[1], quote[0].length) ? quote[1] : undefined;
}

/** How the value `line` gives a secret name goes on below it, by its quote, heredoc, bracket, indentation or backslash. */
function restOf(line: string, value: string, data: boolean): Rest | null {
	const quote = openQuote(value);
	if (quote !== undefined) return (next) => (closes(next, quote) ? "last" : "more");
	if (!data && !BLOCK_SCALAR_RE.test(value)) return null;
	const tag = HEREDOC_RE.exec(value)?.[1];
	if (tag !== undefined) return (next) => (next.trim() === tag ? "last" : "more");
	let depth = /^[[{(]/u.test(value) ? depthOf(value) : 0;
	if (depth > 0) {
		return (next) => {
			depth += depthOf(next);
			return depth > 0 ? "more" : "last";
		};
	}
	if (/[,;"']$/u.test(value)) return null;
	const indent = indentOf(line);
	let joined = value.endsWith("\\");
	return (next) => {
		const more =
			joined ||
			next.trim() === "" ||
			indentOf(next) > indent ||
			// A JSON value or a YAML list may start below its key without an indent.
			(value === "" && /^\s*(?:-(?:\s|$)|["'][^:]*$)/u.test(next) && indentation(next) === indent);
		joined = next.endsWith("\\");
		return more ? "more" : "over";
	};
}

/** In prose a value is the one word after `name:`, or a word that reads as a credential. The rest is a sentence. */
const PROSE_VALUE_RE = /^(?!<?https?:)(?:\S*[^\s;,(){}](?=\s*$)|(?=\S*\d)(?=\S*[A-Za-z])\S{6,})/u;
const COMMENT_RE = /^\s*(?:#|;|\/\/|--|\*)/u;
/** An INI or TOML table header. */
const TABLE_HEADER_RE = /^\[{1,2}[\w."' -]+\]{1,2}\s*(?:[#;].*)?$/u;
/** Its indentation ends at the line: a `\s*` there reads a run of blank lines again from each one, 68 s on 300 KB. */
const KUBERNETES_SECRET_RE = /^[^\S\n\r\u2028\u2029]*["']?kind["']?\s*:\s*["']?Secret\b/mu;

type HidesValue = (name: string, value: string) => boolean;

/** Which names in `text` are secret. A Kubernetes Secret holds nothing but secrets under its `data` and `stringData`. */
function nameRule(text: string, data: boolean): HidesValue {
	if (!data) return hidesValue;
	let kubernetes: boolean | undefined;
	return (name, value) => {
		if (name !== "data" && name !== "stringData") return hidesValue(name, value);
		kubernetes ??= KUBERNETES_SECRET_RE.test(text);
		return kubernetes;
	};
}

/** The keys of a pair, which `valueFrom` is none of. */
const PAIR_VALUE_RE = /value["']?[ \t]*[:=]/i;
const PAIR_KEY_RE = /(name|key|value)(["']?)[ \t]*(?:=>|:=|[:=])[ \t]*/iy;
/** The text a pair gives as its name: in quotes, or up to a comment or the next key. */
const PAIR_NAME_RE = /"[^"\n]{0,256}|'[^'\n]{0,256}|(?:[^\s,;{}<>=]|[ \t](?!#)){0,256}/uy;

/** A list item, block or object that is still open. */
interface PairScope {
	/** The column of its keys, or of the line that opened its brace. */
	readonly column: number;
	readonly brace: boolean;
	/** The secret name it gives. */
	name?: string;
	/** Whether it holds a value that a name further on may still hide. */
	waits?: boolean;
}

/** Where a line gives a value whose key is `value`, and the scope that may name it. */
interface PairValue {
	readonly line: number;
	readonly at: number;
	readonly scope: PairScope;
}

/**
 * Every `value` of `text` with the list item or object it is in: `- name: DB_PASSWORD` names the `value: x` below it and no
 * other. One pass over the characters, as a file may be 2 MB on one line. It ends at `limit`, or where the last item or
 * object that gave a value before it closes.
 */
function pairValues(text: string, yaml: boolean, limit: number): PairValue[] {
	const values: PairValue[] = [];
	const [opener, closer] = /^\s*</u.test(text) ? "<>" : "{}";
	const open: PairScope[] = [];
	let top: PairScope | undefined;
	let waiting = 0;
	const close = (): void => {
		if (open.pop()?.waits) waiting -= 1;
		top = open.at(-1);
	};
	let nextBrace = -1;
	for (
		let line = 0, start = 0, end = 0;
		start < text.length && (start < limit || waiting > 0);
		line += 1, start = end + 1
	) {
		end = text.indexOf("\n", start);
		if (end === -1) end = text.length;
		let at = start;
		let column = top?.column ?? 0;
		let comment = false;
		let keyOnly = false;
		if (yaml || !top?.brace) {
			let dash = -1;
			for (; at < end; at += 1) {
				const char = text[at];
				if (char === " " || char === "\t" || char === "\r") continue;
				if (char === "#" || (char === "/" && (comment || text[at + 1] === "/"))) comment = true;
				else if (char === "-" && /\s/u.test(text[at + 1] ?? "\n")) dash = dash === -1 ? at - start : dash;
				else break;
			}
			if (at === end && dash === -1) continue;
			column = at - start;
			const first = text[at] ?? "";
			// A comment ends no item, and neither does a line of template code.
			if ((!comment || dash !== -1) && !text.startsWith("{{", at)) {
				const outer = dash === -1 ? column : dash;
				// YAML indents what a brace holds, so a line that is not shows that the brace was plain text.
				while (yaml && top?.brace && outer <= top.column && !"\"'{}[],".includes(first)) close();
				const from = dash === -1 && "[]{}<>-".includes(first) ? column : outer + 1;
				while (top && !top.brace && top.column >= from) close();
			}
			if (yaml && !top?.brace) {
				// A line of a YAML block has its one key ahead of everything else.
				if (nextBrace < at) nextBrace = text.indexOf("{", at);
				if (nextBrace === -1) nextBrace = text.length;
				keyOnly = nextBrace >= end;
			}
		}
		for (; at < end; at += 1) {
			if (at >= limit && waiting === 0) return values;
			const char = text[at] ?? "";
			if (char === " ") continue;
			const quoted = char === '"' || (char === "'" && !/\w/u.test(text[at - 1] ?? ""));
			const from = quoted ? at + 1 : at;
			if (quoted) for (at = from; at < end && text[at] !== char; at += 1) at += text[at] === "\\" && char === '"' ? 1 : 0;
			// No key a pair has is longer than `value`.
			if (quoted ? at - from < 6 : "nkvNKV".includes(char) && !/[\w.-]/u.test(text[at - 1] ?? "")) {
				PAIR_KEY_RE.lastIndex = from;
				const [key, word, ending] = PAIR_KEY_RE.exec(text) ?? [];
				if (key !== undefined && ending === (quoted ? char : "")) {
					if (top === undefined || !(top.brace || comment || top.column === column)) {
						top = { column, brace: false };
						open.push(top);
					}
					at = PAIR_KEY_RE.lastIndex;
					if (word?.toLowerCase() === "value") {
						values.push({ line, at: at - start, scope: top });
						if (!top.waits) waiting += 1;
						top.waits = true;
					} else {
						PAIR_NAME_RE.lastIndex = at;
						const name = lastWord(PAIR_NAME_RE.exec(text)?.[0] ?? "");
						if (hidesValue(name, "")) top.name = name;
					}
					at -= 1;
					if (keyOnly) break;
					continue;
				}
			}
			if (keyOnly) break;
			if (quoted) continue;
			if (char === "#" || (char === "/" && text[at + 1] === "/")) comment ||= !/\S/u.test(text[at - 1] ?? "");
			else if (char === opener && !comment) {
				top = { column, brace: true };
				open.push(top);
			} else if (char === closer && !comment && top?.brace) close();
		}
	}
	return values;
}

/** Hide the values that a pair gives a secret name, on top of the lines `hidden` already. */
function hidePairs(
	text: string,
	limit: number,
	lines: readonly string[],
	hidden: Map<number, HiddenLine>,
	yaml: boolean,
	hides: HidesValue,
) {
	// Most files have no such key, and in one line of JSON it may be hidden with all that follows a secret.
	if (!PAIR_VALUE_RE.test(text.slice(0, limit))) return;
	if (!lines.some((line, i) => PAIR_VALUE_RE.test(line.slice(0, hidden.get(i)?.from)))) return;
	for (const { line: i, at, scope } of pairValues(text, yaml, limit)) {
		if (i >= lines.length || scope.name === undefined || (hidden.get(i)?.from ?? at + 1) <= at) continue;
		const line = lines[i] ?? "";
		if (!hides(scope.name, line.slice(at))) continue;
		const value = line.slice(at).trimEnd();
		// The structured diff has hidden what follows such a mark already.
		if (namesVariable(value) || value.startsWith(`"${HIDDEN}"`)) continue;
		if (!NO_VALUE_RE.test(value)) hidden.set(i, hiddenFrom(line, at));
		const rest = restOf(line, value, true);
		for (
			let below = i + 1, state: ReturnType<Rest> = "more";
			rest && state === "more" && below < lines.length;
			below += 1
		) {
			const next = lines[below] ?? "";
			state = rest(next);
			if (state !== "over" && !NO_VALUE_RE.test(next.trim())) hidden.set(below, hiddenFrom(next, indentation(next)));
		}
	}
}

export interface MaskedLines {
	/** Whether a line anywhere in the text hides a value. */
	readonly hides: boolean;
	/** The line at a 0-based index with its secrets hidden. */
	line(index: number): string;
	/** All lines with their secrets hidden. */
	text(): string;
}

/**
 * Hide every value `text` gives to a secret name, line for line. The whole file is read, because a value may sit lines
 * below its name, but only a line that is asked for is scrubbed: a diff shows few lines of a large file. A `limit` keeps
 * the lines before that offset alone, and the rest is read only for what may still hide one of them.
 */
export function maskKeyedLines(text: string, filePath = "", limit = text.length): MaskedLines {
	const head = text.slice(0, limit);
	const lines = head.split("\n");
	const hidden = new Map<number, HiddenLine>();
	const data = isDataFile(filePath);
	const prose = PROSE.test(filePath);
	const hides = nameRule(text, data);
	const yaml = /\.ya?ml$/iu.test(filePath);
	const tables = data && !yaml && !/\.json\w?$/iu.test(filePath);
	const everyName = nameFinder(head, NAME_RE);
	const tellingName = nameFinder(head, TELLING_NAME_RE);
	let telling = limit < text.length;
	let table = false;
	let rest: Rest | null = null;
	for (let i = 0, start = 0, next = 0; i < lines.length; i += 1, start = next) {
		const line = lines[i] ?? "";
		next = start + line.length + 1;
		const state = rest?.(line) ?? "over";
		if (state !== "over") {
			if (!NO_VALUE_RE.test(line.trim())) hidden.set(i, hiddenFrom(line, indentation(line)));
			if (state === "last") rest = null;
			continue;
		}
		rest = null;
		if (tables && TABLE_HEADER_RE.test(line)) {
			table = holdsSecretName(line);
			continue;
		}
		const find = table ? everyName : tellingName;
		let firstJoin: number | undefined;
		let wordless = 0;
		let length: number | undefined;
		for (let found = find(start); found && found.index < next; found = find(found.index + found[0].length)) {
			telling = true;
			const name = found[0];
			const end = found.index - start + name.length;
			const after = line.slice(end);
			const join = JOIN_RE.exec(after)?.[0];
			let bare: string | undefined;
			if (join === undefined && data) {
				firstJoin ??= line.search(/[:=]/u);
				if ((firstJoin === -1 || firstJoin > end) && !COMMENT_RE.test(line)) bare = BARE_JOIN_RE.exec(after)?.[0];
			}
			const at = end + (join ?? bare ?? "").length;
			if (join === undefined && bare === undefined) continue;
			length ??= line.trimEnd().length;
			const value = line.slice(at, length);
			if ((!table && !hides(name, value)) || namesVariable(value)) continue;
			let word: string | undefined;
			if (prose && join?.includes(":") && at >= wordless) {
				word = PROSE_VALUE_RE.exec(value)?.[0];
				// A later name in the same run of text finds no word either: read again from each, 60 KB of `password:` took 2 s.
				if (word === undefined && !/^<?https?:/u.test(value)) wordless = at + value.search(/\s|$/u);
			}
			// The scrub hides a value quoted on one line, but not one in triple quotes.
			if (!data && word === undefined && openQuote(value) === undefined && !TRIPLE_QUOTE_RE.test(value)) continue;
			if (!NO_VALUE_RE.test(value))
				hidden.set(i, hiddenFrom(line, at, word === undefined ? "" : value.slice(word.length)));
			rest = restOf(line, value, data);
			break;
		}
	}
	// A name that a pair gives is a telling one too.
	if (data && telling) hidePairs(text, limit, lines, hidden, yaml, hides);
	if (/\.[ct]sv$/iu.test(filePath)) hideColumns(lines, hidden, 0, /\.tsv$/iu.test(filePath) ? "\t" : ",");
	if (prose) {
		for (const [i, line] of lines.entries()) {
			const next = lines[i + 1] ?? "";
			if (line.includes("|") && next.includes("-") && /^[\s|:-]+$/u.test(next)) hideColumns(lines, hidden, i, "|");
		}
	}
	return {
		get hides() {
			return hidden.size > 0 || scrub(head) !== head;
		},
		line(index) {
			const own = lines[index] ?? "";
			const shown = hidden.get(index)?.show(scrub);
			if (shown !== undefined || index === 0) return shown ?? scrub(own);
			// The line above joins the scrub, for a name there whose value opens this one.
			const pair = scrub(`${lines[index - 1]}\n${own}`);
			return pair.slice(pair.indexOf("\n") + 1);
		},
		text: () => scrub(lines.map((line, i) => hidden.get(i)?.show((shown) => shown) ?? line).join("\n")),
	};
}

/** The arguments that hold text for a file, and those that hold further arguments, which a model may send as JSON text. */
const FILE_TEXT_ARGS: ReadonlySet<string> = new Set(["content", "oldText", "newText", "source"]);
const NESTED_ARGS: ReadonlySet<string> = new Set(["args", "edits", "cells", "steps"]);

/**
 * The arguments of a call with the secrets of the text it writes into a file hidden, by the rule of that write's diff. The
 * file is the one `path` names; an artifact, which has a `kind`, is Markdown without one, and any other text that names no
 * file is data. A reader that shows no more than `limit` characters of a text gets its start alone, and `other` maps every
 * string that is no such text. The tool runs with the arguments themselves, which stay as they are.
 */
export function hideFileSecrets(
	args: unknown,
	limit = Number.POSITIVE_INFINITY,
	other: Scrub = (text) => text,
): unknown {
	const hide = (value: unknown, key: string, filePath: string, depth: number): unknown => {
		if (depth > 32) return value;
		if (typeof value === "string") {
			if (NESTED_ARGS.has(key)) {
				try {
					const read: unknown = JSON.parse(value);
					const safe = JSON.stringify(hide(read, key, filePath, depth + 1));
					return safe === JSON.stringify(read) ? value : safe;
				} catch {
					// Not JSON: the tool refuses it, and it may still hold the text of a file.
				}
			} else if (!FILE_TEXT_ARGS.has(key)) return other(value);
			return hideTextSecrets(value, filePath, limit);
		}
		if (Array.isArray(value)) return value.map((item) => hide(item, key, filePath, depth + 1));
		if (!isRecord(value)) return value;
		const unnamed = typeof value.kind === "string" ? ".md" : filePath;
		const file = typeof value.path === "string" ? value.path : unnamed;
		return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, hide(item, name, file, depth + 1)]));
	};
	return hide(args, "", "", 0);
}

const ECHO = "\n\nReceived arguments:\n";
/** The piece of broken arguments a refusal shows around the fault, or the one the JSON parser quotes in its own message. */
const EXCERPT_RE =
	/( of the arguments:\n|\nWhat failed: (?:Unexpected token '.', )?(?=(?:\.{3})?"))(?:.*<<<HERE>>>)?.*?(?=\n(?:A string value|The name just|How to send it:))/su;
const GATEWAY_ECHO_RE = /( own arguments as args: )(\{.*\})(?=\. No capability was invoked)/gu;
const EDIT_QUOTE_RE = /((?:First missing line|closest: line \d+): )("(?:[^"\\]|\\.)*")/gu;
const EDITED_FILE_RE = / in (.+)\. The old ?[tT]ext must match/u;

/**
 * The text of a failed call with the secrets hidden that it repeats: the arguments a refusal echoes, by their own rule, and
 * the lines an `edit` did not find, where a lone `value: x` counts as a secret because the line that names it is not there.
 * Arguments that are no JSON cannot be judged, so their length alone stays. This is for a person or a program that reads the
 * result; the model and the session keep all of it, because the model has to repair its call.
 */
export function hideEchoedSecrets(text: string): string {
	let rest = text;
	if (rest.includes(" own arguments as args: ")) {
		rest = rest.replace(GATEWAY_ECHO_RE, (all, lead: string, json: string) => {
			const safe = mapJson(json, hideFileSecrets);
			return safe === null ? all : lead + safe;
		});
	}
	if (rest.includes("First missing line: ")) {
		const file = EDITED_FILE_RE.exec(rest)?.[1] ?? "";
		const hide = (line: unknown) => maskKeyedLines(`- name: PASSWORD\n  ${line}`, file).line(1).slice(2);
		rest = rest.replace(EDIT_QUOTE_RE, (_all, lead: string, quote: string) => lead + (mapJson(quote, hide) ?? quote));
	}
	let shown = "";
	for (let at = rest.indexOf(ECHO); at !== -1; at = rest.indexOf(ECHO)) {
		const head = rest.slice(0, at + ECHO.length);
		rest = rest.slice(head.length);
		const refused = head.lastIndexOf('Validation failed for tool "');
		const broken = head.lastIndexOf('Invalid arguments for tool "');
		if (refused !== broken) {
			const echo = refused > broken ? (/^\{(?:\n[\s\S]*?\n)?\}/u.exec(rest)?.[0] ?? "") : "";
			const safe = mapJson(echo, hideFileSecrets, 2);
			if (safe === null)
				return `${shown}${head.replace(EXCERPT_RE, "$1(not shown)")}(${rest.length} characters, not shown)`;
			shown += head + safe;
			rest = rest.slice(echo.length);
		} else shown += head;
	}
	return shown + rest;
}

/** JSON text with its value mapped, the same text when that changes nothing, or null for a text that is no JSON. */
function mapJson(json: string, map: (value: unknown) => unknown, indent?: number): string | null {
	try {
		const value: unknown = JSON.parse(json);
		const mapped = JSON.stringify(map(value), null, indent);
		return mapped === JSON.stringify(value, null, indent) ? json : mapped;
	} catch {
		return null;
	}
}

function hideTextSecrets(text: string, filePath: string, limit: number): string {
	const whole = redactMultilinePemBlocks(text.replace(/\r\n?/gu, "\n"));
	if (limit * 4 < whole.length) {
		// The cut may run through a secret no pattern then knows, so it has to stay far behind what is shown.
		const head = maskKeyedLines(whole, filePath, limit * 4).text();
		if (head.length >= limit * 2) return head;
	}
	const safe = maskKeyedLines(whole, filePath).text();
	return safe === whole ? text : safe;
}

/** Hide the cells under a secret header, down to the end of a CSV file or to the first line that is no Markdown table row. */
function hideColumns(
	lines: readonly string[],
	hidden: Map<number, HiddenLine>,
	header: number,
	separator: "," | "\t" | "|",
): void {
	const names =
		lines[header]?.split(separator).map((name) => name.trim().replace(/^["'`*_]+|(?<!["'`*_])["'`*_]+$/gu, "")) ?? [];
	if (!names.some((name) => hidesValue(name, ""))) return;
	const markdown = separator === "|";
	const marker = markdown ? ` ${HIDDEN} ` : HIDDEN;
	// A quoted or escaped separator moves the columns, so such rows go whole.
	const quoted = !markdown && lines.some((line) => line.includes('"'));
	for (let i = header + (markdown ? 2 : 1); i < lines.length; i += 1) {
		const line = lines[i] ?? "";
		if (markdown && !line.includes("|")) return;
		if (line.trim() === "") continue;
		const show = (scrub: Scrub): string => {
			if (quoted || line.includes("\\|")) return HIDDEN;
			const cells = line.split(separator);
			return cells
				.map((cell, col) => (cell.trim() !== "" && hidesValue(names[col] ?? "", cell.trim()) ? marker : scrub(cell)))
				.join(separator);
		};
		hidden.set(i, { from: 0, show });
	}
}

/** Values that say nothing: an entry added empty, or a flag. */
const PLAIN_VALUE_RE = /^(?:""|\{\}|\[\]|null|undefined|true|false)$/u;

/**
 * `doc`, which compares `before` with `after`, with the values of secret names hidden, or `doc` itself when it shows none.
 * Prose joins its lines into blocks, so prose that names a secret is compared line by line instead (`asCode`).
 */
export function hideKeyedSecrets(
	doc: DiffDocument,
	before: string,
	after: string,
	asCode: () => DiffDocument,
): DiffDocument {
	const { body } = doc;
	if (body.kind === "fallback") return doc;
	if (body.kind === "structured" || body.kind === "table") {
		const hides = nameRule(`${before}\n${after}`, true);
		let hidden = false;
		const show = (names: ReadonlyArray<string | undefined>, value: string): string => {
			if (PLAIN_VALUE_RE.test(value)) return value;
			const shown = names.some((name = "") => hides(name, value)) ? HIDDEN : maskKeyedLines(value, ".json").line(0);
			hidden ||= shown !== value;
			return shown;
		};
		const masked = body.kind === "structured" ? maskEntries(body, show) : maskCells(body, show);
		return hidden ? { ...doc, body: masked } : doc;
	}
	const sides = [before, after].map((text) => ({ lines: text.split("\n"), masked: maskKeyedLines(text, doc.filePath) }));
	if (body.kind === "prose" && !sides.some(({ masked }) => masked.hides)) return doc;
	const code = body.kind === "prose" ? asCode() : doc;
	if (code.body.kind !== "code") return code;
	let hidden = body.kind === "prose";
	const rows = code.body.rows.map((row): DiffCodeRow => {
		for (const [side, line] of [row.oldLine, row.newLine].entries()) {
			const text = line === undefined ? undefined : sides[side]?.masked.line(line - 1);
			if (line === undefined || text === undefined || text === sides[side]?.lines[line - 1]) continue;
			hidden = true;
			const { spans: _spans, lineCapped: _lineCapped, ...rest } = row;
			const capped = capDiffLine(text);
			return { ...rest, text: capped, ...(capped === text ? {} : { lineCapped: true }) };
		}
		return row;
	});
	return hidden ? { ...code, body: { ...code.body, rows } } : doc;
}

type Show = (names: ReadonlyArray<string | undefined>, value: string) => string;

/** A pair with each side shown, without the spans that mark words of a text this hid. */
function showPair<T extends { before?: string; after?: string; beforeSpans?: unknown; afterSpans?: unknown }>(
	pair: T,
	names: ReadonlyArray<string | undefined>,
	show: Show,
): T {
	const before = pair.before === undefined ? undefined : show(names, pair.before);
	const after = pair.after === undefined ? undefined : show(names, pair.after);
	if (before === pair.before && after === pair.after) return pair;
	const { beforeSpans: _before, afterSpans: _after, ...rest } = pair;
	return { ...rest, ...(before === undefined ? {} : { before }), ...(after === undefined ? {} : { after }) } as T;
}

function maskEntries(body: Extract<DiffBody, { kind: "structured" }>, show: Show): DiffBody {
	// Every key on the way down counts: a table named `secrets` holds nothing else.
	const keys = (path = ""): string[] => path.split(/[^\w-]+/u);
	return {
		...body,
		entries: body.entries.map((entry) => showPair(entry, [...keys(entry.path), ...keys(entry.fromPath)], show)),
	};
}

function maskCells(body: Extract<DiffBody, { kind: "table" }>, show: Show): DiffBody {
	// A header the change removed is in the first row only, where its text is the cell itself.
	const renamed = body.rows.find((row) => row.oldRow === 0)?.changes ?? [];
	const names = (col: number) => [body.headers[col], renamed.find((change) => change.col === col)?.before];
	return {
		...body,
		rows: body.rows.map((row) => ({
			...row,
			...(row.cells === undefined ? {} : { cells: row.cells.map((cell, col) => show(names(col), cell)) }),
			...(row.changes === undefined || row.oldRow === 0
				? {}
				: { changes: row.changes.map((change) => showPair(change, names(change.col), show)) }),
		})),
	};
}
