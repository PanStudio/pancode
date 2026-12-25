// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { createHash } from "node:crypto";
import {
	closeSync,
	type Dirent,
	lstatSync,
	openSync,
	readdirSync,
	readlinkSync,
	readSync,
	realpathSync,
	type Stats,
	statSync,
} from "node:fs";
import { readdir, stat as statAsync } from "node:fs/promises";
import { devNull } from "node:os";
import path from "node:path";
import { expandHome } from "../expand-home.js";
import { sha256Hex } from "../hash.js";
import { gitExecFileSync } from "../internal-git-run.js";
import { isOnAnotherComputer, knowHostsOf } from "../path-canonical.js";
import { isStrictDescendant } from "../path-containment.js";
import { taskWorktreeClaimParent } from "../task-worktree-claim.js";
import { bareGitDirLayout, gitConfigScopeFiles, mainSandboxGitLayout, unreadGitPointer } from "./main-session.js";
import type { WorkerSandboxSpec } from "./types.js";
import { endsGitSearch, pathExists, readOr, searchable } from "./worktree-git.js";

/**
 * What git would run outside PanCode's sandbox. A hook runs with the full
 * privileges of whoever runs git next, so instead of closing each route a
 * hook can be planted through (a separate git dir, a nested repository, a
 * hooks path created by a contained command, a config edit made outside
 * PanCode), the hook drift guard (src/domains/safety/hook-drift.ts) compares
 * what these directories hold before a git command runs outside the sandbox.
 *
 * The scope is the repository holding the workspace, every repository a
 * bounded walk finds nested in it, and the one holding each folder a link
 * leads to, each resolved by the main-session sandbox's git layout: linked
 * worktrees, submodules, a `.git` file naming a separate git dir, and every
 * core.hooksPath value. A folder laid out as a bare repository is one too:
 * git takes it with no `.git` to name it. Once the caches are warm a
 * fingerprint costs a stat per workspace directory, link and hook file: a
 * directory is read again only when its mtime or ctime moved, and a hook file
 * is hashed again only when its stat identity changed.
 *
 * Git configuration can name programs too (core.fsmonitor, core.sshCommand,
 * diff.external, filter drivers, credential helpers, `!` aliases and the
 * rest of {@link gitConfigValueRuns}), so each repository's executable config
 * values join the fingerprint as entries of kind `config`, one per config
 * file and key, global and system scopes included. One `git config --list
 * --show-origin -z` per repository reads them, and it runs again only after
 * one of the files it read, or a scope file it could read next, moved.
 *
 * What PanCode cannot read or resolve and git might is never left out in
 * silence. It joins as an entry of kind `unread`, so it asks once, or is in
 * the baseline when the session found it that way.
 */

/**
 * One file git would run from a hooks directory, one executable git config
 * value (`kind: "config"`), or one place that may hold either and that PanCode
 * cannot read (`kind: "unread"`).
 */
export interface GitHookFile {
	/** Absolute path as listed in its hooks directory; for config, the file that sets it, or git's origin label. */
	path: string;
	kind: "file" | "symlink" | "config" | "unread";
	/** The config key as git lists it (`core.fsmonitor`, `filter.lfs.clean`), or for `unread` the walk limit that was hit. */
	key?: string;
	/** For config, the scope git read it in: `system`, `global`, `local`, `worktree` or `command`. */
	scope?: string;
	/** Any execute bit on what git would open, the link's target for a link. */
	executable: boolean;
	/** Bytes git would read; -1 for a dangling link or an unreadable file. */
	size: number;
	/** SHA-256 over the link text, for a link, and the first {@link HASH_MAX_BYTES} of content. */
	hash: string;
	/** The first line, control characters removed, at most {@link FIRST_LINE_CHARS}; for `unread`, why. */
	firstLine: string;
}

export interface GitHooksFingerprint {
	/** Hook files and executable config values, by {@link gitHookEntryId}. */
	files: ReadonlyMap<string, GitHookFile>;
	/**
	 * The ids in `files` that only a bare repository below the workspace brings. Git tracks no `.git`, so nothing a
	 * clone holds runs, except from a folder laid out as a bare repository.
	 */
	nestedBare: ReadonlySet<string>;
	/** The repositories a `.git` leads to that `files` covers whole: neither a limit nor `nestedBare` says anything of one. */
	repositories: ReadonlySet<string>;
}

/** `found`: in {@link GitHooksFingerprint.nestedBare} since the session started, and not accepted yet. */
type GitHookChangeKind = "added" | "changed" | "removed" | "found";

/** What a file or config value is now, or was when last seen for a removed one, whose hash is empty. */
export interface GitHookChange extends Omit<GitHookFile, "kind"> {
	kind: GitHookChangeKind;
}

