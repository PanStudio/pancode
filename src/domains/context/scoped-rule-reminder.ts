// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Delivers path-scoped `.pancode/rules/**` rules mid-turn when a successful
 * `read`, `edit` or `write` touches a matching file inside the workspace root.
 *
 * Kept as a standalone leaf with `import type` only from `../middleware/index.js`
 * and `./project-rules.js` so both main sessions and worker runtimes can import
 * it without pulling `context/index.ts`, `yaml`, or `wiki/generate.js`.
 */

import { isAbsolute, posix, relative, resolve } from "node:path";
import { canonicalizeExistingPath, canonicalizeRawPath } from "../../core/path-canonical.js";
import { relativePathEscapes } from "../../core/path-containment.js";
import { ToolNames } from "../../core/tool-names.js";
import { compileGlobRegex, normalizeGlobInput } from "../../tools/ignore-policy.js";
import { expandPath } from "../../tools/path-utils.js";
import type { MiddlewareEffect, MiddlewareHookInput, MiddlewareHookRegistration } from "../middleware/index.js";

export const SCOPED_RULE_REMINDER_REGISTRATION_ID = "observer.scoped-rules";

export interface ScopedReminderRule {
	readonly id: string;
	readonly sourcePath: string;
	readonly pathBase?: string;
	readonly paths?: ReadonlyArray<string>;
	readonly enabled: boolean;
	readonly body: string;
	/** Optional precomputed pointer line (used when a handbook unit names its file and section). */
	readonly pointer?: string;
}

const SCOPED_RULES_HEADER = "# Project rules for files in working context";
const MAX_SCOPED_GLOBS = 64;
const MAX_GLOB_CHARS = 256;
const MAX_PATH_CHARS = 1024;
const MAX_REMINDER_LINES = 3;
const MAX_REMINDER_CHARS = 1500;
const NONE: ReadonlyArray<MiddlewareEffect> = [];

interface CompiledScopedRule {
	readonly rule: ScopedReminderRule;
	readonly matchers: ReadonlyArray<RegExp>;
	/** Escaped pointer line relative to the session cwd, computed once at compile time. */
	readonly pointer: string;
}

export interface CompiledScopedRules {
	readonly rules: ReadonlyArray<CompiledScopedRule>;
	readonly skipped: boolean;
}

export interface ScopedRuleSnapshot {
	/** Precompiled rules built off the hook from a session snapshot. */
	readonly compiled: CompiledScopedRules;
	/** Rule ids already rendered by the turn tail (or worker prompt), seeded off-hook. */
	readonly renderedRuleIds?: ReadonlySet<string>;
}

export interface ScopedRuleReminderDeps {
	/** Read-only supplier over the session's prepared rules snapshot; never reads from disk. */
	getSnapshot: (sessionId: string, cwd: string) => ScopedRuleSnapshot | null;
	/** Workspace root used for lexical path resolution; defaults to `process.cwd()`. */
	getCwd?: () => string;
}

export function formatScopedRulePointer(rule: Pick<ScopedReminderRule, "sourcePath" | "pathBase">): string {
	const posixSource = rule.sourcePath.replace(/\\/g, "/");
	const relToCwd =
		rule.pathBase && rule.pathBase.length > 0
			? posix.relative(posix.resolve("/", rule.pathBase), posix.resolve("/", posixSource))
			: posixSource;
	return `Read rule ${JSON.stringify(relToCwd)} (applies to this file).`;
}

function compilePointerLine(rule: ScopedReminderRule): string {
	if (rule.pointer !== undefined && rule.pointer.length > 0) return rule.pointer;
	return formatScopedRulePointer(rule);
}

/**
 * Compile matchers and cwd-relative pointers for all enabled path-scoped rules
 * once per snapshot. Enforces `selectActiveRules` semantics (`enabled`,
 * `paths:`, `pathBase`) and skips JIT delivery if the snapshot exceeds the glob
 * count or pattern length ceilings.
 */
