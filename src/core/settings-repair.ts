// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Explicit scalar repairs splice parsed source ranges so comments, key order,
 * blank lines and flow style stay byte for byte what the operator wrote.
 */

import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname } from "node:path";
import type { Pair, Scalar, YAMLMap } from "yaml";
import { isNode, isScalar, parseDocument, parse as parseYaml, visit } from "yaml";
import { redactAllSecrets } from "../lib/secrets/redact.js";
import type { PancodeSettings } from "./config.js";
import {
	settingsPath,
	settingsReadPath,
	settingsValuesEqual,
	validateSettingsFile,
	withSettingsLock,
} from "./config.js";
import { safeResourceWrite } from "./safe-resource-write.js";
import { attachSettingsIssueLocations, findYamlTarget, readSettingsDocument } from "./settings-document.js";
import { writeUserSettings } from "./settings-file-write.js";
import { isUnknownSafetyKey, type SettingsIssue, type SettingsScalarRepair } from "./settings-issues.js";
import { projectSettingsPath } from "./settings-layers.js";
import { validateSettings } from "./settings-validate.js";
import { withStateFileLockSync } from "./state-file-lock.js";
import { isRecord } from "./type-guards.js";
import { assertOperatorTrustWriter, captureProjectSurface, recordProjectSurfaceTrust } from "./workspace-trust.js";

export interface SettingsRepairResult {
	rewritten: SettingsScalarRepair[];
	/** Paths whose value the file's text cannot be edited for safely (an alias, an anchor, a tag). */
	skipped: string[];
}

export interface UnknownSettingsKeyEntry {
	path: string;
	/** What stands behind the key, on one line, so that a removed setting can be typed again. */
	value?: string;
	line?: number;
	suggestedKey?: string;
}

export interface UnknownSettingsKeyRename {
	from: string;
	to: string;
	line?: number;
}

