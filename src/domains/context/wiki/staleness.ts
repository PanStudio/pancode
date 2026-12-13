// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { join, resolve } from "node:path";
import { sha256Hex } from "../../../core/hash.js";
import { gitExecFileSync } from "../../../core/internal-git-run.js";
import { repositoryRoot } from "../../../core/project-root.js";
import { readPancodeState } from "../state.js";
import { currentWikiGitHead, readWikiMeta, type WikiMeta } from "./meta.js";
import { captureWikiSourceContent, type WikiSourceContent, wikiSourcesMatch } from "./source-content.js";

export type WikiStaleness =
	| { state: "absent"; warning?: string }
	| { state: "fresh"; warning?: string }
	| { state: "stale"; changedFiles: number; warning?: string };

const GIT_DIFF_LINE_CAP = 200;
/** Above Node's 1 MiB default, so a large change set is listed rather than reported as unavailable. */
const GIT_PATH_LIST_MAX_BYTES = 128 * 1024 * 1024;
const STALENESS_CACHE_LIMIT = 16;
/** Dirty files modified this recently are not cached: a same-granularity rewrite could keep their stat. */
const STALENESS_RACY_WINDOW_MS = 2_000;

const stalenessCache = new Map<string, { key: string; value: WikiStaleness }>();

function splitNullTerminatedPaths(output: string): string[] {
	return output.split("\0").filter((path) => path.length > 0);
}

function collectChangedPaths(cwd: string, gitHead: string, currentHead?: string): Set<string> {
	const committed =
		currentHead !== undefined && currentHead === gitHead
			? ""
			: gitExecFileSync(["diff", "--name-only", "-z", `${gitHead}..HEAD`], {
					cwd,
					encoding: "utf8",
					maxBuffer: GIT_PATH_LIST_MAX_BYTES,
					stdio: ["ignore", "pipe", "ignore"],
				});
	const trackedWorking = gitExecFileSync(["diff", "--name-only", "-z", "HEAD"], {
		cwd,
		encoding: "utf8",
		maxBuffer: GIT_PATH_LIST_MAX_BYTES,
		stdio: ["ignore", "pipe", "ignore"],
	});
	const untracked = gitExecFileSync(["ls-files", "--others", "--exclude-standard", "-z"], {
		cwd,
		encoding: "utf8",
		maxBuffer: GIT_PATH_LIST_MAX_BYTES,
		stdio: ["ignore", "pipe", "ignore"],
	});
	return new Set([
		...splitNullTerminatedPaths(committed),
		...splitNullTerminatedPaths(trackedWorking),
		...splitNullTerminatedPaths(untracked),
	]);
}

/**
 * Repository-relative paths that changed since the wiki was written, committed
 * and working-tree alike. This is what scopes an update run: a page is rewritten
 * when one of the sources its front matter claims appears here, which replaces
 * asking a model to guess which pages a diff invalidates. Uncapped, because a
 * capped list would silently mark changed pages current. Null means comparison
 * is unavailable; an empty array means Git confirmed no changed paths.
 */
export function changedPathsSince(cwd: string, gitHead: string | null): string[] | null {
	if (!gitHead) return null;
	try {
		return [...collectChangedPaths(cwd, gitHead)];
	} catch {
		return null;
	}
}

type ChangedPathsObservation = { paths: Set<string>; count: number; warning?: string } | { warning: string };

function capChangedPaths(paths: Set<string>): { count: number; warning?: string } {
	const capped = [...paths].slice(0, GIT_DIFF_LINE_CAP);
	return {
		count: capped.length,
		...(paths.size > capped.length ? { warning: `changed file count capped at ${GIT_DIFF_LINE_CAP}` } : {}),
	};
}

const CHANGED_COUNT_FAILURE = "wiki staleness unavailable: git diff failed for the recorded wiki gitHead";

function observeChangedPaths(cwd: string, gitHead: string, currentHead: string): ChangedPathsObservation {
	try {
		const paths = collectChangedPaths(cwd, gitHead, currentHead);
		return { paths, ...capChangedPaths(paths) };
	} catch {
		return { warning: CHANGED_COUNT_FAILURE };
	}
}

