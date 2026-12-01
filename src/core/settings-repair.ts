// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Explicit scalar repairs splice parsed source ranges so comments, key order,
 * blank lines and flow style stay byte for byte what the operator wrote.
 */

import { existsSync, readFileSync } from "node:fs";
import type { Pair, Scalar } from "yaml";
import { isMap, isNode, isScalar, isSeq, parseDocument, parse as parseYaml, visit } from "yaml";
import { settingsPath, settingsReadPath, validateSettingsFile, withSettingsLock } from "./config.js";
import { SETTINGS_FILE_MODE } from "./defaults.js";
import { safeResourceWrite } from "./safe-resource-write.js";
import { findYamlPair } from "./settings-document.js";
import type { SettingsScalarRepair } from "./settings-issues.js";
import { validateSettings } from "./settings-validate.js";
import { detectIndentSeq } from "./yaml-preserve.js";

export interface SettingsRepairResult {
	rewritten: SettingsScalarRepair[];
	/** Paths whose value the file's text cannot be edited for safely (an alias, an anchor, a tag). */
	skipped: string[];
}

export interface UnknownSettingsKeyEntry {
	path: string;
	line?: number;
	preview?: string;
}

export interface UnknownSettingsKeyRepairResult {
	removed: UnknownSettingsKeyEntry[];
	skipped: string[];
}

/**
 * Walk a validator path (`fleet.profiles.fast.thinkingLevel`, `connections[0].x`) down
 * the parsed document. Keys may themselves contain dots, so every key that
 * prefixes the rest of the path is tried before giving up.
 */
function findNode(node: unknown, path: string): unknown {
	if (path === "") return node;
	if (isMap(node)) {
		for (const pair of node.items) {
			const key = isScalar(pair.key) ? String(pair.key.value) : String(pair.key);
			if (path === key) return findNode(pair.value, "");
			for (const separator of [".", "["]) {
				if (!path.startsWith(`${key}${separator}`)) continue;
				const found = findNode(pair.value, path.slice(separator === "." ? key.length + 1 : key.length));
				if (found !== null) return found;
			}
		}
		return null;
	}
	if (isSeq(node)) {
		const match = /^\[(\d+)\](?:\.(.*))?$/u.exec(path);
		if (match === null) return null;
		return findNode(node.items[Number(match[1])], match[2] ?? "");
	}
	return null;
}

function editableScalar(
	node: unknown,
	expected: boolean | string,
): node is Scalar<boolean | string> & { range: [number, number, number] } {
	return (
		isScalar(node) &&
		node.value === expected &&
		node.tag === undefined &&
		node.anchor === undefined &&
		Array.isArray(node.range)
	);
}

/**
 * Quoted replacements keep YAML 1.1 tools from reading on/off strings back
 * as booleans. The settings lock prevents a repair from replacing newer edits.
 * Nothing is written unless the edited text validates with none of the
 * rewritten paths still coerced.
 */
export function repairSettingsCoercions(additional: SettingsScalarRepair[] = []): SettingsRepairResult {
	const path = settingsPath();
	if (!existsSync(path)) return { rewritten: [], skipped: [] };
	return withSettingsLock(() => {
		const validation = validateSettingsFile();
		const repairs = [...additional, ...validation.coercions];
		if (repairs.length === 0) return { rewritten: [], skipped: [] };
		const text = readFileSync(path, "utf8");
		const document = parseDocument(text);
		const edits: Array<{ start: number; end: number; repair: SettingsScalarRepair }> = [];
		const skipped: string[] = [];
		for (const repair of repairs) {
			const node = findNode(document.contents, repair.path);
			if (!editableScalar(node, repair.from)) {
				skipped.push(repair.path);
				continue;
			}
			edits.push({ start: node.range[0], end: node.range[1], repair });
		}
		// Splice from the end so earlier offsets stay valid.
		let next = text;
		for (const edit of edits.sort((a, b) => b.start - a.start)) {
			next = `${next.slice(0, edit.start)}${JSON.stringify(edit.repair.to)}${next.slice(edit.end)}`;
		}
		if (next === text) return { rewritten: [], skipped };
		const checked = validateSettings(parseYaml(next));
		const remaining = new Set([
			...checked.coercions.map((entry) => entry.path),
			...checked.issues.map((issue) => issue.path),
		]);
		if (edits.some((edit) => remaining.has(edit.repair.path))) {
			return { rewritten: [], skipped: [...skipped, ...edits.map((edit) => edit.repair.path)] };
		}
		// A repair that makes a loading file fail to load strands the home, so it writes nothing.
		const known = new Set(validation.issues.map((issue) => issue.path));
		if (checked.issues.some((issue) => !known.has(issue.path))) {
			return { rewritten: [], skipped: [...skipped, ...edits.map((edit) => edit.repair.path)] };
		}
		safeResourceWrite(path, next, { encoding: "utf8", mode: SETTINGS_FILE_MODE });
		return { rewritten: edits.map((edit) => edit.repair), skipped };
	});
}

