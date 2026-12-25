// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Bounded structured data diff analyzer for JSON, JSONC, YAML, and TOML.
 *
 * Enforces `MAX_STRUCTURED_DEPTH = 16`, `MAX_STRUCTURED_NODES = 5_000`, and
 * `WeakSet` cycle guards (for YAML anchors/aliases). Returns `null` (falling
 * back to `code` diff) on parse error, bound violation, or when parsed values
 * compare deeply equal while `before !== after` so no edit is ever lost.
 */

import { parse as parseToml } from "smol-toml";
import { parse as parseYaml } from "yaml";
import type { DiffDocument, DiffStructuredEntry, DiffSummary } from "../../core/views/diff-model.js";
import { capDiffLine, DIFF_TRUNCATION_MARKER } from "../../core/views/diff-rows.js";
import { isSecretName } from "../../lib/secrets/redact.js";
import { isEnvReference } from "../../lib/secrets/redaction.js";
import { computeWordSpans, createSpanBudget, redactLinePreserving, type SpanBudget } from "./budget.js";
import { HIDDEN, hidesValue, lastWord } from "./keyed-secrets.js";

export type StructuredFormat = "json" | "jsonc" | "yaml" | "toml";

const MAX_STRUCTURED_DEPTH = 16;
const MAX_STRUCTURED_NODES = 5_000;
const MAX_EMITTED_STRUCTURED_ENTRIES = 200;
const MAX_INLINE_VALUE_CHARS = 500;

/**
 * String-aware JSONC comment and trailing-comma stripper.
 * Preserves double-quoted strings (including `//` and `/*` inside URLs) verbatim.
 */
function stripJsonc(source: string): string {
	let noComments = "";
	let i = 0;
	let inString = false;
	while (i < source.length) {
		const ch = source[i] ?? "";
		if (inString) {
			noComments += ch;
			if (ch === "\\" && i + 1 < source.length) {
				noComments += source[i + 1] ?? "";
				i += 2;
				continue;
			}
			if (ch === '"') inString = false;
			i += 1;
			continue;
		}
		if (ch === '"') {
			inString = true;
			noComments += ch;
			i += 1;
			continue;
		}
		if (ch === "/" && source[i + 1] === "/") {
			i += 2;
			while (i < source.length && source[i] !== "\n") i += 1;
			continue;
		}
		if (ch === "/" && source[i + 1] === "*") {
			i += 2;
			while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
				if (source[i] === "\n") noComments += "\n";
				i += 1;
			}
			i += 2;
			continue;
		}
		noComments += ch;
		i += 1;
	}

	// Second pass: strip trailing commas before `}` or `]` outside strings.
	let out = "";
	inString = false;
	for (let j = 0; j < noComments.length; j += 1) {
		const ch = noComments[j] ?? "";
		if (inString) {
			out += ch;
			if (ch === "\\" && j + 1 < noComments.length) {
				out += noComments[j + 1] ?? "";
				j += 1;
				continue;
			}
			if (ch === '"') inString = false;
			continue;
		}
		if (ch === '"') {
			inString = true;
			out += ch;
			continue;
		}
		if (ch === ",") {
			let k = j + 1;
			while (k < noComments.length && /\s/u.test(noComments[k] ?? "")) k += 1;
			const next = noComments[k];
			if (next === "}" || next === "]") continue;
		}
		out += ch;
	}
	return out;
}

