// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * What lets a resumed playbook start a step that failed or was cut off (a kill, a stop, a crash) from clean files. Before
 * writing steps start, every file Git takes in the task worktree is committed beside its branch, under a ref whose
 * message names the steps; the ref goes once they are done. A resume that still finds it puts what they had changed aside
 * under a second ref and takes the files back to that commit. When a plan goes on after a step that was not done, that
 * start stays and names the later steps as well, because their change goes with the files. Both refs sit in the shared
 * `refs/pancode/`, because `git gc` in the checkout deletes what only a worktree's own refs hold.
 */

import { snapshotTree } from "./task-land.js";
import { landedUntrackedPaths, type TaskWorktree } from "./task-worktree.js";
import { gitAt, putAsideRefs, stepRefs, WORKING_TREE_STATUS } from "./task-worktree-claims.js";
import { checkTaskWorktreeHead } from "./task-worktree-ownership.js";
import { COMMIT_IDENTITY, ignoredAuthoredPaths, nullDelimitedPaths } from "./worktree-commit.js";
import { git, gitBytes } from "./worktree-git.js";

type StepWorktree = Pick<TaskWorktree, "root" | "path" | "runId">;

const startRef = (runId: string) => `${stepRefs(runId)}start`;

function currentTree(path: string): string {
	return snapshotTree(path, "HEAD", landedUntrackedPaths(path, new Map()));
}

function commitTree(path: string, tree: string, parent: string, ...paragraphs: string[]): string {
	return git(path, [
		...["-c", `user.name=${COMMIT_IDENTITY}`, "-c", `user.email=${COMMIT_IDENTITY}@local`],
		...["commit-tree", "--no-gpg-sign", tree, "-p", parent],
		...paragraphs.flatMap((paragraph) => ["-m", paragraph]),
	]);
}

/**
 * Keep the files as they stand before `stepIds` start; with `afterNotDone` the start kept for a step before them that was
 * not done stays, and names them too. Throws when Git cannot, and keeps no start then.
 */
export function keepStepStart(worktree: StepWorktree, stepIds: ReadonlyArray<string>, afterNotDone: boolean): void {
	const { path, runId } = worktree;
	try {
		const kept = afterNotDone ? stepStart(worktree) : null;
		const steps = [...new Set([...(kept?.steps ?? []), ...stepIds])];
		const tree = kept === null ? currentTree(path) : `${kept.commit}^{tree}`;
		const names = [`The files before ${steps.join(", ")}`, JSON.stringify(steps)];
		git(path, ["update-ref", startRef(runId), commitTree(path, tree, kept?.base ?? "HEAD", ...names)]);
	} catch (error) {
		dropStepStart(worktree);
		throw error;
	}
}

export function dropStepStart({ path, runId }: StepWorktree): void {
	git(path, ["update-ref", "-d", startRef(runId)]);
}

interface StepStart {
	commit: string;
	base: string;
	steps: string[];
}

/** The start kept in the worktree; null when every step was done. */
export function stepStart({ path, runId }: Pick<StepWorktree, "path" | "runId">): StepStart | null {
	const commit = git(path, ["for-each-ref", "--format=%(objectname)", startRef(runId)]);
	if (commit === "") return null;
	const lines = git(path, ["show", "-s", "--format=%P%n%B", commit]).split("\n");
	return { commit, base: lines[0] ?? "", steps: JSON.parse(lines.at(-1) ?? "") as string[] };
}

function namedSteps(ids: ReadonlyArray<string>): string {
	return `step${ids.length === 1 ? "" : "s"} ${ids.join(", ")}`;
}

function commandsFor(worktree: StepWorktree, ref: string): string {
	const at = gitAt(worktree.path);
	return `${ref}. See it: ${at} show ${ref}; bring it back into the worktree once this run has ended: ${at} cherry-pick -n ${ref}. It goes when the worktree is landed or discarded`;
}

/**
 * Put aside what the steps that were not done in a kept worktree, and those after them, had changed, take files and
 * branch back to where they started, and answer what a person must know of it; null when nothing is to say. The start
 * stays until the resume has a record of its own: one killed before that leaves the earlier record to go by.
 */
export function restartSteps(worktree: TaskWorktree): string | null {
	const start = stepStart(worktree);
	if (start === null) return null;
	const { steps } = start;
	const { path, runId } = worktree;
	const named = namedSteps(steps);
	const head = checkTaskWorktreeHead(worktree);
	if (!head.ok) throw new Error(head.detail);
	const tree = currentTree(path);
	const changed = tree !== git(path, ["rev-parse", `${start.commit}^{tree}`]);
	let aside = "";
	let left: string[] = [];
	if (changed) {
		const earlier = putAsideRefs(worktree);
		// A resume killed after this ref was made finds the same files again.
		let kept = earlier.find((name) => git(path, ["rev-parse", `${name}^{tree}`]) === tree);
		if (kept === undefined) {
			kept = `${stepRefs(runId)}aside-${earlier.length + 1}`;
			git(path, ["update-ref", kept, commitTree(path, tree, start.commit, `What ${named} had changed before the resume`)]);
		}
		aside = `; what had been changed is put aside as ${commandsFor(worktree, kept)}`;
		// The index names the new files first, so the reset deletes them too.
		git(path, ["add", "-A", "--", "."]);
		git(path, ["reset", "-q", "--hard", start.commit]);
		left = nullDelimitedPaths(gitBytes(path, [...WORKING_TREE_STATUS, "-z"])).map((entry) => entry.slice(3));
	}
	if (changed || head.commit !== start.base) git(path, ["reset", "-q", start.base]);
	left.push(...ignoredAuthoredPaths(path, null));
	const stay =
		left.length === 0
			? ""
			: `. Not in any snapshot, so still there as they are: ${left.slice(0, 10).join(", ")}${left.length > 10 ? ` and ${left.length - 10} more` : ""}`;
	if (aside === "" && stay === "") return null;
	const again =
		steps.length === 1
			? "did not succeed and starts again from the files as they were before it"
			: "start again from the files as they were before them, because at least one did not succeed";
	return `${named} ${again}${aside}${stay}`;
}