/** Directory levels below the workspace the nested-repository walk descends. */
const DISCOVERY_MAX_DEPTH = 12;
/** Directories one walk visits before it stops, task worktrees included, and how many more its links may add. */
const DISCOVERY_MAX_DIRECTORIES = 4_000;
/** Never walked: git's own metadata, and dependency trees nobody runs git inside. */
const DISCOVERY_SKIPPED: ReadonlySet<string> = new Set([".git", "node_modules"]);
const HASH_MAX_BYTES = 4 * 1024 * 1024;
const FIRST_LINE_BYTES = 512;
const FIRST_LINE_CHARS = 120;
const CONFIG_LIST_TIMEOUT_MS = 5_000;
const CONFIG_LIST_MAX_BYTES = 4 * 1024 * 1024;

/**
 * The key of the entry a repository's config listing stands for when git
 * cannot list it within its time and size bounds: what it sets is unknown, a
 * filter driver or a hook path included, so a rule that distrusts the
 * repository's own config treats it as one it cannot override.
 */
export const UNLISTED_GIT_CONFIG_KEY = "(unlisted git config)";

/** A hook file's path, or a config value's file and key: what a fingerprint, a baseline and a change are keyed by. */
export function gitHookEntryId(entry: { path: string; key?: string }): string {
	return entry.key === undefined ? entry.path : `${entry.path}\0${entry.key}`;
}

/** core.* keys whose value is a program, a shell command, or (core.hooksPath) where hooks run from. */
const CORE_PROGRAM_KEYS: ReadonlySet<string> = new Set([
	"alternaterefscommand",
	"askpass",
	"editor",
	"fsmonitor",
	"gitproxy",
	"hookspath",
	"pager",
	"sshcommand",
]);
const BOOLEAN_WORDS: ReadonlySet<string> = new Set(["true", "false", "yes", "no", "on", "off", "1", "0"]);

/**
 * Pure: whether git runs `value` of `key` as a program. `key` is as `git
 * config --list` prints it: section and name lowercased, a subsection as
 * written. An empty value, which resets a list or turns a feature off, runs
 * nothing; a boolean core.fsmonitor selects git's own daemon or none.
 */
function gitConfigValueRuns(key: string, value: string): boolean {
	const first = key.indexOf(".");
	const last = key.lastIndexOf(".");
	if (first <= 0 || last === key.length - 1) return false;
	const section = key.slice(0, first);
	const name = key.slice(last + 1);
	const sub = first === last ? null : key.slice(first + 1, last);
	const trimmed = value.trim();
	if (trimmed === "") return false;
	switch (section) {
		case "core":
			return (
				sub === null && CORE_PROGRAM_KEYS.has(name) && !(name === "fsmonitor" && BOOLEAN_WORDS.has(trimmed.toLowerCase()))
			);
		case "sequence":
			return sub === null && name === "editor";
		case "diff":
			return sub === null ? name === "external" : name === "textconv" || name === "command";
		case "filter":
			return sub !== null && (name === "clean" || name === "smudge" || name === "process");
		case "merge":
			return sub !== null && name === "driver";
		case "credential":
			return name === "helper";
		case "gpg":
			return name === "program" || (sub === "ssh" && name === "defaultkeycommand");
		case "alias":
			return trimmed.startsWith("!");
		case "uploadpack":
			return sub === null && name === "packobjectshook";
		case "remote":
			return sub !== null && (name === "uploadpack" || name === "receivepack" || name === "vcs");
		case "pager":
			return sub === null && !BOOLEAN_WORDS.has(trimmed.toLowerCase());
		case "protocol":
			// Allowing the ext transport lets a remote URL or insteadOf rewrite name a program git runs.
			return name === "allow" && trimmed.toLowerCase() !== "never";
		case "trailer":
			return sub !== null && (name === "command" || name === "cmd");
		case "submodule":
			return sub !== null && name === "update" && trimmed.startsWith("!");
		case "difftool":
		case "mergetool":
		case "browser":
		case "man":
			// `git difftool`, `git mergetool`, `git web--browse` (`git help -w`) and `git help` run a tool's cmd or path.
			return sub !== null && (name === "cmd" || name === "path");
		case "guitool":
			return sub !== null && name === "cmd";
		case "sendemail":
			// `git send-email` runs sendmailCmd, and an smtpServer that is an absolute path as a sendmail program.
			return name === "sendmailcmd" || (name === "smtpserver" && trimmed.startsWith("/"));
		case "interactive":
			return sub === null && name === "difffilter";
		case "lfs":
			// git-lfs runs `lfs.extension.<name>.clean` and `smudge` from inside its filter.
			return sub?.toLowerCase().startsWith("extension.") === true && (name === "clean" || name === "smudge");
		default:
			return false;
	}
}

interface ListedDirectory {
	/** Its stat key when it was read; empty when it could not be, so it is read again. */
	key: string;
	subdirs: ReadonlyArray<string>;
	links: ReadonlyArray<string>;
	repository: boolean;
}

interface ListedHooks {
	key: string;
	names: ReadonlyArray<string>;
}

interface HashedFile {
	identity: string;
	file: GitHookFile;
}

/** The ctime counts because `touch` puts an mtime back, which would hide what was added to the directory. */
function statKey(stat: Stats): string {
	return `${stat.dev}:${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

function folderId(stat: Stats): string {
	return `${stat.dev}:${stat.ino}`;
}

function fileIdentity(stat: Stats): string {
	return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.mode}`;
}

