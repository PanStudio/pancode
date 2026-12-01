// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Explicit scalar repairs splice parsed source ranges so comments, key order,
 * blank lines and flow style stay byte for byte what the operator wrote.
 */

import { existsSync, lstatSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Pair, Scalar, YAMLMap } from "yaml";
import { isMap, isNode, isScalar, isSeq, parseDocument, parse as parseYaml, visit } from "yaml";
import { settingsPath, settingsReadPath, validateSettingsFile, withSettingsLock } from "./config.js";
import { SETTINGS_FILE_MODE } from "./defaults.js";
import { pancodeProjectRoot } from "./project-root.js";
import { safeResourceWrite } from "./safe-resource-write.js";
import { attachSettingsIssueLocations, findYamlTarget, readSettingsDocument } from "./settings-document.js";
import type { SettingsIssue, SettingsScalarRepair } from "./settings-issues.js";
import { validateSettings } from "./settings-validate.js";
import { withStateFileLockSync } from "./state-file-lock.js";
import { captureProjectSurface, recordProjectSurfaceTrust } from "./workspace-trust.js";

export interface SettingsRepairResult {
	rewritten: SettingsScalarRepair[];
	/** Paths whose value the file's text cannot be edited for safely (an alias, an anchor, a tag). */
	skipped: string[];
}

export interface UnknownSettingsKeyEntry {
	path: string;
	line?: number;
}

