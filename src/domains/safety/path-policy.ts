// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { homedir } from "node:os";
import path from "node:path";
import { canonicalizeExistingPath, canonicalizeRawPath, type PathWalkMemo } from "../../core/path-canonical.js";
import { isSameOrDescendantResolved } from "../../core/path-containment.js";

export type PathPolicyKind = "zeroAccessPaths" | "readOnlyPaths" | "noWritePaths" | "noDeletePaths";
export type PathPolicyOperation = "read" | "write" | "delete";

export interface PathPolicyInput {
	zeroAccessPaths?: ReadonlyArray<string>;
	readOnlyPaths?: ReadonlyArray<string>;
	noWritePaths?: ReadonlyArray<string>;
	noDeletePaths?: ReadonlyArray<string>;
}

export interface PathPolicyEntry {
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

function expandTilde(rawPath: string): string {
	if (rawPath === "~") return homedir();
	if (rawPath.startsWith("~/")) return path.join(homedir(), rawPath.slice(2));
	return rawPath;
}

function normalizePolicyEntry(rawPath: string, root: string): string {
	const expanded = expandTilde(rawPath.trim());
	const resolved = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(root, expanded);
	return canonicalizeExistingPath(resolved);
}

function blocksOperation(kind: PathPolicyKind, operation: PathPolicyOperation): boolean {
	if (kind === "zeroAccessPaths") return true;
	if (kind === "readOnlyPaths" || kind === "noWritePaths") return operation === "write" || operation === "delete";
	return operation === "delete";
}

interface PathPolicyOperationIndex {
	literalPaths: ReadonlySet<string>;
	patternPrefilter: RegExp | null;
}

type PathPolicyIndex = Record<PathPolicyOperation, PathPolicyOperationIndex>;

const policyIndexCache = new WeakMap<CompiledPathPolicy, PathPolicyIndex>();

/** A required literal substring (>= 2 chars) that cannot be altered by canonicalizing a prefix before `*`. */
function safePrefilterLiteral(source: string): string | null {
	const normalized = normalizeSeparators(source.trim());
	const star = normalized.indexOf("*");
	if (star === -1) return null;
	// Chunks after the first `*` (or any chunk of a bare basename glob) never undergo prefix canonicalization.
	const candidates = !normalized.includes("/") ? normalized.split("*") : normalized.slice(star + 1).split("*");
	let best = "";
	for (const part of candidates) if (part.length > best.length) best = part;
	return best.length >= 2 ? best : null;
}

function buildOperationIndex(
	entries: ReadonlyArray<PathPolicyEntry>,
	operation: PathPolicyOperation,
): PathPolicyOperationIndex {
	const literalPaths = new Set<string>();
	const prefilterTerms = new Set<string>();
	for (const entry of entries) {
		if (!blocksOperation(entry.kind, operation)) continue;
		const normalized = entry.path.length > 1 && entry.path.endsWith(path.sep) ? entry.path.slice(0, -1) : entry.path;
		literalPaths.add(process.platform === "win32" ? normalized.toLowerCase() : normalized);
		if (entry.pattern !== undefined) {
			const literal = safePrefilterLiteral(entry.source);
			prefilterTerms.add(
				literal !== null ? literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : `(?:${entry.pattern.source})`,
			);
		}
	}
	return {
		literalPaths,
		patternPrefilter: prefilterTerms.size === 0 ? null : new RegExp([...prefilterTerms].join("|")),
	};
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
	const resolvedRoot = canonicalizeExistingPath(path.resolve(root));
	const entries: PathPolicyEntry[] = [];
	const diagnostics: string[] = [];
	for (const kind of ORDERED_KINDS) {
		for (const rawPath of input[kind] ?? []) {
			const trimmed = rawPath.trim();
			if (trimmed.length === 0) {
				diagnostics.push(`${kind}: path must not be empty`);
				continue;
			}
			const entry: PathPolicyEntry = { kind, path: normalizePolicyEntry(trimmed, resolvedRoot), source: trimmed };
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
	return compiled;
}

export function evaluatePathPolicy(
	policy: CompiledPathPolicy,
	operation: PathPolicyOperation,
	targetPath: string,
	cwd = policy.root,
	memo?: PathWalkMemo,
): PathPolicyDecision {
	const expanded = expandTilde(targetPath);
	// Physical, the way the kernel resolves the path: `data/link/../x` lands
	// beside the link's target. An unresolvable path matches its lexical form;
	// path policy only adds blocks, and the syscall fails on it anyway.
	const lexicalTarget = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(cwd, expanded);
	const resolvedTarget = canonicalizeRawPath(expanded, cwd, memo) ?? canonicalizeExistingPath(lexicalTarget, memo);
	const index = policyIndex(policy)[operation];
	const literalHit = hasBlockingAncestor(resolvedTarget, index.literalPaths);
	if (!literalHit && index.patternPrefilter === null) return { kind: "allow" };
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
	// The combined RegExp is a prefilter only; any hit falls through to the ordered entry scan below.
	if (
		!literalHit &&
		index.patternPrefilter !== null &&
		!index.patternPrefilter.test(normalizedResolvedTarget) &&
		!index.patternPrefilter.test(normalizedRelativeTarget) &&
		(normalizedRawTarget === normalizedResolvedTarget || !index.patternPrefilter.test(normalizedRawTarget))
	) {
		return { kind: "allow" };
	}
	for (const entry of policy.entries) {
		if (!blocksOperation(entry.kind, operation)) continue;
		if (!matchesEntry(entry, resolvedTarget, normalizedResolvedTarget, normalizedRelativeTarget, normalizedRawTarget))
			continue;
		return {
			kind: "block",
			reasonCode: `path-policy:${entry.kind}`,
			reason: `${operation} denied by ${entry.kind} entry ${entry.source}`,
			matchedPath: entry.path,
			policyKind: entry.kind,
		};
	}
	return { kind: "allow" };
}

function matchesEntry(
	entry: PathPolicyEntry,
	resolvedTarget: string,
	normalizedResolvedTarget: string,
	normalizedRelativeTarget: string,
	normalizedRawTarget: string,
): boolean {
	if (isSameOrDescendantResolved(resolvedTarget, entry.path)) return true;
	if (entry.pattern === undefined) return false;
	return (
		entry.pattern.test(normalizedResolvedTarget) ||
		entry.pattern.test(normalizedRelativeTarget) ||
		entry.pattern.test(normalizedRawTarget)
	);
}

function compilePathPattern(rawPath: string, root: string): RegExp | null {
	if (!rawPath.includes("*")) return null;
	const expanded = expandTilde(rawPath.trim());
	const relative = normalizeSeparators(expanded);
	const relativePattern = segmentPattern(relative);
	// A bare basename glob like `*.pem` already matches under `root` as a suffix of any path.
	if (!relative.includes("/")) return new RegExp(relativePattern);
	const source = path.isAbsolute(expanded) ? expanded : path.join(root, expanded);
	const normalized = normalizeSeparators(canonicalizePatternSource(source));
	const absolutePattern = segmentPattern(normalized);
	return new RegExp(`(?:${absolutePattern})|(?:${relativePattern})`);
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
