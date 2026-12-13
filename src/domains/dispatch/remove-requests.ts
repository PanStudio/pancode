// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Host-side removal for exact-file write roots.
 *
 * When a worker's `intent.write_roots` names an exact file (no trailing slash),
 * bubblewrap binds only that file writable inside a read-only parent directory
 * (`worker-process.ts`), so `unlink` from any shell command fails with EROFS.
 * Widening the mount to the parent directory would let commands write sibling
 * files outside the declared root, so instead the worker calls `limitation`
 * with `reason: "remove"` and `paths`, and the host process unlinks admitted
 * files once the attempt ends, before change measurement and worktree commit.
 *
 * Because the host performs the unlink outside every worker sandbox, this works
 * identically under `safety.workerIsolation: process` (where the worker process
 * itself runs inside bubblewrap) and across sandbox backends. On macOS,
 * `src/core/sandbox/seatbelt.ts` emits `(allow file-write* (subpath ...))`
 * without a read-only parent bind mount, so SBPL `file-write-unlink` permits
 * unlinking a literal writable path (though the profile itself is marked
 * unverified on macOS); this route does not depend on seatbelt behavior and
 * keeps both backends uniform.
 */
import { lstatSync, realpathSync, unlinkSync } from "node:fs";
import path from "node:path";
import { resolvePathBoundary, writeRootsCover } from "../../core/path-boundary.js";
import { isSameOrDescendant, relativePathEscapes } from "../../core/path-containment.js";
import { writeBoundariesNameDist } from "../../core/sandbox/worker-policy.js";
import { physicalSandboxPath } from "../../core/sandbox/worker-process.js";
import type { DispatchRequest } from "./contract.js";
import { resolveDispatchPathScope } from "./path-scope.js";
import { REMOVE_LIMITATION_REASON, succeededLimitationArgs } from "./write-root-requests.js";

export { REMOVE_LIMITATION_REASON };

export interface RemoveRequest {
	/** Number of succeeded `limitation` calls with reason `"remove"`. */
	callCount: number;
	/** Why the worker asked to remove the files, merged across calls. */
	scope: string;
	/** Requested file paths (run-cwd relative or absolute), in call order. */
	paths: string[];
}

export interface HostRemovedFile {
	/** Raw path string the worker passed in `limitation.paths`. */
	requested: string;
	/** Run-cwd-relative POSIX path that the host removed. */
	relativePath: string;
	/** Resolved absolute path under the run's cwd. */
	absolutePath: string;
}

export interface HostRefusedRemove {
	/** Raw path string the worker passed (or `"(none named)"` when a call omitted paths). */
	path: string;
	/** Why the host refused to remove it. */
	reason: string;
}

export interface HostRemoveOutcome {
	/** Number of succeeded `limitation` calls with reason `"remove"`. */
	callCount: number;
	applied: HostRemovedFile[];
	refused: HostRefusedRemove[];
}

interface NormalizedReadOnlyPath {
	resolved: string;
	physical: string;
}

/**
 * The remove request in a run's tool-call feed, merged across calls, or null.
 * Only a `limitation` call whose result was not an error counts, matching
 * {@link writeRootRequestFromEntries}.
 */
export function removeRequestFromEntries(entries: ReadonlyArray<unknown>): RemoveRequest | null {
	const scopes: string[] = [];
	const paths: string[] = [];
	let callCount = 0;
	for (const args of succeededLimitationArgs(
		entries,
		(candidate) => typeof candidate.reason === "string" && candidate.reason.trim() === REMOVE_LIMITATION_REASON,
	)) {
		callCount += 1;
		const scope = typeof args.scope === "string" ? args.scope.trim() : "";
		if (scope.length > 0 && !scopes.includes(scope)) scopes.push(scope);
		if (Array.isArray(args.paths)) {
			for (const entry of args.paths) {
				if (typeof entry !== "string" || entry.length === 0) continue;
				if (!paths.includes(entry)) paths.push(entry);
			}
		}
	}
	return callCount > 0 ? { callCount, scope: scopes.join("; ") || "unspecified", paths } : null;
}

