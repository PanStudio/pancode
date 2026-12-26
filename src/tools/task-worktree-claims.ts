// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { shellJoin } from "../core/shell-quote.js";
import { TASK_WORKTREE_KIND } from "../core/task-worktree-claim.js";
import type { ProcessLease } from "./process-lease.js";
import { ownerIsAlive, validProcessLease } from "./process-lease.js";
import type {
	PreservedTaskWorktree,
	TaskWorktree,
	TaskWorktreeRecoveryResult,
	TaskWorktreeState,
} from "./task-worktree.js";
import { restoreRecordedOverlay } from "./task-worktree-overlay.js";
import {
	checkTaskWorktreeHead,
	claimAccounted,
	OWNER_FILE_SUFFIX,
	replaceMarker,
	SAFE_RUN_ID,
	taskWorktreeHeadSteps,
} from "./task-worktree-ownership.js";
import type { TaskWorktreePreview } from "./task-worktree-preview.js";
import { ignoredAuthoredPaths } from "./worktree-commit.js";
import type { GitSteps } from "./worktree-git.js";
import {
	git,
	gitAsync,
	gitFailureReason,
	isCanonicalWorktreePathInside,
	runGitSteps,
	runGitStepsAsync,
} from "./worktree-git.js";
import { diskWorktreeParent } from "./worktree-root.js";

export const WORKING_TREE_STATUS = ["status", "--porcelain", "--untracked-files=all"];

export interface TaskClaim {
	runId: string;
	path: string;
	ownerPath: string;
	marker: Record<string, unknown>;
	branch: string;
	base: string;
	state: TaskWorktreeState;
	createdAt: string | null;
	owner: ProcessLease | null;
}

/**
 * Every task claim under the root whose facts are internally consistent: the
 * marker names this root, its own run id, the canonical branch, and a path
 * that is exactly `<parent>/<runId>` under an allowed parent. Anything else is not provably ours and
 * is never returned, so recovery never touches it.
 */
function readTaskClaims(canonical: string, allowedParents: ReadonlyArray<string>): TaskClaim[] {
	const parent = diskWorktreeParent(canonical);
	let names: string[];
	try {
		names = readdirSync(parent);
	} catch {
		return [];
	}
	const claims: TaskClaim[] = [];
	for (const name of names.sort()) {
		if (!name.endsWith(OWNER_FILE_SUFFIX)) continue;
		const runId = name.slice(0, -OWNER_FILE_SUFFIX.length);
		if (!SAFE_RUN_ID.test(runId)) continue;
		const ownerPath = join(parent, name);
		let marker: Record<string, unknown>;
		try {
			const value = JSON.parse(readFileSync(ownerPath, "utf8")) as unknown;
			if (typeof value !== "object" || value === null || Array.isArray(value)) continue;
			marker = value as Record<string, unknown>;
		} catch {
			continue;
		}
		// The claim names where its working tree is. It is believed only when
		// that is `<allowed parent>/<runId>`; recovery runs git and rm on it.
		if (typeof marker.path !== "string") continue;
		const path = marker.path;
		const pathParent = allowedParents.find((allowed) => resolve(allowed) === resolve(dirname(path)));
		if (pathParent === undefined || basename(path) !== runId) continue;
		if (
			marker.version !== 2 ||
			marker.kind !== TASK_WORKTREE_KIND ||
			marker.root !== canonical ||
			marker.runId !== runId ||
			marker.branch !== `pancode/task/${runId}` ||
			typeof marker.base !== "string" ||
			!/^[0-9a-f]{40,64}$/u.test(marker.base) ||
			(existsSync(path) && !isCanonicalWorktreePathInside(pathParent, path))
		) {
			continue;
		}
		const state: TaskWorktreeState =
			marker.state === "settled" || marker.state === "abandoned" || marker.state === "removed" ? marker.state : "active";
		claims.push({
			runId,
			path,
			ownerPath,
			marker,
			branch: marker.branch,
			base: marker.base,
			state,
			createdAt: typeof marker.createdAt === "string" ? marker.createdAt : null,
			owner: validProcessLease(marker.owner) ? marker.owner : null,
		});
	}
	return claims;
}