function parseStructured(source: string, format: StructuredFormat): { ok: true; value: unknown } | { ok: false } {
	try {
		if (format === "json") {
			return { ok: true, value: JSON.parse(source) as unknown };
		}
		if (format === "jsonc") {
			return { ok: true, value: JSON.parse(stripJsonc(source)) as unknown };
		}
		if (format === "yaml") {
			return { ok: true, value: parseYaml(source, { uniqueKeys: false }) as unknown };
		}
		return { ok: true, value: parseToml(source) as unknown };
	} catch {
		return { ok: false };
	}
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
	if (value instanceof Date || value instanceof RegExp) return false;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

/** A value that a key beside it names a secret. It compares as what it holds and shows only the mark. */
class HiddenValue {
	constructor(readonly held: unknown) {}
	toJSON(): string {
		return HIDDEN;
	}
	toString(): string {
		return canonicalFingerprint(this.held);
	}
}

/** Whether `name` names `value` a secret, as in `{name: "DB_PASSWORD", value: "x"}`. */
function namesSecret(name: unknown, value: unknown): boolean {
	if (typeof name !== "string" || value === null || value === "") return false;
	if (typeof value !== "string") return hidesValue(lastWord(name), String(value));
	return hidesValue(lastWord(name), "") && !isEnvReference(value);
}

/** `value` with each `value` hidden that the `name` or `key` of its own object names a secret. */
function hideNamedValues(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(hideNamedValues);
	if (!isPlainObject(value)) return value;
	const names = Object.keys(value).filter((key) => /^(?:name|key)$/iu.test(key));
	const show = ([key, held]: [string, unknown]): [string, unknown] =>
		/^value$/iu.test(key) && names.some((name) => namesSecret(value[name], held))
			? [key, new HiddenValue(held)]
			: [key, hideNamedValues(held)];
	return Object.fromEntries(Object.entries(value).map(show));
}

/** Validate tree depth, node count, and absence of reference cycles. */
function checkBounds(value: unknown, depth: number, state: { nodes: number }, ancestors: WeakSet<object>): boolean {
	state.nodes += 1;
	if (depth > MAX_STRUCTURED_DEPTH || state.nodes > MAX_STRUCTURED_NODES) return false;
	if (value === null || typeof value !== "object") return true;
	if (value instanceof Date || value instanceof RegExp) return true;
	if (ancestors.has(value)) return false;
	ancestors.add(value);
	if (Array.isArray(value)) {
		for (const item of value) {
			if (!checkBounds(item, depth + 1, state, ancestors)) {
				ancestors.delete(value);
				return false;
			}
		}
	} else if (isPlainObject(value)) {
		for (const v of Object.values(value)) {
			if (!checkBounds(v, depth + 1, state, ancestors)) {
				ancestors.delete(value);
				return false;
			}
		}
	}
	ancestors.delete(value);
	return true;
}

function deepEqual(a: unknown, b: unknown, depth = 0): boolean {
	if (a instanceof HiddenValue) return deepEqual(a.held, b, depth);
	if (b instanceof HiddenValue) return deepEqual(a, b.held, depth);
	if (Object.is(a, b)) return true;
	if (depth > MAX_STRUCTURED_DEPTH) return false;
	if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
	if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") return false;
	if (Array.isArray(a)) {
		if (!Array.isArray(b) || a.length !== b.length) return false;
		for (let i = 0; i < a.length; i += 1) {
			if (!deepEqual(a[i], b[i], depth + 1)) return false;
		}
		return true;
	}
	if (Array.isArray(b) || !isPlainObject(a) || !isPlainObject(b)) return false;
	const aKeys = Object.keys(a);
	const bKeys = Object.keys(b);
	if (aKeys.length !== bKeys.length) return false;
	for (const k of aKeys) {
		if (!Object.hasOwn(b, k)) return false;
		if (!deepEqual(a[k], b[k], depth + 1)) return false;
	}
	return true;
}

function canonicalFingerprint(value: unknown, depth = 0): string {
	if (depth > MAX_STRUCTURED_DEPTH) return '"<max-depth>"';
	if (value === null) return "null";
	if (value === undefined) return "undefined";
	if (typeof value === "bigint") return `${value}n`;
	if (value instanceof Date) return `Date(${value.toISOString()})`;
	if (typeof value !== "object") return JSON.stringify(value);
	if (Array.isArray(value)) {
		return `[${value.map((item) => canonicalFingerprint(item, depth + 1)).join(",")}]`;
	}
	if (isPlainObject(value)) {
		const keys = Object.keys(value).sort();
		return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalFingerprint(value[k], depth + 1)}`).join(",")}}`;
	}
	return String(value);
}

function extractLeafKey(path: string): string | undefined {
	const stripped = path.replace(/(?:\[\d+\])+$/u, "");
	if (stripped.length === 0) return undefined;
	if (stripped.endsWith('"]')) {
		const openIdx = stripped.lastIndexOf('["');
		if (openIdx !== -1) {
			try {
				const parsed = JSON.parse(stripped.slice(openIdx + 1, -1)) as unknown;
				return typeof parsed === "string" && parsed.length > 0 ? parsed : undefined;
			} catch {
				return undefined;
			}
		}
	}
	const dotIdx = stripped.lastIndexOf(".");
	const segment = dotIdx === -1 ? stripped : stripped.slice(dotIdx + 1);
	return segment.length > 0 ? segment : undefined;
}

function isSecretLeafKey(leafKey: string): boolean {
	return isSecretName(lastWord(leafKey));
}