/** C0 and C1 controls never reach an approval card. */
function printable(char: string): boolean {
	const code = char.codePointAt(0) ?? 0;
	return code >= 0x20 && code !== 0x7f && (code < 0x80 || code >= 0xa0);
}

/** The first line of a script, or a marker for a binary. */
function firstLineOf(head: Buffer): string {
	if (head.includes(0)) return "(binary)";
	const first = head.toString("utf8").split(/\r?\n/u)[0] ?? "";
	const line = [...first].filter(printable).join("").trim();
	return line.length > FIRST_LINE_CHARS ? `${line.slice(0, FIRST_LINE_CHARS)}…` : line;
}

/** Hashes what git would open at `file`, following a link, and returns its first line. */
function readContent(file: string, hash: ReturnType<typeof createHash>): { ok: boolean; firstLine: string } {
	let fd: number;
	try {
		fd = openSync(file, "r");
	} catch {
		return { ok: false, firstLine: "" };
	}
	try {
		const chunk = Buffer.alloc(64 * 1024);
		let total = 0;
		let head: Buffer | null = null;
		while (total < HASH_MAX_BYTES) {
			const read = readSync(fd, chunk, 0, Math.min(chunk.length, HASH_MAX_BYTES - total), null);
			if (read <= 0) break;
			head ??= Buffer.from(chunk.subarray(0, Math.min(read, FIRST_LINE_BYTES)));
			hash.update(chunk.subarray(0, read));
			total += read;
		}
		return { ok: true, firstLine: head === null ? "" : firstLineOf(head) };
	} catch {
		return { ok: false, firstLine: "" };
	} finally {
		closeSync(fd);
	}
}

/** What a walk found: repository tops, and by {@link gitHookEntryId} where git could look and it could not. */
interface Walked {
	tops: string[];
	/** The folders visited, and the real folders that links in them lead to. */
	folders: string[];
	unread: Map<string, GitHookFile>;
}

/** `limit` names the walk limit that hid something below `file`. */
function noteUnread(unread: Map<string, GitHookFile>, file: string, why: string, limit?: string): void {
	const entry: GitHookFile = {
		path: file,
		kind: "unread",
		...(limit !== undefined ? { key: limit } : {}),
		executable: true,
		size: -1,
		hash: sha256Hex(why),
		firstLine: why,
	};
	unread.set(gitHookEntryId(entry), entry);
}

/** A name that some file system may open as `.git` or `HEAD`: they can ignore case, and some characters outside ASCII. */
function namesGit({ name }: Dirent): boolean {
	return /^(?:\.git|head)$/iu.test(name.replace(/[^ -~]/gu, ""));
}

/**
 * A folder's listing, without entries for one that cannot be listed. A stat of the names git opens tells what it is, so
 * a file system that ignores case answers here as it answers git.
 */
function buildListedDirectory(dir: string, key: string, entries: ReadonlyArray<Dirent> | null): ListedDirectory {
	const inside = (kind: (entry: Dirent) => boolean): string[] =>
		(entries ?? [])
			.filter((entry) => kind(entry) && !DISCOVERY_SKIPPED.has(entry.name))
			.map((entry) => path.join(dir, entry.name));
	return {
		key: entries === null ? "" : key,
		repository: entries?.some(namesGit) !== false && (pathExists(path.join(dir, ".git")) || mayBeGitDir(dir)),
		subdirs: inside((entry) => entry.isDirectory()),
		links: inside((entry) => entry.isSymbolicLink()),
	};
}

function realFolder(link: string): string {
	return readOr(link, () => realpathSync.native(link));
}

/**
 * Repository tops under `root`, breadth first so the bound spends itself on
 * shallow levels. The caller reads each folder the generator yields and sends
 * back its stat, null when it has none, and then, only when that stat key moved
 * since the walk that cached the folder, its entries. A task worktree
 * PanCode made in the workspace has the depth of a workspace of its own.
 * A link to a folder is not walked, since it can lead anywhere: git started
 * there finds the repository holding the folder, so that one counts. One that leads to another computer is only noted:
 * this runs at every start, before the user has agreed to anything.
 */