function sourceContentDigest(content: WikiSourceContent): string {
	const hash = createHash("sha256");
	for (const path of Object.keys(content).sort()) {
		hash.update(`${path}\0${content[path] ?? "null"}\n`);
	}
	return hash.digest("hex");
}

function diffSkippedPaths(cwd: string): string[] | null {
	try {
		const output = gitExecFileSync(["ls-files", "--full-name", "-v", "-z"], {
			cwd,
			encoding: "utf8",
			maxBuffer: GIT_PATH_LIST_MAX_BYTES,
			stdio: ["ignore", "pipe", "ignore"],
		});
		const flagged: string[] = [];
		for (const entry of splitNullTerminatedPaths(output)) {
			// Lowercase tags mark assume-unchanged entries and `S` marks skip-worktree entries, both skipped by `git diff`.
			const tag = entry.charCodeAt(0);
			if (((tag >= 97 && tag <= 122) || entry[0] === "S") && entry[1] === " ") {
				flagged.push(entry.slice(2));
			}
		}
		return flagged;
	} catch {
		return null;
	}
}

function stagedStatusDigest(cwd: string): string | null {
	try {
		const output = gitExecFileSync(["diff", "--cached", "--name-status", "-z", "HEAD"], {
			cwd,
			encoding: "utf8",
			maxBuffer: GIT_PATH_LIST_MAX_BYTES,
			stdio: ["ignore", "pipe", "ignore"],
		});
		return sha256Hex(output);
	} catch {
		return null;
	}
}

function dirtyPathsSignature(gitRoot: string | null, paths: ReadonlySet<string>): string | null {
	if (gitRoot === null) return null;
	if (paths.size === 0) return "clean";
	if (paths.size > GIT_DIFF_LINE_CAP) return null;
	const now = Date.now();
	const parts: string[] = [];
	for (const relPath of [...paths].sort()) {
		try {
			const stat = lstatSync(join(gitRoot, relPath));
			// A directory or submodule entry can change internally without moving its own stat.
			if (!stat.isFile() && !stat.isSymbolicLink()) return null;
			if (now - Math.max(stat.mtimeMs, stat.ctimeMs) < STALENESS_RACY_WINDOW_MS) return null;
			parts.push(`${relPath}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.ino}`);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") {
				parts.push(`${relPath}:missing`);
				continue;
			}
			return null;
		}
	}
	return sha256Hex(parts.join("\0"));
}

function computeStalenessCacheKey(
	cwd: string,
	workspace: string,
	meta: WikiMeta,
	head: string,
	sourcesDigest: string,
	changedPaths: ReadonlySet<string>,
): string | null {
	const gitRoot = repositoryRoot(workspace);
	if (gitRoot === null || resolve(gitRoot) !== workspace) return null;
	const diffSkipped = diffSkippedPaths(cwd);
	const stagedDigest = stagedStatusDigest(cwd);
	if (diffSkipped === null || stagedDigest === null) return null;
	const inspected = diffSkipped.length === 0 ? changedPaths : new Set([...changedPaths, ...diffSkipped]);
	const dirtySig = dirtyPathsSignature(gitRoot, inspected);
	if (dirtySig === null) return null;
	const codemapTreeHash = readPancodeState(workspace)?.fingerprint.treeHash ?? "";
	return `${meta.updatedAt}\0${meta.contentHash}\0${head}\0${codemapTreeHash}\0${sourcesDigest}\0${stagedDigest}\0${dirtySig}`;
}

function rememberStaleness(workspace: string, key: string, value: WikiStaleness): void {
	stalenessCache.delete(workspace);
	stalenessCache.set(workspace, { key, value });
	while (stalenessCache.size > STALENESS_CACHE_LIMIT) {
		const oldest = stalenessCache.keys().next().value;
		if (oldest !== undefined) stalenessCache.delete(oldest);
	}
}

