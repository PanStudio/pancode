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

import { isAbsolute, relative, resolve } from "node:path";
import { relativePathEscapes } from "../../core/path-containment.js";
import { ToolNames } from "../../core/tool-names.js";
import { compileGlobRegex, normalizeGlobInput } from "../../tools/ignore-policy.js";
import type { MiddlewareEffect, MiddlewareHookInput, MiddlewareHookRegistration } from "../middleware/index.js";
import type { ProjectRule } from "./project-rules.js";

export const SCOPED_RULE_REMINDER_REGISTRATION_ID = "observer.scoped-rules";

const SCOPED_RULES_HEADER = "# Project rules for files in working context";
const MAX_SCOPED_GLOBS = 64;
const MAX_GLOB_CHARS = 256;
const MAX_PATH_CHARS = 1024;
const MAX_REMINDER_LINES = 3;
const MAX_REMINDER_CHARS = 1500;
const NONE: ReadonlyArray<MiddlewareEffect> = [];

interface CompiledScopedRule {
	readonly rule: ProjectRule;
	readonly matchers: ReadonlyArray<RegExp>;
}

export interface CompiledScopedRules {
	readonly rules: ReadonlyArray<CompiledScopedRule>;
	readonly skipped: boolean;
}

export interface ScopedRuleSnapshot {
	/** Precompiled rules built off the hook from a session snapshot. */
	readonly compiled?: CompiledScopedRules;
	/** Raw rules when no precompiled table was supplied; compiled once per array reference. */
	readonly rules?: ReadonlyArray<ProjectRule>;
	/** Rule ids already rendered by the turn tail (or worker prompt), seeded off-hook. */
	readonly renderedRuleIds?: ReadonlySet<string>;
}

export interface ScopedRuleReminderDeps {
	/** Read-only supplier over the session's captured rules; never reads from disk. */
	getSnapshot: (sessionId: string, cwd: string) => ScopedRuleSnapshot | null;
	/** Workspace root used for lexical path resolution; defaults to `process.cwd()`. */
	getCwd?: () => string;
}

/**
 * Compile matchers for all enabled path-scoped rules once per snapshot.
 * Enforces `selectActiveRules` semantics (`enabled`, `paths:`, `pathBase`;
 * `excludes:` is not a matcher) and skips JIT delivery if the snapshot exceeds
 * the glob count or pattern length ceilings.
 */
export function compileScopedRules(rules: ReadonlyArray<ProjectRule>): CompiledScopedRules {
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
		if (matchers.length > 0 && rule.body.length > 0) {
			compiled.push({ rule, matchers });
		}
	}
	return { rules: compiled, skipped: false };
}

function escapeRulePath(filePath: string): string {
	return JSON.stringify(filePath.replace(/\\/g, "/"));
}

function pointerLine(rule: ProjectRule): string {
	return `Read rule ${escapeRulePath(rule.sourcePath)} (applies to this file).`;
}

function inlineFits(body: string, maxLines: number, maxChars: number): boolean {
	if (body.length === 0 || body.length > maxChars || body.includes("\r")) return false;
	return body.split("\n").length <= maxLines;
}

function formatOverflowLine(extraRules: ReadonlyArray<ProjectRule>, relPath: string, maxChars: number): string | null {
	const paths = extraRules.map((rule) => escapeRulePath(rule.sourcePath)).join(", ");
	const named = `+${extraRules.length} more rules: ${paths}`;
	if (named.length <= maxChars) return named;
	const byPath = `+${extraRules.length} more rules for ${escapeRulePath(relPath)}`;
	if (byPath.length <= maxChars) return byPath;
	const bare = `+${extraRules.length} more rules apply.`;
	return bare.length <= maxChars ? bare : null;
}