function* walkRepositories(
	root: string,
	memory: Pick<GitHooksMemory, "walked">,
): Generator<{ dir: string; read: "stat" | "list" }, Walked, Stats | Dirent[] | null> {
	knowHostsOf([root]);
	const next = new Map<string, ListedDirectory>();
	const tops: string[] = [];
	const unread = new Map<string, GitHookFile>();
	const taskWorktrees = taskWorktreeClaimParent(root);
	const links: string[] = [];
	const visited = new Set<string>();
	const linked = new Map<string, string>();
	const full = (count: number): boolean => {
		if (count < DISCOVERY_MAX_DIRECTORIES) return false;
		const why = `more than ${DISCOVERY_MAX_DIRECTORIES} folders, the rest not searched for repositories`;
		noteUnread(unread, root, why, "(folder count limit)");
		return true;
	};
	const queue = [{ dir: root, depth: 0 }];
	for (const [count, { dir, depth }] of queue.entries()) {
		if (full(count)) break;
		const stat = (yield { dir, read: "stat" }) as Stats | null;
		if (stat === null) {
			if (undecoded(dir)) noteUnread(unread, dir, UNREAD_NAME);
			continue;
		}
		visited.add(folderId(stat));
		const key = statKey(stat);
		let listed = memory.walked.get(dir);
		if (listed?.key !== key) {
			listed = buildListedDirectory(dir, key, (yield { dir, read: "list" }) as Dirent[] | null);
			if (listed.key === "" && searchable(dir)) noteUnread(unread, dir, UNREAD_FOLDER);
		}
		next.set(dir, listed);
		if (listed.repository) tops.push(dir);
		links.push(...listed.links);
		if (depth < DISCOVERY_MAX_DEPTH) {
			for (const sub of listed.subdirs) queue.push({ dir: sub, depth: dir === taskWorktrees ? 0 : depth + 1 });
		} else if (listed.subdirs.length > 0) {
			const why = `folders below level ${DISCOVERY_MAX_DEPTH} not searched for repositories`;
			noteUnread(unread, root, why, "(folder depth limit)");
		}
	}
	memory.walked = next;
	for (const link of links) {
		if (isOnAnotherComputer(link)) {
			noteUnread(unread, link, UNREAD_FOLDER);
			continue;
		}
		const stat = (yield { dir: link, read: "stat" }) as Stats | null;
		const id = stat?.isDirectory() === true ? folderId(stat) : null;
		if (id !== null && visited.has(id)) continue;
		if (id !== null && !linked.has(id)) {
			if (full(linked.size)) break;
			linked.set(id, realFolder(link));
		}
		if (undecoded(linked.get(id ?? "") ?? link)) noteUnread(unread, link, UNREAD_NAME);
	}
	for (const target of linked.values()) tops.push(...repositoryTops(target));
	return { tops, folders: [...next.keys(), ...linked.values()], unread };
}

/** Impure: one whole walk under `root`, on this thread. */
function walkRepositoriesSync(root: string, memory: Pick<GitHooksMemory, "walked">): Walked {
	const walk = walkRepositories(root, memory);
	for (let step = walk.next(); ; ) {
		if (step.done === true) return step.value;
		const { dir, read } = step.value;
		// Null when it is gone or not readable: the walk decides which of the two matters.
		step = walk.next(readOr(null, () => (read === "stat" ? statSync(dir) : readdirSync(dir, { withFileTypes: true }))));
	}
}

/** Where one repository keeps what git runs: its hooks directories, and the files its configuration comes from. */
interface RepositoryScope {
	/**
	 * The work tree top holding the workspace root or a nested repository top,
	 * where its config is listed: git prints a relative origin from there.
	 */
	dir: string;
	/** Whether git finds it with no `.git`. */
	bare: boolean;
	hooksDirs: ReadonlyArray<string>;
	configFiles: ReadonlyArray<string>;
	/** Folders git wants before it takes a git dir, watched for being there and not for their mtime. */
	requiredDirs: ReadonlyArray<string>;
	/** What git may follow or search in the repository and PanCode cannot read. */
	unread: ReadonlyArray<string>;
}

const UNREAD_FOLDER = "git can search this folder, PanCode did not list it";
const UNREAD_POINTER = "PanCode cannot tell what this points git at";
const UNREAD_NAME = "PanCode cannot decode this name";

/** Whether a name was read as UTF-8 and is not: no path made from it leads anywhere. */
function undecoded(name: string): boolean {
	return name.includes("\uFFFD");
}

/**
 * Whether git may take a directory as a git dir, a bare repository or a linked worktree's admin
 * dir. Git also wants `refs` and a `HEAD` that reads as a ref or an object id, and the operator may have turned such
 * discovery off (safe.bareRepository). This asks for less, so a folder one write short of a git dir is covered.
 */
function mayBeGitDir(dir: string): boolean {
	const has = (name: string): boolean => pathExists(path.join(dir, name));
	return has("HEAD") && (has("objects") || has("commondir"));
}

/**
 * Where git may find the repository holding `dir`, nearest first, or nowhere outside one. Only a `.git` git takes
 * ends the search: git passes over an unfinished one, or a bare layout, and takes the repository above it.
 */
function repositoryTops(dir: string): string[] {
	const tops: string[] = [];
	for (let at = dir; ; at = path.dirname(at)) {
		const dotGit = path.join(at, ".git");
		const named = pathExists(dotGit);
		if (named || mayBeGitDir(at)) tops.push(at);
		if ((named && endsGitSearch(dotGit)) || path.dirname(at) === at) return tops;
	}
}

/** Impure: whether git started in `dir` takes only repositories that `listed` covers whole. */
export function takesListedRepository(dir: string, listed: GitHooksFingerprint): boolean {
	return repositoryTops(realFolder(dir)).every((top) => listed.repositories.has(top));
}

