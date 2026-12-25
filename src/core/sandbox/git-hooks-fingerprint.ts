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
	type Stats,
	statSync,
} from "node:fs";
import { readdir, stat as statAsync } from "node:fs/promises";
import path from "node:path";
import { expandHome } from "../expand-home.js";
import { sha256Hex } from "../hash.js";
import { gitExecFileSync } from "../internal-git-run.js";
import { isStrictDescendant } from "../path-containment.js";
import { bareGitDirLayout, gitConfigScopeFiles, mainSandboxGitLayout } from "./main-session.js";
import type { WorkerSandboxSpec } from "./types.js";

/**
 * What git would run outside PanCode's sandbox. A hook runs with the full
 * privileges of whoever runs git next, so instead of closing each route a
 * hook can be planted through (a separate git dir, a nested repository, a
 * hooks path created by a contained command, a config edit made outside
 * PanCode), the hook drift guard (src/domains/safety/hook-drift.ts) compares
 * what these directories hold before a git command runs outside the sandbox.
 *
 * The scope is the repository holding the workspace and every repository
 * nested in it that a bounded walk finds, each resolved by the main-session
 * sandbox's git layout: linked worktrees, submodules, a `.git` file naming a
 * separate git dir, and every core.hooksPath value. A folder laid out as a
 * bare repository is one too: git takes it with no `.git` to name it. Once
 * the caches are warm a fingerprint costs a stat per workspace directory and
 * per hook file: a directory is read again only when its mtime or ctime moved,
 * and a hook file is hashed again only when its stat identity changed.
 *
 * Git configuration can name programs too (core.fsmonitor, core.sshCommand,
 * diff.external, filter drivers, credential helpers, `!` aliases and the
 * rest of {@link gitConfigValueRuns}), so each repository's executable config
 * values join the fingerprint as entries of kind `config`, one per config
 * file and key, global and system scopes included. One `git config --list
 * --show-origin -z` per repository reads them, and it runs again only after
 * one of the files it read, or a scope file it could read next, moved.
 */

/**
 * One file git would run from a hooks directory, or one executable git config
 * value (`kind: "config"`).
 */
export interface GitHookFile {
	/** Absolute path as listed in its hooks directory; for config, the file that sets it, or git's origin label. */
	path: string;
	kind: "file" | "symlink" | "config";
	/** The config key as git lists it (`core.fsmonitor`, `filter.lfs.clean`); absent for a hook file. */
	key?: string;
	/** For config, the scope git read it in: `system`, `global`, `local`, `worktree` or `command`. */
	scope?: string;
	/** Any execute bit on what git would open, the link's target for a link. */
	executable: boolean;
	/** Bytes git would read; -1 for a dangling link or an unreadable file. */
	size: number;
	/** SHA-256 over the link text, for a link, and the first {@link HASH_MAX_BYTES} of content. */
	hash: string;
	/** The first line, control characters removed, at most {@link FIRST_LINE_CHARS}. */
	firstLine: string;
}

export interface GitHooksFingerprint {
	/** Hooks directories scanned, present or not. */
	directories: ReadonlyArray<string>;
	/** Hook files and executable config values, by {@link gitHookEntryId}. */
	files: ReadonlyMap<string, GitHookFile>;
	/** True when the nested-repository walk stopped at its bound, so a deeper repository is not covered. */
	capped: boolean;
}

type GitHookChangeKind = "added" | "changed" | "removed";

export interface GitHookChange {
	path: string;
	kind: GitHookChangeKind;
	/** The config key, for an executable config value. */
	key?: string;
	/** The file now, or as last seen for a removed one. */
	size: number;
	firstLine: string;
	executable: boolean;
	/** Empty for a removed file. */
	hash: string;
}

/** Directory levels below the workspace the nested-repository walk descends. */
const DISCOVERY_MAX_DEPTH = 12;
/** Directories one walk visits before it stops and reports itself capped. */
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
	key: string;
	subdirs: ReadonlyArray<string>;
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

/** Extract directory metadata from a `readdir(..., { withFileTypes: true })` listing. */
function buildListedDirectory(dir: string, key: string, entries: ReadonlyArray<Dirent>): ListedDirectory {
	const has = (name: string): boolean => entries.some((entry) => entry.name === name);
	return {
		key,
		repository: has(".git") || holdsGitDir(has),
		// A link to a directory is not followed: it could lead the walk anywhere.
		subdirs: entries
			.filter((entry) => entry.isDirectory() && !DISCOVERY_SKIPPED.has(entry.name))
			.map((entry) => path.join(dir, entry.name)),
	};
}

/** Record `listed` in the walk state and enqueue its child directories up to `DISCOVERY_MAX_DEPTH`. */
function recordWalkedDirectory(
	next: Map<string, ListedDirectory>,
	tops: string[],
	queue: Array<{ dir: string; depth: number }>,
	dir: string,
	depth: number,
	listed: ListedDirectory,
): boolean {
	next.set(dir, listed);
	if (listed.repository) tops.push(dir);
	if (depth >= DISCOVERY_MAX_DEPTH) return listed.subdirs.length > 0;
	for (const sub of listed.subdirs) queue.push({ dir: sub, depth: depth + 1 });
	return false;
}

