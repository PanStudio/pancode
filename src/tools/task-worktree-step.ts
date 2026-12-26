// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * What lets a resumed playbook start a step that was cut off (a kill, a stop, a crash) from clean files. Before writing
 * steps start, every file Git takes in the task worktree is committed beside its branch, under a ref whose message names
 * the steps; the ref goes once they ended by themselves. A resume that still finds it puts what they had changed aside
 * under a second ref and takes the files back to that commit. Both refs sit in the shared `refs/pancode/`, because `git
 * gc` in the checkout deletes what only a worktree's own refs hold.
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

/** Keep the files as they stand before `stepIds` start. Throws when Git cannot, and keeps no older start then. */
export function keepStepStart(worktree: StepWorktree, stepIds: ReadonlyArray<string>): void {
	const { path, runId } = worktree;
	dropStepStart(worktree);
	const names = `The files before ${stepIds.join(", ")}`;
	git(path, [
		"update-ref",
		startRef(runId),
		commitTree(path, currentTree(path), "HEAD", names, JSON.stringify(stepIds)),
	]);
}

export function dropStepStart({ path, runId }: StepWorktree): void {
	git(path, ["update-ref", "-d", startRef(runId)]);
}

function commandsFor(worktree: StepWorktree, ref: string): string {
	const at = gitAt(worktree.path);
	return `${ref}. See it: ${at} show ${ref}; bring it back into the worktree once this run has ended: ${at} cherry-pick -n ${ref}. It goes when the worktree is landed or discarded`;
}

/**
 * Take a kept worktree back to where the steps that were cut off in it started, and answer what a person must know of
 * it, or null when no step was cut off or it had changed nothing. `done` names the steps the resume does not run again:
 * a start that names one of them is that of steps which ended, and nothing is touched. Safe to run again after a kill.
 */
export function restartCutOffSteps(worktree: TaskWorktree, done: ReadonlySet<string>): string | null {
	const { path, runId } = worktree;
	const ref = startRef(runId);
	if (git(path, ["for-each-ref", "--format=%(refname)", ref]) === "") return null;
	const steps = JSON.parse(git(path, ["show", "-s", "--format=%B", ref]).split("\n").at(-1) ?? "") as string[];
	const named = `step${steps.length === 1 ? "" : "s"} ${steps.join(", ")}`;
	const again = steps.filter((id) => !done.has(id));
	if (again.length < steps.length) {
		dropStepStart(worktree);
		return again.length === 0
			? null
			: `${named} ran side by side and only ${again.join(", ")} runs again, on top of what it had already changed: the files cannot go back without the finished work`;
	}
	const head = checkTaskWorktreeHead(worktree);
	if (!head.ok) throw new Error(head.detail);
	const tree = currentTree(path);
	const base = git(path, ["rev-parse", `${ref}^`]);
	const changed = tree !== git(path, ["rev-parse", `${ref}^{tree}`]);
	let aside = "";
	let left: string[] = [];
	if (changed) {
		const earlier = putAsideRefs(worktree);
		// A resume killed after this ref was made finds the same files again.
		let kept = earlier.find((name) => git(path, ["rev-parse", `${name}^{tree}`]) === tree);
		if (kept === undefined) {
			kept = `${stepRefs(runId)}aside-${earlier.length + 1}`;
			git(path, ["update-ref", kept, commitTree(path, tree, ref, `What ${named} had changed when it was cut off`)]);
		}
		aside = `; what had been changed is put aside as ${commandsFor(worktree, kept)}`;
		// The index names the new files first, so the reset deletes them too.
		git(path, ["add", "-A", "--", "."]);
		git(path, ["reset", "-q", "--hard", ref]);
		left = nullDelimitedPaths(gitBytes(path, [...WORKING_TREE_STATUS, "-z"])).map((entry) => entry.slice(3));
	}
	if (changed || head.commit !== base) git(path, ["reset", "-q", base]);
	dropStepStart(worktree);
	left.push(...ignoredAuthoredPaths(path, null));
	const stay =
		left.length === 0
			? ""
			: `. Not in any snapshot, so still there as they are: ${left.slice(0, 10).join(", ")}${left.length > 10 ? ` and ${left.length - 10} more` : ""}`;
	return aside === "" && stay === ""
		? null
		: `${named} was cut off and starts again from the files as they were before it${aside}${stay}`;
}
