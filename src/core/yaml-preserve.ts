// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Render a new value into an existing YAML document without rewriting the
 * parts that did not change. Settings writers produce a whole plain object;
 * re-stringifying it re-indented lists, folded long strings and turned the
 * quoted `'on'` of a YAML 1.1 file into a bare `on` (p6/R1: 100+ diff lines
 * for a 5-line change). Here the delta between the saved document and the
 * new value is applied to the parsed Document node by node, so untouched
 * nodes keep their quoting, comments, blank lines and flow style.
 */

import { isDeepStrictEqual } from "node:util";
import type { Alias, CST, Node, YAMLMap, YAMLSeq } from "yaml";
import {
	Composer,
	Document,
	isCollection,
	isMap,
	isNode,
	isPair,
	isScalar,
	isSeq,
	Lexer,
	Parser,
	parse,
	visit,
} from "yaml";
import { isRecord } from "./type-guards.js";

/** Scalars a YAML 1.1 reader would resolve to a boolean. */
const YAML11_BOOLEAN = /^(?:y|yes|n|no|on|off|true|false)$/iu;

interface RenderOptions {
	indentSeq: boolean;
	lineWidth: number;
}

/**
 * Lists under a key sit at the key's indent in some files and one level in under
 * it in others, and a document renders with a single choice. The majority of
 * the file's own lists decides it so the fewest lines move.
 */