/**
 * Impure: repository tops under `root`, breadth first so the bound spends
 * itself on shallow levels. A directory is read again only when its stat key
 * moved since the walk that cached it.
 */
function createRepositoryWalker(
	root: string,
	memory: Pick<GitHooksMemory, "walked"> = { walked: new Map() },
): () => { tops: string[]; capped: boolean } {
	return () => {
		const next = new Map<string, ListedDirectory>();
		const tops: string[] = [];
		let capped = false;
		const queue: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
		for (let at = 0; at < queue.length; at += 1) {
			if (next.size >= DISCOVERY_MAX_DIRECTORIES) {
				capped = true;
				break;
			}
			const { dir, depth } = queue[at] as { dir: string; depth: number };
			let stat: Stats;
			try {
				stat = statSync(dir);
			} catch {
				continue;
			}
			const key = statKey(stat);
			let listed = memory.walked.get(dir);
			if (listed === undefined || listed.key !== key) {
				try {
					listed = buildListedDirectory(dir, key, readdirSync(dir, { withFileTypes: true }));
				} catch {
					continue;
				}
			}
			if (recordWalkedDirectory(next, tops, queue, dir, depth, listed)) capped = true;
		}
		memory.walked = next;
		return { tops, capped };
	};
}

/** Where one repository keeps what git runs: its hooks directories, and the files its configuration comes from. */
interface RepositoryScope {
	/**
	 * The work tree top holding the workspace root or a nested repository top,
	 * where its config is listed: git prints a relative origin from there.
	 */
	dir: string;
	hooksDirs: ReadonlyArray<string>;
	configFiles: ReadonlyArray<string>;
}

function present(file: string): boolean {
	try {
		lstatSync(file);
		return true;
	} catch {
		return false;
	}
}

/**
 * Whether git may take a directory holding these names as a git dir, a bare repository or a linked worktree's admin
 * dir. Git also wants `refs` and a `HEAD` that reads as a ref or an object id, and the operator may have turned such
 * discovery off (safe.bareRepository). This asks for less, so a folder one write short of a git dir is covered.
 */
function holdsGitDir(has: (name: string) => boolean): boolean {
	return has("HEAD") && (has("objects") || has("commondir"));
}

function mayBeGitDir(dir: string): boolean {
	return holdsGitDir((name) => present(path.join(dir, name)));
}

/**
 * Where git may find the repository holding `dir`, nearest first, or `dir` itself outside one. Only a `.git` ends the
 * search: git passes over a bare layout it does not accept and takes the repository above it.
 */
function repositoryTops(dir: string): string[] {
	const tops: string[] = [];
	for (let at = dir; ; at = path.dirname(at)) {
		const named = present(path.join(at, ".git"));
		if (named || mayBeGitDir(at)) tops.push(at);
		if (named || path.dirname(at) === at) return tops.length > 0 ? tops : [dir];
	}
}

/** The scope of the repository holding `root` and of each nested top. */
function repositoryScopes(root: string, tops: ReadonlyArray<string>): RepositoryScope[] {
	return [...new Set([...repositoryTops(root), ...tops])].map((dir) => {
		try {
			// A folder can be both: git passes over a `.git` it does not accept and takes the bare layout around it.
			const named = present(path.join(dir, ".git")) ? mainSandboxGitLayout(dir) : undefined;
			const bare = mayBeGitDir(dir) ? bareGitDirLayout(dir) : undefined;
			return {
				dir,
				hooksDirs: [...(named?.hooksDirs ?? []), ...(bare?.hooksDirs ?? [])],
				configFiles: [...(named?.configFiles ?? gitConfigScopeFiles(null, null)), ...(bare?.configFiles ?? [])],
			};
		} catch {
			// An unreadable layout still leaves the default hooks directory a hook would most likely land in.
			return {
				dir,
				hooksDirs: [path.join(dir, ".git", "hooks")],
				configFiles: [...gitConfigScopeFiles(null, null), path.join(dir, ".git", "config")],
			};
		}
	});
}

/** Every hooks directory of the repository holding `root` and of each nested top. */
function hooksDirectoriesOf(scopes: ReadonlyArray<RepositoryScope>): string[] {
	return [...new Set(scopes.flatMap((scope) => scope.hooksDirs))];
}

/** One repository's executable config as last listed. */
interface ConfigListing {
	/** {@link statStamp} of the watched files when the listing ran; one that failed, or whose files moved, has none. */
	stamp: string | null;
	/** Config files the listing named as origins: includes, besides the scope files. */
	origins: ReadonlyArray<string>;
	entries: ReadonlyMap<string, GitHookFile>;
}

function statStamp(files: ReadonlyArray<string>): string {
	return files
		.map((file) => {
			try {
				return `${file}\0${fileIdentity(statSync(file))}`;
			} catch {
				return `${file}\0-`;
			}
		})
		.join("\n");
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
		const stamp = statStamp(watched);
		if (cached?.stamp === stamp) return cached;
		const listed = listExecutableConfig(scope.dir);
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
		const held = listed.origins.every((origin) => watched.includes(origin)) && statStamp(watched) === stamp;
		if (held || attempt === 2)
			return { stamp: held ? stamp : null, origins: held ? origins : listed.origins, entries: listed.entries };
		origins = listed.origins;
	}
}