/** The scope of the repository holding `root`, or of `root` itself outside one, and of each top the walk found. */
function repositoryScopes(root: string, { tops, folders }: Pick<Walked, "tops" | "folders">): RepositoryScope[] {
	const above = repositoryTops(root);
	return [...new Set([...(above.length > 0 ? above : [root]), ...tops])].map((dir) => {
		const dotGit = path.join(dir, ".git");
		// A folder can be both: git passes over a `.git` it does not accept and takes the bare layout around it. Each is
		// read on its own, so nothing planted in one hides the other.
		const named = pathExists(dotGit) ? layoutOr(dotGit, () => mainSandboxGitLayout(dir, [], true)) : undefined;
		const below = (): string[] => folders.filter((folder) => folder.startsWith(dir + path.sep));
		const bare = mayBeGitDir(dir) ? layoutOr(dir, () => bareGitDirLayout(dir, below)) : undefined;
		const layouts = [named, bare].filter((layout) => layout !== undefined);
		return {
			dir,
			bare: bare !== undefined && !(named !== undefined && endsGitSearch(dotGit)),
			hooksDirs: layouts.flatMap((layout) => layout.hooksDirs ?? []),
			configFiles: [...gitConfigScopeFiles(null, null), ...layouts.flatMap((layout) => layout.configFiles ?? [])],
			requiredDirs: layouts.flatMap((layout) => layout.requiredDirs ?? []),
			unread: [
				...layouts.flatMap((layout) => layout.unread ?? []),
				...(named === undefined && unreadGitPointer(dotGit) ? [dotGit] : []),
			],
		};
	});
}

/** `read`'s layout. One that throws still leaves the default places in `gitDir`, and the git dir itself as unread. */
function layoutOr<T>(gitDir: string, read: () => T): T | Omit<RepositoryScope, "dir" | "bare"> {
	try {
		return read();
	} catch {
		return {
			hooksDirs: [path.join(gitDir, "hooks")],
			configFiles: [path.join(gitDir, "config")],
			requiredDirs: [],
			unread: [gitDir],
		};
	}
}

/** Every hooks directory of the repository holding `root` and of each nested top. */
function hooksDirectoriesOf(scopes: ReadonlyArray<RepositoryScope>): string[] {
	return [...new Set(scopes.flatMap((scope) => scope.hooksDirs))];
}

/** One repository's executable config as last listed. */
interface ConfigListing {
	/** {@link statStamp} of what was watched when the listing ran; one that failed, or whose files moved, has none. */
	stamp: string | null;
	/** Config files the listing named as origins: includes, besides the scope files. */
	origins: ReadonlyArray<string>;
	entries: ReadonlyMap<string, GitHookFile>;
}

function statStamp(files: ReadonlyArray<string>, requiredDirs: ReadonlyArray<string>): string {
	const stamps = files.map((file) => {
		for (const stat of [statSync, lstatSync]) {
			try {
				return `${file}\0${fileIdentity(stat(file))}`;
			} catch {
				// A link that leads nowhere is still there: git takes a HEAD that links to a branch not born yet.
			}
		}
		return `${file}\0-`;
	});
	return [...stamps, ...requiredDirs.map((dir) => `${dir}\0${searchable(dir)}`)].join("\n");
}

/** Whether git reading `file` could wait for ever: a pipe, or a device other than the null one. */
function mayBlock(file: string): boolean {
	return readOr(false, () => {
		const stat = statSync(file);
		return stat.isFIFO() || (stat.isCharacterDevice() && realpathSync(file) !== devNull);
	});
}

/** Variables that would point a listing at another repository than the one in its directory. */
const REPOSITORY_ENV = ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY"];

/**
 * The scope of a value listed without `--show-scope`, from where it was read: the system and global files by name,
 * the command line by its label, and anything else, an included file too, as the repository's own (`local`), so a
 * rule that distrusts the repository's config errs toward distrust.
 */
function scopeOfOrigin(origin: string, file: string | null): string {
	if (origin.startsWith("command line:")) return "command";
	if (file === null) return "local";
	if (file === "/etc/gitconfig" || file === process.env.GIT_CONFIG_SYSTEM) return "system";
	return gitConfigScopeFiles(null, null).includes(file) ? "global" : "local";
}

/**
 * The file an `include.path` or `includeIf.<condition>.path` value set in
 * `file` names: relative to the including file's directory, `~/` from home.
 * Null for one set on the command line or by a prefix git expands itself.
 */
function includeTarget(value: string, file: string | null): string | null {
	if (value === "" || value.startsWith("%(")) return null;
	const expanded = expandHome(value);
	if (expanded !== value) return expanded;
	if (path.isAbsolute(value)) return path.normalize(value);
	return file === null ? null : path.resolve(path.dirname(file), value);
}

/**
 * Impure: the executable config values git reads in `dir`, every scope
 * included, as fingerprint entries, and the files they came from, an include
 * target git did not read because it is missing too. Null when git cannot
 * list them. Listing config runs no hook and no configured
 * program.
 */