function claimedWorktree(root: string, claim: TaskClaim): TaskWorktree {
	const { ownerToken, sourceBranch } = claim.marker;
	if (typeof ownerToken !== "string") throw new Error(`task worktree ${claim.runId} has no ownership token`);
	return {
		root,
		runId: claim.runId,
		path: claim.path,
		parent: dirname(claim.path),
		branch: claim.branch,
		base: claim.base,
		...(typeof sourceBranch === "string" && sourceBranch.length > 0 ? { sourceBranch } : {}),
		ownerToken,
	};
}

/** Where a playbook keeps the start of the steps at work in a task worktree, and what a resume put aside of them. */
export function stepRefs(runId: string): string {
	return `refs/pancode/steps/${runId}/`;
}

const putAsideList = (runId: string) => ["for-each-ref", "--format=%(refname)", `${stepRefs(runId)}aside-*`];

/** The work of failed and cut-off steps a resume put aside from this worktree, which goes with it. */
export function putAsideRefs({ root, runId }: Pick<TaskWorktree, "root" | "runId">): string[] {
	return git(root, putAsideList(runId)).split("\n").filter(Boolean);
}

function dropStepRefs(root: string, runId: string): void {
	for (const ref of git(root, ["for-each-ref", "--format=%(refname)", stepRefs(runId)])
		.split("\n")
		.filter(Boolean))
		git(root, ["update-ref", "-d", ref]);
}

/** A clean index says nothing about commits left on detached HEAD (#17). */
function* removalHeadSteps(worktree: TaskWorktree, tip: string | null): GitSteps<void> {
	const head = yield* taskWorktreeHeadSteps(worktree);
	if (!head.ok) throw new Error(head.detail);
	if (tip === null) throw new Error(`the task branch was missing when HEAD ${head.commit} was screened`);
	if (tip !== head.commit) throw new Error(`checkout HEAD moved from ${tip} to ${head.commit}`);
}

/**
 * Why a dead owner's worktree must be kept, or null when it holds nothing: no
 * commit beyond its base and no modified, staged, or untracked file. Any git
 * failure is a reason to keep it. `unrecorded` says that nobody noted what was
 * written there (a crash, a playbook), so a file Git ignores counts too, as it
 * does for a landing: a removal would delete it without a word.
 */
export function workHeldBy(claim: TaskWorktree, unrecorded = false): string | null {
	try {
		const tip = git(claim.root, ["rev-parse", "--verify", `refs/heads/${claim.branch}`]);
		const commits = Number.parseInt(git(claim.root, ["rev-list", "--count", `${claim.base}..${tip}`]), 10);
		if (!Number.isSafeInteger(commits)) return "its commits could not be counted";
		if (commits > 0) {
			return existsSync(claim.path)
				? `${commits} commit(s) beyond its base`
				: `${commits} commit(s) beyond its base (its working tree is gone)`;
		}
		// Gone with a tmpfs root at reboot: whatever was uncommitted went with it.
		if (!existsSync(claim.path)) return null;
		const dirty = git(claim.path, WORKING_TREE_STATUS);
		if (dirty.length > 0) return `${dirty.split("\n").length} uncommitted path(s)`;
		runGitSteps(removalHeadSteps(claim, tip));
		const aside = putAsideRefs(claim);
		if (aside.length > 0) return `the work of a step that did not succeed, put aside as ${aside.join(", ")}`;
		const ignored = unrecorded ? ignoredAuthoredPaths(claim.path, null) : [];
		if (ignored.length === 0) return null;
		return `${ignored.length} path(s) Git ignores: ${ignored.slice(0, 10).join(", ")}${ignored.length > 10 ? ` and ${ignored.length - 10} more` : ""}`;
	} catch (error) {
		return gitFailureReason(error, error instanceof Error ? error.message : String(error));
	}
}