function formatLeafValue(value: unknown, leafKey?: string): { text: string; safeForSpans: boolean } {
	if (value instanceof HiddenValue) return { text: HIDDEN, safeForSpans: false };
	const isScalar =
		typeof value === "string" || typeof value === "number" || typeof value === "boolean" || typeof value === "bigint";
	if (leafKey !== undefined && ((isScalar && value !== "") || (Array.isArray(value) && value.length > 0))) {
		if (isSecretLeafKey(leafKey)) {
			return { text: HIDDEN, safeForSpans: false };
		}
	}

	let raw: string;
	if (value === undefined) raw = "undefined";
	else if (typeof value === "bigint") raw = `${value}n`;
	else if (value instanceof Date) raw = value.toISOString();
	else {
		try {
			raw = JSON.stringify(value) ?? String(value);
		} catch {
			raw = String(value);
		}
	}
	const redacted = redactLinePreserving(raw);
	const capped = capDiffLine(redacted.text);
	return {
		text: capped,
		safeForSpans: !redacted.mutated && capped === redacted.text && capped.length <= MAX_INLINE_VALUE_CHARS,
	};
}

function joinKeyPath(base: string, key: string): string {
	const safeKey = /^[A-Za-z_$][A-Za-z0-9_$-]*$/u.test(key) ? key : `[${JSON.stringify(key)}]`;
	if (base.length === 0) return safeKey;
	return safeKey.startsWith("[") ? `${base}${safeKey}` : `${base}.${safeKey}`;
}

interface DiffWalkContext {
	readonly entries: DiffStructuredEntry[];
	readonly spanBudget: SpanBudget;
	addedKeys: number;
	removedKeys: number;
	changedKeys: number;
	movedKeys: number;
	truncated: boolean;
}

function pushEntry(ctx: DiffWalkContext, entry: DiffStructuredEntry): void {
	if (entry.kind === "add") ctx.addedKeys += 1;
	else if (entry.kind === "del") ctx.removedKeys += 1;
	else if (entry.kind === "change") ctx.changedKeys += 1;
	else ctx.movedKeys += 1;

	if (ctx.entries.length >= MAX_EMITTED_STRUCTURED_ENTRIES) {
		ctx.truncated = true;
		return;
	}
	ctx.entries.push(entry);
}

function walkStructuredDiff(before: unknown, after: unknown, path: string, depth: number, ctx: DiffWalkContext): void {
	if (deepEqual(before, after, depth)) return;

	if (isPlainObject(before) && isPlainObject(after) && depth < MAX_STRUCTURED_DEPTH) {
		const beforeKeys = Object.keys(before);
		const afterKeys = Object.keys(after);
		const beforeSet = new Set(beforeKeys);
		const afterSet = new Set(afterKeys);

		const onlyBefore = beforeKeys.filter((k) => !afterSet.has(k));
		const onlyAfter = afterKeys.filter((k) => !beforeSet.has(k));

		// Detect renamed keys (moves) with equal values under the same parent object.
		const delByFingerprint = new Map<string, string[]>();
		for (const key of onlyBefore) {
			const fp = canonicalFingerprint(before[key], depth + 1);
			const bucket = delByFingerprint.get(fp);
			if (bucket === undefined) delByFingerprint.set(fp, [key]);
			else bucket.push(key);
		}

		const movedFrom = new Set<string>();
		const movedTo = new Set<string>();
		for (const key of onlyAfter) {
			const fp = canonicalFingerprint(after[key], depth + 1);
			const bucket = delByFingerprint.get(fp);
			const matchKey = bucket?.shift();
			if (matchKey !== undefined && deepEqual(before[matchKey], after[key], depth + 1)) {
				movedFrom.add(matchKey);
				movedTo.add(key);
				const formatted = formatLeafValue(after[key], isSecretLeafKey(matchKey) ? matchKey : key);
				pushEntry(ctx, {
					kind: "move",
					fromPath: joinKeyPath(path, matchKey),
					path: joinKeyPath(path, key),
					after: formatted.text,
				});
			}
		}

		for (const key of onlyBefore) {
			if (movedFrom.has(key)) continue;
			pushEntry(ctx, {
				kind: "del",
				path: joinKeyPath(path, key),
				before: formatLeafValue(before[key], key).text,
			});
		}

		for (const key of afterKeys) {
			if (beforeSet.has(key)) {
				walkStructuredDiff(before[key], after[key], joinKeyPath(path, key), depth + 1, ctx);
			} else if (!movedTo.has(key)) {
				pushEntry(ctx, {
					kind: "add",
					path: joinKeyPath(path, key),
					after: formatLeafValue(after[key], key).text,
				});
			}
		}
		return;
	}

	if (Array.isArray(before) && Array.isArray(after) && depth < MAX_STRUCTURED_DEPTH) {
		const maxLen = Math.max(before.length, after.length);
		const itemLeafKey = extractLeafKey(path);
		for (let i = 0; i < maxLen; i += 1) {
			const itemPath = `${path}[${i}]`;
			if (i >= before.length) {
				pushEntry(ctx, {
					kind: "add",
					path: itemPath,
					after: formatLeafValue(after[i], itemLeafKey).text,
				});
			} else if (i >= after.length) {
				pushEntry(ctx, {
					kind: "del",
					path: itemPath,
					before: formatLeafValue(before[i], itemLeafKey).text,
				});
			} else {
				walkStructuredDiff(before[i], after[i], itemPath, depth + 1, ctx);
			}
		}
		return;
	}

	const leafKey = extractLeafKey(path);
	const bFmt = formatLeafValue(before, leafKey);
	const aFmt = formatLeafValue(after, leafKey);
	const spans =
		bFmt.safeForSpans && aFmt.safeForSpans
			? computeWordSpans(bFmt.text, aFmt.text, ctx.spanBudget, MAX_INLINE_VALUE_CHARS)
			: {};
	pushEntry(ctx, {
		kind: "change",
		path: path.length > 0 ? path : "$",
		before: bFmt.text,
		after: aFmt.text,
		...(spans.beforeSpans !== undefined ? { beforeSpans: spans.beforeSpans } : {}),
		...(spans.afterSpans !== undefined ? { afterSpans: spans.afterSpans } : {}),
	});
}