export function compileScopedRules(rules: ReadonlyArray<ScopedReminderRule>): CompiledScopedRules {
	let totalGlobs = 0;
	const compiled: CompiledScopedRule[] = [];
	for (const rule of rules) {
		if (!rule.enabled || rule.paths === undefined || rule.paths.length === 0) continue;
		totalGlobs += rule.paths.length;
		if (totalGlobs > MAX_SCOPED_GLOBS) return { rules: [], skipped: true };
		const matchers: RegExp[] = [];
		for (const pattern of rule.paths) {
			if (pattern.length > MAX_GLOB_CHARS) return { rules: [], skipped: true };
			try {
				matchers.push(compileGlobRegex(pattern));
			} catch {
				// Malformed glob patterns are skipped, matching `selectActiveRules`.
			}
		}
		if (matchers.length > 0 && (rule.body.length > 0 || (rule.pointer !== undefined && rule.pointer.length > 0))) {
			compiled.push({ rule, matchers, pointer: compilePointerLine(rule) });
		}
	}
	return { rules: compiled, skipped: false };
}

function bareOverflow(count: number): string {
	return count === 1 ? "+1 more rule applies." : `+${count} more rules apply.`;
}

function formatOverflowLine(count: number, relPath: string | null, maxChars: number): string | null {
	if (relPath !== null) {
		const noun = count === 1 ? "rule" : "rules";
		const byPath = `+${count} more ${noun} for ${JSON.stringify(relPath)}`;
		if (byPath.length <= maxChars) return byPath;
	}
	const bare = bareOverflow(count);
	return bare.length <= maxChars ? bare : null;
}

function bodyLinesIfFits(body: string, maxLines: number, maxChars: number): string[] | null {
	if (body.length === 0 || body.length > maxChars || body.includes("\r")) return null;
	const split = body.split("\n");
	return split.length <= maxLines ? split : null;
}

function formatScopedRuleReminder(
	matched: ReadonlyArray<CompiledScopedRule>,
	relPath: string | null,
): { message: string; offeredIds: string[] } | null {
	const lines: string[] = [SCOPED_RULES_HEADER];
	let chars = SCOPED_RULES_HEADER.length;
	const offeredIds: string[] = [];

	for (let index = 0; index < matched.length; index += 1) {
		const entry = matched[index];
		if (!entry) break;
		const remainingAfter = matched.length - index - 1;
		const slotsLeft = MAX_REMINDER_LINES - lines.length;
		if (slotsLeft <= 0) break;

		if (slotsLeft === 1 && remainingAfter > 0) {
			const overflow = formatOverflowLine(remainingAfter + 1, relPath, MAX_REMINDER_CHARS - chars - 1);
			if (overflow !== null) lines.push(overflow);
			break;
		}

		const reserveLines = remainingAfter > 0 ? 1 : 0;
		const reserveChars = remainingAfter > 0 ? 1 + bareOverflow(remainingAfter).length : 0;
		const available = MAX_REMINDER_CHARS - chars - 1 - reserveChars;
		const inlined = bodyLinesIfFits(entry.rule.body, slotsLeft - reserveLines, available);
		if (inlined !== null) {
			lines.push(...inlined);
			chars += 1 + entry.rule.body.length;
			offeredIds.push(entry.rule.id);
			continue;
		}
		if (entry.pointer.length <= available) {
			lines.push(entry.pointer);
			chars += 1 + entry.pointer.length;
			offeredIds.push(entry.rule.id);
			continue;
		}

		const overflow = formatOverflowLine(remainingAfter + 1, relPath, MAX_REMINDER_CHARS - chars - 1);
		if (overflow !== null) lines.push(overflow);
		break;
	}

	if (offeredIds.length === 0) return null;
	const message = lines.join("\n");
	if (message.length > MAX_REMINDER_CHARS || message.split("\n").length > MAX_REMINDER_LINES) return null;
	return { message, offeredIds };
}

function resolveWorkspaceRelativePath(rawPath: string, cwd: string): string | null {
	if (rawPath.length === 0 || rawPath.length > MAX_PATH_CHARS) return null;
	const expanded = expandPath(rawPath);
	if (expanded.length === 0 || expanded.length > MAX_PATH_CHARS) return null;
	// One file has many spellings on Windows (`SRC\a.ts`, `C:\REPO~1\src\a.ts`), so both sides are compared as on disk.
	const onDisk = process.platform === "win32" ? canonicalizeRawPath(expanded, cwd) : null;
	const root = onDisk === null ? resolve(cwd) : canonicalizeExistingPath(cwd);
	const target = onDisk ?? (isAbsolute(expanded) ? resolve(expanded) : resolve(root, expanded));
	const rel = relative(root, target);
	if (rel.length === 0 || relativePathEscapes(rel)) return null;
	const posixRel = rel.replace(/\\/g, "/");
	return posixRel.length <= MAX_PATH_CHARS ? posixRel : null;
}