function listExecutableConfig(dir: string): { entries: Map<string, GitHookFile>; origins: string[] } | null {
	const env = { ...process.env };
	for (const name of REPOSITORY_ENV) Reflect.deleteProperty(env, name);
	// Where git takes nothing in `dir` it would list the repository above, with origins relative to that one's top. That
	// repository is a scope of its own.
	env.GIT_CEILING_DIRECTORIES = path.dirname(dir);
	let usageError = false;
	const list = (args: string[]): string | null => {
		try {
			return gitExecFileSync(["config", "--list", ...args, "--show-origin", "-z"], {
				cwd: dir,
				env,
				encoding: "utf8",
				stdio: ["ignore", "pipe", "ignore"],
				timeout: CONFIG_LIST_TIMEOUT_MS,
				maxBuffer: CONFIG_LIST_MAX_BYTES,
			});
		} catch (error) {
			usageError = (error as { status?: unknown }).status === 129;
			return null;
		}
	};
	// `--show-scope` needs git 2.26; an older git rejects it as a usage error (exit 129) and lists without it, the
	// scope read from the origin. A listing that timed out or failed otherwise is not retried.
	let output = list(["--show-scope"]);
	const scoped = output !== null;
	if (output === null && usageError) output = list([]);
	if (output === null) return null;
	// `-z` prints `<scope>\0<origin>\0<key>\n<value>\0` per value (no `<scope>` without `--show-scope`), and only
	// `<key>` for a key with no `=`.
	const fields = output.split("\0");
	const width = scoped ? 3 : 2;
	const groups = new Map<string, { path: string; scope: string; key: string; values: string[] }>();
	const origins = new Set<string>();
	for (let at = 0; at + width - 1 < fields.length; at += width) {
		const origin = fields[at + width - 2] as string;
		const pair = fields[at + width - 1] as string;
		const newline = pair.indexOf("\n");
		const key = newline < 0 ? pair : pair.slice(0, newline);
		const value = newline < 0 ? "" : pair.slice(newline + 1);
		// Git prints a file below the work tree top relative to it, having moved there to read config.
		const file = origin.startsWith("file:") ? path.resolve(dir, origin.slice("file:".length)) : null;
		if (file !== null) origins.add(file);
		// A missing include target is watched too, so the config it gains once created is listed.
		if (key === "include.path" || (key.startsWith("includeif.") && key.endsWith(".path"))) {
			const target = includeTarget(value, file);
			if (target !== null) origins.add(target);
		}
		const scope = scoped ? (fields[at] as string) : scopeOfOrigin(origin, file);
		const where = file ?? origin.replace(/:$/u, "");
		const id = gitHookEntryId({ path: where, key });
		const group = groups.get(id) ?? { path: where, scope, key, values: [] };
		group.values.push(value);
		groups.set(id, group);
	}
	const entries = new Map<string, GitHookFile>();
	for (const [id, group] of groups) {
		if (!group.values.some((value) => gitConfigValueRuns(group.key, value))) continue;
		const joined = group.values.join("\0");
		entries.set(id, {
			path: group.path,
			kind: "config",
			key: group.key,
			scope: group.scope,
			executable: true,
			size: Buffer.byteLength(joined),
			hash: sha256Hex(joined),
			firstLine: firstLineOf(Buffer.from(group.values.at(-1) ?? "")),
		});
	}
	return { entries, origins: [...origins] };
}

/**
 * Impure: `scope`'s executable config, listed again only when a watched file
 * moved since `cached`: a scope file, or an origin the last listing named.
 */
function executableConfigOf(scope: RepositoryScope, cached: ConfigListing | undefined): ConfigListing {
	let origins = cached?.origins ?? [];
	for (let attempt = 1; ; attempt += 1) {
		const watched = [...new Set([...scope.configFiles, ...origins])];
		const stamp = statStamp(watched, scope.requiredDirs);
		if (cached?.stamp === stamp) return cached;
		const listed = watched.some(mayBlock) ? null : listExecutableConfig(scope.dir);
		// A failed listing keeps what was last seen, adds the entry that stands for what it could not read, and lists
		// again next time.
		if (listed === null) {
			const entries = new Map(cached?.entries ?? []);
			const unlisted: GitHookFile = {
				path: scope.dir,
				kind: "config",
				key: UNLISTED_GIT_CONFIG_KEY,
				scope: "local",
				executable: true,
				size: -1,
				hash: "",
				firstLine: "",
			};
			entries.set(gitHookEntryId(unlisted), unlisted);
			return { stamp: null, origins, entries };
		}
		// The stamp vouches for the listing only if every file git read was watched before the read and none moved
		// during it. Otherwise it lists once more, with the files it now knows of watched, and then goes unstamped.
		const held =
			listed.origins.every((origin) => watched.includes(origin)) && statStamp(watched, scope.requiredDirs) === stamp;
		if (held || attempt === 2)
			return { stamp: held ? stamp : null, origins: held ? origins : listed.origins, entries: listed.entries };
		origins = listed.origins;
	}
}

/** Walks kept for repeat dispatches into the same tree. */
const DIRECTORY_WALKS_KEPT = 16;
const directoryWalks = new Map<string, KeptWalk>();