/** Operator-facing text for one refused removal, used in recorded limitations and outcome details. */
export function formatRemoveRefusal(refusal: HostRefusedRemove): string {
	return `remove refused for ${refusal.path}: ${refusal.reason}`;
}

function trimTrailingSlashes(entry: string): string {
	return entry.length > 1 ? entry.replace(/\/+$/u, "") : entry;
}

function hasProtectedSegment(posixRel: string): boolean {
	return posixRel.split("/").some((segment) => segment === ".git" || segment === ".pancode");
}

function unpermittedDistPath(baseDir: string, posixRel: string, writeBoundaries: ReadonlyArray<string>): boolean {
	const segments = posixRel.split("/");
	for (let index = 0; index < segments.length; index += 1) {
		if (segments[index] !== "dist") continue;
		const distDir = path.join(baseDir, ...segments.slice(0, index + 1));
		if (!writeBoundariesNameDist(distDir, writeBoundaries, baseDir)) return true;
	}
	return false;
}

function matchesReadOnlyPath(candidate: string, readOnlyPaths: ReadonlyArray<NormalizedReadOnlyPath>): boolean {
	return readOnlyPaths.some(
		(entry) => isSameOrDescendant(candidate, entry.resolved) || isSameOrDescendant(candidate, entry.physical),
	);
}

/**
 * Validate and remove each requested file on the host outside any worker
 * sandbox. Every path must stay inside the run's cwd (both lexically and after
 * resolving parent symlinks), fall within the run's declared write roots, avoid
 * `.git`, `.pancode`, undeclared `dist/` and every read-only path, and refer to
 * an existing regular file or symlink (`lstat`, never following the link).
 * Refused paths are never touched and are returned in `refused`.
 */