interface WikiCompleteness {
	pagesPlanned: number;
	pagesWritten: number;
	/** Planned pages the promoted wiki has not written yet. */
	owed: number;
}

/**
 * How much of the plan the promoted wiki actually covers. A page is the unit of
 * work now, so a run that loses pages to a deadline still promotes what it
 * finished and records the rest as owed. That makes "incomplete" a normal
 * resting state, distinct from "stale": an incomplete wiki can be perfectly
 * current with the tree and still be missing most of its pages.
 *
 * Null when no wiki exists or when its metadata carries no readable generation counts,
 * which is indistinguishable from complete and must not be reported as owing.
 */
export function wikiCompletenessFromMeta(meta: WikiMeta | null): WikiCompleteness | null {
	const generation = meta?.generation;
	if (!generation) return null;
	return {
		pagesPlanned: generation.pagesPlanned,
		pagesWritten: generation.pagesWritten,
		owed: Math.max(0, generation.pagesPlanned - generation.pagesWritten),
	};
}

export function wikiCompleteness(cwd: string): WikiCompleteness | null {
	return wikiCompletenessFromMeta(readWikiMeta(cwd));
}

/** Available old prose is not fresh while its refresh is still owed. */
function pendingRefresh(meta: WikiMeta): WikiStaleness | null {
	const available = new Set(meta.pages.map((page) => page.path));
	if (!meta.plan?.pages.some((page) => page.status !== "written" && available.has(page.path))) return null;
	return { state: "stale", changedFiles: 0, warning: "wiki has published pages awaiting successful validation" };
}

const MISSING_RECORDED_HEAD = "wiki staleness unavailable: recorded gitHead is missing";
const MISSING_CURRENT_HEAD = "wiki staleness unavailable: current git HEAD is missing";

/** Unknown Git evidence cannot certify freshness, even when the narrower source fingerprint matches. */
function unavailableStaleness(warning: string): WikiStaleness {
	return { state: "stale", changedFiles: 0, warning };
}

export function wikiStaleness(cwd: string): WikiStaleness {
	const meta = readWikiMeta(cwd);
	if (!meta) return { state: "absent" };
	const pending = pendingRefresh(meta);
	if (pending) return pending;
	if (!meta.gitHead) return unavailableStaleness(MISSING_RECORDED_HEAD);
	const head = currentWikiGitHead(cwd);
	if (!head) return unavailableStaleness(MISSING_CURRENT_HEAD);
	const diff = observeChangedPaths(cwd, meta.gitHead, head);
	if (!("count" in diff)) return unavailableStaleness(diff.warning);
	const stale: WikiStaleness = {
		state: "stale",
		changedFiles: diff.count,
		...(diff.warning ? { warning: diff.warning } : {}),
	};
	if (head !== meta.gitHead) return stale;
	const recordedSources = meta.plan?.sourceContent;
	if (!recordedSources || Object.keys(recordedSources).length === 0) return stale;

	const workspace = resolve(cwd);
	const sourcesDigest = sourceContentDigest(recordedSources);
	const cacheKey = computeStalenessCacheKey(cwd, workspace, meta, head, sourcesDigest, diff.paths);
	if (cacheKey !== null) {
		const cached = stalenessCache.get(workspace);
		if (cached && cached.key === cacheKey) return cached.value;
	}

	const result: WikiStaleness = wikiSourcesMatch(recordedSources, captureWikiSourceContent(cwd))
		? { state: "fresh" }
		: stale;
	if (cacheKey !== null) {
		const afterHead = currentWikiGitHead(cwd);
		const afterDiff = afterHead === head ? observeChangedPaths(cwd, meta.gitHead, afterHead) : null;
		const afterKey =
			afterHead === head && afterDiff !== null && "count" in afterDiff
				? computeStalenessCacheKey(cwd, workspace, meta, afterHead, sourcesDigest, afterDiff.paths)
				: null;
		if (afterKey === cacheKey) rememberStaleness(workspace, cacheKey, result);
	}
	return result;
}
