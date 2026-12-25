// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync, readFileSync } from "node:fs";
import type { Pair, YAMLMap } from "yaml";
import { isMap, isNode, isScalar, isSeq, LineCounter, parseDocument, parse as parseYaml } from "yaml";
import { brokenLink } from "./broken-link.js";
import type { SettingsIssue } from "./settings-issues.js";

/**
 * The parsed YAML of a settings file, parsed once per content.
 *
 * Settings have many readers and no shared snapshot below the config domain: one interactive boot parsed the same
 * user file about 35 times, 8 ms each on a real home, most of them from code that only wanted one flag. The parse is
 * a pure function of the text, so each read still reads the file (tens of microseconds) and reuses the document only
 * when the text is byte-for-byte what was parsed last time. Every reader gets its own copy. Validation still runs per
 * read, because it also depends on what the process has registered by then.
 */
export type SettingsDocumentRead =
	| { kind: "parsed"; document: unknown; text: string }
	| { kind: "unreadable"; error: unknown }
	| { kind: "invalid"; error: unknown };

export type SettingsTextRead =
	| { kind: "ok"; text: string }
	| { kind: "missing" }
	| { kind: "unreadable"; error: unknown };

interface Kept {
	text: string;
	document: unknown;
}

/** User and project layers of one workspace; a process that walks many homes just reparses. */
const MAX_KEPT = 16;

const kept = new Map<string, Kept>();

/** Read `path` as UTF-8, distinguishing an absent file from an unreadable one. */
export function readSettingsText(path: string): SettingsTextRead {
	try {
		return { kind: "ok", text: readFileSync(path, "utf8") };
	} catch (error) {
		const link = brokenLink(path);
		if (link === null && !existsSync(path)) return { kind: "missing" };
		return { kind: "unreadable", error: link ?? error };
	}
}

/** Parse already-read settings YAML text, reusing the cached AST when `(path, text)` matches. */
export function parseSettingsText(path: string, text: string): SettingsDocumentRead {
	const hit = kept.get(path);
	if (hit?.text === text) return { kind: "parsed", document: structuredClone(hit.document), text };
	let document: unknown;
	try {
		// The hub default, stated because a settings file is untrusted input in a project layer.
		document = parseYaml(text, { maxAliasCount: 100 });
	} catch (error) {
		return { kind: "invalid", error };
	}
	kept.delete(path);
	kept.set(path, { text, document: structuredClone(document) });
	const oldest = kept.keys().next();
	if (kept.size > MAX_KEPT && !oldest.done) kept.delete(oldest.value);
	return { kind: "parsed", document, text };
}

/** Read and parse `path`. The two failures stay distinct because they point at different repairs. */
export function readSettingsDocument(path: string): SettingsDocumentRead {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		return { kind: "unreadable", error };
	}
	return parseSettingsText(path, text);
}

interface YamlPathTarget {
	node: unknown;
	pair?: { parent: YAMLMap<unknown, unknown>; index: number; pair: Pair<unknown, unknown> };
}

/**
 * Walk a validator path (`fleet.worktrees.root`, `connections[0].foo`, `turnControl.hooks[0]`,
 * `models.llama-3.1-8b.bad`) in a parsed YAML Document, returning the target value node plus,
 * for a map leaf, its owning map, index and Pair. Keys may contain dots, so every prefix
 * matching an actual map key is tried.
 */
export function findYamlTarget(node: unknown, path: string): YamlPathTarget | null {
	if (path === "") return { node };
	if (isMap(node)) {
		for (let index = 0; index < node.items.length; index += 1) {
			const pair = node.items[index];
			if (!pair) continue;
			const key = isScalar(pair.key) ? String(pair.key.value) : String(pair.key);
			if (path === key) return { node: pair.value, pair: { parent: node, index, pair } };
			for (const separator of [".", "["]) {
				if (!path.startsWith(`${key}${separator}`)) continue;
				const found = findYamlTarget(pair.value, path.slice(separator === "." ? key.length + 1 : key.length));
				if (found !== null) return found;
			}
		}
		return null;
	}
	if (isSeq(node)) {
		const match = /^\[(\d+)\](?:\.(.*))?$/u.exec(path);
		if (match === null) return null;
		return findYamlTarget(node.items[Number(match[1])], match[2] ?? "");
	}
	return null;
}

function findYamlOffset(node: unknown, path: string): number | null {
	const target = findYamlTarget(node, path);
	if (target === null) return null;
	if (target.pair && isNode(target.pair.pair.key) && Array.isArray(target.pair.pair.key.range)) {
		return target.pair.pair.key.range[0];
	}
	return isNode(target.node) && Array.isArray(target.node.range) ? target.node.range[0] : null;
}

/**
 * Parse `text` once into a line-number lookup by validator path. Returns null when `text` cannot be parsed.
 */
export function createYamlLineLocator(text: string): ((path: string) => number | undefined) | null {
	const lineCounter = new LineCounter();
	let contents: unknown;
	try {
		contents = parseDocument(text, { lineCounter }).contents;
	} catch {
		// Unparseable text already produces a syntax issue with its own line and column.
		return null;
	}
	return (path: string): number | undefined => {
		if (path === "(root)") return undefined;
		const offset = findYamlOffset(contents, path);
		return offset === null ? undefined : lineCounter.linePos(offset).line;
	};
}

/**
 * Attach 1-based line numbers from `text` to schema issues so startup errors name the exact file and line.
 * Only parses the AST when there are issues to locate, keeping the valid read path untouched.
 */
export function attachSettingsIssueLocations<T extends Pick<SettingsIssue, "path" | "kind" | "file" | "line">>(
	issues: ReadonlyArray<T>,
	file: string,
	text: string,
): T[] {
	if (issues.length === 0) return [];
	const locate = createYamlLineLocator(text);
	if (locate === null) return [...issues];
	return issues.map((issue) => {
		if ((issue.kind ?? "schema") !== "schema") return issue;
		const line = locate(issue.path);
		return line === undefined ? issue : { ...issue, file, line };
	});
}