function detectIndentSeq(text: string | null): boolean {
	if (text === null) return true;
	let indented = 0;
	let flush = 0;
	for (const match of text.matchAll(/^( *)[^\s#-][^\n]*:[ \t]*(?:#[^\n]*)?\n(?:[ \t]*(?:#[^\n]*)?\n)*( *)- /gmu)) {
		const depth = (match[2]?.length ?? 0) - (match[1]?.length ?? 0);
		if (depth > 0) indented += 1;
		else if (depth === 0) flush += 1;
	}
	return indented >= flush;
}

/** Quote strings that YAML 1.1 tools would read back as booleans. */
function protectStrings<T extends Node | null>(node: T): T {
	visit(node, {
		Scalar(_key, scalar) {
			if (typeof scalar.value === "string" && YAML11_BOOLEAN.test(scalar.value)) scalar.type = "QUOTE_SINGLE";
		},
	});
	return node;
}

function freshText(next: unknown, options: RenderOptions): string {
	const document = new Document(next, { aliasDuplicateObjects: false });
	protectStrings(document.contents);
	return document.toString(options);
}

const joinComments = (...comments: unknown[]): string => comments.filter(Boolean).join("\n");

/** A node for `value` with the comments of the node it replaces. */
function createNode(document: Document, value: unknown, replaced?: unknown): Node {
	// A file with aliases reads as shared objects; by default each of those would be written as a new anchor.
	const node = protectStrings(document.createNode(value, { aliasDuplicateObjects: false }));
	if (!isNode(replaced)) return node;
	const { commentBefore, comment } = replaced;
	// A comment beside a value would end up below a list or map, and one below a list beside the value: it goes above.
	if (isCollection(node) === isCollection(replaced)) return Object.assign(node, { commentBefore, comment });
	return Object.assign(node, { commentBefore: joinComments(commentBefore, comment) });
}

function setNode(document: Document, path: ReadonlyArray<string | number>, value: unknown): void {
	const existing = document.getIn(path, true);
	// A scalar keeps its comment and quote style when only its value moves.
	if (isScalar(existing) && (value === null || ["string", "number", "boolean"].includes(typeof value))) {
		existing.value = value;
		delete existing.tag;
		if (typeof value === "string" && YAML11_BOOLEAN.test(value)) existing.type = "QUOTE_SINGLE";
		return;
	}
	document.setIn(path, createNode(document, value, existing));
}

/**
 * The index in `before` of each entry of `after`, or -1 for a new one. Its id or its whole value finds it; an entry
 * with neither is the one at the same place, changed, unless that one is still in the list.
 */
function matchEntries(before: readonly unknown[], after: readonly unknown[]): number[] {
	const free = new Map(before.entries());
	const found = after.map((entry) => {
		for (const [index, old] of free) {
			const sameId = isRecord(old) && isRecord(entry) && typeof old.id === "string" && old.id === entry.id;
			if ((sameId || isDeepStrictEqual(old, entry)) && free.delete(index)) return index;
		}
		return -1;
	});
	return found.map((index, place) => (index < 0 && free.delete(place) ? place : index));
}

/**
 * A removed entry takes the comment above it along, but not what a blank line sets apart from it. The comment above the
 * first entry may speak for all of them: it stays unless the next entry has its own, and at the top of the file always.
 */
function keepSharedComments(parent: YAMLMap | YAMLSeq, before: readonly unknown[], path: readonly unknown[]): void {
	const head = (entry: unknown) => (isPair(entry) ? entry.key : entry) as Node | undefined;
	const [first, next] = [head(before[0]), head(parent.items[0])];
	if (first && next && first !== next) {
		next.spaceBefore = false;
		// The comment above a list entry that is a map is that entry's, not its first key's.
		if (next.commentBefore && typeof path.at(-1) !== "number") {
			first.commentBefore = joinComments(parent.commentBefore, first.commentBefore);
			parent.commentBefore = null;
		}
	}
	let kept = "";
	for (const entry of before) {
		const node = head(entry) as Node;
		const comment = node.commentBefore ?? "";
		if ((parent.items as unknown[]).includes(entry)) {
			node.commentBefore = joinComments(kept, comment);
			kept = "";
		} else if (path.length === 0 && node === first) kept = comment;
		else kept = joinComments(kept, /^.*\n(?=\n|$)/su.exec(comment)?.[0]);
	}
	parent.comment = joinComments(kept, parent.comment);
}

function applyDelta(document: Document, path: ReadonlyArray<string | number>, before: unknown, after: unknown): void {
	if (isDeepStrictEqual(before, after)) return;
	const node = path.length === 0 ? document.contents : document.getIn(path, true);
	const items = isMap(node) || isSeq(node) ? [...node.items] : [];
	if (isRecord(before) && isRecord(after) && isMap(node)) {
		for (const key of Object.keys(before)) if (!Object.hasOwn(after, key)) node.delete(key);
		keepSharedComments(node, items, path);
		for (const [key, value] of Object.entries(after)) {
			if (Object.hasOwn(before, key)) applyDelta(document, [...path, key], before[key], value);
			else setNode(document, [...path, key], value);
		}
		return;
	}
	if (Array.isArray(before) && Array.isArray(after) && isSeq(node)) {
		const from = matchEntries(before, after);
		node.items = from.map((index, place) => (index < 0 ? createNode(document, after[place]) : items[index]));
		keepSharedComments(node, items, path);
		for (const [place, index] of from.entries()) {
			if (index >= 0) applyDelta(document, [...path, place], before[index], after[place]);
		}
		return;
	}
	setNode(document, path, after);
}

/** Cut off what follows the last comment deeper than `indent`, and its line end. */
function cutBelow(parts: CST.SourceToken[], indent: number, from = 0): CST.SourceToken[] {
	let end = from;
	for (const [index, part] of parts.entries()) if (part.type === "comment" && part.indent > indent) end = index + 2;
	return parts.splice(end);
}

/**
 * Give each comment to the entry it was written for, and return those that belong below `token`. The parser keeps all
 * that follows an empty or commented-out key with that key, the header of the next section included, and holds the
 * comments beside a section's name and above its first entry as one.
 */
function settleComments(token: CST.Token | undefined, parentIndent: number): CST.SourceToken[] {
	if (token?.type !== "block-map" && token?.type !== "block-seq") return [];
	const items: Array<(CST.BlockMap | CST.BlockSequence)["items"][number]> = token.items;
	for (const [index, { key, sep = [], value }] of items.entries()) {
		const line = sep.findIndex((part) => part.type === "newline");
		const below = value ? settleComments(value, token.indent) : cutBelow(sep, token.indent, line + 1 || sep.length);
		if (below.length > 0 && index + 1 === items.length) items.push({ start: [] });
		items[index + 1]?.start.unshift(...below);
		if (value && key?.type === "scalar" && sep[line - 1]?.type === "comment") key.end = sep.splice(line - 2, 2);
	}
	const last = items.at(-1);
	return last && !last.value && !last.sep ? cutBelow(last.start, parentIndent) : [];
}

/**
 * YAML text for `next`, edited into `existing` when that text parses cleanly
 * as a mapping or holds only comments. An absent, unparseable or non-mapping document is
 * rendered fresh, under the comments it had. A byte order mark and the file's line ending stay.
 */
export function renderYamlPreservingLayout(existing: string | null | undefined, next: unknown): string {
	const bom = existing?.startsWith("\uFEFF") ? "\uFEFF" : "";
	const lines = existing?.slice(bom.length).replace(/\r\n/gu, "\n") ?? "";
	const rendered = renderInto(lines.trim().length > 0 ? lines : null, next);
	// The line ending most of the file uses, for a file that mixes both.
	const crlf = (existing?.length ?? 0) - bom.length - lines.length;
	return `${bom}${crlf * 2 > lines.split("\n").length - 1 ? rendered.replace(/\n/gu, "\r\n") : rendered}`;
}

function renderInto(text: string | null, next: unknown): string {
	const options: RenderOptions = { indentSeq: detectIndentSeq(text), lineWidth: 0 };
	if (text === null) return freshText(next, options);
	const tokens = [...new Parser().parse(text)];
	for (const token of tokens) if (token.type === "document") settleComments(token.value, -1);
	const [document, second]: Iterable<Document> = new Composer().compose(tokens, true, text.length);
	if (document && !second && document.errors.length === 0 && isRecord(next)) {
		const before = document.toJS() ?? {};
		if (!isMap(document.contents)) document.contents = createNode(document, {}, document.contents);
		const aliases = new Map<Alias, unknown>();
		visit(document, { Alias: (_key, alias) => void aliases.set(alias, alias.resolve(document)?.toJS(document)) });
		applyDelta(document, [], before, next);
		// An alias whose anchor went or changed is written out as the value it had.
		visit(document, {
			Alias(_key, alias) {
				const value = aliases.get(alias);
				if (!isDeepStrictEqual(alias.resolve(document)?.toJS(document), value)) return createNode(document, value, alias);
			},
		});
		const rendered = document.toString(options);
		if (isDeepStrictEqual(parse(rendered), next)) return rendered;
	}
	const comments = [...new Lexer().lex(text)].filter((lexeme) => lexeme.startsWith("#"));
	return [...comments, freshText(next, options)].join("\n");
}