export interface UnknownSettingsKeyRepairResult {
	removed: UnknownSettingsKeyEntry[];
	skipped: string[];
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
			const node = findYamlTarget(document.contents, repair.path)?.node ?? null;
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

/** Resolve the workspace's tracked `.pancode/settings.yaml` through `pancodeProjectRoot`. */
export function projectSettingsFilePath(cwd: string): string {
	return join(pancodeProjectRoot(cwd, "settings.yaml"), ".pancode", "settings.yaml");
}

function validateFileUnknownKeys(file: string): { issues: SettingsIssue[]; unknowns: SettingsIssue[] } {
	const read = readSettingsDocument(file);
	if (read.kind !== "parsed") return { issues: [], unknowns: [] };
	const validated = validateSettings(read.document ?? {});
	if (validated.issues.length === 0) return { issues: [], unknowns: [] };
	const located = attachSettingsIssueLocations(validated.issues, file, read.text);
	return { issues: located, unknowns: located.filter((issue) => issue.unknownKey === true) };
}

/** Read-only list of unknown keys in `file` (defaults to user `settings.yaml`), with 1-based line numbers. */
export function listUnknownSettingsKeys(file: string = settingsReadPath()): {
	file: string;
	keys: UnknownSettingsKeyEntry[];
} {
	if (!existsSync(file)) return { file, keys: [] };
	const unknowns =
		file === settingsReadPath()
			? validateSettingsFile().issues.filter((issue) => issue.unknownKey === true)
			: validateFileUnknownKeys(file).unknowns;
	return {
		file,
		keys: unknowns.map((issue) => ({
			path: issue.path,
			...(issue.line !== undefined ? { line: issue.line } : {}),
		})),
	};
}

interface TextEdit {
	start: number;
	end: number;
	replacement: string;
}

/** Find the Pair whose value is `target` inside `root`, so emptying a nested block map can place `{}` after its colon. */
function findOwnerPair(root: unknown, target: YAMLMap<unknown, unknown>): Pair<unknown, unknown> | null {
	if (isMap(root)) {
		for (const pair of root.items) {
			if (pair.value === target) return pair;
			const nested = findOwnerPair(pair.value, target);
			if (nested !== null) return nested;
		}
		return null;
	}
	if (isSeq(root)) {
		for (const item of root.items) {
			const nested = findOwnerPair(item, target);
			if (nested !== null) return nested;
		}
	}
	return null;
}

function pairContentEnd(pair: Pair<unknown, unknown>): number | null {
	if (isNode(pair.value) && Array.isArray(pair.value.range)) return pair.value.range[1];
	if (isNode(pair.key) && Array.isArray(pair.key.range)) return pair.key.range[1];
	return null;
}

/** Byte range `[start, end)` of one block-map pair's own lines, excluding any preceding comments. */
function blockPairRange(text: string, pair: Pair<unknown, unknown>): { start: number; end: number } | null {
	if (!isNode(pair.key) || !Array.isArray(pair.key.range)) return null;
	const keyStart = pair.key.range[0];
	const lineStart = text.lastIndexOf("\n", keyStart - 1) + 1;
	// Sequence-head pairs (`- bad: 1`) share their line with `- `; skip them rather than disturb the sequence marker.
	if (!/^[ \t]*$/u.test(text.slice(lineStart, keyStart))) return null;
	let end = isNode(pair.value) && Array.isArray(pair.value.range) ? pair.value.range[2] : pair.key.range[2];
	if (end > 0 && text[end - 1] !== "\n") {
		const nl = text.indexOf("\n", end);
		const tail = nl === -1 ? text.slice(end) : text.slice(end, nl);
		if (!/^[ \t]*(?:#[^\r\n]*)?\r?$/u.test(tail)) return null;
		end = nl === -1 ? text.length : nl + 1;
	}
	return { start: lineStart, end };
}

/**
 * Splice unknown keys out of `text` by editing only the removed pairs' own text ranges so top comments,
 * unrelated formatting, and trailing comments stay byte-identical.
 */
function spliceUnknownKeyEdits(
	text: string,
	unknowns: ReadonlyArray<SettingsIssue>,
): { next: string; removed: UnknownSettingsKeyEntry[]; skipped: string[] } | null {
	const document = parseDocument(text);
	if (document.errors.length > 0) return null;
	const byParent = new Map<YAMLMap<unknown, unknown>, Array<{ issue: SettingsIssue; pair: Pair<unknown, unknown> }>>();
	const skipped: string[] = [];
	for (const issue of unknowns) {
		const hit = findYamlTarget(document.contents, issue.path)?.pair ?? null;
		if (hit === null || pairHasAnchor(hit.pair)) {
			skipped.push(issue.path);
			continue;
		}
		const group = byParent.get(hit.parent) ?? [];
		group.push({ issue, pair: hit.pair });
		byParent.set(hit.parent, group);
	}
	const edits: TextEdit[] = [];
	const removed: UnknownSettingsKeyEntry[] = [];
	for (const [parent, entries] of byParent) {
		if (parent.flow) {
			const range = parent.range;
			if (!Array.isArray(range) || text.slice(range[0], range[1]).includes("#")) {
				skipped.push(...entries.map((entry) => entry.issue.path));
				continue;
			}
			const drop = new Set(entries.map((entry) => entry.pair));
			const kept = parent.items.filter((pair) => !drop.has(pair));
			const slices: string[] = [];
			let valid = true;
			for (const pair of kept) {
				const start = isNode(pair.key) && Array.isArray(pair.key.range) ? pair.key.range[0] : null;
				const end = pairContentEnd(pair);
				if (start === null || end === null) {
					valid = false;
					break;
				}
				slices.push(text.slice(start, end));
			}
			if (!valid) {
				skipped.push(...entries.map((entry) => entry.issue.path));
				continue;
			}
			edits.push({ start: range[0], end: range[1], replacement: slices.length === 0 ? "{}" : `{ ${slices.join(", ")} }` });
			for (const entry of entries) {
				removed.push({ path: entry.issue.path, ...(entry.issue.line !== undefined ? { line: entry.issue.line } : {}) });
			}
			continue;
		}
		const groupEdits: TextEdit[] = [];
		const groupRemoved: UnknownSettingsKeyEntry[] = [];
		for (const entry of entries) {
			const span = blockPairRange(text, entry.pair);
			if (span === null) {
				skipped.push(entry.issue.path);
				continue;
			}
			groupEdits.push({ start: span.start, end: span.end, replacement: "" });
			groupRemoved.push({ path: entry.issue.path, ...(entry.issue.line !== undefined ? { line: entry.issue.line } : {}) });
		}
		if (groupRemoved.length === 0) continue;
		// Emptying a nested block map would leave `key:\n` which YAML parses as null; insert `{}` after its colon.
		if (parent !== document.contents && groupRemoved.length === parent.items.length) {
			const owner = findOwnerPair(document.contents, parent);
			const keyEnd = owner && isNode(owner.key) && Array.isArray(owner.key.range) ? owner.key.range[1] : null;
			const colon = keyEnd === null ? -1 : text.indexOf(":", keyEnd);
			if (keyEnd === null || colon === -1 || !/^[ \t]*$/u.test(text.slice(keyEnd, colon))) {
				skipped.push(...groupRemoved.map((entry) => entry.path));
				continue;
			}
			groupEdits.push({ start: colon + 1, end: colon + 1, replacement: " {}" });
		}
		edits.push(...groupEdits);
		removed.push(...groupRemoved);
	}
	if (removed.length === 0) return { next: text, removed: [], skipped };
	const sorted = edits.sort((a, b) => b.start - a.start || b.end - a.end);
	for (let i = 1; i < sorted.length; i += 1) {
		const newer = sorted[i - 1];
		const older = sorted[i];
		if (newer !== undefined && older !== undefined && older.end > newer.start) return null;
	}
	let next = text;
	for (const edit of sorted) {
		next = `${next.slice(0, edit.start)}${edit.replacement}${next.slice(edit.end)}`;
	}
	return { next, removed, skipped };
}

function removeUnknownKeysInLockedFile(
	file: string,
	validate: () => { issues: SettingsIssue[]; unknowns: SettingsIssue[] },
	mode?: number,
): UnknownSettingsKeyRepairResult {
	const { issues, unknowns } = validate();
	if (unknowns.length === 0) return { removed: [], skipped: [] };
	const text = readFileSync(file, "utf8");
	const spliced = spliceUnknownKeyEdits(text, unknowns);
	if (spliced === null) return { removed: [], skipped: unknowns.map((issue) => issue.path) };
	const { next, removed, skipped } = spliced;
	if (removed.length === 0) return { removed: [], skipped };
	const rejected: UnknownSettingsKeyRepairResult = {
		removed: [],
		skipped: [...skipped, ...removed.map((entry) => entry.path)],
	};
	let parsedNext: unknown;
	try {
		parsedNext = parseYaml(next, { maxAliasCount: 100 }) ?? {};
	} catch {
		return rejected;
	}
	const checked = validateSettings(parsedNext);
	const removedPaths = new Set(removed.map((entry) => entry.path));
	const known = new Set(issues.map((issue) => issue.path));
	if (checked.issues.some((issue) => removedPaths.has(issue.path) || !known.has(issue.path))) {
		return rejected;
	}
	safeResourceWrite(file, next, { encoding: "utf8", ...(mode !== undefined ? { mode } : {}) });
	return { removed, skipped };
}

/**
 * Remove every unknown key from user `settings.yaml` by splicing only the removed pairs' text ranges.
 * Re-validates before writing so an edit that breaks an alias or introduces a new schema issue writes nothing.
 */
export function removeUnknownSettingsKeys(): UnknownSettingsKeyRepairResult {
	const path = settingsPath();
	if (!existsSync(path)) return { removed: [], skipped: [] };
	return withSettingsLock(() =>
		removeUnknownKeysInLockedFile(
			path,
			() => {
				const validation = validateSettingsFile();
				return {
					issues: validation.issues,
					unknowns: validation.issues.filter((issue) => issue.unknownKey === true),
				};
			},
			SETTINGS_FILE_MODE,
		),
	);
}

/**
 * Remove every unknown key from the workspace's tracked `.pancode/settings.yaml` (resolved via
 * `pancodeProjectRoot`) with the same text-range splicing. Refuses symlinks and preserves an
 * already-trusted settings surface without trusting an untrusted one.
 */
export function removeUnknownProjectSettingsKeys(cwd: string): UnknownSettingsKeyRepairResult {
	const file = projectSettingsFilePath(cwd);
	if (!existsSync(file)) return { removed: [], skipped: [] };
	for (const candidate of [dirname(file), file]) {
		try {
			if (lstatSync(candidate).isSymbolicLink())
				return { removed: [], skipped: listUnknownSettingsKeys(file).keys.map((k) => k.path) };
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}
	return withStateFileLockSync(file, () => {
		const wasTrusted = captureProjectSurface(cwd, "settings").verdict === "trusted";
		const result = removeUnknownKeysInLockedFile(file, () => validateFileUnknownKeys(file));
		if (wasTrusted && result.removed.length > 0) {
			const updated = captureProjectSurface(cwd, "settings");
			if (updated.contentHash !== null) recordProjectSurfaceTrust(cwd, "settings", updated.contentHash);
		}
		return result;
	});
}
