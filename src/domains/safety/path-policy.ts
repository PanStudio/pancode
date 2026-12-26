// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import path from "node:path";
import { expandHome } from "../../core/expand-home.js";
import {
	canonicalizeExistingPath,
	canonicalizeRawPath,
	createPathWalkMemo,
	judgeByText,
	knowHostsOf,
	type PathWalkMemo,
} from "../../core/path-canonical.js";
import { isSameOrDescendantResolved } from "../../core/path-containment.js";

type PathPolicyKind = "zeroAccessPaths" | "readOnlyPaths" | "noWritePaths" | "noDeletePaths";
export type PathPolicyOperation = "read" | "write" | "delete";

export interface PathPolicyInput {
	zeroAccessPaths?: ReadonlyArray<string>;
	readOnlyPaths?: ReadonlyArray<string>;
	noWritePaths?: ReadonlyArray<string>;
	noDeletePaths?: ReadonlyArray<string>;
}

interface PathPolicyEntry {
	kind: PathPolicyKind;
	path: string;
	source: string;
	pattern?: RegExp;
}

export interface CompiledPathPolicy {
	root: string;
	entries: ReadonlyArray<PathPolicyEntry>;
	diagnostics: ReadonlyArray<string>;
}

export type PathPolicyDecision =
	| { kind: "allow" }
	| {
			kind: "block";
			reasonCode: `path-policy:${PathPolicyKind}`;
			reason: string;
			matchedPath: string;
			policyKind: PathPolicyKind;
	  };

const ORDERED_KINDS: readonly PathPolicyKind[] = ["zeroAccessPaths", "readOnlyPaths", "noWritePaths", "noDeletePaths"];

/**
 * The path a rule holds. A link in the workspace is the repository's word and not the author's, so where one leads to
 * another computer the rule goes by the link's text. The computer a rule outside the workspace lies on joins `places`.
 */
function normalizePolicyEntry(rawPath: string, root: string, memo: PathWalkMemo, places: string[]): string {
	const expanded = expandHome(rawPath.trim());
	const resolved = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(root, expanded);
	if (isSameOrDescendantResolved(resolved, root)) return judgeByText(() => canonicalizeExistingPath(resolved, memo));
	const canonical = canonicalizeExistingPath(resolved, memo);
	places.push(canonical);
	return canonical;
}

function blocksOperation(kind: PathPolicyKind, operation: PathPolicyOperation): boolean {
	if (kind === "zeroAccessPaths") return true;
	if (kind === "readOnlyPaths" || kind === "noWritePaths") return operation === "write" || operation === "delete";
	return operation === "delete";
}

interface PathPolicyOperationIndex {
	literalPaths: ReadonlySet<string>;
	patternEntries: ReadonlyArray<PathPolicyEntry>;
	/** Targets, as resolved and as written, that no pattern entry matched: a search's walk judges the same tree each time. */
	unmatched: Set<string>;
}

type PathPolicyIndex = Record<PathPolicyOperation, PathPolicyOperationIndex>;

// Above the 30,000 names the two walks of a recursive search may visit, or a full set empties before it is read again.
const UNMATCHED_TARGETS_MAX = 32_768;
const policyIndexCache = new WeakMap<CompiledPathPolicy, PathPolicyIndex>();

function buildOperationIndex(
	entries: ReadonlyArray<PathPolicyEntry>,
	operation: PathPolicyOperation,
): PathPolicyOperationIndex {
	const literalPaths = new Set<string>();
	const patternEntries: PathPolicyEntry[] = [];
	const seenPatterns = new Set<string>();
	for (const entry of entries) {
		if (!blocksOperation(entry.kind, operation)) continue;
		const normalized = entry.path.length > 1 && entry.path.endsWith(path.sep) ? entry.path.slice(0, -1) : entry.path;
		literalPaths.add(process.platform === "win32" ? normalized.toLowerCase() : normalized);
		if (entry.pattern !== undefined && !seenPatterns.has(entry.pattern.source)) {
			seenPatterns.add(entry.pattern.source);
			patternEntries.push(entry);
		}
	}
	return { literalPaths, patternEntries, unmatched: new Set() };
}