/** A path in a command for a person to paste. Double quotes are the ones cmd, PowerShell and Git Bash all take. */
export function pastedPath(path: string): string {
	return process.platform === "win32" ? `"${path}"` : shellJoin([path]);
}

/** `git -C <path>` for a person to paste. */
export function gitAt(path: string): string {
	return `git -C ${pastedPath(path)}`;
}

/** The command that shows what a kept worktree holds. `git log` shows none of the files a run left uncommitted. */
export function inspectCommand(kept: Pick<TaskWorktree, "path" | "base" | "branch">): string {
	try {
		if (existsSync(kept.path)) {
			const status = `${gitAt(kept.path)} status`;
			if (git(kept.path, WORKING_TREE_STATUS).length > 0) return status;
			if (git(kept.path, ["rev-parse", "HEAD"]) === kept.base) return `${status} --ignored`;
		}
	} catch {
		// Git cannot read the tree, so only the branch is left to show.
	}
	return `git log ${kept.base}..${kept.branch}`;
}

/**
 * Whether a finished run's worktree holds anything to land: a commit beyond its base, or any modified, staged
 * or untracked file. Fails toward true, so an unreadable tree keeps every gate that would have applied to it.
 * `unrecorded` as in `workHeldBy`, for a caller that removes what holds nothing.
 */
export function taskWorktreeHoldsWork(worktree: TaskWorktree, unrecorded = false): boolean {
	return workHeldBy(worktree, unrecorded) !== null;
}

function preservedView(
	claim: TaskClaim,
	state: TaskWorktreeState,
	reason: string,
	canonical: string,
): PreservedTaskWorktree {
	return {
		runId: claim.runId,
		path: claim.path,
		claimPath: claim.ownerPath,
		branch: claim.branch,
		base: claim.base,
		state,
		createdAt: claim.createdAt,
		reason,
		stale: claimIsStale(canonical, claim),
	};
}

/** `--verify --quiet` exits 1 with no output for a missing ref; any other failure leaves the question open. */
function missingOrUnknown(error: unknown): "missing" | "unknown" {
	return (error as { status?: unknown }).status === 1 ? "missing" : "unknown";
}