export interface UnknownSettingsKeyRepairResult {
	removed: UnknownSettingsKeyEntry[];
	renamed?: UnknownSettingsKeyRename[];
	skipped: string[];
	/** Set when a previously trusted project surface changed concurrently and could not be re-trusted. */
	trustNotice?: string;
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
		writeUserSettings(path, next);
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

/** A secret may be the only copy of a key, and doctor's output is shown to others: it is neither removed nor printed. */
function pairHoldsSecret({ key, value }: Pair<unknown, unknown>): boolean {
	// The redactor reads a quoted value by its key, and a password of digits is a number to YAML.
	const source = JSON.stringify({ [scalarKeyText(key)]: value }, (_key, item) =>
		typeof item === "number" ? String(item) : item,
	);
	return redactAllSecrets(source) !== source;
}

function unknownKeyEntry(
	{ path, line }: SettingsIssue,
	text: string,
	pair: Pair<unknown, unknown> | undefined,
): UnknownSettingsKeyEntry {
	const node = pair !== undefined && isNode(pair.value) && !pairHoldsSecret(pair) ? pair.value : undefined;
	const source = node?.range ? text.slice(node.range[0], node.range[1]) : "";
	return {
		path,
		...(source !== "" ? { value: source.includes("\n") ? JSON.stringify(node) : source } : {}),
		...(line !== undefined ? { line } : {}),
	};
}

function readIssuesForFile(file: string): SettingsIssue[] {
	if (file === settingsReadPath()) return validateSettingsFile().issues;
	const read = readSettingsDocument(file);
	if (read.kind !== "parsed") return [];
	const validated = validateSettings(read.document ?? {});
	return validated.issues.length === 0 ? [] : attachSettingsIssueLocations(validated.issues, file, read.text);
}

function scalarKeyText(key: unknown): string {
	return isScalar(key) ? String(key.value) : String(key);
}

function claimRenameTarget(
	issuePath: string,
	suggestedKey: string | undefined,
	hit: { parent: YAMLMap<unknown, unknown>; pair: Pair<unknown, unknown> } | null,
	claimed: Map<YAMLMap<unknown, unknown>, Set<string>>,
): { target: string; leaf: string; keyRange: [number, number, number] } | undefined {
	if (suggestedKey === undefined || hit === null) return undefined;
	const issueDot = issuePath.lastIndexOf(".");
	const targetDot = suggestedKey.lastIndexOf(".");
	if (
		(issueDot === -1 ? "" : issuePath.slice(0, issueDot)) !==
			(targetDot === -1 ? "" : suggestedKey.slice(0, targetDot)) ||
		pairHasAnchor(hit.pair) ||
		!isScalar(hit.pair.key) ||
		!Array.isArray(hit.pair.key.range)
	) {
		return undefined;
	}
	const leaf = targetDot === -1 ? suggestedKey : suggestedKey.slice(targetDot + 1);
	if (hit.parent.items.some((pair) => scalarKeyText(pair.key) === leaf) || claimed.get(hit.parent)?.has(leaf) === true) {
		return undefined;
	}
	let targets = claimed.get(hit.parent);
	if (targets === undefined) {
		targets = new Set();
		claimed.set(hit.parent, targets);
	}
	targets.add(leaf);
	return { target: suggestedKey, leaf, keyRange: hit.pair.key.range };
}

/**
 * Read-only list of unknown keys in `file` (defaults to user `settings.yaml`), with 1-based line numbers. `safetyKeys`
 * are the ones no repair touches; `version` is set instead of either for a file another PanCode version wrote.
 */
export function listUnknownSettingsKeys(file: string = settingsReadPath()): {
	file: string;
	keys: UnknownSettingsKeyEntry[];
	safetyKeys: SettingsIssue[];
	version?: SettingsIssue;
} {
	if (!existsSync(file)) return { file, keys: [], safetyKeys: [] };
	const issues = readIssuesForFile(file);
	const version = issues.find((issue) => issue.path === "version");
	if (version !== undefined) return { file, keys: [], safetyKeys: [], version };
	const safetyKeys = issues.filter(isUnknownSafetyKey);
	const unknowns = issues.filter((issue) => issue.unknownKey === true && !isUnknownSafetyKey(issue));
	if (unknowns.length === 0) return { file, keys: [], safetyKeys };
	const text = readFileSync(file, "utf8");
	const doc = parseDocument(text);
	const claimed = new Map<YAMLMap<unknown, unknown>, Set<string>>();
	return {
		file,
		safetyKeys,
		keys: unknowns.map((issue) => {
			const hit = doc.errors.length === 0 ? (findYamlTarget(doc.contents, issue.path)?.pair ?? null) : null;
			const suggestedKey = claimRenameTarget(issue.path, issue.suggestedKey, hit, claimed)?.target;
			return {
				...unknownKeyEntry(issue, text, hit?.pair),
				...(suggestedKey !== undefined ? { suggestedKey } : {}),
			};
		}),
	};
}

interface TextEdit {
	start: number;
	end: number;
	replacement: string;
}

function applyTextEdits(text: string, edits: ReadonlyArray<TextEdit>, baseOffset = 0): string | null {
	if (edits.length === 0) return text;
	const sorted = [...edits].sort((a, b) => b.start - a.start || b.end - a.end);
	for (let i = 0; i < sorted.length; i += 1) {
		const edit = sorted[i];
		if (edit === undefined) return null;
		const start = edit.start - baseOffset;
		const end = edit.end - baseOffset;
		if (start < 0 || end > text.length || start > end) return null;
		if (i > 0) {
			const newer = sorted[i - 1];
			if (newer !== undefined && edit.end > newer.start) return null;
		}
	}
	let next = text;
	for (const edit of sorted) {
		const start = edit.start - baseOffset;
		const end = edit.end - baseOffset;
		next = `${next.slice(0, start)}${edit.replacement}${next.slice(end)}`;
	}
	return next;
}

function parentPathOf(path: string, pair: Pair<unknown, unknown>): string | null {
	const leafKey = scalarKeyText(pair.key);
	return path.endsWith(`.${leafKey}`) ? path.slice(0, -(leafKey.length + 1)) : null;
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

function flowMapWithoutPairs(
	text: string,
	parent: YAMLMap<unknown, unknown>,
	drop: ReadonlySet<Pair<unknown, unknown>>,
	innerEdits: ReadonlyArray<TextEdit>,
): TextEdit | null {
	if (!Array.isArray(parent.range)) return null;
	const [start, end] = parent.range;
	const raw = text.slice(start, end);
	// Leave flow maps with inline comments untouched so comments are never lost.
	if (raw.includes("#") || !raw.startsWith("{") || !raw.endsWith("}")) return null;
	const kept: string[] = [];
	let applied = 0;
	for (const item of parent.items) {
		if (drop.has(item)) continue;
		if (!isNode(item.key) || !Array.isArray(item.key.range)) return null;
		const itemStart = item.key.range[0];
		const itemEnd = isNode(item.value) && Array.isArray(item.value.range) ? item.value.range[1] : item.key.range[1];
		if (itemStart < start || itemEnd > end) return null;
		const itemEdits = innerEdits.filter((edit) => edit.start >= itemStart && edit.end <= itemEnd);
		applied += itemEdits.length;
		const rendered = applyTextEdits(text.slice(itemStart, itemEnd), itemEdits, itemStart);
		if (rendered === null) return null;
		kept.push(rendered.trim());
	}
	if (applied !== innerEdits.length) return null;
	return { start, end, replacement: kept.length === 0 ? "{}" : `{ ${kept.join(", ")} }` };
}

/**
 * Splice unknown keys out of `text` by editing only the removed pairs' own text ranges so top comments,
 * unrelated formatting, and trailing comments stay byte-identical.
 */
function spliceUnknownKeyEdits(
	text: string,
	unknowns: ReadonlyArray<SettingsIssue>,
	renameSuggested = false,
): { next: string; removed: UnknownSettingsKeyEntry[]; renamed: UnknownSettingsKeyRename[]; skipped: string[] } | null {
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
	let edits: TextEdit[] = [];
	const removed: UnknownSettingsKeyEntry[] = [];
	const renamed: UnknownSettingsKeyRename[] = [];
	const claimed = new Map<YAMLMap<unknown, unknown>, Set<string>>();
	const flowRemovals: Array<{
		parent: YAMLMap<unknown, unknown>;
		range: [number, number, number];
		removeEntries: Array<{ issue: SettingsIssue; pair: Pair<unknown, unknown> }>;
	}> = [];
	for (const [parent, entries] of byParent) {
		const removeEntries: Array<{ issue: SettingsIssue; pair: Pair<unknown, unknown> }> = [];
		for (const entry of entries) {
			const claimedTarget = renameSuggested
				? claimRenameTarget(entry.issue.path, entry.issue.suggestedKey, { parent, pair: entry.pair }, claimed)
				: undefined;
			if (claimedTarget !== undefined) {
				edits.push({
					start: claimedTarget.keyRange[0],
					end: claimedTarget.keyRange[1],
					replacement: claimedTarget.leaf,
				});
				renamed.push({
					from: entry.issue.path,
					to: claimedTarget.target,
					...(entry.issue.line !== undefined ? { line: entry.issue.line } : {}),
				});
				continue;
			}
			if (pairHoldsSecret(entry.pair)) skipped.push(entry.issue.path);
			else removeEntries.push(entry);
		}
		if (removeEntries.length === 0) continue;
		if (parent.flow) {
			if (!Array.isArray(parent.range)) {
				skipped.push(...removeEntries.map((entry) => entry.issue.path));
				continue;
			}
			flowRemovals.push({ parent, range: parent.range, removeEntries });
			continue;
		}
		const groupEdits: TextEdit[] = [];
		const groupRemoved: UnknownSettingsKeyEntry[] = [];
		for (const entry of removeEntries) {
			const span = blockPairRange(text, entry.pair);
			if (span === null) {
				skipped.push(entry.issue.path);
				continue;
			}
			groupEdits.push({ start: span.start, end: span.end, replacement: "" });
			groupRemoved.push(unknownKeyEntry(entry.issue, text, entry.pair));
		}
		if (groupRemoved.length === 0) continue;
		// Emptying a nested block map would leave `key:\n` which YAML parses as null; insert `{}` after its colon.
		if (parent !== document.contents && groupRemoved.length === parent.items.length) {
			const ownerPath = removeEntries[0] ? parentPathOf(removeEntries[0].issue.path, removeEntries[0].pair) : null;
			const owner = ownerPath === null ? null : (findYamlTarget(document.contents, ownerPath)?.pair?.pair ?? null);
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
	// Fold flow-map removals innermost-first so nested flow edits and same-map renames
	// apply inside each kept slice instead of colliding with the outer map replacement.
	flowRemovals.sort((a, b) => a.range[1] - a.range[0] - (b.range[1] - b.range[0]));
	for (const { parent, range, removeEntries } of flowRemovals) {
		const [start, end] = range;
		const contained: TextEdit[] = [];
		const outside: TextEdit[] = [];
		let conflict = false;
		for (const edit of edits) {
			if (edit.end <= start || edit.start >= end) outside.push(edit);
			else if (edit.start >= start && edit.end <= end) contained.push(edit);
			else {
				conflict = true;
				break;
			}
		}
		const drop = new Set(removeEntries.map((entry) => entry.pair));
		const flowEdit = conflict ? null : flowMapWithoutPairs(text, parent, drop, contained);
		if (flowEdit === null) {
			skipped.push(...removeEntries.map((entry) => entry.issue.path));
			continue;
		}
		edits = [...outside, flowEdit];
		removed.push(...removeEntries.map((entry) => unknownKeyEntry(entry.issue, text, entry.pair)));
	}
	if (removed.length === 0 && renamed.length === 0) return { next: text, removed: [], renamed: [], skipped };
	const next = applyTextEdits(text, edits);
	if (next === null) return null;
	return { next, removed, renamed, skipped };
}

function inheritedUserFleetHosts(): PancodeSettings["fleet"]["hosts"] {
	const read = readSettingsDocument(settingsReadPath());
	if (read.kind !== "parsed" || !isRecord(read.document) || !isRecord(read.document.fleet)) return [];
	if (!Array.isArray(read.document.fleet.hosts)) return [];
	return validateSettings({ fleet: { hosts: read.document.fleet.hosts } }).settings.fleet.hosts;
}

function removeUnknownKeysFromText(
	file: string,
	text: string,
	extraIssues: ReadonlyArray<SettingsIssue> = [],
	write: (file: string, text: string) => void = safeResourceWrite,
	onlyPaths?: ReadonlySet<string>,
	renameSuggested = false,
	validate: (doc: unknown) => ReturnType<typeof validateSettings> = validateSettings,
): UnknownSettingsKeyRepairResult & { written?: string; settingsUnchanged?: boolean } {
	let parsedBefore: unknown;
	try {
		parsedBefore = parseYaml(text, { maxAliasCount: 100 }) ?? {};
	} catch {
		return { removed: [], skipped: [] };
	}
	const beforeValidation = validate(parsedBefore);
	const allBeforeIssues = [...beforeValidation.issues, ...extraIssues];
	const located = attachSettingsIssueLocations(allBeforeIssues, file, text);
	const allUnknowns = located.filter((issue) => issue.unknownKey === true && !isUnknownSafetyKey(issue));
	const unknowns = onlyPaths === undefined ? allUnknowns : allUnknowns.filter((issue) => onlyPaths.has(issue.path));
	if (unknowns.length === 0) return { removed: [], skipped: [] };
	const spliced = spliceUnknownKeyEdits(text, unknowns, renameSuggested);
	if (spliced === null) return { removed: [], skipped: unknowns.map((issue) => issue.path) };
	const { next, removed, renamed, skipped } = spliced;
	if (removed.length === 0 && renamed.length === 0) return { removed: [], skipped };
	const rejected: UnknownSettingsKeyRepairResult = {
		removed: [],
		skipped: [...skipped, ...removed.map((entry) => entry.path), ...renamed.map((entry) => entry.from)],
	};
	let parsedNext: unknown;
	try {
		parsedNext = parseYaml(next, { maxAliasCount: 100 }) ?? {};
	} catch {
		return rejected;
	}
	const checked = validate(parsedNext);
	const touchedPaths = new Set([
		...removed.map((entry) => entry.path),
		...renamed.map((entry) => entry.from),
		...renamed.map((entry) => entry.to),
	]);
	const known = new Set(located.map((issue) => issue.path));
	const settingsUnchanged = settingsValuesEqual(beforeValidation.settings, checked.settings);
	if (
		checked.issues.some((issue) => touchedPaths.has(issue.path) || !known.has(issue.path)) ||
		(renamed.length === 0 && !settingsUnchanged)
	) {
		return rejected;
	}
	write(file, next);
	return {
		removed,
		...(renamed.length > 0 ? { renamed } : {}),
		skipped,
		written: next,
		settingsUnchanged,
	};
}

/**
 * Remove every unknown key outside `safety` from user `settings.yaml` by splicing only the removed pairs' text ranges,
 * renaming unambiguous typo suggestions in place. Re-validates before writing so an edit that breaks an
 * alias, introduces a new schema issue, or alters validated settings writes nothing.
 */
export function removeUnknownSettingsKeys(onlyPaths?: ReadonlySet<string>): UnknownSettingsKeyRepairResult {
	const path = settingsPath();
	if (!existsSync(path)) return { removed: [], skipped: [] };
	return withSettingsLock(() => {
		const text = readFileSync(path, "utf8");
		const extra = validateSettingsFile().issues.filter((issue) => issue.unknownKey !== true);
		const {
			written: _written,
			settingsUnchanged: _unchanged,
			...result
		} = removeUnknownKeysFromText(path, text, extra, writeUserSettings, onlyPaths, true, validateSettings);
		return result;
	});
}

/**
 * Remove every unknown key outside `safety` from the workspace's tracked `.pancode/settings.yaml` (the same file
 * `prepareProjectLayers` reads) with text-range splicing. Captures the project surface once, splices the
 * snapshot's own bytes when trusted, refuses symlinks, and re-records trust only when a fresh capture
 * confirms the exact written bytes and an unchanged `settings.local.yaml`.
 */
export function removeUnknownProjectSettingsKeys(
	cwd: string,
	onlyPaths?: ReadonlySet<string>,
	options?: { renameSuggested?: boolean },
): UnknownSettingsKeyRepairResult {
	const file = projectSettingsPath(cwd);
	if (!existsSync(file)) return { removed: [], skipped: [] };
	const skippedPaths = (): string[] =>
		listUnknownSettingsKeys(file)
			.keys.map((k) => k.path)
			.filter((path) => onlyPaths === undefined || onlyPaths.has(path));
	for (const candidate of [dirname(file), file]) {
		if (lstatSync(candidate, { throwIfNoEntry: false })?.isSymbolicLink() === true) {
			return { removed: [], skipped: skippedPaths() };
		}
	}
	return withStateFileLockSync(file, () => {
		const beforeSurface = captureProjectSurface(cwd, "settings");
		let realFile: string;
		try {
			realFile = realpathSync(file);
		} catch {
			return { removed: [], skipped: skippedPaths() };
		}
		if (beforeSurface.files[0]?.path !== realFile) {
			return { removed: [], skipped: skippedPaths() };
		}
		const beforeText = beforeSurface.files[0]?.text;
		if (beforeText === null || beforeText === undefined) return { removed: [], skipped: [] };
		if (beforeSurface.verdict === "trusted") assertOperatorTrustWriter();
		// A project layer inherits user fleet.hosts only when it omits fleet.hosts (runtime arrays replace,
		// settings-layers.ts); carry valid user hosts into validation only in that case.
		const userHosts = inheritedUserFleetHosts();
		const validateProjectLayer = (doc: unknown): ReturnType<typeof validateSettings> => {
			if (userHosts.length === 0 || !isRecord(doc) || !isRecord(doc.fleet) || "hosts" in doc.fleet) {
				return validateSettings(doc);
			}
			return validateSettings({ ...doc, fleet: { ...doc.fleet, hosts: userHosts } });
		};
		const { written, settingsUnchanged, ...result } = removeUnknownKeysFromText(
			file,
			beforeText,
			[],
			undefined,
			onlyPaths,
			options?.renameSuggested === true,
			validateProjectLayer,
		);
		if (written === undefined || beforeSurface.verdict !== "trusted") return result;
		// Re-trust automatically only on pure removal where effective settings cannot change;
		// any key rename activates a project-layer key (even if its value matches DEFAULT_SETTINGS,
		// it can now override user settings.yaml) and must leave project settings untrusted for /trust.
		if (settingsUnchanged !== true || (result.renamed?.length ?? 0) > 0) {
			return {
				...result,
				trustNotice: "project settings changed by doctor --fix: review and re-trust with /trust",
			};
		}
		const afterSurface = captureProjectSurface(cwd, "settings");
		if (
			afterSurface.files[0]?.text === written &&
			afterSurface.files[1]?.hash === beforeSurface.files[1]?.hash &&
			afterSurface.contentHash !== null
		) {
			recordProjectSurfaceTrust(cwd, "settings", afterSurface.contentHash);
			return result;
		}
		return {
			...result,
			trustNotice: "project settings changed while repairing; review with pancode config trust settings",
		};
	});
}