interface KeptWalk extends Pick<GitHooksMemory, "walked"> {
	/** The async walk callers share while it runs. */
	inflight: Promise<Walked> | null;
}

function keptWalk(base: string): KeptWalk {
	let kept = directoryWalks.get(base);
	if (kept === undefined) {
		kept = { walked: new Map(), inflight: null };
		if (directoryWalks.size >= DIRECTORY_WALKS_KEPT) {
			const oldest = directoryWalks.keys().next().value;
			if (oldest !== undefined) directoryWalks.delete(oldest);
		}
		directoryWalks.set(base, kept);
	}
	return kept;
}

function hookDirsFor(spec: WorkerSandboxSpec, base: string, walked: Walked): WorkerSandboxSpec {
	const hooks = hooksDirectoriesOf(repositoryScopes(base, walked)).filter((dir) =>
		spec.writableRoots.some((writable) => isStrictDescendant(dir, writable)),
	);
	return { ...spec, readOnlyPaths: [...new Set([...spec.readOnlyPaths, ...hooks])] };
}

/** {@link walkRepositoriesSync} off the calling thread's back: every read is awaited. */
async function walkRepositoriesAsync(root: string, memory: Pick<GitHooksMemory, "walked">): Promise<Walked> {
	const walk = walkRepositories(root, memory);
	for (let step = walk.next(); ; ) {
		if (step.done === true) return step.value;
		const { dir, read } = step.value;
		const found = read === "stat" ? statAsync(dir) : readdir(dir, { withFileTypes: true });
		step = walk.next(await found.catch(() => null));
	}
}

/**
 * Both hosts can have Git hooks in a shared checkout. The worker adds the ones its Git
 * configuration names without dropping any read-only paths admitted by the dispatcher.
 */
export function withWorkerGitHookPaths(
	spec: WorkerSandboxSpec | undefined,
	root: string,
): WorkerSandboxSpec | undefined {
	if (spec === undefined || spec.writableRoots.length === 0) return spec;
	const base = path.resolve(root);
	return hookDirsFor(spec, base, walkRepositoriesSync(base, keptWalk(base)));
}

/** Async twin of {@link withWorkerGitHookPaths} for async dispatch admission (265c). */
export async function withWorkerGitHookPathsAsync(
	spec: WorkerSandboxSpec | undefined,
	root: string,
): Promise<WorkerSandboxSpec | undefined> {
	if (spec === undefined || spec.writableRoots.length === 0) return spec;
	const base = path.resolve(root);
	const kept = keptWalk(base);
	kept.inflight ??= walkRepositoriesAsync(base, kept).finally(() => {
		kept.inflight = null;
	});
	return hookDirsFor(spec, base, await kept.inflight);
}

/**
 * What a fingerprinter remembers between walks, each entry under the stat identity it holds for. Plain data, so a
 * worker thread can gather it and hand it over.
 */
export interface GitHooksMemory {
	walked: Map<string, ListedDirectory>;
	listings: Map<string, ListedHooks>;
	hashed: Map<string, HashedFile>;
	configs: Map<string, ConfigListing>;
}

export function emptyGitHooksMemory(): GitHooksMemory {
	return { walked: new Map(), listings: new Map(), hashed: new Map(), configs: new Map() };
}

interface GitHooksFingerprinter {
	/** The hooks git could run now. Reuses listings and hashes whose stat identity held. */
	fingerprint(): GitHooksFingerprint;
	/**
	 * The executable config values git reads in the repository holding `dir`,
	 * by {@link gitHookEntryId}, without walking for hooks. Cheap enough for a
	 * status probe: the repository is located again by stat on every call, and
	 * a `git config` listing runs only after one of its config files moved.
	 */
	config(dir: string): ReadonlyMap<string, GitHookFile>;
}

/**
 * Impure: a fingerprinter for the workspace at `workspace`, with its own
 * caches in `memory`. One per session keeps a repeat check to a stat walk.
 */