/**
 * Diff two structured documents (JSON, JSONC, YAML, TOML).
 * Returns `null` on parse error, bound violation, cycle, or when parsed values
 * compare deeply equal while `before !== after` (so caller falls back to `code`).
 */
export function diffStructured(
	before: string,
	after: string,
	format: StructuredFormat,
	options?: { filePath?: string; language?: string; spanBudget?: SpanBudget },
): DiffDocument | null {
	const parsedBefore = parseStructured(before, format);
	const parsedAfter = parseStructured(after, format);
	if (!parsedBefore.ok || !parsedAfter.ok) return null;

	const beforeState = { nodes: 0 };
	const afterState = { nodes: 0 };
	if (
		!checkBounds(parsedBefore.value, 0, beforeState, new WeakSet<object>()) ||
		!checkBounds(parsedAfter.value, 0, afterState, new WeakSet<object>())
	) {
		return null;
	}

	// CRITICAL: No lost edits — if parsed values are deeply equal while raw text differs
	// (comment-only edit, formatting, key reorder, 1.0 vs 1), fall back to code diff.
	if (before !== after && deepEqual(parsedBefore.value, parsedAfter.value)) {
		return null;
	}

	const ctx: DiffWalkContext = {
		entries: [],
		spanBudget: options?.spanBudget ?? createSpanBudget(),
		addedKeys: 0,
		removedKeys: 0,
		changedKeys: 0,
		movedKeys: 0,
		truncated: false,
	};

	walkStructuredDiff(hideNamedValues(parsedBefore.value), hideNamedValues(parsedAfter.value), "", 0, ctx);

	if (before !== after && ctx.entries.length === 0) {
		return null;
	}

	const summary: DiffSummary = {
		addedLines: ctx.addedKeys + ctx.changedKeys + ctx.movedKeys,
		removedLines: ctx.removedKeys + ctx.changedKeys + ctx.movedKeys,
		...(ctx.addedKeys > 0 ? { addedKeys: ctx.addedKeys } : {}),
		...(ctx.removedKeys > 0 ? { removedKeys: ctx.removedKeys } : {}),
		...(ctx.changedKeys > 0 ? { changedKeys: ctx.changedKeys } : {}),
		...(ctx.movedKeys > 0 ? { movedKeys: ctx.movedKeys } : {}),
	};

	return {
		version: 1,
		kind: "structured",
		...(options?.filePath !== undefined ? { filePath: options.filePath } : {}),
		...(options?.language !== undefined ? { language: options.language } : {}),
		summary,
		body: {
			kind: "structured",
			format,
			entries: ctx.entries,
		},
		truncated: ctx.truncated,
		...(ctx.truncated ? { truncationNote: DIFF_TRUNCATION_MARKER } : {}),
	};
}