function formatScopedRuleReminder(
	matched: ReadonlyArray<ProjectRule>,
	relPath: string,
): { message: string; offeredIds: string[] } | null {
	if (matched.length === 0) return null;
	const budget = MAX_REMINDER_CHARS - SCOPED_RULES_HEADER.length - 1;
	if (matched.length === 1) {
		const rule = matched[0];
		if (!rule) return null;
		const content = inlineFits(rule.body, MAX_REMINDER_LINES - 1, budget) ? rule.body : pointerLine(rule);
		if (content.length > budget) return null;
		const message = `${SCOPED_RULES_HEADER}\n${content}`;
		if (message.length > MAX_REMINDER_CHARS || message.split("\n").length > MAX_REMINDER_LINES) return null;
		return { message, offeredIds: [rule.id] };
	}
	if (matched.length === 2) {
		const first = matched[0];
		const second = matched[1];
		if (!first || !second) return null;
		const secondPtr = pointerLine(second);
		const firstMax = budget - 1 - secondPtr.length;
		const firstLine = firstMax > 0 && inlineFits(first.body, 1, firstMax) ? first.body : pointerLine(first);
		const secondMax = budget - 1 - firstLine.length;
		const secondLine = secondMax > 0 && inlineFits(second.body, 1, secondMax) ? second.body : secondPtr;
		if (firstLine.length + 1 + secondLine.length > budget) {
			const fallbackFirst = pointerLine(first);
			const fallbackOverflow = formatOverflowLine([second], relPath, budget - 1 - fallbackFirst.length);
			if (fallbackOverflow === null || fallbackFirst.length + 1 + fallbackOverflow.length > budget) return null;
			return {
				message: `${SCOPED_RULES_HEADER}\n${fallbackFirst}\n${fallbackOverflow}`,
				offeredIds: [first.id, second.id],
			};
		}
		const message = `${SCOPED_RULES_HEADER}\n${firstLine}\n${secondLine}`;
		if (message.length > MAX_REMINDER_CHARS || message.split("\n").length > MAX_REMINDER_LINES) return null;
		return { message, offeredIds: [first.id, second.id] };
	}
	const first = matched[0];
	if (!first) return null;
	const rest = matched.slice(1);
	const firstPtr = pointerLine(first);
	const minOverflow = `+${rest.length} more rules apply.`;
	const firstMax = budget - 1 - minOverflow.length;
	const firstLine = firstMax > 0 && inlineFits(first.body, 1, firstMax) ? first.body : firstPtr;
	const overflowLine = formatOverflowLine(rest, relPath, budget - 1 - firstLine.length);
	if (overflowLine === null || firstLine.length + 1 + overflowLine.length > budget) return null;
	const message = `${SCOPED_RULES_HEADER}\n${firstLine}\n${overflowLine}`;
	if (message.length > MAX_REMINDER_CHARS || message.split("\n").length > MAX_REMINDER_LINES) return null;
	return { message, offeredIds: matched.map((rule) => rule.id) };
}

function resolveWorkspaceRelativePath(rawPath: string, cwd: string): string | null {
	if (rawPath.length === 0 || rawPath.length > MAX_PATH_CHARS) return null;
	const root = resolve(cwd);
	const target = isAbsolute(rawPath) ? resolve(rawPath) : resolve(root, rawPath);
	const rel = relative(root, target);
	if (rel.length === 0 || relativePathEscapes(rel)) return null;
	const posixRel = rel.replace(/\\/g, "/");
	return posixRel.length <= MAX_PATH_CHARS ? posixRel : null;
}

export function createScopedRuleReminderRegistration(deps: ScopedRuleReminderDeps): MiddlewareHookRegistration {
	const getCwd = deps.getCwd ?? (() => process.cwd());
	const compiledCache = new WeakMap<ReadonlyArray<ProjectRule>, CompiledScopedRules>();
	const offeredBySession = new Map<string, Set<string>>();

	const resolveCompiled = (snapshot: ScopedRuleSnapshot): CompiledScopedRules => {
		if (snapshot.compiled !== undefined) return snapshot.compiled;
		if (snapshot.rules === undefined) return { rules: [], skipped: false };
		const cached = compiledCache.get(snapshot.rules);
		if (cached !== undefined) return cached;
		const fresh = compileScopedRules(snapshot.rules);
		compiledCache.set(snapshot.rules, fresh);
		return fresh;
	};

	return {
		id: SCOPED_RULE_REMINDER_REGISTRATION_ID,
		description: "delivers path-scoped project rules once when read, edit or write touches a matching file",
		hooks: ["after_tool"],
		evidence: "path:scoped-rules@session",
		toolNames: [ToolNames.Read, ToolNames.Edit, ToolNames.Write],
		evaluate(input: MiddlewareHookInput): ReadonlyArray<MiddlewareEffect> {
			if (input.metadata?.resultKind !== "ok") return NONE;
			const rawPath = input.toolArgs?.path;
			if (typeof rawPath !== "string") return NONE;
			const cwd = getCwd();
			const relPath = resolveWorkspaceRelativePath(rawPath, cwd);
			if (relPath === null) return NONE;
			const sessionKey = input.sessionId ?? "";
			const snapshot = deps.getSnapshot(sessionKey, cwd);
			if (snapshot === null) return NONE;
			const compiled = resolveCompiled(snapshot);
			if (compiled.skipped || compiled.rules.length === 0) return NONE;

			let offered = offeredBySession.get(sessionKey);
			if (offered === undefined) {
				offered = new Set<string>(snapshot.renderedRuleIds ?? []);
				offeredBySession.set(sessionKey, offered);
			}
			const renderedRuleIds = snapshot.renderedRuleIds;
			const matched: ProjectRule[] = [];
			for (const entry of compiled.rules) {
				const { rule, matchers } = entry;
				if (offered.has(rule.id)) continue;
				if (renderedRuleIds?.has(rule.id)) {
					offered.add(rule.id);
					continue;
				}
				const candidate = normalizeGlobInput(rule.pathBase ? `${rule.pathBase}/${relPath}` : relPath);
				if (candidate.length > MAX_PATH_CHARS) continue;
				if (matchers.some((regex) => regex.test(candidate))) {
					matched.push(rule);
				}
			}
			if (matched.length === 0) return NONE;
			const formatted = formatScopedRuleReminder(matched, relPath);
			if (formatted === null) return NONE;
			for (const id of formatted.offeredIds) offered.add(id);
			return [{ kind: "inject_reminder", severity: "info", audience: "model", message: formatted.message }];
		},
	};
}