function policyIndex(policy: CompiledPathPolicy): PathPolicyIndex {
	const cached = policyIndexCache.get(policy);
	if (cached !== undefined) return cached;
	const built: PathPolicyIndex = {
		read: buildOperationIndex(policy.entries, "read"),
		write: buildOperationIndex(policy.entries, "write"),
		delete: buildOperationIndex(policy.entries, "delete"),
	};
	policyIndexCache.set(policy, built);
	return built;
}

function hasBlockingAncestor(resolvedTarget: string, literalPaths: ReadonlySet<string>): boolean {
	if (literalPaths.size === 0) return false;
	if (process.platform === "win32") {
		let cursor = resolvedTarget.toLowerCase();
		for (;;) {
			if (literalPaths.has(cursor)) return true;
			const parent = path.dirname(cursor);
			if (parent === cursor) return false;
			cursor = parent;
		}
	}
	if (literalPaths.has(resolvedTarget)) return true;
	for (let slash = resolvedTarget.lastIndexOf("/"); slash >= 0; slash = resolvedTarget.lastIndexOf("/", slash - 1)) {
		if (literalPaths.has(slash === 0 ? "/" : resolvedTarget.slice(0, slash))) return true;
		if (slash === 0) break;
	}
	return false;
}

export function compilePathPolicy(input: PathPolicyInput, root = process.cwd()): CompiledPathPolicy {
	// The entries share most of their folders. The memo ends with this call, so a later compile reads the disk again.
	const memo = createPathWalkMemo();
	const resolvedRoot = canonicalizeExistingPath(path.resolve(root), memo);
	knowHostsOf([resolvedRoot]);
	const places: string[] = [];
	const entries: PathPolicyEntry[] = [];
	const diagnostics: string[] = [];
	for (const kind of ORDERED_KINDS) {
		for (const rawPath of input[kind] ?? []) {
			const trimmed = rawPath.trim();
			if (trimmed.length === 0) {
				diagnostics.push(`${kind}: path must not be empty`);
				continue;
			}
			const entry: PathPolicyEntry = {
				kind,
				path: normalizePolicyEntry(trimmed, resolvedRoot, memo, places),
				source: trimmed,
			};
			const pattern = compilePathPattern(trimmed, resolvedRoot);
			if (pattern !== null) entry.pattern = pattern;
			entries.push(entry);
		}
	}
	const compiled: CompiledPathPolicy = {
		root: resolvedRoot,
		entries: entries.sort((a, b) => a.kind.localeCompare(b.kind) || a.path.localeCompare(b.path)),
		diagnostics,
	};
	policyIndex(compiled);
	knowHostsOf(places);
	return compiled;
}

export function evaluatePathPolicy(
	policy: CompiledPathPolicy,
	operation: PathPolicyOperation,
	targetPath: string,
	cwd = policy.root,
	memo?: PathWalkMemo,
): PathPolicyDecision {
	const expanded = expandHome(targetPath);
	// Physical, the way the kernel resolves the path: `data/link/../x` lands
	// beside the link's target. An unresolvable path matches its lexical form;
	// path policy only adds blocks, and the syscall fails on it anyway.
	const lexicalTarget = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(cwd, expanded);
	const physicalTarget = canonicalizeRawPath(expanded, cwd, memo);
	const resolvedTarget = physicalTarget ?? canonicalizeExistingPath(lexicalTarget, memo);
	const index = policyIndex(policy)[operation];
	// A Windows path nobody can place still opens a file, so no rule could be held against it.
	if (physicalTarget === null && process.platform === "win32") {
		const entry = policy.entries.find((candidate) => blocksOperation(candidate.kind, operation));
		if (entry !== undefined) {
			return {
				kind: "block",
				reasonCode: `path-policy:${entry.kind}`,
				reason: `${operation} denied: '${targetPath}' does not say which file it is; give its full path, from the drive letter on and without '..'`,
				matchedPath: targetPath,
				policyKind: entry.kind,
			};
		}
	}
	const literalHit = hasBlockingAncestor(resolvedTarget, index.literalPaths);
	const target = `${resolvedTarget}\0${targetPath}`;
	if (!literalHit && (index.patternEntries.length === 0 || index.unmatched.has(target))) return { kind: "allow" };
	const normalizedResolvedTarget = normalizeSeparators(resolvedTarget);
	const rootPrefix = policy.root.endsWith(path.sep) ? policy.root : `${policy.root}${path.sep}`;
	const relativeTarget =
		process.platform !== "win32" && resolvedTarget === policy.root
			? ""
			: process.platform !== "win32" && resolvedTarget.startsWith(rootPrefix)
				? resolvedTarget.slice(rootPrefix.length)
				: path.relative(policy.root, resolvedTarget);
	const normalizedRelativeTarget = normalizeSeparators(relativeTarget);
	const normalizedRawTarget = normalizeSeparators(targetPath);
	const candidates = literalHit ? policy.entries : index.patternEntries;
	for (const entry of candidates) {
		if (literalHit && !blocksOperation(entry.kind, operation)) continue;
		const matched = literalHit
			? matchesEntry(entry, resolvedTarget, normalizedResolvedTarget, normalizedRelativeTarget, normalizedRawTarget)
			: matchesPattern(entry.pattern, normalizedResolvedTarget, normalizedRelativeTarget, normalizedRawTarget);
		if (!matched) continue;
		return {
			kind: "block",
			reasonCode: `path-policy:${entry.kind}`,
			reason: `${operation} denied by ${entry.kind} entry ${entry.source}`,
			matchedPath: entry.path,
			policyKind: entry.kind,
		};
	}
	if (!literalHit) {
		if (index.unmatched.size >= UNMATCHED_TARGETS_MAX) index.unmatched.clear();
		index.unmatched.add(target);
	}
	return { kind: "allow" };
}

