// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { accessSync, constants, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { expandHome } from "../expand-home.js";
import { withoutRepositoryEnv } from "../internal-git.js";
import { gitExecFileSync } from "../internal-git-run.js";
import { isSameOrDescendant, isStrictDescendant } from "../path-containment.js";
import { shellQuote } from "../shell-quote.js";

/** What `read` returns, or `otherwise` when the file system refuses. */
export function readOr<T>(otherwise: T, read: () => T): T {
	try {
		return read();
	} catch {
		return otherwise;
	}
}

export function isDirectory(entry: string): boolean {
	return readOr(false, () => lstatSync(entry, { throwIfNoEntry: false })?.isDirectory() === true);
}

export function pathExists(entry: string): boolean {
	return readOr(false, () => lstatSync(entry, { throwIfNoEntry: false }) !== undefined);
}

export function realDir(entry: string): string | null {
	const real = readOr(null, () => realpathSync(entry));
	return real !== null && isDirectory(real) ? real : null;
}

/** Whether git could open what lies below `entry`, by the access check git makes itself. */
export function searchable(entry: string): boolean {
	return readOr(false, () => accessSync(entry, constants.X_OK) === undefined);
}

/** What git would read at `file`, a link followed. Null for anything but a readable regular file: a pipe would block. */
export function readFollowedFile(file: string): string | null {
	return readOr(null, () => (statSync(file).isFile() ? readFileSync(file, "utf8") : null));
}

export function readRegularFile(file: string): string | null {
	return readOr(null, () =>
		lstatSync(file, { throwIfNoEntry: false })?.isFile() === true ? readFileSync(file, "utf8") : null,
	);
}

/**
 * The folder a `.git` or `commondir` file names. Git drops the line ends and nothing else, stops at a NUL, and leaves
 * the path to the kernel, which takes a `..` after the links before it where path.resolve would drop both.
 */
