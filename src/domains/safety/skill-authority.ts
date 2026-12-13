// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { userInfo } from "node:os";
import path from "node:path";
import { devRootsHeldByOthers } from "../../core/dev-roots.js";
import { expandHome as expandLeadingHome } from "../../core/expand-home.js";
import { canonicalizeExistingPath, canonicalizeRawPath, type PathWalkMemo } from "../../core/path-canonical.js";
import { isSameOrDescendantResolved } from "../../core/path-containment.js";
import { projectLookupDirs } from "../../core/project-root.js";
import { pancodeConfigDir } from "../../core/xdg.js";
import { extractCommandCdTargets } from "./command-path-walks.js";
import type { PathPolicyOperation } from "./path-policy.js";

/** Active PanCode skill trees are operator-owned, independently of optional path
 * defaults. Keep lexical roots and resolve them again at admission: an operator
 * may install or replace a symlink after the session starts. Reads stay allowed.
 */
export function activePancodeSkillRoots(cwd: string): string[] {
	const dirs = projectLookupDirs(cwd);
	return [
		...new Set(
			["skills", "plugins", "extensions"].flatMap((kind) => [
				...dirs.map((dir) => path.join(dir, ".pancode", kind)),
				path.join(pancodeConfigDir(), kind),
			]),
		),
	];
}

/** Where one mutating path target can land, lexically and physically, from one possible working directory. */
export interface MutationCandidate {
	operation: PathPolicyOperation;
	lexical: string;
	resolved: string;
}

/**
 * Resolve every mutating target once per admission, so each authority check
 * that follows compares the same answers instead of walking the target again.
 */
export function mutationCandidates(
	targets: ReadonlyArray<{ operation: PathPolicyOperation; path: string }>,
	cwd: string,
	command: string | null,
	memo: PathWalkMemo,
): MutationCandidate[] {
	const workingDirs = [cwd];
	// Existing shell inspection extracts literal path-bearing operations. Include
	// their possible cd bases so a visible cd cannot hide the protected target.
	// This deliberately cannot interpret arbitrary programs, variables or aliases.
	// A shell cd is logical unless `-P` makes it physical, so both chains count.
	if (command !== null) {
		let logical = cwd;
		let physical = cwd;
		for (const destination of extractCommandCdTargets(command)) {
			const next = expandHome(destination);
			logical = path.resolve(logical, next);
			physical = canonicalizeRawPath(next, physical, memo) ?? path.resolve(physical, next);
			workingDirs.push(logical);
			if (physical !== logical) workingDirs.push(physical);
		}
	}
	const candidates: MutationCandidate[] = [];
	for (const target of targets) {
		if (target.operation === "read") continue;
		for (const directory of workingDirs) {
			const raw = expandHome(target.path);
			const lexical = path.resolve(directory, raw);
			// Physical, as the kernel resolves `link/..` in a write target.
			const resolved = canonicalizeRawPath(raw, directory, memo) ?? canonicalizeExistingPath(lexical, memo);
			candidates.push({ operation: target.operation, lexical, resolved });
		}
	}
	return candidates;
}

function reachesBoundary(candidate: MutationCandidate, boundary: string): boolean {
	if (
		isSameOrDescendantResolved(candidate.lexical, boundary) ||
		(candidate.operation === "delete" && isSameOrDescendantResolved(boundary, candidate.lexical))
	)
		return true;
	if (candidate.resolved === candidate.lexical) return false;
	return (
		isSameOrDescendantResolved(candidate.resolved, boundary) ||
		(candidate.operation === "delete" && isSameOrDescendantResolved(boundary, candidate.resolved))
	);
}

export function candidatesReachAny(
	roots: ReadonlyArray<string>,
	candidates: ReadonlyArray<MutationCandidate>,
): boolean {
	if (candidates.length === 0 || roots.length === 0) return false;
	const resolvedRoots = [...new Set(roots.map((root) => path.resolve(root)))];
	for (const candidate of candidates) {
		for (const root of resolvedRoots) {
			if (reachesBoundary(candidate, root)) return true;
		}
	}
	return false;
}

function rootBoundaries(root: string, memo: PathWalkMemo): readonly string[] {
	const lexical = path.resolve(root);
	const canonical = canonicalizeExistingPath(root, memo);
	return canonical === lexical ? [lexical] : [lexical, canonical];
}

export function skillMutationReason(
	roots: ReadonlyArray<string>,
	candidates: ReadonlyArray<MutationCandidate>,
	memo: PathWalkMemo,
): string | null {
	if (candidates.length === 0 || roots.length === 0) return null;
	// Deduplicate identical roots and identical lexical/canonical boundary pairs once up front while preserving
	// root order so the reported root stays identical to a linear scan.
	const seenRoots = new Set<string>();
	const entries: Array<{ root: string; boundaries: readonly string[] }> = [];
	for (const root of roots) {
		if (seenRoots.has(root)) continue;
		seenRoots.add(root);
		entries.push({ root, boundaries: rootBoundaries(root, memo) });
	}
	for (const candidate of candidates) {
		for (const { root, boundaries } of entries) {
			for (const boundary of boundaries) {
				if (reachesBoundary(candidate, boundary)) {
					return `active resource tree ${root} is operator-owned; draft changes outside installed resource roots and use the operator install or update interface`;
				}
			}
		}
	}
	return null;
}

/**
 * Dev extension folders another live session registered. The session that
 * registered a folder authors it; this one's model may not change it, whatever
 * the folder is named or where the operator pointed the session at it.
 */
export function foreignDevRootReason(candidates: ReadonlyArray<MutationCandidate>, memo: PathWalkMemo): string | null {
	if (candidates.length === 0) return null;
	const held = devRootsHeldByOthers();
	if (held.length === 0) return null;
	const entries = held.map(({ root, holder }) => ({
		root,
		holder,
		boundaries: rootBoundaries(root, memo),
	}));
	for (const candidate of candidates) {
		for (const { root, holder, boundaries } of entries) {
			for (const boundary of boundaries) {
				if (reachesBoundary(candidate, boundary)) {
					return `dev extension folder ${root} is registered to another session (pid ${holder.pid}); only that session develops it`;
				}
			}
		}
	}
	return null;
}

/**
 * Expands `~`/`~/` via `expandHome` and also `~<ownUser>` against the passwd home so
 * safety guards cannot be bypassed by spelling the running user's own account name.
 */
export function expandHome(value: string): string {
	if (!value.startsWith("~")) return value;
	const expanded = expandLeadingHome(value);
	if (expanded !== value) return expanded;
	// `~name` for the running account is its passwd home, whatever HOME holds.
	let account: { username: string; homedir: string } | null = null;
	try {
		account = userInfo();
	} catch {
		return value;
	}
	const prefix = `~${account.username}`;
	return value === prefix || value.startsWith(`${prefix}/`)
		? path.join(account.homedir, value.slice(prefix.length))
		: value;
}