function extractToolPaths(input: MiddlewareHookInput): string[] {
	const reads = input.toolResultDetails?.reads;
	if ((input.toolName === undefined || input.toolName === ToolNames.Read) && Array.isArray(reads)) {
		const okPaths: string[] = [];
		for (const item of reads) {
			if (
				typeof item === "object" &&
				item !== null &&
				(item as { status?: unknown }).status === "ok" &&
				typeof (item as { path?: unknown }).path === "string" &&
				!(item as { details?: { notExecuted?: unknown } }).details?.notExecuted
			) {
				okPaths.push((item as { path: string }).path);
			}
		}
		return okPaths;
	}
	const out: string[] = [];
	const rawPath = input.toolArgs?.path;
	if (typeof rawPath === "string") out.push(rawPath);
	const rawPaths = input.toolArgs?.paths;
	if ((input.toolName === undefined || input.toolName === ToolNames.Read) && Array.isArray(rawPaths)) {
		for (const entry of rawPaths) {
			if (typeof entry === "string") out.push(entry);
		}
	}
	return out;
}

export function createScopedRuleReminderRegistration(deps: ScopedRuleReminderDeps): MiddlewareHookRegistration {
	const getCwd = deps.getCwd ?? (() => process.cwd());
	const offeredBySession = new Map<string, Set<string>>();

	return {
		id: SCOPED_RULE_REMINDER_REGISTRATION_ID,
		description: "delivers path-scoped project rules once when read, edit or write touches a matching file",
		hooks: ["after_tool"],
		evidence: "path:scoped-rules@session",
		toolNames: [ToolNames.Read, ToolNames.Edit, ToolNames.Write],
		evaluate(input: MiddlewareHookInput): ReadonlyArray<MiddlewareEffect> {
			if (input.metadata?.resultKind !== "ok") return NONE;
			if (input.toolResultDetails?.notExecuted) return NONE;
			const rawPaths = extractToolPaths(input);
			if (rawPaths.length === 0) return NONE;
			const cwd = getCwd();
			const relPaths: string[] = [];
			const seenRel = new Set<string>();
			for (const rawPath of rawPaths) {
				const relPath = resolveWorkspaceRelativePath(rawPath, cwd);
				if (relPath !== null && !seenRel.has(relPath)) {
					seenRel.add(relPath);
					relPaths.push(relPath);
				}
			}
			if (relPaths.length === 0) return NONE;
			const sessionKey = input.sessionId ?? "";
			const snapshot = deps.getSnapshot(sessionKey, cwd);
			if (snapshot === null) return NONE;
			const { compiled, renderedRuleIds } = snapshot;
			if (compiled.skipped || compiled.rules.length === 0) return NONE;

			let offered = offeredBySession.get(sessionKey);
			if (offered === undefined) {
				offered = new Set<string>(renderedRuleIds ?? []);
				offeredBySession.set(sessionKey, offered);
			}
			const matched: CompiledScopedRule[] = [];
			const matchedPaths = new Set<string>();
			for (const entry of compiled.rules) {
				const { rule, matchers } = entry;
				if (offered.has(rule.id)) continue;
				if (renderedRuleIds?.has(rule.id)) {
					offered.add(rule.id);
					continue;
				}
				const matchedRel = relPaths.find((relPath) => {
					const candidate = normalizeGlobInput(rule.pathBase ? `${rule.pathBase}/${relPath}` : relPath);
					return candidate.length <= MAX_PATH_CHARS && matchers.some((regex) => regex.test(candidate));
				});
				if (matchedRel !== undefined) {
					matched.push(entry);
					matchedPaths.add(matchedRel);
				}
			}
			if (matched.length === 0) return NONE;
			const singlePath = matchedPaths.size === 1 ? ([...matchedPaths][0] ?? null) : null;
			const formatted = formatScopedRuleReminder(matched, singlePath);
			if (formatted === null) return NONE;
			for (const id of formatted.offeredIds) offered.add(id);
			return [{ kind: "inject_reminder", severity: "info", audience: "model", message: formatted.message }];
		},
	};
}
