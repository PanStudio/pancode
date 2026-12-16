// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { gitExecFileSync } from "../../../core/internal-git-run.js";
import type { WikiMeta } from "./meta.js";

/** Above Node's 1 MiB default, so a large change set is listed rather than reported as unavailable. */
const GIT_PATH_LIST_MAX_BYTES = 128 * 1024 * 1024;

function splitNullTerminatedPaths(output: string): string[] {
	return output.split("\0").filter((path) => path.length > 0);
}

function collectChangedPaths(cwd: string, gitHead: string): Set<string> {
	const committed = gitExecFileSync(["diff", "--name-only", "-z", `${gitHead}..HEAD`], {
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