export function applyRemoveRequest(input: {
	req: Pick<DispatchRequest, "cwd" | "intent" | "task" | "briefing">;
	/** The run's working directory (its task worktree when there is one). */
	cwd: string;
	/** Read-only paths sealed on the run's sandbox policy. */
	readOnlyPaths: ReadonlyArray<string>;
	request: RemoveRequest;
}): HostRemoveOutcome {
	const { req, request } = input;
	if (request.paths.length === 0) {
		return {
			callCount: request.callCount,
			applied: [],
			refused: [{ path: "(none named)", reason: "the remove request named no paths" }],
		};
	}
	const resolvedCwd = path.resolve(input.cwd);
	const realCwd = physicalSandboxPath(resolvedCwd);
	const writeBoundaries = resolveDispatchPathScope({ ...req, cwd: resolvedCwd } as DispatchRequest).writeBoundaries;
	const physicalWriteBoundaries =
		realCwd === resolvedCwd
			? writeBoundaries
			: resolveDispatchPathScope({ ...req, cwd: realCwd } as DispatchRequest).writeBoundaries;
	const readOnlyPaths: NormalizedReadOnlyPath[] = input.readOnlyPaths.map((entry) => {
		const resolved = path.resolve(entry);
		const physical = physicalSandboxPath(resolved);
		return {
			resolved: trimTrailingSlashes(resolved),
			physical: trimTrailingSlashes(physical),
		};
	});
	const applied: HostRemovedFile[] = [];
	const refused: HostRefusedRemove[] = [];
	const removedPhysical = new Set<string>();

	for (const raw of request.paths) {
		if (raw.length === 0 || raw.trim().length === 0 || raw.includes("\0")) {
			refused.push({ path: raw, reason: "path is empty or contains a NUL byte" });
			continue;
		}
		if (raw !== raw.trim()) {
			refused.push({ path: raw, reason: "path has leading or trailing whitespace" });
			continue;
		}
		if (raw.endsWith("/") || raw.endsWith("\\")) {
			refused.push({ path: raw, reason: "path names a directory; only regular files and symlinks may be removed" });
			continue;
		}
		const resolved = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(resolvedCwd, raw);
		const rel = path.relative(resolvedCwd, resolved);
		if (rel.length === 0 || relativePathEscapes(rel)) {
			refused.push({ path: raw, reason: "path resolves outside the run's working directory" });
			continue;
		}
		const posixRel = rel.split(path.sep).join("/");
		if (writeBoundaries.length === 0) {
			refused.push({ path: raw, reason: "this run declared no write roots" });
			continue;
		}
		if (!writeRootsCover(writeBoundaries, resolvePathBoundary(resolvedCwd, posixRel))) {
			refused.push({ path: raw, reason: "path is outside the run's write roots" });
			continue;
		}
		if (hasProtectedSegment(posixRel)) {
			refused.push({ path: raw, reason: "path is under .git or .pancode" });
			continue;
		}
		if (unpermittedDistPath(resolvedCwd, posixRel, writeBoundaries)) {
			refused.push({ path: raw, reason: "path is under dist/ and no write root names dist/" });
			continue;
		}
		if (matchesReadOnlyPath(resolved, readOnlyPaths)) {
			refused.push({ path: raw, reason: "path is inside a read-only path" });
			continue;
		}
		// Resolve the parent directory physically while leaving the final component
		// unfollowed so an ancestor symlink cannot redirect the unlink outside cwd
		// or the write roots, while a symlink at the leaf can still be unlinked itself.
		let parentReal: string;
		try {
			parentReal = realpathSync(path.dirname(resolved));
		} catch (err) {
			const detail = err instanceof Error ? err.message : String(err);
			refused.push({ path: raw, reason: `parent directory cannot be resolved: ${detail}` });
			continue;
		}
		const physicalTarget = path.join(parentReal, path.basename(resolved));
		const physRel = path.relative(realCwd, physicalTarget);
		if (physRel.length === 0 || relativePathEscapes(physRel)) {
			refused.push({ path: raw, reason: "path resolves outside the run's working directory through a symlink" });
			continue;
		}
		const physPosixRel = physRel.split(path.sep).join("/");
		if (!writeRootsCover(physicalWriteBoundaries, resolvePathBoundary(realCwd, physPosixRel))) {
			refused.push({ path: raw, reason: "physical path is outside the run's write roots" });
			continue;
		}
		if (hasProtectedSegment(physPosixRel)) {
			refused.push({ path: raw, reason: "physical path is under .git or .pancode" });
			continue;
		}
		if (unpermittedDistPath(realCwd, physPosixRel, physicalWriteBoundaries)) {
			refused.push({ path: raw, reason: "physical path is under dist/ and no write root names dist/" });
			continue;
		}
		if (matchesReadOnlyPath(physicalTarget, readOnlyPaths)) {
			refused.push({ path: raw, reason: "physical path is inside a read-only path" });
			continue;
		}
		if (removedPhysical.has(physicalTarget)) continue;
		let stat: ReturnType<typeof lstatSync>;
		try {
			stat = lstatSync(physicalTarget);
		} catch (err) {
			const detail = err instanceof Error ? err.message : String(err);
			refused.push({ path: raw, reason: `cannot stat path: ${detail}` });
			continue;
		}
		if (stat.isDirectory()) {
			refused.push({ path: raw, reason: "path is a directory; only regular files and symlinks may be removed" });
			continue;
		}
		if (!stat.isFile() && !stat.isSymbolicLink()) {
			refused.push({ path: raw, reason: "path is not a regular file or symlink" });
			continue;
		}
		try {
			unlinkSync(physicalTarget);
		} catch (err) {
			const detail = err instanceof Error ? err.message : String(err);
			refused.push({ path: raw, reason: `unlink failed: ${detail}` });
			continue;
		}
		removedPhysical.add(physicalTarget);
		applied.push({ requested: raw, relativePath: posixRel, absolutePath: resolved });
	}

	return { callCount: request.callCount, applied, refused };
}