export function createGitHooksFingerprinter(
	workspace: string,
	memory: GitHooksMemory = emptyGitHooksMemory(),
): GitHooksFingerprinter {
	const root = path.resolve(workspace);
	const hookFile = (file: string, nextHashed: Map<string, HashedFile>): GitHookFile | null => {
		let link: Stats;
		try {
			link = lstatSync(file);
		} catch {
			return null;
		}
		if (!link.isFile() && !link.isSymbolicLink()) return null;
		let target: Stats | null = link;
		let linkText = "";
		if (link.isSymbolicLink()) {
			try {
				linkText = readlinkSync(file);
			} catch {
				// The link still fingerprints by what it reaches.
				linkText = "";
			}
			try {
				target = statSync(file);
			} catch {
				target = null;
			}
			if (target !== null && !target.isFile()) target = null;
		}
		const identity = `${fileIdentity(link)}|${linkText}|${target === null ? "-" : fileIdentity(target)}`;
		const cached = memory.hashed.get(file);
		if (cached !== undefined && cached.identity === identity) {
			nextHashed.set(file, cached);
			return cached.file;
		}
		const hash = createHash("sha256");
		if (link.isSymbolicLink()) hash.update(`link:${linkText}\0`);
		const content = target === null ? { ok: false, firstLine: "" } : readContent(file, hash);
		const entry: GitHookFile = {
			path: file,
			kind: link.isSymbolicLink() ? "symlink" : "file",
			executable: target !== null && (target.mode & 0o111) !== 0,
			size: target !== null && content.ok ? target.size : -1,
			hash: hash.digest("hex"),
			firstLine: content.firstLine,
		};
		nextHashed.set(file, { identity, file: entry });
		return entry;
	};

	return {
		fingerprint() {
			const walked = walkRepositoriesSync(root, memory);
			const { unread } = walked;
			const scopes = repositoryScopes(root, walked);
			const nextListings = new Map<string, ListedHooks>();
			const nextHashed = new Map<string, HashedFile>();
			const files = new Map<string, GitHookFile>();
			for (const scope of scopes) {
				for (const entry of scope.unread)
					noteUnread(unread, entry, [".git", "commondir"].includes(path.basename(entry)) ? UNREAD_POINTER : UNREAD_FOLDER);
			}
			for (const dir of hooksDirectoriesOf(scopes)) {
				let stat: Stats;
				try {
					stat = statSync(dir);
				} catch {
					if (undecoded(dir)) noteUnread(unread, dir, UNREAD_NAME);
					continue;
				}
				if (!stat.isDirectory()) continue;
				const key = statKey(stat);
				let listed = memory.listings.get(dir);
				if (listed === undefined || listed.key !== key) {
					let names: string[];
					try {
						names = readdirSync(dir).filter((name) => !name.endsWith(".sample"));
					} catch {
						if (searchable(dir)) noteUnread(unread, dir, UNREAD_FOLDER);
						continue;
					}
					listed = { key, names };
				}
				nextListings.set(dir, listed);
				for (const name of listed.names) {
					const file = path.join(dir, name);
					const entry = hookFile(file, nextHashed);
					if (entry !== null) files.set(file, entry);
				}
			}
			const nextConfigs = new Map<string, ConfigListing>();
			for (const scope of scopes) {
				const listing = executableConfigOf(scope, memory.configs.get(scope.dir));
				nextConfigs.set(scope.dir, listing);
				// The global and system entries every repository lists share one id.
				for (const [id, entry] of listing.entries) files.set(id, entry);
			}
			for (const [id, entry] of unread) files.set(id, entry);
			const idsOf = (scope: RepositoryScope): string[] => [
				...scope.hooksDirs.flatMap((dir) => (nextListings.get(dir)?.names ?? []).map((name) => path.join(dir, name))),
				...[...(nextConfigs.get(scope.dir)?.entries ?? [])].flatMap(([id, entry]) =>
					entry.scope === "system" || entry.scope === "global" ? [] : [id],
				),
				...scope.unread,
			];
			const nested = scopes.filter(({ bare, dir }) => bare && isStrictDescendant(dir, root));
			const nestedBare = new Set(nested.flatMap(idsOf));
			if (nested.length > 0) {
				for (const id of scopes.filter((scope) => !nested.includes(scope)).flatMap(idsOf)) nestedBare.delete(id);
			}
			const repositories = new Set(scopes.filter((scope) => !scope.bare).map((scope) => scope.dir));
			memory.listings = nextListings;
			memory.hashed = nextHashed;
			memory.configs = nextConfigs;
			return { files, nestedBare, repositories };
		},
		config(dir) {
			// The scope is derived again each time: a command may have made or reshaped the repository since the last call.
			const entries = new Map<string, GitHookFile>();
			for (const scope of repositoryScopes(path.resolve(dir), { tops: [], folders: [] })) {
				const listing = executableConfigOf(scope, memory.configs.get(scope.dir));
				memory.configs.set(scope.dir, listing);
				for (const [id, entry] of listing.entries) entries.set(id, entry);
			}
			return entries;
		},
	};
}

/**
 * Pure: added and changed entries of `after` against `before`, then removed
 * ones, sorted by path and key. Both maps are keyed by {@link gitHookEntryId}.
 */
export function diffGitHookFiles(
	before: ReadonlyMap<string, GitHookFile>,
	after: ReadonlyMap<string, GitHookFile>,
): GitHookChange[] {
	const changes: GitHookChange[] = [];
	const change = (file: GitHookFile, kind: GitHookChangeKind): GitHookChange => ({
		...file,
		kind,
		...(kind === "removed" ? { hash: "" } : {}),
	});
	for (const [id, file] of after) {
		const prior = before.get(id);
		if (prior === undefined) changes.push(change(file, "added"));
		else if (prior.hash !== file.hash || prior.executable !== file.executable || prior.kind !== file.kind) {
			changes.push(change(file, "changed"));
		}
	}
	for (const [id, file] of before) if (!after.has(id)) changes.push(change(file, "removed"));
	return changes.sort(byPlace);
}

/** Orders changes by path, then by key. */
export function byPlace(a: GitHookChange, b: GitHookChange): number {
	return a.path.localeCompare(b.path) || (a.key ?? "").localeCompare(b.key ?? "");
}