/** Whether `refs/heads/<branch>` exists, is provably absent (`rev-parse --verify --quiet` exit 1), or could not be checked. */
function branchState(canonical: string, branch: string): "exists" | "missing" | "unknown" {
	try {
		git(canonical, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
		return "exists";
	} catch (error) {
		return missingOrUnknown(error);
	}
}

/**
 * A claim whose branch and working tree are both gone. Either one surviving
 * may hold the run's only copy of its work, and a git failure is not proof of
 * absence, so both count as not stale.
 */
function claimIsStale(canonical: string, claim: Pick<TaskClaim, "branch" | "path">): boolean {
	return !existsSync(claim.path) && branchState(canonical, claim.branch) === "missing";
}

/**
 * Removes a worktree and answers why its folder is still there, or null. Windows keeps a folder while a program has a
 * file of it open or stands in it, and git has dropped the worktree and some of its files before it finds out. `later`
 * says when PanCode deletes it.
 */
export function removeWorktreeFolder(
	root: string,
	path: string,
	later = "at its next start or worktree dispatch here once it can",
): string | null {
	let dropped = true;
	let left: string | null = null;
	try {
		git(root, ["worktree", "remove", "--force", path]);
	} catch {
		dropped = false;
	}
	try {
		// Also after a success: Git for Windows exits 0 and leaves a junction, such as a linked node_modules, in the folder.
		rmSync(path, { recursive: true, force: true });
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code ?? "unknown error";
		left = `the folder ${path} is no longer needed but could not be deleted (${code}), most likely because a program still uses it; PanCode deletes it ${later}`;
	}
	if (!dropped) git(root, ["worktree", "prune"]);
	dropStepRefs(root, basename(path));
	return left;
}

/** Ends the claim of a removed worktree. With its folder `left`, the claim stays for {@link finishRemovedWorktrees}. */
export function releaseTaskClaim(ownerPath: string, left: string | null): void {
	if (left === null) {
		rmSync(ownerPath, { force: true });
		return;
	}
	const marker = JSON.parse(readFileSync(ownerPath, "utf8")) as Record<string, unknown>;
	replaceMarker(ownerPath, { ...marker, state: "removed" satisfies TaskWorktreeState });
}

/** Throws when the folder had to stay; the branch is gone and the claim says so by then. */
export function removeTaskClaim(
	canonical: string,
	claim: Pick<TaskClaim, "branch" | "ownerPath" | "path">,
	deleteBranch: boolean,
): void {
	const left = removeWorktreeFolder(canonical, claim.path);
	if (deleteBranch) git(canonical, ["branch", "-D", claim.branch]);
	releaseTaskClaim(claim.ownerPath, left);
	if (left !== null) throw new Error(left);
}

/** Deletes the folders an earlier removal had to leave. Returns the ones that still cannot go. */
export function finishRemovedWorktrees(
	canonical: string,
	allowedParents: ReadonlyArray<string>,
): TaskWorktreeRecoveryResult["failed"] {
	const failed: TaskWorktreeRecoveryResult["failed"] = [];
	for (const claim of readTaskClaims(canonical, allowedParents)) {
		if (claim.state !== "removed") continue;
		try {
			removeTaskClaim(canonical, claim, false);
		} catch (error) {
			failed.push({ runId: claim.runId, message: error instanceof Error ? error.message : String(error) });
		}
	}
	return failed;
}

/**
 * Remove a stale claim file for `doctor --fix`, after checking again that its
 * branch and working tree are still gone. Returns whether it was removed.
 */
export function clearStaleTaskClaim(root: string, entry: PreservedTaskWorktree): boolean {
	let canonical: string;
	try {
		canonical = realpathSync(root);
	} catch {
		return false;
	}
	const claim = readTaskClaims(canonical, [dirname(entry.path)]).find((candidate) => candidate.runId === entry.runId);
	if (claim === undefined || claim.ownerPath !== entry.claimPath || !claimIsStale(canonical, claim)) return false;
	dropStepRefs(canonical, claim.runId);
	rmSync(claim.ownerPath, { force: true });
	return true;
}

/**
 * Restart recovery for `worktree: true` dispatch. A crash used to leave the
 * worktree, its branch, and its claim under `.pancode/worktrees/` forever.
 * Only an `active` claim whose owner is provably gone is acted on: one that
 * holds no work is removed with its branch, and one that holds commits,
 * uncommitted files or files Git ignores becomes `abandoned` and is returned for the startup
 * report. It is never merged and never deleted. A live owner, an owner on
 * another host, a claim without a lease, and a settled or already abandoned
 * claim are left exactly as they are.
 */
export function recoverTaskWorktrees(
	root: string,
	/** Defaults to the project-root location; pass allowedWorktreeParents() to cover a configured root. */
	allowedParents?: ReadonlyArray<string>,
): TaskWorktreeRecoveryResult {
	const result: TaskWorktreeRecoveryResult = { removed: [], preserved: [], failed: [] };
	let canonical: string;
	try {
		canonical = realpathSync(root);
	} catch {
		return result;
	}
	const parents = allowedParents ?? [diskWorktreeParent(canonical)];
	result.failed.push(...finishRemovedWorktrees(canonical, parents));
	for (const claim of readTaskClaims(canonical, parents)) {
		if (claim.state !== "active" || claim.owner === null || ownerIsAlive(claim.owner)) continue;
		try {
			const worktree = claimedWorktree(canonical, claim);
			const head = Array.isArray(claim.marker.overlay) && existsSync(claim.path) ? checkTaskWorktreeHead(worktree) : null;
			if (head?.ok !== false) restoreRecordedOverlay(claim);
			const held = head?.ok === false ? head.detail : workHeldBy(worktree, true);
			if (held !== null) {
				replaceMarker(claim.ownerPath, { ...claim.marker, state: "abandoned" satisfies TaskWorktreeState });
				result.preserved.push(preservedView(claim, "abandoned", held, canonical));
				continue;
			}
			removeTaskClaim(canonical, claim, true);
			result.removed.push(claim.runId);
		} catch (error) {
			result.failed.push({ runId: claim.runId, message: error instanceof Error ? error.message : String(error) });
		}
	}
	return result;
}

/**
 * A fleet resume or another cleanup may have taken the claim while it was screened, and HEAD or the branch may have
 * moved: a claim no longer settled or no longer merged is kept without a word. The head is read before the tree,
 * since a worker that left its branch keeps its worktree at every launch.
 */
function* mergedAndCleanSteps(canonical: string, claim: TaskClaim, tip: string | null): GitSteps<boolean> {
	const marker = JSON.parse(readFileSync(claim.ownerPath, "utf8")) as Record<string, unknown>;
	if (marker.state !== "settled") return false;
	// The landing kept this worktree for files the status below never lists, and said so.
	if (claimAccounted(marker)?.ignored?.some((entry) => existsSync(join(claim.path, entry)))) return false;
	if ((yield [canonical, putAsideList(claim.runId)]).length > 0) return false;
	try {
		if (tip !== null) yield [canonical, ["merge-base", "--is-ancestor", tip, "HEAD"]];
	} catch (error) {
		// Exit 1 is git's "not an ancestor"; any other failure leaves the question open.
		if ((error as { status?: unknown }).status === 1) return false;
		throw error;
	}
	if (!existsSync(claim.path)) return true;
	yield* removalHeadSteps(claimedWorktree(canonical, claim), tip);
	return (yield [claim.path, WORKING_TREE_STATUS]).length === 0;
}

/**
 * Prune settled task worktrees whose branches are already merged into HEAD (or deleted) and whose
 * working trees hold no uncommitted changes (#80, #93). Active and abandoned crash worktrees are
 * never touched. Returns any pruning failures so callers can report them. Its reads run off the event loop, since
 * boot runs it just after first paint, and one listing answers for every claim that holds unmerged work; the removals
 * stay one at a time.
 */
export async function pruneMergedTaskWorktrees(
	root: string,
	options: { allowedParents?: ReadonlyArray<string>; excludeRunId?: string } = {},
): Promise<ReadonlyArray<{ runId: string; message: string }>> {
	const failed: Array<{ runId: string; message: string }> = [];
	let canonical: string;
	try {
		canonical = realpathSync(root);
	} catch {
		return failed;
	}
	const parents = options.allowedParents ?? [diskWorktreeParent(canonical)];
	const claims = readTaskClaims(canonical, parents).filter(
		(claim) => claim.state === "settled" && claim.runId !== options.excludeRunId,
	);
	if (claims.length === 0) return failed;
	let unmerged: ReadonlySet<string>;
	try {
		// Fails without a HEAD commit, which leaves nothing to be merged into.
		const refs = await gitAsync(canonical, [
			"for-each-ref",
			"--format=%(refname)",
			"--no-merged=HEAD",
			"refs/heads/pancode/task/",
		]);
		unmerged = new Set(refs.split("\n"));
	} catch {
		return failed;
	}
	for (const claim of claims) {
		// Most settled claims hold unmerged work and stop here; the listing only ever keeps a claim, never clears one.
		if (unmerged.has(`refs/heads/${claim.branch}`)) continue;
		try {
			if (existsSync(claim.path) && (await gitAsync(claim.path, WORKING_TREE_STATUS)).length !== 0) continue;
			const branch = await gitAsync(canonical, ["rev-parse", "--verify", "--quiet", `refs/heads/${claim.branch}`]).catch(
				missingOrUnknown,
			);
			if (branch === "unknown") continue;
			const tip = branch === "missing" ? null : branch;
			// Off the event loop first: a claim refused here is refused at every launch.
			if (!(await runGitStepsAsync(mergedAndCleanSteps(canonical, claim, tip)))) continue;
			// The removal forces, so what permits it is read again beside it, with nothing able to run in between.
			if (!runGitSteps(mergedAndCleanSteps(canonical, claim, tip))) continue;
			if (tip !== null && git(canonical, ["rev-parse", "--verify", `refs/heads/${claim.branch}`]) !== tip)
				throw new Error(`the task branch moved from ${tip} during pruning`);
			removeTaskClaim(canonical, claim, tip !== null);
		} catch (error) {
			failed.push({ runId: claim.runId, message: error instanceof Error ? error.message : String(error) });
		}
	}
	return failed;
}

/**
 * The task worktree `cwd` is in and the checkout whose run made it, which holds its claim and is where it lands; null
 * anywhere else, and in a task worktree that dispatched worktrees of its own.
 */
export function enclosingTaskWorktree(cwd: string): { checkout: string; runId: string } | null {
	let path: string;
	try {
		path = realpathSync(git(cwd, ["rev-parse", "--show-toplevel"]));
	} catch {
		// Outside any checkout; the landing says so itself.
		return null;
	}
	if (existsSync(diskWorktreeParent(path))) return null;
	for (const line of git(path, ["worktree", "list", "--porcelain"]).split("\n")) {
		if (!line.startsWith("worktree ")) continue;
		const checkout = resolve(line.slice("worktree ".length));
		const claim = readTaskClaims(checkout, [dirname(path)]).find((candidate) => candidate.path === path);
		if (claim !== undefined) return { checkout, runId: claim.runId };
	}
	return null;
}

/**
 * A finished run's task worktree as `fleet land` needs it, ownership token
 * included so landing can release the claim. A claim whose owner is alive is a
 * run in flight whose worker may still write, so it is reported as running.
 */
export function loadKeptTaskWorktree(
	root: string,
	runId: string,
	allowedParents?: ReadonlyArray<string>,
): { kind: "kept"; worktree: TaskWorktree; accounted?: TaskWorktreePreview } | { kind: "running" } | null {
	if (!SAFE_RUN_ID.test(runId)) return null;
	let canonical: string;
	try {
		canonical = realpathSync(root);
	} catch {
		return null;
	}
	const claim = readTaskClaims(canonical, allowedParents ?? [diskWorktreeParent(canonical)]).find(
		(candidate) => candidate.runId === runId,
	);
	if (claim === undefined || claim.state === "removed" || typeof claim.marker.ownerToken !== "string") return null;
	if (claim.state === "active" && claim.owner !== null && ownerIsAlive(claim.owner)) return { kind: "running" };
	const accounted = claimAccounted(claim.marker);
	return {
		kind: "kept",
		worktree: claimedWorktree(canonical, claim),
		...(accounted !== undefined ? { accounted } : {}),
	};
}

/**
 * The task worktrees that outlived their run, for doctor: settled ones kept on
 * purpose, abandoned ones recovery kept, and claims too old to carry a lease.
 * A claim whose owner is still alive is a run in flight and is not listed.
 */
export function listPreservedTaskWorktrees(
	root: string,
	allowedParents?: ReadonlyArray<string>,
): PreservedTaskWorktree[] {
	let canonical: string;
	try {
		canonical = realpathSync(root);
	} catch {
		return [];
	}
	const out: PreservedTaskWorktree[] = [];
	for (const claim of readTaskClaims(canonical, allowedParents ?? [diskWorktreeParent(canonical)])) {
		if (claim.state === "settled") out.push(preservedView(claim, "settled", "kept by its run", canonical));
		else if (claim.state === "abandoned")
			out.push(preservedView(claim, "abandoned", "its owner died holding work", canonical));
		else if (claim.state === "removed") continue;
		else if (claim.owner === null)
			out.push(preservedView(claim, "active", "its claim names no readable owner", canonical));
		else if (!ownerIsAlive(claim.owner))
			out.push(preservedView(claim, "active", "its owner is gone; opening pancode here recovers it", canonical));
	}
	return out;
}
