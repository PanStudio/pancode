// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The values a diff hides by the name they are given, such as `DB_PASSWORD=x`, before it leaves the person's own terminal
 * for an ACP client, a headless stream or the session ledger. `isSecretName` alone decides which names are secret.
 */

import { CODE_EXTENSION } from "../../core/test-paths.js";
import type { DiffBody, DiffCodeRow, DiffDocument } from "../../core/views/diff-model.js";
import { capDiffLine } from "../../core/views/diff-rows.js";
import { isSecretName, redactCommandOutputSecrets } from "../../lib/secrets/redact.js";
import { isEnvReference, redactSecretString } from "../../lib/secrets/redaction.js";

const HIDDEN = "[redacted:assignment]";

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
function hidesValue(name: string, value: string): boolean {
	return isSecretName(name) || (!/^\d+(?![\w.-])/u.test(value) && isSecretName(name.replace(/s$/u, "")));
}

const NAME_RE = /[\w.-]+/gu;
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

const scrub = (text: string): string => redactCommandOutputSecrets(redactSecretString(text));
const indentOf = (line: string): number => /^\s*(?:-\s+)*/u.exec(line)?.[0].length ?? 0;
const depthOf = (text: string): number => (text.match(/[[{(]/gu)?.length ?? 0) - (text.match(/[\])}]/gu)?.length ?? 0);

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
			(value === "" && /^\s*(?:-(?:\s|$)|["'][^:]*$)/u.test(next) && /^\s*/u.exec(next)?.[0].length === indent);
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

/** Which names in `text` are secret. A Kubernetes Secret holds nothing but secrets under its `data` and `stringData`. */
function nameRule(text: string, data: boolean): (name: string, value: string) => boolean {
	if (!data || !KUBERNETES_SECRET_RE.test(text)) return hidesValue;
	return (name, value) => name === "data" || name === "stringData" || hidesValue(name, value);
}

export interface MaskedLines {
	/** Whether a line anywhere in the text hides a value. */
	readonly hides: boolean;
	/** The line at a 0-based index with its secrets hidden. */
	line(index: number): string;
}

/**
 * Hide every value `text` gives to a secret name, line for line. The whole file is read, because a value may sit lines
 * below its name, but only a line that is asked for is scrubbed: a diff shows few lines of a large file.
 */
export function maskKeyedLines(text: string, filePath = ""): MaskedLines {
	const lines = text.split("\n");
	const hidden = new Map<number, () => string>();
	const data = isDataFile(filePath);
	const prose = PROSE.test(filePath);
	const hides = nameRule(text, data);
	const tables = data && !/\.(?:json\w?|ya?ml)$/iu.test(filePath);
	let table = false;
	let rest: Rest | null = null;
	for (const [i, line] of lines.entries()) {
		const state = rest?.(line) ?? "over";
		if (state !== "over") {
			if (!NO_VALUE_RE.test(line.trim())) hidden.set(i, () => `${/^\s*/u.exec(line)?.[0]}${HIDDEN}`);
			if (state === "last") rest = null;
			continue;
		}
		rest = null;
		if (tables && TABLE_HEADER_RE.test(line)) {
			table = holdsSecretName(line);
			continue;
		}
		const firstJoin = line.search(/[:=]/u);
		let wordless = 0;
		const length = line.trimEnd().length;
		for (const { 0: name, index } of line.matchAll(NAME_RE)) {
			const end = index + name.length;
			const after = line.slice(end);
			const join = JOIN_RE.exec(after)?.[0];
			const bare =
				join === undefined && data && (firstJoin === -1 || firstJoin > end) && !COMMENT_RE.test(line)
					? BARE_JOIN_RE.exec(after)?.[0]
					: undefined;
			const at = end + (join ?? bare ?? "").length;
			const value = line.slice(at, length);
			if (join === undefined && bare === undefined) continue;
			if (!table && !hides(name, value)) continue;
			if (value.startsWith("$") || value.startsWith('"$')) {
				if (isEnvReference(value.replace(/[,;]$/u, ""))) continue;
			}
			let word: string | undefined;
			if (prose && join?.includes(":") && at >= wordless) {
				word = PROSE_VALUE_RE.exec(value)?.[0];
				// A later name in the same run of text finds no word either: read again from each, 60 KB of `password:` took 2 s.
				if (word === undefined && !/^<?https?:/u.test(value)) wordless = at + value.search(/\s|$/u);
			}
			// The scrub hides a value quoted on one line, but not one in triple quotes.
			if (!data && word === undefined && openQuote(value) === undefined && !TRIPLE_QUOTE_RE.test(value)) continue;
			if (!NO_VALUE_RE.test(value)) {
				const tail = word === undefined ? "" : value.slice(word.length);
				hidden.set(i, () => `${scrub(line.slice(0, at))}${HIDDEN}${scrub(tail)}`);
			}
			rest = restOf(line, value, data);
			break;
		}
	}
	if (/\.[ct]sv$/iu.test(filePath)) hideColumns(lines, hidden, 0, /\.tsv$/iu.test(filePath) ? "\t" : ",");
	if (prose) {
		for (const [i, line] of lines.entries()) {
			const next = lines[i + 1] ?? "";
			if (line.includes("|") && next.includes("-") && /^[\s|:-]+$/u.test(next)) hideColumns(lines, hidden, i, "|");
		}
	}
	return {
		get hides() {
			return hidden.size > 0 || scrub(text) !== text;
		},
		line(index) {
			const own = lines[index] ?? "";
			const shown = hidden.get(index)?.();
			if (shown !== undefined || index === 0) return shown ?? scrub(own);
			// The line above joins the scrub, for a name there whose value opens this one.
			const pair = scrub(`${lines[index - 1]}\n${own}`);
			return pair.slice(pair.indexOf("\n") + 1);
		},
	};
}

/** Hide the cells under a secret header, down to the end of a CSV file or to the first line that is no Markdown table row. */
function hideColumns(
	lines: readonly string[],
	hidden: Map<number, () => string>,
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
		hidden.set(i, () => {
			if (quoted || line.includes("\\|")) return HIDDEN;
			const cells = line.split(separator);
			return cells
				.map((cell, col) => (cell.trim() !== "" && hidesValue(names[col] ?? "", cell.trim()) ? marker : scrub(cell)))
				.join(separator);
		});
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