function pairHasAnchor(pair: Pair<unknown, unknown>): boolean {
	let anchored = false;
	const check = (root: unknown): void => {
		if (!isNode(root)) return;
		visit(root, {
			Node(_key, node) {
				if ("anchor" in node && node.anchor !== undefined) {
					anchored = true;
					return visit.BREAK;
				}
				return undefined;
			},
		});
	};
	check(pair.key);
	if (!anchored) check(pair.value);
	return anchored;
}

function previewYamlValue(value: unknown): string | undefined {
	if (!isNode(value)) return undefined;
	try {
		const text = JSON.stringify(value.toJSON());
		if (text === undefined) return undefined;
		return text.length > 60 ? `${text.slice(0, 57)}...` : text;
	} catch {
		return undefined;
	}
}

/** Read-only list of unknown keys currently in user `settings.yaml`, with line numbers and value previews. */
export function listUnknownSettingsKeys(): { file: string; keys: UnknownSettingsKeyEntry[] } {
	const file = settingsReadPath();
	if (!existsSync(file)) return { file, keys: [] };
	const validation = validateSettingsFile();
	const unknowns = validation.issues.filter((issue) => issue.unknownKey === true);
	if (unknowns.length === 0) return { file, keys: [] };
	let contents: unknown = null;
	try {
		contents = parseDocument(readFileSync(file, "utf8")).contents;
	} catch {
		// Unparseable text yields no previews; line numbers from validation still apply.
	}
	return {
		file,
		keys: unknowns.map((issue) => {
			const hit = contents !== null ? findYamlPair(contents, issue.path) : null;
			const preview = hit ? previewYamlValue(hit.pair.value) : undefined;
			return {
				path: issue.path,
				...(issue.line !== undefined ? { line: issue.line } : {}),
				...(preview !== undefined ? { preview } : {}),
			};
		}),
	};
}

/**
 * Remove every unknown key from user `settings.yaml` while preserving comments and layout.
 * Re-validates before writing so an edit that breaks an alias or introduces a new schema issue writes nothing.
 */
export function removeUnknownSettingsKeys(): UnknownSettingsKeyRepairResult {
	const path = settingsPath();
	if (!existsSync(path)) return { removed: [], skipped: [] };
	return withSettingsLock(() => {
		const validation = validateSettingsFile();
		const unknowns = validation.issues.filter((issue) => issue.unknownKey === true);
		if (unknowns.length === 0) return { removed: [], skipped: [] };
		const text = readFileSync(path, "utf8");
		const document = parseDocument(text);
		if (document.errors.length > 0) return { removed: [], skipped: unknowns.map((issue) => issue.path) };
		const removed: UnknownSettingsKeyEntry[] = [];
		const skipped: string[] = [];
		for (const issue of unknowns) {
			const hit = findYamlPair(document.contents, issue.path);
			if (hit === null || pairHasAnchor(hit.pair)) {
				skipped.push(issue.path);
				continue;
			}
			hit.parent.items.splice(hit.index, 1);
			removed.push({ path: issue.path, ...(issue.line !== undefined ? { line: issue.line } : {}) });
		}
		if (removed.length === 0) return { removed: [], skipped };
		const next = document.toString({ indentSeq: detectIndentSeq(text), lineWidth: 0 });
		if (next === text) return { removed: [], skipped };
		let parsedNext: unknown;
		try {
			parsedNext = parseYaml(next, { maxAliasCount: 100 }) ?? {};
		} catch {
			return { removed: [], skipped: [...skipped, ...removed.map((entry) => entry.path)] };
		}
		const checked = validateSettings(parsedNext);
		const removedPaths = new Set(removed.map((entry) => entry.path));
		if (checked.issues.some((issue) => removedPaths.has(issue.path))) {
			return { removed: [], skipped: [...skipped, ...removed.map((entry) => entry.path)] };
		}
		const known = new Set(validation.issues.map((issue) => issue.path));
		if (checked.issues.some((issue) => !known.has(issue.path))) {
			return { removed: [], skipped: [...skipped, ...removed.map((entry) => entry.path)] };
		}
		safeResourceWrite(path, next, { encoding: "utf8", mode: SETTINGS_FILE_MODE });
		return { removed, skipped };
	});
}
