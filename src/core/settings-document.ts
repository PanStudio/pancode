// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readFileSync } from "node:fs";
import type { Pair, YAMLMap } from "yaml";
import { isMap, isNode, isScalar, isSeq, LineCounter, parseDocument, parse as parseYaml } from "yaml";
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

interface Kept {
	text: string;
	document: unknown;
}

/** User and project layers of one workspace; a process that walks many homes just reparses. */
const MAX_KEPT = 16;

const kept = new Map<string, Kept>();

/** Read and parse `path`. The two failures stay distinct because they point at different repairs. */
export function readSettingsDocument(path: string): SettingsDocumentRead {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		return { kind: "unreadable", error };
	}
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

/**
 * Walk a validator path (`fleet.default.node`, `connections[0].foo`, `models.llama-3.1-8b.bad`) to the YAML map pair
 * that defines its leaf key. Keys may contain dots, so every prefix matching an actual map key is tried.
 */
export function findYamlPair(
	node: unknown,
	path: string,
): { parent: YAMLMap<unknown, unknown>; index: number; pair: Pair<unknown, unknown> } | null {
	if (path === "") return null;
	if (isMap(node)) {
		for (let index = 0; index < node.items.length; index += 1) {
			const pair = node.items[index];
			if (!pair) continue;
			const key = isScalar(pair.key) ? String(pair.key.value) : String(pair.key);
			if (path === key) return { parent: node, index, pair };
			for (const separator of [".", "["]) {
				if (!path.startsWith(`${key}${separator}`)) continue;
				const found = findYamlPair(pair.value, path.slice(separator === "." ? key.length + 1 : key.length));
				if (found !== null) return found;
			}
		}
		return null;
	}
	if (isSeq(node)) {
		const match = /^\[(\d+)\](?:\.(.*))?$/u.exec(path);
		if (match === null || !match[2]) return null;
		return findYamlPair(node.items[Number(match[1])], match[2]);
	}
	return null;
}

function findYamlOffset(node: unknown, path: string): number | null {
	const pairHit = findYamlPair(node, path);
	if (pairHit !== null) {
		if (isNode(pairHit.pair.key) && Array.isArray(pairHit.pair.key.range)) return pairHit.pair.key.range[0];
		if (isNode(pairHit.pair.value) && Array.isArray(pairHit.pair.value.range)) return pairHit.pair.value.range[0];
		return null;
	}
	// Fallback for sequence-item paths such as `turnControl.hooks[0]`.
	const walk = (current: unknown, rest: string): number | null => {
		if (rest === "") return isNode(current) && Array.isArray(current.range) ? current.range[0] : null;
		if (isMap(current)) {
			for (const pair of current.items) {
				const key = isScalar(pair.key) ? String(pair.key.value) : String(pair.key);
				if (rest === key) return walk(pair.value, "");
				for (const separator of [".", "["]) {
					if (!rest.startsWith(`${key}${separator}`)) continue;
					const hit = walk(pair.value, rest.slice(separator === "." ? key.length + 1 : key.length));
					if (hit !== null) return hit;
				}
			}
			return null;
		}
		if (isSeq(current)) {
			const match = /^\[(\d+)\](?:\.(.*))?$/u.exec(rest);
			if (match === null) return null;
			return walk(current.items[Number(match[1])], match[2] ?? "");
		}
		return null;
	};
	return walk(node, path);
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
	const lineCounter = new LineCounter();
	let contents: unknown;
	try {
		contents = parseDocument(text, { lineCounter }).contents;
	} catch {
		// Unparseable text already produces a syntax issue with its own line and column.
		return [...issues];
	}
	return issues.map((issue) => {
		if ((issue.kind ?? "schema") !== "schema" || issue.path === "(root)") return issue;
		const offset = findYamlOffset(contents, issue.path);
		if (offset === null) return issue;
		const pos = lineCounter.linePos(offset);
		return { ...issue, file, line: pos.line };
	});
}