/** Walkers kept for repeat dispatches into the same tree. */
const DIRECTORY_WALKERS_KEPT = 16;
const directoryWalkers = new Map<string, () => { tops: string[]; capped: boolean }>();
const asyncDirectoryWalkers = new Map<string, () => Promise<{ tops: string[]; capped: boolean }>>();

function cachedWalker<T>(cache: Map<string, T>, base: string, create: (root: string) => T): T {
	let walk = cache.get(base);
	if (walk === undefined) {
		walk = create(base);
		if (cache.size >= DIRECTORY_WALKERS_KEPT) {
			const oldest = cache.keys().next().value;
			if (oldest !== undefined) cache.delete(oldest);
		}
		cache.set(base, walk);
	}
	return walk;
}

function hookDirsFor(spec: WorkerSandboxSpec, base: string, tops: ReadonlyArray<string>): WorkerSandboxSpec {
	const hooks = hooksDirectoriesOf(repositoryScopes(base, tops)).filter((dir) =>
		spec.writableRoots.some((writable) => isStrictDescendant(dir, writable)),
	);
	return { ...spec, readOnlyPaths: [...new Set([...spec.readOnlyPaths, ...hooks])] };
}

function createRepositoryWalkerAsync(root: string): () => Promise<{ tops: string[]; capped: boolean }> {
	let walked = new Map<string, ListedDirectory>();
	let inflight: Promise<{ tops: string[]; capped: boolean }> | null = null;
	return () => {
		if (inflight !== null) return inflight;
		inflight = (async () => {
			const next = new Map<string, ListedDirectory>();
			const tops: string[] = [];
			let capped = false;
			const queue: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
			for (let at = 0; at < queue.length; at += 1) {
				if (next.size >= DISCOVERY_MAX_DIRECTORIES) {
					capped = true;
					break;
				}
				const { dir, depth } = queue[at] as { dir: string; depth: number };
				let stat: Stats;
				try {
					stat = await statAsync(dir);
				} catch {
					continue;
				}
				const key = statKey(stat);
				let listed = walked.get(dir);
				if (listed === undefined || listed.key !== key) {
					try {
						listed = buildListedDirectory(dir, key, await readdir(dir, { withFileTypes: true }));
					} catch {
						continue;
					}
				}
				if (recordWalkedDirectory(next, tops, queue, dir, depth, listed)) capped = true;
			}
			walked = next;
			return { tops, capped };
		})().finally(() => {
			inflight = null;
		});
		return inflight;
	};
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
	return hookDirsFor(spec, base, cachedWalker(directoryWalkers, base, createRepositoryWalker)().tops);
}

/** Async twin of {@link withWorkerGitHookPaths} for async dispatch admission (265c). */
export async function withWorkerGitHookPathsAsync(
	spec: WorkerSandboxSpec | undefined,
	root: string,
): Promise<WorkerSandboxSpec | undefined> {
	if (spec === undefined || spec.writableRoots.length === 0) return spec;
	const base = path.resolve(root);
	const { tops } = await cachedWalker(asyncDirectoryWalkers, base, createRepositoryWalkerAsync)();
	return hookDirsFor(spec, base, tops);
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
	const walk = createRepositoryWalker(root, memory);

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
			const { tops, capped } = walk();
			const scopes = repositoryScopes(root, tops);
			const directories = hooksDirectoriesOf(scopes);
			const nextListings = new Map<string, ListedHooks>();
			const nextHashed = new Map<string, HashedFile>();
			const files = new Map<string, GitHookFile>();
			for (const dir of directories) {
				let stat: Stats;
				try {
					stat = statSync(dir);
				} catch {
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
			memory.listings = nextListings;
			memory.hashed = nextHashed;
			memory.configs = nextConfigs;
			return { directories, files, capped };
		},
		config(dir) {
			// The scope is derived again each time: a command may have made or reshaped the repository since the last call.
			const entries = new Map<string, GitHookFile>();
			for (const scope of repositoryScopes(path.resolve(dir), [])) {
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
		path: file.path,
		kind,
		...(file.key !== undefined ? { key: file.key } : {}),
		size: file.size,
		firstLine: file.firstLine,
		executable: file.executable,
		hash: kind === "removed" ? "" : file.hash,
	});
	for (const [id, file] of after) {
		const prior = before.get(id);
		if (prior === undefined) changes.push(change(file, "added"));
		else if (prior.hash !== file.hash || prior.executable !== file.executable || prior.kind !== file.kind) {
			changes.push(change(file, "changed"));
		}
	}
	for (const [id, file] of before) if (!after.has(id)) changes.push(change(file, "removed"));
	return changes.sort((a, b) => a.path.localeCompare(b.path) || (a.key ?? "").localeCompare(b.key ?? ""));
}
