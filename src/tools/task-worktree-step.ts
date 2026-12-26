// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * What lets a resumed playbook start a step that failed or was cut off (a kill, a stop, a crash) from clean files. Before
 * writing steps start, every file Git takes in the task worktree is committed beside its branch, under a ref whose
 * message names the steps; the ref goes once they are done. A resume that still finds it puts what they had changed aside
 * under a second ref and takes the files back to that commit. When a plan goes on after a step that was not done, the
 * next start has the start of that step as its second parent, so a resume knows every step that ran since. Both refs sit
 * in the shared `refs/pancode/`, because `git gc` in the checkout deletes what only a worktree's own refs hold.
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

function commitTree(path: string, tree: string, parents: string[], ...paragraphs: string[]): string {
	return git(path, [
		...["-c", `user.name=${COMMIT_IDENTITY}`, "-c", `user.email=${COMMIT_IDENTITY}@local`],
		...["commit-tree", "--no-gpg-sign", tree, ...parents.flatMap((parent) => ["-p", parent])],
		...paragraphs.flatMap((paragraph) => ["-m", paragraph]),
	]);
}

/**
 * Keep the files as they stand before `stepIds` start; with `afterNotDone` the start of the step before them
 * that was not done stays behind it. Throws when Git cannot, and keeps no older start then.
 */
export function keepStepStart(worktree: StepWorktree, stepIds: ReadonlyArray<string>, afterNotDone: boolean): void {
	const { path, runId } = worktree;
	const ref = startRef(runId);
	const names = `The files before ${stepIds.join(", ")}`;
	try {
		const parents = afterNotDone ? ["HEAD", ref] : ["HEAD"];
		git(path, ["update-ref", ref, commitTree(path, currentTree(path), parents, names, JSON.stringify(stepIds))]);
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

/** The starts kept in the worktree, oldest first. */
export function stepStarts({ path, runId }: Pick<StepWorktree, "path" | "runId">): StepStart[] {
	const starts: StepStart[] = [];
	let commit: string | undefined = git(path, ["for-each-ref", "--format=%(objectname)", startRef(runId)]);
	while (commit) {
		const lines: string[] = git(path, ["show", "-s", "--format=%P%n%B", commit]).split("\n");
		const [base = "", earlier] = (lines[0] ?? "").split(" ");
		starts.unshift({ commit, base, steps: JSON.parse(lines.at(-1) ?? "") as string[] });
		commit = earlier;
	}
	return starts;
}

function namedSteps(ids: ReadonlyArray<string>): string {
	return `step${ids.length === 1 ? "" : "s"} ${ids.join(", ")}`;
}

function commandsFor(worktree: StepWorktree, ref: string): string {
	const at = gitAt(worktree.path);
	return `${ref}. See it: ${at} show ${ref}; bring it back into the worktree once this run has ended: ${at} cherry-pick -n ${ref}. It goes when the worktree is landed or discarded`;
}

/**
 * Take a kept worktree back to where the steps that were not done in it started, and answer what a person must know of
 * it, one entry a notice. `done` names the steps the resume does not run again: the files never go back behind one of
 * these, so a step before it or beside it runs again on top of what it had changed. Safe to run again after a kill.
 */
export function restartSteps(worktree: TaskWorktree, done: ReadonlySet<string>): string[] {
	const starts = stepStarts(worktree);
	const behind = new Set<string>();
	while (starts.some(({ steps }) => steps.some((id) => done.has(id))))
		for (const id of starts.shift()?.steps ?? []) behind.add(id);
	const onTop = [...behind].filter((id) => !done.has(id));
	const said: string[] = [];
	if (onTop.length > 0) {
		const how = onTop.length === 1 ? "runs again, on top of what it" : "run again, on top of what they";
		said.push(
			`${namedSteps(onTop)} ${how} had already changed: the files cannot go back without the finished work of ${namedSteps([...behind].filter((id) => done.has(id)))}`,
		);
	}
	const again = [...new Set(starts.flatMap(({ steps }) => steps))];
	const restarted = starts[0] === undefined ? null : goBack(worktree, starts[0], again);
	if (restarted !== null) said.push(restarted);
	dropStepStart(worktree);
	return said;
}

/** Put aside what `steps` had changed since `start` and take files and branch back to it; null when nothing is to say. */
function goBack(worktree: TaskWorktree, start: StepStart, steps: string[]): string | null {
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
			git(path, [
				"update-ref",
				kept,
				commitTree(path, tree, [start.commit], `What ${named} had changed before the resume`),
			]);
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