function pointedDir(base: string, text: string): string | null {
	const name = text.replace(/[\r\n]+$/u, "").split("\0", 1)[0] ?? "";
	if (name === "") return null;
	const real = readOr(null, () => realpathSync.native(path.isAbsolute(name) ? name : `${base}/${name}`));
	return real !== null && isDirectory(real) ? real : null;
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
export function namedCommonDir(gitDir: string): string | null {
	const pointer = path.join(gitDir, "commondir");
	if (readOr(false, () => lstatSync(pointer, { throwIfNoEntry: false }) === undefined)) return gitDir;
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

/** Includes followed while reading a core value. */
const GIT_CONFIG_INCLUDE_DEPTH = 4;

/** One git config value: quotes removed, escapes applied, an unquoted comment dropped. */
function gitConfigValue(raw: string): string {
	let value = "";
	let quoted = false;
	for (let at = 0; at < raw.length; at++) {
		const char = raw[at];
		if (char === "\\" && at + 1 < raw.length) {
			const next = raw[++at];
			value += next === "n" ? "\n" : next === "t" ? "\t" : next;
			continue;
		}
		if (char === '"') {
			quoted = !quoted;
			continue;
		}
		if (!quoted && (char === "#" || char === ";")) break;
		value += char;
	}
	return value.trim();
}

/** A config path value: `~/` is the home directory, a relative path is taken from `base`. */
export function gitConfigPath(value: string, base: string): string {
	const expanded = expandHome(value);
	return expanded !== value ? expanded : path.resolve(base, value);
}

/** Every value of `core.<name>` in one config file and in the files it includes, conditionally or not. */
export function configCoreValues(
	name: "hookspath" | "worktree",
	file: string,
	depth: number,
	watched?: Set<string>,
): string[] {
	watched?.add(file);
	const text = readFollowedFile(file) ?? "";
	const values: string[] = [];
	let section = "";
	for (const raw of text.split(/\r?\n/u)) {
		let line = raw.trim();
		const header = /^\[([^\]]*)\](.*)$/u.exec(line);
		if (header !== null) {
			section = (header[1] ?? "").trim().toLowerCase();
			line = (header[2] ?? "").trim();
		}
		const entry = /^([A-Za-z][\w-]*)\s*=(.*)$/u.exec(line);
		if (entry === null) continue;
		const key = (entry[1] ?? "").toLowerCase();
		const value = gitConfigValue(entry[2] ?? "");
		if (value === "") continue;
		if (section === "core" && key === name) values.push(value);
		else if (
			key === "path" &&
			(section === "include" || section.startsWith("includeif")) &&
			depth < GIT_CONFIG_INCLUDE_DEPTH
		) {
			values.push(...configCoreValues(name, gitConfigPath(value, path.dirname(file)), depth + 1, watched));
		}
	}
	return values;
}

/** The work trees core.worktree names for `gitDir`. Git moves the value to config.worktree with worktreeConfig on. */
export function coreWorktrees(gitDir: string): string[] {
	return ["config", "config.worktree"].flatMap((name) =>
		configCoreValues("worktree", path.join(gitDir, name), 0).map((value) => gitConfigPath(value, gitDir)),
	);
}

/** Only Git knows which includes and worktree scope are active and which assignment wins. */
function pointsBack(gitDir: string, top: string): boolean {
	return readOr(false, () => {
		const [scope, origin, value] = gitExecFileSync(
			["--git-dir", gitDir, "config", "--show-scope", "--show-origin", "--type=path", "-z", "--get", "core.worktree"],
			{ cwd: top, env: withoutRepositoryEnv(), encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 2000 },
		).split("\0");
		if ((scope !== "local" && scope !== "worktree") || !origin?.startsWith("file:") || !value) return false;
		const source = origin.slice(5);
		const file = realpathSync.native(path.isAbsolute(source) ? source : `${top}/${source}`);
		const checkout = realpathSync.native(path.isAbsolute(value) ? value : `${gitDir}/${value}`);
		return !isSameOrDescendant(file, top) && checkout === top;
	});
}

/** The work tree a linked worktree's admin dir names in its `gitdir` file. */
function linkedWorkTree(gitDir: string): string | null {
	const dotGit = (readRegularFile(path.join(gitDir, "gitdir")) ?? "").replace(/[\r\n]+$/u, "");
	return path.basename(dotGit) === ".git" ? pointedDir(gitDir, path.dirname(dotGit)) : null;
}

/** A work tree whose `.git` names a git dir that does not name it back: `git init --separate-git-dir` leaves one, or mv. */
interface SeparateGitDir {
	workTree: string;
	gitDirs: ReadonlyArray<string>;
	/** The operator said no, so the sandbox keeps it read-only and nobody is asked again. */
	declined?: true;
}

/** What a workspace's sandbox may mount, and what it may once the operator vouches for it. */
interface HeldGitDirs {
	own: ReadonlyArray<string>;
	separate: SeparateGitDir | null;
}

/** Each workspace's git dirs as they were when PanCode first looked. */
const firstGitDirs = new Map<string, HeldGitDirs>();

/** The workspaces PanCode looked at before that hold `root`, whose contained commands could write a `.git` there. */
function enclosingWorkspaces(root: string): HeldGitDirs[] {
	return [...firstGitDirs].flatMap(([workspace, held]) => (isStrictDescendant(root, workspace) ? [held] : []));
}

/** A workspace can forge both sides of a backlink inside itself, including a .git directory borrowing an ancestor. */
function gitDirsNow(root: string): HeldGitDirs {
	const top = gitRepositoryTop(root);
	const dotGit = top === null ? null : path.join(top, ".git");
	const gitDir = dotGit !== null && endsGitSearch(dotGit) ? dotGitTarget(dotGit) : null;
	if (top === null || dotGit === null || gitDir === null) return { own: [root], separate: null };
	const commonDir = namedCommonDir(gitDir);
	if (commonDir === null) return { own: [root], separate: null };
	const gitDirs = [gitDir, commonDir];
	const folder = isDirectory(dotGit);
	if (!folder && realDir(dotGit) !== null) return { own: [root], separate: null };
	const held =
		gitDir === commonDir
			? folder || pointsBack(gitDir, top)
			: !isSameOrDescendant(gitDir, top) &&
				path.dirname(gitDir) === path.join(commonDir, "worktrees") &&
				linkedWorkTree(gitDir) === top;
	if (held || gitDirs.every((dir) => isSameOrDescendant(dir, root))) return { own: [root, ...gitDirs], separate: null };
	return { own: [root], separate: { workTree: top, gitDirs: [...new Set(gitDirs)] } };
}

/**
 * Impure: note which git dirs the repository of `workspace` has now, once.
 * Boot calls it before any contained command runs, because one can write a
 * `.git` or a `commondir` that names any folder.
 */
export function rememberGitDirs(workspace: string): void {
	const root = realDir(workspace) ?? path.resolve(workspace);
	if (!firstGitDirs.has(root) && enclosingWorkspaces(root).length === 0) firstGitDirs.set(root, gitDirsNow(root));
}

/** Impure: the separate git dir of `workspace` the operator has not allowed, or null. */
export function separateGitDir(workspace: string): SeparateGitDir | null {
	return firstGitDirs.get(realDir(workspace) ?? path.resolve(workspace))?.separate ?? null;
}

/** The operator's answer for the git dir {@link separateGitDir} names: whether the workspace's sandbox may mount it. */
export function answerSeparateGitDir(workspace: string, allowed: boolean): void {
	const root = realDir(workspace) ?? path.resolve(workspace);
	const { own, separate } = firstGitDirs.get(root) ?? { own: [], separate: null };
	if (separate === null || separate.declined) return;
	const answered = { own: [...own, ...separate.gitDirs], separate: null };
	firstGitDirs.set(root, allowed ? answered : { own, separate: { ...separate, declined: true } });
}

/** A decline follows nested workers even after the workspace pointer changes. */
export function declinedGitDirs(workspace: string): string[] {
	const root = realDir(workspace) ?? path.resolve(workspace);
	return [...firstGitDirs].flatMap(([parent, { separate }]) =>
		separate?.declined && isSameOrDescendant(root, parent) ? separate.gitDirs : [],
	);
}

/** A narrower or later writable mount must never reopen a refused store. */
export function outsideRefusedGitDirs(entry: string, refused?: ReadonlyArray<string>): boolean {
	return !refused?.some((dir) => isSameOrDescendant(entry, dir));
}

/** Impure: what an operator needs to know to answer, both folders named, and what ends the question. */
export function separateGitDirText({ workTree, gitDirs }: SeparateGitDir): string {
	const elsewhere = gitDirs.filter((dir) => !isSameOrDescendant(dir, workTree)).join(" and ");
	const [gitDir = "", commonDir] = gitDirs;
	const movedFrom = commonDir !== undefined && isSameOrDescendant(gitDir, commonDir) ? linkedWorkTree(gitDir) : null;
	const how =
		movedFrom === null
			? "and nothing there names this folder back. That is how git init --separate-git-dir leaves it"
			: `where this worktree is still in ${movedFrom}. That is how mv leaves a git worktree`;
	const repair = movedFrom === null ? `git config core.worktree ${shellQuote(workTree)}` : "git worktree repair";
	// A git dir that only borrows a common dir elsewhere is no layout git makes, so no command settles it.
	const end =
		commonDir !== undefined && movedFrom === null
			? ""
			: ` If it was you, ${repair}, run in this folder, ends the question for good.`;
	return `The .git of ${workTree} says that this folder's repository is kept in ${elsewhere}, ${how}, and what a command in an earlier session could have written to reach another repository.${end}`;
}

/**
 * Impure: whether a sandbox may mount the real path `dir` as a git dir of
 * `workspace`: one inside it, or one its repository had when PanCode first
 * looked and that is its own or vouched for. A workspace inside one seen
 * before, such as a task worktree, may use what that one may, and a separate
 * git dir of that one which points back to it.
 */
export function gitDirAdmitted(workspace: string, dir: string): boolean {
	rememberGitDirs(workspace);
	const root = realDir(workspace) ?? path.resolve(workspace);
	if (!outsideRefusedGitDirs(dir, declinedGitDirs(root))) return false;
	const within = (held: ReadonlyArray<string>): boolean => held.some((entry) => isSameOrDescendant(dir, entry));
	const enclosing = enclosingWorkspaces(root);
	if (enclosing.length === 0) return within(firstGitDirs.get(root)?.own ?? [root]);
	return (
		within([root]) ||
		enclosing.every(
			({ own, separate }) => within(own) || (within(separate?.gitDirs ?? []) && within(gitDirsNow(root).own)),
		)
	);
}

interface TaskWorktreeGitLayout {
	/** The worktree's own admin directory, `<common>/worktrees/<id>`. */
	adminDir: string;
	/** The shared repository directory every worktree of the checkout uses. */
	commonDir: string;
}

/**
 * Resolve a linked worktree's Git directories from its `.git` file and the
 * admin directory's `commondir`. Returns null for a
 * checkout whose `.git` is a directory or unreadable, or names a git dir
 * {@link gitDirAdmitted} refuses: a worker reads and writes what this returns.
 */
export function readTaskWorktreeGitLayout(worktreePath: string): TaskWorktreeGitLayout | null {
	const dotGit = path.join(worktreePath, ".git");
	rememberGitDirs(worktreePath);
	const adminDir = realDir(dotGit) === null ? dotGitTarget(dotGit) : null;
	if (adminDir === null) return null;
	const commonDir = namedCommonDir(adminDir);
	if (commonDir === null) return null;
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
	if (branchDir.split("/").includes("..")) throw new Error("sandbox: invalid Git branch directory");
	const refDir = branchDir === "." ? "" : branchDir;
	return [
		path.join(layout.commonDir, "objects"),
		layout.adminDir,
		path.join(layout.commonDir, "refs", "heads", refDir),
		path.join(layout.commonDir, "logs", "refs", "heads", refDir),
	];
}
