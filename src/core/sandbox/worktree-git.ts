// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { accessSync, constants, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { isSameOrDescendant, isStrictDescendant } from "../path-containment.js";

export function isDirectory(entry: string): boolean {
	try {
		return lstatSync(entry, { throwIfNoEntry: false })?.isDirectory() === true;
	} catch {
		return false;
	}
}

export function pathExists(entry: string): boolean {
	try {
		return lstatSync(entry, { throwIfNoEntry: false }) !== undefined;
	} catch {
		return false;
	}
}

export function realDir(entry: string): string | null {
	try {
		const real = realpathSync(entry);
		return isDirectory(real) ? real : null;
	} catch {
		return null;
	}
}

/** Whether git could open what lies below `entry`, by the access check git makes itself. */
export function searchable(entry: string): boolean {
	try {
		accessSync(entry, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

/** What git would read at `file`, a link followed. Null for anything but a readable regular file: a pipe would block. */
export function readFollowedFile(file: string): string | null {
	try {
		return statSync(file).isFile() ? readFileSync(file, "utf8") : null;
	} catch {
		return null;
	}
}

export function readRegularFile(file: string): string | null {
	try {
		return lstatSync(file, { throwIfNoEntry: false })?.isFile() === true ? readFileSync(file, "utf8") : null;
	} catch {
		return null;
	}
}

/**
 * The folder a `.git` or `commondir` file names. Git drops the line ends and nothing else, stops at a NUL, and leaves
 * the path to the kernel, which takes a `..` after the links before it where path.resolve would drop both.
 */
function pointedDir(base: string, text: string): string | null {
	const name = text.replace(/[\r\n]+$/u, "").split("\0", 1)[0] ?? "";
	if (name === "") return null;
	try {
		const real = realpathSync.native(path.isAbsolute(name) ? name : `${base}/${name}`);
		return isDirectory(real) ? real : null;
	} catch {
		return null;
	}
}

/** The git dir `dotGit` is, links to it, or names in a `gitdir: ` line. */
export function dotGitTarget(dotGit: string): string | null {
	const dir = realDir(dotGit);
	if (dir !== null) return dir;
	const text = readFollowedFile(dotGit);
	return text?.startsWith("gitdir: ") === true ? pointedDir(path.dirname(dotGit), text.slice("gitdir: ".length)) : null;
}

/** Impure: the dir `gitDir` shares hooks, config and objects from: the one its `commondir` names, or itself. */
export function gitCommonDir(gitDir: string): string {
	return namedCommonDir(gitDir) ?? gitDir;
}

/** Impure: `gitDir` without a `commondir`, else the dir that one names, or null when it names none. */
function namedCommonDir(gitDir: string): string | null {
	const pointer = path.join(gitDir, "commondir");
	if (!pathExists(pointer)) return gitDir;
	const text = readFollowedFile(pointer);
	return text === null ? null : pointedDir(gitDir, text);
}

/**
 * Impure: whether git's search for a repository ends at this `.git`. Git
 * passes over one that is not a whole git dir and takes the repository above.
 * A HEAD that is a link reads as no end, so the search errs toward covering more.
 */
export function endsGitSearch(dotGit: string): boolean {
	const gitDir = dotGitTarget(dotGit);
	if (gitDir === null) return false;
	const head = readRegularFile(path.join(gitDir, "HEAD")) ?? "";
	const commonDir = namedCommonDir(gitDir);
	return (
		commonDir !== null &&
		/^(?:ref:[ \t]{0,9}refs\/|[0-9a-fA-F]{40})/u.test(head) &&
		["objects", "refs"].every((name) => searchable(path.join(commonDir, name)))
	);
}

/** Impure: the directory holding the nearest `.git` at or above `workspace`, or null outside a repository. */
export function gitRepositoryTop(workspace: string, watched?: Set<string>): string | null {
	let top = path.resolve(workspace);
	while (true) {
		const candidate = path.join(top, ".git");
		watched?.add(candidate);
		if (pathExists(candidate)) return top;
		const parent = path.dirname(top);
		if (parent === top) return null;
		top = parent;
	}
}

/** For each workspace, itself and the git dirs its repository had when PanCode first looked. */
const firstGitDirs = new Map<string, ReadonlyArray<string>>();

/** The workspaces PanCode looked at before that hold `root`, whose contained commands could write a `.git` there. */
function enclosingWorkspaces(root: string): string[] {
	return [...firstGitDirs.keys()].filter((workspace) => isStrictDescendant(root, workspace));
}

/**
 * Impure: note which git dirs the repository of `workspace` has now, once.
 * Boot calls it before any contained command runs, because one can write a
 * `.git` or a `commondir` that names any folder. A `.git` that leads to no
 * whole repository gives none.
 */
export function rememberGitDirs(workspace: string): void {
	const root = realDir(workspace) ?? path.resolve(workspace);
	if (firstGitDirs.has(root) || enclosingWorkspaces(root).length > 0) return;
	const top = gitRepositoryTop(root);
	const dotGit = top === null ? null : path.join(top, ".git");
	const gitDir = dotGit !== null && endsGitSearch(dotGit) ? dotGitTarget(dotGit) : null;
	firstGitDirs.set(root, gitDir === null ? [root] : [root, gitDir, gitCommonDir(gitDir)]);
}

/**
 * Impure: whether a sandbox may mount the real path `dir` as a git dir of
 * `workspace`: one inside it, or one its repository had when PanCode first
 * looked. A workspace inside one seen before, such as a task worktree, may
 * use what that one may.
 */
export function gitDirAdmitted(workspace: string, dir: string): boolean {
	rememberGitDirs(workspace);
	const root = realDir(workspace) ?? path.resolve(workspace);
	const within = (held: ReadonlyArray<string>): boolean => held.some((entry) => isSameOrDescendant(dir, entry));
	const enclosing = enclosingWorkspaces(root);
	if (enclosing.length === 0) return within(firstGitDirs.get(root) ?? [root]);
	return within([root]) || enclosing.every((workspace) => within(firstGitDirs.get(workspace) ?? []));
}

interface TaskWorktreeGitLayout {
	/** The worktree's own admin directory, `<common>/worktrees/<id>`. */
	adminDir: string;
	/** The shared repository directory every worktree of the checkout uses. */
	commonDir: string;
}

/**
 * Resolve a linked worktree's Git directories from its `.git` file and the
 * admin directory's `commondir`, without spawning Git. Returns null for a
 * checkout whose `.git` is a directory or unreadable, or names a git dir
 * {@link gitDirAdmitted} refuses: a worker reads and writes what this returns.
 */
export function readTaskWorktreeGitLayout(worktreePath: string): TaskWorktreeGitLayout | null {
	const dotGit = path.join(worktreePath, ".git");
	rememberGitDirs(worktreePath);
	const adminDir = realDir(dotGit) === null ? dotGitTarget(dotGit) : null;
	if (adminDir === null) return null;
	const commonDir = gitCommonDir(adminDir);
	return [adminDir, commonDir].every((dir) => gitDirAdmitted(worktreePath, dir)) ? { adminDir, commonDir } : null;
}

/**
 * Git metadata a worker must write for `git add` and `git commit` on its task
 * branch in a linked worktree: the object store, the worktree's own admin
 * directory (index, HEAD, its reflog), and the ref and reflog directories that
 * hold the task branch. Git creates `<ref>.lock` beside the ref and renames it
 * into place, so the containing directory must be writable, not only the ref
 * file. For `pancode/task/<runId>` that directory is shared by every task
 * branch of the checkout; that is a known widening a per-branch directory
 * layout would remove.
 *
 * Everything else under the common directory (config, hooks, HEAD, packed-refs,
 * other branches, tags) stays read-only. Typed Git (Phase C) supplies its own
 * set through the same WorkerSandboxSpec field rather than editing this.
 */
export function taskWorktreeGitWritablePaths(layout: TaskWorktreeGitLayout, branch: string): string[] {
	const branchDir = path.posix.dirname(branch);
	const refDir = branchDir === "." ? "" : branchDir;
	return [
		path.join(layout.commonDir, "objects"),
		layout.adminDir,
		path.join(layout.commonDir, "refs", "heads", refDir),
		path.join(layout.commonDir, "logs", "refs", "heads", refDir),
	];
}
