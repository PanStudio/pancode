// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { withoutRepositoryEnv } from "./internal-git.js";
import { gitExecFileSync } from "./internal-git-run.js";
import { canonicalizeExistingPath } from "./path-canonical.js";
import { safeResourceWrite } from "./safe-resource-write.js";

function physical(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
}

function homeDirs(): Set<string> {
	const home = homedir();
	return new Set([resolve(home), physical(home)]);
}

/** Whether `dir` is `path` itself or one of its ancestors. */
function atOrAbove(dir: string, path: string): boolean {
	const rel = relative(dir, path);
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** A `.pancode` directory or a `PANCODE.md` file: what marks a folder outside any repository as a project. */
function holdsProjectMarker(dir: string): boolean {
	try {
		if (statSync(join(dir, ".pancode")).isDirectory()) return true;
	} catch {
		// No `.pancode` here; the handbook may still mark the folder.
	}
	try {
		return statSync(join(dir, "PANCODE.md")).isFile();
	} catch {
		return false;
	}
}

/**
 * Whether a marked ancestor may serve the folders below it. On POSIX it must be
 * owned by this user and writable by no one else, so a marker another local user
 * can plant never configures this session. Windows has no such mode bits here;
 * there the walk never leaves the user profile, which is the boundary instead.
 */
function ownedAncestor(dir: string): boolean {
	const uid = process.getuid?.();
	if (uid === undefined) return true;
	try {
		const stat = statSync(dir);
		return stat.uid === uid && (stat.mode & 0o022) === 0;
	} catch {
		return false;
	}
}

/** `start` up to its repository root, nearest first, or null when no repository below the home directory holds it. */
function repositoryLookupDirs(start: string, homes: ReadonlySet<string>): string[] | null {
	const dirs: string[] = [];
	let dir = start;
	while (true) {
		if (homes.has(dir) && dir !== start) return null;
		dirs.push(dir);
		if (existsSync(join(dir, ".git"))) return dirs;
		const parent = dirname(dir);
		if (parent === dir) return null;
		dir = parent;
	}
}

/**
 * `start` up to the nearest ancestor marked as a project, nearest first, or
 * `[start]` when none qualifies. The walk never reaches the home directory or
 * anything above it, never a filesystem or drive root, and on Windows never
 * starts outside the user profile. A marked ancestor that fails
 * `ownedAncestor` is left out and the walk goes on past it.
 */
function markedLookupDirs(start: string, homes: ReadonlySet<string>): string[] {
	if (holdsProjectMarker(start)) return [start];
	const home = [...homes];
	if (process.platform === "win32" && !home.some((profile) => profile !== start && atOrAbove(profile, start)))
		return [start];
	const dirs = [start];
	let dir = start;
	while (true) {
		const parent = dirname(dir);
		if (parent === dir || dirname(parent) === parent) return [start];
		if (home.some((profile) => atOrAbove(parent, profile))) return [start];
		dir = parent;
		if (!holdsProjectMarker(dir)) {
			dirs.push(dir);
			continue;
		}
		if (!ownedAncestor(dir)) continue;
		dirs.push(dir);
		return dirs;
	}
}

/**
 * The directories a project lookup from `cwd` may use, nearest first, ending at
 * the project root. Inside a repository that is `cwd` up to the enclosing
 * repository root (a `.git` directory, or a `.git` file in a worktree or
 * submodule); a home directory that happens to be a repository never serves the
 * folders under it. Outside a repository it is `cwd` up to the nearest ancestor
 * holding a `.pancode` directory or a `PANCODE.md` file, so a session started in
 * a subfolder of a marked folder sees that folder's configuration and handbook.
 * That walk stops below the home directory and any filesystem root, stays inside
 * the user profile on Windows, and on POSIX passes over a marked ancestor not
 * owned by this user or writable by group or others. With no qualifying
 * ancestor, only `cwd` itself. The handbook walk uses the same list.
 */
export function projectLookupDirs(cwd: string): string[] {
	const start = resolve(cwd);
	const homes = homeDirs();
	return repositoryLookupDirs(start, homes) ?? markedLookupDirs(start, homes);
}

/**
 * The project root at `cwd`: the repository root, else the nearest qualifying
 * marked ancestor outside a repository (see `projectLookupDirs`), else `cwd`.
 */
export function pancodeWorkspaceRoot(cwd: string): string {
	return projectLookupDirs(cwd).at(-1) ?? resolve(cwd);
}

/**
 * The directory whose `.pancode/<entry>` applies at `cwd`: the nearest one
 * holding any of `entries`, else the project root (`pancodeWorkspaceRoot`),
 * which is where a new entry belongs. Each surface asks for its own entries, so
 * a `.pancode/` holding only generated files such as `runs/` or `codemap.json`
 * under a subdirectory never hides the configuration at the repository root.
 */
export function pancodeProjectRoot(cwd: string, ...entries: ReadonlyArray<string>): string {
	const dirs = projectLookupDirs(cwd);
	for (const dir of dirs) {
		if (entries.some((entry) => existsSync(join(dir, ".pancode", entry)))) return dir;
	}
	return dirs.at(-1) ?? resolve(cwd);
}

/**
 * Ancestor directories whose `.pancode/<entry>` is shadowed because a nearer
 * directory in `projectLookupDirs(cwd)` holds one of `entries`. Empty when no
 * ancestor entry is shadowed.
 */
export function shadowedProjectRoots(cwd: string, ...entries: ReadonlyArray<string>): string[] {
	const dirs = projectLookupDirs(cwd);
	const winnerIndex = dirs.findIndex((dir) => entries.some((entry) => existsSync(join(dir, ".pancode", entry))));
	if (winnerIndex === -1) return [];
	return dirs.slice(winnerIndex + 1).filter((dir) => entries.some((entry) => existsSync(join(dir, ".pancode", entry))));
}

/**
 * The repository that owns `path`: its nearest ancestor holding a `.git` entry,
 * the same boundary the handbook walk ends at, or null outside any repository.
 * The path need not exist, so a declared output resolves to the repository it
 * would land in. A home directory that is a repository owns only itself.
 */
export function repositoryRoot(path: string): string | null {
	const start = physicalAncestor(resolve(path));
	const homes = homeDirs();
	let dir = start;
	while (true) {
		if (existsSync(join(dir, ".git"))) return homes.has(dir) && dir !== start ? null : dir;
		const parent = dirname(dir);
		if (parent === dir) return null;
		dir = parent;
	}
}

/** The nearest existing ancestor of `path`, with its links resolved. */
function physicalAncestor(path: string): string {
	let dir = path;
	while (!existsSync(dir)) {
		const parent = dirname(dir);
		if (parent === dir) return path;
		dir = parent;
	}
	return join(physical(dir), path.slice(dir.length));
}

/**
 * Which repository a root belongs to: its common Git directory, so a linked
 * worktree and its main checkout are one repository while a submodule or a
 * nested clone is another.
 */
export function repositoryIdentity(root: string): string {
	const dotGit = join(root, ".git");
	try {
		if (statSync(dotGit).isDirectory()) return physical(dotGit);
		const gitdir = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"))?.[1]?.trim();
		if (gitdir === undefined) return physical(dotGit);
		const dir = resolve(root, gitdir);
		const common = existsSync(join(dir, "commondir")) ? readFileSync(join(dir, "commondir"), "utf8").trim() : null;
		return physical(common === null || common.length === 0 ? dir : resolve(dir, common));
	} catch {
		return physical(dotGit);
	}
}

/**
 * What an operator authors under `.pancode/`. An allow-list, so a generated
 * path added later stays out of Git by default, and the file ignores itself, so
 * a project with only generated files shows nothing in `git status`. The rule is
 * anchored as `/*` and never `*`: ripgrep and fd apply parent ignore files to the
 * paths below their search root, so `*` would hide `wiki/` from a reader already
 * inside it, which `/*` cannot match.
 */
export const PROJECT_IGNORE = `# Written by pancode. Generated files stay out of Git; what you author here can be committed.
/*
!/settings.yaml
!/safety.yaml
!/hooks.yaml
!/mcp.yaml
!/verifiers.yaml
!/quality.yaml
!/validation.yaml
!/validation.yml
!/profile.yaml
!/hub.yaml
!/rules/
!/agents/
!/skills/
!/prompts/
!/playbooks/
!/model-catalog.d/
*.local.yaml
`;

const WORKTREES_IGNORE_PATTERNS = new Set([
	"*",
	"/*",
	"**",
	"/**",
	"worktrees",
	"worktrees/",
	"/worktrees",
	"/worktrees/",
	"worktrees/*",
	"/worktrees/*",
	"worktrees/**",
	"/worktrees/**",
]);

function projectIgnoreCoversWorktrees(content: string): boolean {
	let covered = false;
	for (const rawLine of content.split(/\r?\n/u)) {
		const line = rawLine.trimEnd();
		if (line.length === 0 || line.startsWith("#")) continue;
		if (line.startsWith("!")) {
			if (WORKTREES_IGNORE_PATTERNS.has(line.slice(1))) covered = false;
		} else if (WORKTREES_IGNORE_PATTERNS.has(line)) {
			covered = true;
		}
	}
	return covered;
}

/** Checkouts whose info/exclude already carries the worktrees rule in this process; every generated write asks. */
const worktreesExcluded = new Set<string>();

function appendWorktreesExclude(cwd: string): void {
	if (worktreesExcluded.has(cwd)) return;
	const repoRoot = repositoryRoot(cwd);
	if (repoRoot === null) return;
	const rel = relative(repoRoot, physical(resolve(cwd)));
	if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return;
	const pattern = rel === "" ? "/.pancode/worktrees/" : `/${rel.split(sep).join("/")}/.pancode/worktrees/`;
	const excludePath = gitExecFileSync(["rev-parse", "--path-format=absolute", "--git-path", "info/exclude"], {
		cwd: repoRoot,
		encoding: "utf8",
		env: withoutRepositoryEnv(process.env),
		stdio: ["ignore", "pipe", "ignore"],
		timeout: 5_000,
	}).trim();
	if (excludePath.length === 0) return;
	const current = existsSync(excludePath) ? readFileSync(excludePath, "utf8") : "";
	if (!current.split(/\r?\n/u).includes(pattern))
		safeResourceWrite(
			excludePath,
			`${current}${current.length === 0 || current.endsWith("\n") ? "" : "\n"}${pattern}\n`,
			{ encoding: "utf8" },
		);
	worktreesExcluded.add(cwd);
}

/**
 * Keep generated files under `<cwd>/.pancode/` out of Git without touching the
 * project's own `.gitignore`. Every generated writer calls this, and it never
 * replaces a file the operator may have edited. When an existing
 * `.pancode/.gitignore` does not ignore `worktrees/`, append the worktrees rule
 * to the repository's local `info/exclude` instead of editing a potentially
 * tracked ignore file. A failure only leaves generated files visible to Git,
 * which is no reason to fail the write that asked.
 */
export function ensureProjectIgnore(cwd: string): void {
	const dir = join(cwd, ".pancode");
	const file = join(dir, ".gitignore");
	try {
		if (existsSync(dir) && lstatSync(dir).isSymbolicLink()) return;
		if (existsSync(file)) {
			if (!projectIgnoreCoversWorktrees(readFileSync(file, "utf8"))) appendWorktreesExclude(cwd);
			return;
		}
		safeResourceWrite(file, PROJECT_IGNORE, { encoding: "utf8" });
	} catch {
		// See the doc comment: this is hygiene, and the caller's write still decides the outcome.
	}
}

/**
 * How a checkout root relates to its repository: `main` (a `.git` directory, or
 * no repository at all), `linked` (a worktree the main repository vouches for),
 * `own` (a `.git` file naming a git dir that is not a linked worktree, such as a
 * submodule), or `forged` (a `.git` file claiming a linked worktree whose main
 * repository does not record it back, or that cannot be read).
 */
function checkoutLink(root: string): { kind: "main" | "linked" | "own" | "forged"; main: string | null } {
	let pointer: string;
	try {
		if (!lstatSync(join(root, ".git")).isFile()) return { kind: "main", main: null };
		pointer = readFileSync(join(root, ".git"), "utf8");
	} catch {
		// No `.git` at all: not a repository, so the directory is its own project.
		return { kind: "main", main: null };
	}
	try {
		const gitDir = /^gitdir:\s*(.+?)\s*$/mu.exec(pointer)?.[1];
		if (gitDir === undefined) return { kind: "forged", main: null };
		const absoluteGitDir = resolve(root, gitDir);
		if (!existsSync(join(absoluteGitDir, "commondir"))) return { kind: "own", main: null };
		const commonDir = resolve(absoluteGitDir, readFileSync(join(absoluteGitDir, "commondir"), "utf8").trim());
		if (basename(commonDir) !== ".git") return { kind: "forged", main: null };
		const backLink = readFileSync(join(commonDir, "worktrees", basename(absoluteGitDir), "gitdir"), "utf8").trim();
		const backRoot = canonicalizeExistingPath(dirname(resolve(commonDir, backLink.replaceAll("\\", "/"))));
		if (basename(backLink) !== ".git" || backRoot !== root) return { kind: "forged", main: null };
		const mainRoot = canonicalizeExistingPath(dirname(commonDir));
		if (!isAbsolute(mainRoot) || mainRoot === root) return { kind: "forged", main: null };
		return { kind: "linked", main: mainRoot };
	} catch {
		// An unreadable pointer, git dir or back link vouches for nothing.
		return { kind: "forged", main: null };
	}
}

/**
 * The checkout `cwd` sits in and the one project key it shares (#406): the
 * realpath of the enclosing repository root, with a linked worktree folded into
 * its main checkout, so a lane worktree, its main checkout and every
 * subdirectory or symlinked path to them name one project. `trusted` is false
 * only for a forged worktree pointer: such a checkout keys on itself and records
 * nothing into a shared project log. Claims and memory both key on this.
 */
export interface CanonicalCheckout {
	/** The project key: the main checkout's root. */
	project: string;
	/** The checkout's own root: the linked worktree's root, else `project`. */
	checkout: string;
	/** Set when `checkout` is a vouched-for linked worktree of `project`. */
	linked: boolean;
	trusted: boolean;
}

export function canonicalCheckout(cwd: string): CanonicalCheckout {
	const root = canonicalizeExistingPath(pancodeProjectRoot(canonicalizeExistingPath(resolve(cwd))));
	const link = checkoutLink(root);
	if (link.kind === "linked" && link.main !== null)
		return { project: link.main, checkout: root, linked: true, trusted: true };
	return { project: root, checkout: root, linked: false, trusted: link.kind !== "forged" };
}

export function canonicalProjectRoot(cwd: string): string {
	return canonicalCheckout(cwd).project;
}

/**
 * HEAD of the checkout at `root`, read from Git's files with no subprocess, or null when it cannot be read (not a
 * repository, an unborn branch, a ref Git keeps elsewhere). The prompt-delivery path calls it per hook point, where a
 * `git rev-parse` fork per turn would be the cost (#406).
 */
export function checkoutHead(root: string): string | null {
	try {
		const dotGit = join(root, ".git");
		let gitDir = dotGit;
		if (lstatSync(dotGit).isFile()) {
			const pointer = /^gitdir:\s*(.+?)\s*$/mu.exec(readFileSync(dotGit, "utf8"))?.[1];
			if (pointer === undefined) return null;
			gitDir = resolve(root, pointer);
		}
		const commonDir = existsSync(join(gitDir, "commondir"))
			? resolve(gitDir, readFileSync(join(gitDir, "commondir"), "utf8").trim())
			: gitDir;
		const head = readFileSync(join(gitDir, "HEAD"), "utf8").trim();
		const ref = /^ref:\s*(\S+)$/u.exec(head)?.[1];
		if (ref === undefined) return /^[0-9a-f]{40,64}$/u.test(head) ? head : null;
		if (!/^refs\/[A-Za-z0-9._/-]+$/u.test(ref) || ref.includes("..")) return null;
		for (const dir of [gitDir, commonDir]) {
			try {
				const value = readFileSync(join(dir, ref), "utf8").trim();
				if (/^[0-9a-f]{40,64}$/u.test(value)) return value;
			} catch {
				// Not a loose ref here; try the next place Git keeps it.
			}
		}
		const packed = readFileSync(join(commonDir, "packed-refs"), "utf8");
		for (const line of packed.split("\n")) {
			const [sha, name] = line.trim().split(" ");
			if (name === ref && sha !== undefined && /^[0-9a-f]{40,64}$/u.test(sha)) return sha;
		}
		return null;
	} catch {
		// No repository, or one this reader cannot follow: no HEAD to compare against.
		return null;
	}
}