function matchesPattern(
	pattern: RegExp | undefined,
	normalizedResolvedTarget: string,
	normalizedRelativeTarget: string,
	normalizedRawTarget: string,
): boolean {
	if (pattern === undefined) return false;
	return (
		pattern.test(normalizedResolvedTarget) ||
		pattern.test(normalizedRelativeTarget) ||
		(normalizedRawTarget !== normalizedResolvedTarget && pattern.test(normalizedRawTarget))
	);
}

function matchesEntry(
	entry: PathPolicyEntry,
	resolvedTarget: string,
	normalizedResolvedTarget: string,
	normalizedRelativeTarget: string,
	normalizedRawTarget: string,
): boolean {
	if (isSameOrDescendantResolved(resolvedTarget, entry.path)) return true;
	return matchesPattern(entry.pattern, normalizedResolvedTarget, normalizedRelativeTarget, normalizedRawTarget);
}

function compilePathPattern(rawPath: string, root: string): RegExp | null {
	if (!rawPath.includes("*")) return null;
	const expanded = expandHome(rawPath.trim());
	const relative = normalizeSeparators(expanded);
	const relativePattern = segmentPattern(relative);
	// A bare basename glob like `*.pem` already matches under `root` as a suffix of any path.
	const flags = process.platform === "win32" ? "i" : "";
	if (!relative.includes("/")) return new RegExp(relativePattern, flags);
	const source = path.isAbsolute(expanded) ? expanded : path.join(root, expanded);
	const normalized = normalizeSeparators(canonicalizePatternSource(source));
	const absolutePattern = segmentPattern(normalized);
	return new RegExp(`(?:${absolutePattern})|(?:${relativePattern})`, flags);
}

function canonicalizePatternSource(patternPath: string): string {
	const wildcardIndex = patternPath.indexOf("*");
	if (wildcardIndex === -1) return canonicalizeExistingPath(patternPath);
	const fixedPrefix = patternPath.slice(0, wildcardIndex);
	const separatorIndex = fixedPrefix.lastIndexOf(path.sep);
	if (separatorIndex === -1) return patternPath;
	const prefix = patternPath.slice(0, separatorIndex + 1);
	const suffix = patternPath.slice(separatorIndex + 1);
	return path.join(canonicalizeExistingPath(prefix), suffix);
}

function segmentPattern(rawPath: string): string {
	const escaped = rawPath
		.split("*")
		.map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
		.join("[^/]*");
	return `(?:^|/)${escaped}(?:$|/)`;
}

function normalizeSeparators(value: string): string {
	return path.sep === "/" ? value : value.split(path.sep).join("/");
}
