// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { randomBytes } from "node:crypto";
import {
	accessSync,
	chmodSync,
	constants,
	type Dirent,
	existsSync,
	lstatSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	type Stats,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import type { YoloConfinement } from "../../lib/autonomy/autonomy.js";
import { workerSecretPaths } from "../../lib/secrets/secret-paths.js";
import type { EgressSettings, HomeReadsSettings } from "../defaults.js";
import { expandHome } from "../expand-home.js";
import { makeDirectorySync } from "../make-directory.js";
import { canonicalizePath } from "../path-canonical.js";
import { isSameOrDescendant, isStrictDescendant, relativePathEscapes } from "../path-containment.js";
import { safeResourceWrite } from "../safe-resource-write.js";
import { currentThreadLayer } from "../settings-layers.js";
import { renderCount } from "../telemetry/render.js";
import { toolEnvBoardFactsDirectory, toolEnvTmuxDirectory } from "../tool-env-controls.js";
import {
	assertPancodeDirLayout,
	pancodeCachePath,
	pancodeConfigPath,
	pancodeDataPath,
	pancodeStatePath,
} from "../xdg.js";
import { sandboxAvailability, sandboxNetworkIsolation, sandboxUsable } from "./availability.js";
import type { EgressBridgePlan } from "./egress/bridge.js";
import { egressSetupHelper } from "./egress/helper.js";
import { egressGrants } from "./egress/policy.js";
import { EGRESS_PROXY_PORT, egressProxyEnv, loopbackEgressSetup } from "./egress/setup.js";
import { mainSandboxEnvPolicy } from "./env-scrub.js";
import { homeReadList } from "./home-read-roots.js";
import { type HomeReadPlan, planHomeReads } from "./home-reads.js";
import {
	type ConfineEntry,
	confines,
	type HostLaunchLabel,
	notConfinedLabel,
	sandboxedLabel,
	uncontainedLabel,
} from "./host-launch.js";
import { buildSandboxInvocation } from "./invocation.js";
import type { SandboxPlanFacts } from "./launch-record.js";
import { withMountAliases } from "./mount-aliases.js";
import { acquireOwnerHolds } from "./owner-holders.js";
import { holdSandboxCacheLease, sandboxCacheDir } from "./sandbox-cache.js";
import { missingBaselineLine } from "./seccomp.js";
import { discoverSecretMasks, SECRET_SCAN_LIMITS, workspaceSecretScanGeneration } from "./secret-files.js";
import { holdStartupMountPoints, type StartupPathProtection, startupPathProtection } from "./startup-paths.js";
import type {
	EgressMode,
	HomeReadList,
	SandboxAvailability,
	SandboxBackend,
	SandboxCommand,
	SandboxEnvPolicy,
	SandboxInvocationSpec,
	SandboxLauncher,
	SandboxMaskedPath,
	SandboxMode,
	UnixSocketMode,
} from "./types.js";
import { sandboxLaunchFilters, unixSocketHostState, unixSocketStateLine } from "./unix-sockets.js";
import { protectedInside } from "./worker-policy.js";
import {
	hostCorepackHome,
	pancodeConfigDirMask,
	physicalSandboxPath,
	privateHomeCacheMask,
	SANDBOX_UNSET_ENV,
	settingsFileMasks,
	workerSandboxApplies,
	workerSandboxConfigured,
	workerSandboxMasks,
} from "./worker-process.js";

/**
 * The main session's shell sandbox. At autonomy default every bash and
 * run_script call of the operator's own session, and every verify check that
 * runs a project command, runs inside the OS sandbox the
 * dispatched workers use, whenever a backend exists and `safety.sandbox` is
 * not off: the filesystem stays readable, writes land only in the workspace,
 * the effective scratch roots, PanCode's sandbox cache and the repository's git
 * dirs, credentials and the SSH agent are masked, the secret files inside the
 * workspace and scratch roots cannot be read, the inherited environment loses
 * its credential variables (env-scrub.ts), the command gets its own PID
 * namespace, and its network is `safety.egress.main`: by default only
 * PanCode's egress proxy (egress/), which asks the operator about an origin
 * not yet granted, so the session's own commands reach what the operator
 * allows without a wide-open network. Unlike a worker the command sees the real /tmp, where operators
 * expect benchmark outputs. Containment is what lets such a call run without
 * an approval ask; a call that asks to leave it (`unsandboxed: true`) or that
 * publishes is judged instead. Contained yolo runs here wherever default does;
 * unconfined yolo never does: it runs unsandboxed (#407).
 */

/**
 * Whether the main session's shell calls at autonomy default run contained on
 * this host: `safety.sandbox` is auto or required and a backend answered the
 * probe. With no backend nothing is contained and the default rails apply.
 */
export function mainShellContained(mode: SandboxMode, availability: SandboxAvailability): boolean {
	if (mode === "off") return false;
	return sandboxUsable(mode, availability);
}

/**
 * How the operator's yolo runs shell commands on this host. Contained yolo
 * (the default, `effectiveYoloConfinement`) admits as default does, so its
 * commands run wherever default's do; unconfined yolo runs them unsandboxed,
 * whatever `safety.sandbox` says. Doctor reads this so its row matches what a
 * yolo run records and does (TC-1 Q2).
 */
export type YoloShellState = "contained-sandbox" | "contained-rails" | "unsandboxed";

export function yoloShellState(
	confinement: YoloConfinement,
	mode: SandboxMode,
	availability: SandboxAvailability,
): YoloShellState {
	if (confinement === "unconfined") return "unsandboxed";
	return mainShellContained(mode, availability) ? "contained-sandbox" : "contained-rails";
}

/** Whether the main session's shell commands run under the OS sandbox at this autonomy level. */
export function mainSessionShellSandboxed(
	autonomy: string,
	confinement: YoloConfinement,
	mode: SandboxMode,
	availability: SandboxAvailability,
): boolean {
	if (autonomy === "yolo" && confinement === "unconfined") return false;
	return mainShellContained(mode, availability);
}

/**
 * What a yolo notice may say about contained yolo's shell sandbox and safety
 * judge, read from the facts a yolo run records: the same mode and probe as
 * `yoloShellState` and a dispatch envelope's sandbox backend, and the judge
 * switch the judge itself reads. No notice claims a sandbox or a judge that is off (M-19).
 * With `mainEgressMode` other than open, a host where bubblewrap cannot isolate
 * the network refuses every contained command at spawn, and the notice says so.
 */
export function yoloContainmentNotes(
	mode: SandboxMode,
	availability: SandboxAvailability,
	judgeEnabled: boolean,
	mainEgressMode: EgressMode = "open",
): { backend: SandboxAvailability["backend"]; why: string | null; sandbox: string; judge: string } {
	const admitted = mainShellContained(mode, availability);
	const isolation = admitted && mainEgressMode !== "open" ? sandboxNetworkIsolation(availability) : null;
	const contained = admitted && isolation === null;
	const why = contained
		? null
		: isolation !== null
			? isolation
			: mode === "off"
				? "safety.sandbox is off"
				: (availability.reason ?? "no sandbox backend");
	return {
		backend: contained ? availability.backend : null,
		why,
		sandbox: contained
			? `commands run in the ${availability.backend} OS sandbox`
			: isolation !== null
				? `commands are refused, because safety.egress.main.mode ${mainEgressMode} needs network isolation (${why}); set it to open to run them with your network unmonitored`
				: `commands run without an OS sandbox (${why}), as default runs them`,
		judge: judgeEnabled
			? "the safety judge reviews what would need approval"
			: "the safety judge is off (safety.judge.enabled), so what would need approval is refused",
	};
}

/**
 * Shown once when yolo first runs on a home that has not recorded its confinement (ob-yolo D1), with this host's real
 * containment.
 */
export function yoloContainedNotice(
	safety: { sandbox: SandboxMode; judge: { enabled: boolean }; egress?: { main: { mode: EgressMode } } },
	availability: SandboxAvailability,
): string {
	const notes = yoloContainmentNotes(safety.sandbox, availability, safety.judge.enabled, safety.egress?.main.mode);
	return `YOLO runs contained: ${notes.sandbox}; ${notes.judge}; nothing waits for you, and a call that would need you is refused back to PanCode instead of asking. To run YOLO unconfined, set safety.yoloConfinement: unconfined and safety.yoloUnconfinedAccepted: true in your user settings, or choose it in /settings.`;
}

interface MainSandboxPolicyInput {
	/** The session workspace root. */
	workspace: string;
	/** Effective scratch roots: the built-in temp roots, the real /tmp among them, plus `safety.scratchRoots`. */
	scratchRoots: ReadonlyArray<string>;
	/**
	 * The contained commands' own tool cache under PanCode's cache dir, which the
	 * cache variables point at. The operator's ~/.cache and ~/.npm stay
	 * read-only: tools there run code later outside the sandbox. Unlike the
	 * scratch roots it is not a delete target for the judge.
	 */
	sandboxCache?: string;
	/** PanCode's own config, data, state and cache directories. */
	pancodeDirs: ReadonlyArray<string>;
	/** The workspace repository's git layout, when the workspace is inside one. */
	git?: MainSandboxGitLayout;
	/** How the command's inherited environment is scrubbed. Absent scrubs with no pass list. */
	env?: SandboxEnvPolicy;
	/** `safety.sandboxUnixSockets`. Absent blocks them. */
	unixSockets?: UnixSocketMode;
	/** The checkout a task worktree was cut from, when the workspace is one. Its secret files are masked too. */
	sourceCheckout?: string;
	/** `safety.homeReads` for the main session when it is `listed`: the home is hidden but for these. */
	homeReads?: HomeReadList;
}

/** No pass list and no connection credential names: the scrub's name and value rules alone. */
const DEFAULT_SANDBOX_ENV_POLICY: SandboxEnvPolicy = { passEnv: [], secretNames: [] };

export interface MainSandboxPolicy {
	writableRoots: ReadonlyArray<string>;
	/** Re-bound read-only inside the writable roots, after them. */
	readOnlyPaths: ReadonlyArray<string>;
	/** Git hooks directories that do not exist yet; bubblewrap covers each with an empty tmpfs. */
	absentGitHooks: ReadonlyArray<string>;
	/** Git config and commondir files that do not exist yet; one a script leaves behind is removed. */
	absentGitFiles: ReadonlyArray<string>;
	/** Writable linked worktree admin dirs whose git control files the spawn plan repairs after exit (#78). */
	removableGitWorktrees?: ReadonlyArray<string>;
	/**
	 * PanCode's own roots, also in `readOnlyPaths`. The spawn plan creates an absent
	 * one, because bubblewrap's -try binds skip it and a script could then create
	 * it, under a writable cache root, with contents PanCode later trusts.
	 */
	pancodeDirs: ReadonlyArray<string>;
	/** Main calls retain network; declared proof checks explicitly disable it. */
	network: boolean;
	/**
	 * With `network`, the command reaches only PanCode's proxy, which admits
	 * these grants and asks about others (`safety.egress.main.mode: proxied`);
	 * absent, `network` is the host's.
	 */
	egress?: EgressBridgePlan;
	/**
	 * Where each launch looks for secret files to mask: the workspace, the
	 * source checkout of a task worktree, then the scratch roots.
	 */
	secretRoots: { workspace: string; scratchRoots: ReadonlyArray<string>; sourceCheckout?: string };
	env: SandboxEnvPolicy;
	/** Whether a contained command may create Unix-domain sockets (unix-sockets.ts). */
	unixSockets: UnixSocketMode;
	/** Hides the home but for the session's own roots and these (home-reads.ts). Absent reads it all. */
	homeReads?: HomeReadList;
	/** Also a writable root; bound again after the read-only paths, since it lives inside PanCode's cache dir. */
	sandboxCache?: string;
	/**
	 * Mount a private writable tmpfs over `~/.cache` (host verification): hides host cache tokens
	 * and lets test suites writing `join(homedir(), ".cache", ...)` directly succeed without touching
	 * the host. Left unset on main-session bash.
	 */
	privateHomeCache?: boolean;
	/**
	 * Writable directories inside PanCode's own roots, bound after the read-only
	 * paths like the sandbox cache: the board facts directory a main-session
	 * command's `PANCODE_BOARD_FACTS` names, and a confined integration's own
	 * state and data directories (P8). Each is created at spawn.
	 */
	lateWritableRoots?: ReadonlyArray<string>;
	/**
	 * A physical directory only this launch uses, also writable late: it is the command's /tmp and holds its
	 * XDG_CACHE_HOME, so nothing an earlier launch cached is there. Package managers and Go keep the sandbox cache.
	 */
	ownScratch?: string;
	/**
	 * Extra read-only roots admitted under `listed` homeReads so a confined
	 * integration can execute its own vendored files without widening writes or
	 * exposing the rest of `$HOME`.
	 */
	extraReadableRoots?: ReadonlyArray<string>;
	/**
	 * The read-only sandbox of a read-only session: the one writable root is
	 * the session's scratch directory, created at spawn, and the command gets
	 * a private /tmp. Only bubblewrap runs it.
	 */
	readOnly?: true;
	/** Set when the session runs contained YOLO, where unsandboxed reruns go to the safety judge instead of an approval card. */
	containedYolo?: true;
}

/**
 * Where git in a sandboxed script may write, and what stays read-only. A
 * write to a hooks directory, a config file or a `commondir` file becomes code
 * that runs later outside the sandbox (core.hooksPath, core.fsmonitor,
 * aliases, filter drivers), so those stay read-only while objects, refs and
 * the index stay writable for commit, fetch, pull and checkout (#419).
 */
interface MainSandboxGitLayout {
	/**
	 * Bound writable as mounts of their own: every git dir, the `worktrees`
	 * and `modules` directories on the way to one, and submodule checkouts in
	 * the workspace. A mount cannot be renamed, so a script cannot move a
	 * protected directory aside and put a forged one in its place.
	 */
	mountDirs: ReadonlyArray<string>;
	/**
	 * Existing hooks directories, config and commondir files, the `.git` files
	 * that point at a git dir, and the directories core.hooksPath names.
	 */
	readOnlyPaths: ReadonlyArray<string>;
	absentHooks: ReadonlyArray<string>;
	absentFiles: ReadonlyArray<string>;
	/**
	 * Every hooks directory git could run from, present or not: each
	 * repository's and submodule's default `hooks`, and each directory
	 * core.hooksPath names, at or above the workspace included. The hook drift
	 * guard fingerprints what they hold (git-hooks-fingerprint.ts).
	 */
	hooksDirs?: ReadonlyArray<string>;
	/**
	 * The files whose change can change the configuration git reads for the
	 * work tree: {@link gitConfigScopeFiles}, what they include, and the git
	 * dir's `commondir` and `HEAD`, which an `includeIf "onbranch:"` section
	 * depends on. The hook drift guard re-reads executable config only after
	 * one of them moves.
	 */
	configFiles?: ReadonlyArray<string>;
	/**
	 * The folders git wants in a git dir before it takes it for one. Only
	 * whether git can search them counts: every commit moves their mtime.
	 */
	requiredDirs?: ReadonlyArray<string>;
	/** What git may follow or search here and PanCode cannot read, so what it holds is unknown. */
	unread?: ReadonlyArray<string>;
	/**
	 * Linked worktree admin dirs left writable so `git worktree remove` and
	 * `prune` work inside the sandbox (#78). The spawn plan repairs their
	 * `commondir`, `config` and `config.worktree` after the command exits.
	 */
	removableWorktrees?: ReadonlyArray<string>;
}

/** Read in every git dir: config.worktree applies with extensions.worktreeConfig, commondir redirects the common dir. */
const GIT_DIR_FILES = ["config", "config.worktree", "commondir"] as const;
/** Submodule names may nest; a deeper modules tree is not walked. */
const GIT_MODULES_DEPTH = 8;

function isDirectory(entry: string): boolean {
	try {
		return lstatSync(entry, { throwIfNoEntry: false })?.isDirectory() === true;
	} catch {
		return false;
	}
}

function pathExists(entry: string): boolean {
	try {
		return lstatSync(entry, { throwIfNoEntry: false }) !== undefined;
	} catch {
		return false;
	}
}

function realDir(entry: string): string | null {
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
function readFollowedFile(file: string): string | null {
	try {
		return statSync(file).isFile() ? readFileSync(file, "utf8") : null;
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

/** Whether `file`, a `.git` or a `commondir`, may point git somewhere PanCode cannot tell: unreadable, or not UTF-8. */
export function unreadGitPointer(file: string): boolean {
	const text = readFollowedFile(file);
	return text === null ? existsSync(file) : text.includes("\uFFFD");
}

/** The git dir `dotGit` is, links to it, or names in a `gitdir: ` line. */
function dotGitTarget(dotGit: string): string | null {
	const dir = realDir(dotGit);
	if (dir !== null) return dir;
	const text = readFollowedFile(dotGit);
	return text?.startsWith("gitdir: ") === true ? pointedDir(path.dirname(dotGit), text.slice("gitdir: ".length)) : null;
}

/** A submodule git dir's `core.worktree`, resolved against the git dir. */
function moduleWorktree(gitDir: string): string | null {
	const match = /^\s*worktree\s*=\s*(.+?)\s*$/mu.exec(readFollowedFile(path.join(gitDir, "config")) ?? "");
	return match?.[1] === undefined ? null : path.resolve(gitDir, match[1]);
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
function gitConfigPath(value: string, base: string): string {
	const expanded = expandHome(value);
	return expanded !== value ? expanded : path.resolve(base, value);
}

/** Every value of `core.<name>` in one config file and in the files it includes, conditionally or not. */
function configCoreValues(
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

/**
 * The config files git reads before the command line, present or not: the
 * system and global files, then, inside a repository, the common dir's
 * `config` and the git dir's `config.worktree`.
 */
export function gitConfigScopeFiles(commonDir: string | null, gitDir: string | null): string[] {
	const xdg = process.env.XDG_CONFIG_HOME?.trim();
	const configHome = xdg !== undefined && path.isAbsolute(xdg) ? xdg : path.join(homedir(), ".config");
	const files = [
		"/etc/gitconfig",
		process.env.GIT_CONFIG_SYSTEM,
		path.join(configHome, "git", "config"),
		path.join(homedir(), ".gitconfig"),
		process.env.GIT_CONFIG_GLOBAL,
		commonDir === null ? undefined : path.join(commonDir, "config"),
		gitDir === null ? undefined : path.join(gitDir, "config.worktree"),
	].filter((file): file is string => file !== undefined && file.length > 0);
	return [...new Set(files)];
}

/**
 * Impure: the hooks directories core.hooksPath names for the work tree at
 * `top`, from the system, global, repository and worktree config. Every value
 * counts, not only the one git would pick, and a relative one is taken from
 * the work tree, where git runs hooks: `top`, or one core.worktree names.
 * Husky 9 names `.husky/_`, whose stubs run the scripts in `.husky` itself,
 * so that parent counts too.
 */
function configuredHooksDirs(top: string, commonDir: string, gitDir: string, watched?: Set<string>): string[] {
	const values = (name: "hookspath" | "worktree"): string[] =>
		gitConfigScopeFiles(commonDir, gitDir).flatMap((file) => configCoreValues(name, file, 0, watched));
	const hooksPaths = values("hookspath");
	if (hooksPaths.length === 0) return [];
	const workTrees = [top, ...values("worktree").map((value) => gitConfigPath(value, gitDir))];
	const dirs = hooksPaths.flatMap((value) => workTrees.map((workTree) => gitConfigPath(value, workTree)));
	return [...new Set(dirs.flatMap((dir) => (path.basename(dir) === "_" ? [dir, path.dirname(dir)] : [dir])))];
}

/** Impure: the dir `gitDir` shares hooks, config and objects from: the one its `commondir` names, or itself. */
function gitCommonDir(gitDir: string): string {
	const text = readFollowedFile(path.join(gitDir, "commondir"));
	return (text === null ? null : pointedDir(gitDir, text)) ?? gitDir;
}

type GitGuardLayout = Required<Pick<MainSandboxGitLayout, "hooksDirs" | "configFiles" | "requiredDirs" | "unread">>;

/**
 * Impure: the hooks directories core.hooksPath names for the git dir `gitDir`
 * with its work tree at `top`, and what decides the config git lists there.
 * The files include what git reads before it takes the folder, so one that
 * becomes a git dir is seen to.
 */
function gitDirGuardLayout(top: string, commonDir: string, gitDir: string, watched?: Set<string>): GitGuardLayout {
	const files = new Set([path.join(gitDir, "HEAD"), path.join(gitDir, "commondir")]);
	for (const file of gitConfigScopeFiles(commonDir, gitDir)) files.add(file);
	const hooksDirs = configuredHooksDirs(top, commonDir, gitDir, files);
	for (const file of files) watched?.add(file);
	return {
		hooksDirs,
		configFiles: [...files],
		requiredDirs: [path.join(commonDir, "objects"), path.join(commonDir, "refs")],
		unread: [path.join(gitDir, "commondir")].filter(unreadGitPointer),
	};
}

/**
 * Impure: the hooks directories and config files of a git dir no `.git`
 * names, a bare repository or a linked worktree's admin dir. Git takes such a
 * folder when a command runs in it or below it.
 */
export function bareGitDirLayout(dir: string): GitGuardLayout {
	const gitDir = realDir(dir) ?? dir;
	const commonDir = gitCommonDir(gitDir);
	const layout = gitDirGuardLayout(gitDir, commonDir, gitDir);
	return { ...layout, hooksDirs: [path.join(commonDir, "hooks"), ...layout.hooksDirs] };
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
	const commonDir = gitCommonDir(gitDir);
	return (
		/^(?:ref:[ \t]{0,9}refs\/|[0-9a-fA-F]{40})/u.test(head) &&
		["objects", "refs"].every((name) => searchable(path.join(commonDir, name)))
	);
}

/** Impure: the directory holding the nearest `.git` at or above `workspace`, or null outside a repository. */
function gitRepositoryTop(workspace: string, watched?: Set<string>): string | null {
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

/** Stat stamp for cache validation without following symlinks. */
function lstatStamp(entry: string): string {
	try {
		const stat = lstatSync(entry, { bigint: true, throwIfNoEntry: false });
		if (stat === undefined) return "absent";
		return `${stat.dev}:${stat.ino}:${stat.mode}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
	} catch {
		return "err";
	}
}

interface WatchedStat {
	path: string;
	stamp: string;
}

function watchedStatsHold(watched: ReadonlyArray<WatchedStat>): boolean {
	return watched.every((entry) => lstatStamp(entry.path) === entry.stamp);
}

interface CachedGitLayout {
	layout: MainSandboxGitLayout;
	watched: ReadonlyArray<WatchedStat>;
	/** The repository's `.git` and the dirs it led to, found again on each use: a link on the way moves unwatched. */
	dotGit: string;
	gitDir: string;
	commonDir: string;
}

function cachedLayoutHolds(cached: CachedGitLayout): boolean {
	return (
		watchedStatsHold(cached.watched) &&
		dotGitTarget(cached.dotGit) === cached.gitDir &&
		gitCommonDir(cached.gitDir) === cached.commonDir
	);
}

const MAX_GIT_LAYOUT_CACHE_ENTRIES = 32;
const gitLayoutCache = new Map<string, CachedGitLayout>();

function gitLayoutCacheKey(root: string, scratchRoots: ReadonlyArray<string>, throughLink: boolean): string {
	return JSON.stringify([
		root,
		throughLink,
		scratchRoots.map((entry) => path.resolve(entry)),
		homedir(),
		process.env.XDG_CONFIG_HOME ?? "",
		process.env.GIT_CONFIG_SYSTEM ?? "",
		process.env.GIT_CONFIG_GLOBAL ?? "",
	]);
}

function storeGitLayoutCache(
	key: string,
	entry: Omit<CachedGitLayout, "watched">,
	watchedPaths: ReadonlySet<string>,
): void {
	if (gitLayoutCache.has(key)) gitLayoutCache.delete(key);
	else if (gitLayoutCache.size >= MAX_GIT_LAYOUT_CACHE_ENTRIES) {
		const oldest = gitLayoutCache.keys().next().value;
		if (oldest !== undefined) gitLayoutCache.delete(oldest);
	}
	const watched: WatchedStat[] = [];
	for (const file of watchedPaths) watched.push({ path: file, stamp: lstatStamp(file) });
	gitLayoutCache.set(key, { ...entry, watched });
}

/** The checkout directory a linked worktree admin dir (`<common>/worktrees/<id>`) points at, or null. */
function worktreeCheckoutDir(worktreeGitDir: string): string | null {
	try {
		const gitdir = readFileSync(path.join(worktreeGitDir, "gitdir"), "utf8").trim();
		if (gitdir.length === 0) return null;
		return path.dirname(path.resolve(worktreeGitDir, gitdir));
	} catch {
		return null;
	}
}

/**
 * Impure: the git layout of the repository holding the workspace, or
 * undefined outside one. The nearest `.git` at or above the workspace names
 * the repository; a `.git` file (a linked worktree or a submodule) is
 * followed to its git dir and that dir's `commondir`. A `.git` that links to
 * a git dir is one git takes, so the hook drift guard goes `throughLink`. The
 * sandbox does not: no mount pins a link, so a contained command could point
 * it at any folder and have the next command mount that writable.
 */
export function mainSandboxGitLayout(
	workspace: string,
	scratchRoots: ReadonlyArray<string> = [],
	throughLink = false,
): MainSandboxGitLayout | undefined {
	const root = path.resolve(workspace);
	const cacheKey = gitLayoutCacheKey(root, scratchRoots, throughLink);
	const cached = gitLayoutCache.get(cacheKey);
	if (cached !== undefined && cachedLayoutHolds(cached)) return cached.layout;
	const watched = new Set<string>();
	for (const entry of scratchRoots) watched.add(path.resolve(entry));
	const top = gitRepositoryTop(root, watched);
	if (top === null) {
		gitLayoutCache.delete(cacheKey);
		return undefined;
	}
	const realTop = realDir(top) ?? top;
	const realScratchRoots = scratchRoots.map((entry) => realDir(entry) ?? path.resolve(entry));
	const mountDirs: string[] = [];
	const readOnlyPaths: string[] = [];
	const absentHooks: string[] = [];
	const absentFiles: string[] = [];
	const hooksDirs: string[] = [];
	const removableWorktrees: string[] = [];
	const unread: string[] = [];
	const foldersIn = (dir: string): string[] => {
		try {
			return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
				entry.isDirectory() ? [path.join(dir, entry.name)] : [],
			);
		} catch {
			// Git works in a folder it can search and not list; one it cannot search holds nothing it could run.
			if (searchable(dir)) unread.push(dir);
			return [];
		}
	};
	const dotGit = path.join(top, ".git");
	watched.add(dotGit);
	const linked = !isDirectory(dotGit) && realDir(dotGit) !== null;
	const gitDir = linked && !throughLink ? null : dotGitTarget(dotGit);
	if (gitDir === null) {
		gitLayoutCache.delete(cacheKey);
		return undefined;
	}
	if (!isDirectory(dotGit) && !linked) readOnlyPaths.push(dotGit);
	watched.add(gitDir);

	const addGitDir = (dir: string): void => {
		watched.add(dir);
		mountDirs.push(dir);
		for (const name of GIT_DIR_FILES) {
			const file = path.join(dir, name);
			watched.add(file);
			const placeholderCandidate = (name === "config" || name === "config.worktree") && isGitConfigPlaceholder(file);
			(pathExists(file) && !placeholderCandidate ? readOnlyPaths : absentFiles).push(file);
		}
	};
	// Binding a worktree's admin dir or its `commondir` makes `rmdir`/`unlink` return EBUSY inside bwrap,
	// blocking `git worktree remove` and `git worktree prune` on scratch or already-deleted worktrees (#78).
	// Keep the current workspace's own gitDir, any worktree carrying its own config, PanCode task worktrees
	// under `.pancode/`, and sibling operator checkouts outside workspace/scratch protected. A removable entry
	// stays writable, so the spawn plan restores what git would run code from after the command exits.
	const isRemovableWorktreeEntry = (entryDir: string, commonDir: string): boolean => {
		watched.add(entryDir);
		if (realDir(entryDir) === gitDir) return false;
		const cfg = path.join(entryDir, "config");
		const cfgWt = path.join(entryDir, "config.worktree");
		const common = path.join(entryDir, "commondir");
		watched.add(cfg);
		watched.add(cfgWt);
		watched.add(common);
		if (pathExists(cfg) || pathExists(cfgWt)) return false;
		// Without a commondir git reads the entry itself as the common dir, hooks included, and one that
		// names another dir was not written by `git worktree add`: both stay read-only.
		const named = readRegularFile(common)?.trim();
		if (
			named === undefined ||
			named === "" ||
			realDir(path.resolve(entryDir, named)) !== (realDir(commonDir) ?? commonDir)
		)
			return false;
		watched.add(path.join(entryDir, "gitdir"));
		const checkout = worktreeCheckoutDir(entryDir);
		if (checkout === null) return true;
		watched.add(checkout);
		if (!pathExists(checkout)) return true;
		const resolved = realDir(checkout) ?? checkout;
		if (realScratchRoots.some((scratch) => isSameOrDescendant(resolved, scratch))) return true;
		return isStrictDescendant(resolved, realTop) && !isSameOrDescendant(resolved, path.join(realTop, ".pancode"));
	};
	const addModules = (dir: string, depth: number): void => {
		watched.add(dir);
		if (!isDirectory(dir)) return;
		if (depth > GIT_MODULES_DEPTH) {
			unread.push(dir);
			return;
		}
		mountDirs.push(dir);
		for (const child of foldersIn(dir)) {
			watched.add(child);
			if (!pathExists(path.join(child, "HEAD"))) {
				addModules(child, depth + 1);
				continue;
			}
			addRepository(child, depth + 1);
			const checkout = moduleWorktree(child);
			// A submodule's own core.hooksPath is read from its config, relative to its checkout.
			if (checkout !== null) {
				for (const value of configCoreValues("hookspath", path.join(child, "config"), 0, watched)) {
					hooksDirs.push(gitConfigPath(value, checkout));
				}
			}
			if (checkout === null) continue;
			watched.add(path.join(checkout, ".git"));
			if (!pathExists(path.join(checkout, ".git"))) continue;
			readOnlyPaths.push(path.join(checkout, ".git"));
			// The checkout holds its `.git` file; inside the workspace it could otherwise be renamed aside.
			if (isSameOrDescendant(checkout, root) && checkout !== root) mountDirs.push(checkout);
		}
	};
	// Hooks, linked worktrees and submodules hang off a common dir.
	const addRepository = (commonDir: string, depth: number): void => {
		addGitDir(commonDir);
		const hooks = path.join(commonDir, "hooks");
		watched.add(hooks);
		(pathExists(hooks) ? readOnlyPaths : absentHooks).push(hooks);
		hooksDirs.push(hooks);
		const worktrees = path.join(commonDir, "worktrees");
		watched.add(worktrees);
		if (isDirectory(worktrees)) {
			mountDirs.push(worktrees);
			for (const child of foldersIn(worktrees)) {
				watched.add(child);
				// Only the current workspace's own linked-worktree admin dir needs write access (HEAD/index).
				// Sibling and `.pancode` worktrees stay read-only as whole directories so absent config.worktree
				// or config files cannot be created inside them under bwrap.
				if (realDir(child) === gitDir) addGitDir(child);
				else if (isRemovableWorktreeEntry(child, commonDir)) removableWorktrees.push(child);
				else readOnlyPaths.push(child);
			}
		}
		addModules(path.join(commonDir, "modules"), depth);
	};

	const commonDir = gitCommonDir(gitDir);
	watched.add(commonDir);
	addRepository(commonDir, 0);
	// A linked worktree's own git dir lies under the common dir's worktrees and is already covered.
	if (!mountDirs.includes(gitDir)) addGitDir(gitDir);
	// core.hooksPath moves the hooks git runs (husky's .husky, a .githooks
	// directory) out of the git dir, so the directory it names stays read-only
	// too. One at or above the workspace is skipped: keeping it read-only would
	// freeze the whole workspace.
	const guard = gitDirGuardLayout(top, commonDir, gitDir, watched);
	for (const hooks of guard.hooksDirs) {
		watched.add(hooks);
		hooksDirs.push(hooks);
		if (isSameOrDescendant(root, hooks)) continue;
		// Only the workspace root is sure to be a writable mount, so only there
		// can bubblewrap mount an empty tmpfs over an absent hooks directory.
		const masked = !pathExists(hooks) && path.dirname(hooks) === root;
		(masked ? absentHooks : readOnlyPaths).push(hooks);
	}
	const unique = (entries: string[]): string[] => [...new Set(entries)];
	const layout: MainSandboxGitLayout = {
		mountDirs: unique(mountDirs),
		readOnlyPaths: unique(readOnlyPaths),
		absentHooks: unique(absentHooks),
		absentFiles: unique(absentFiles),
		...guard,
		hooksDirs: unique(hooksDirs),
		unread: unique([...unread, ...guard.unread]),
		removableWorktrees: unique(removableWorktrees),
	};
	storeGitLayoutCache(cacheKey, { layout, dotGit, gitDir, commonDir }, watched);
	return layout;
}

/**
 * Impure: the workspace repository's git control paths, the hooks
 * directories, config and commondir files and `.git` pointer files that
 * {@link resolveMainSandboxPolicy} keeps read-only, present or not. The
 * policy engine asks before a typed tool writes one, so typed writes and the
 * contained shell agree on what runs code outside the sandbox.
 */
export function mainSandboxGitControlPaths(workspace: string): string[] {
	const git = mainSandboxGitLayout(workspace);
	return git === undefined ? [] : [...new Set([...git.readOnlyPaths, ...git.absentHooks, ...git.absentFiles])];
}

/**
 * Pure: the writable roots are the workspace, the scratch roots, the sandbox
 * cache and the workspace repository's git dirs, and nothing else. Each other root's .git
 * and every .pancode are re-bound read-only as the worker policy does, the
 * git layout keeps its hooks and config read-only, and so are PanCode's own
 * directories, which matters when one of them lives under a scratch root.
 * Absent git paths are listed read-only too: seatbelt denies creating them,
 * while bubblewrap's -try binds skip them and the spawn plan covers them.
 */
export function resolveMainSandboxPolicy(input: MainSandboxPolicyInput): MainSandboxPolicy {
	const git = input.git;
	const writableRoots = [
		...new Set([
			input.workspace,
			...input.scratchRoots,
			...(input.sandboxCache !== undefined ? [input.sandboxCache] : []),
			...(git?.mountDirs ?? []),
		]),
	];
	const workspaceProtected =
		git === undefined ? protectedInside(input.workspace) : [path.join(input.workspace, ".pancode")];
	return {
		writableRoots,
		readOnlyPaths: [
			...new Set([
				...workspaceProtected,
				...input.scratchRoots.flatMap(protectedInside),
				...(git?.readOnlyPaths ?? []),
				...(git?.absentHooks ?? []),
				...(git?.absentFiles ?? []),
				...input.pancodeDirs,
			]),
		],
		absentGitHooks: git?.absentHooks ?? [],
		absentGitFiles: git?.absentFiles ?? [],
		...(git?.removableWorktrees !== undefined && git.removableWorktrees.length > 0
			? { removableGitWorktrees: git.removableWorktrees }
			: {}),
		pancodeDirs: [...input.pancodeDirs],
		network: true,
		secretRoots: {
			workspace: input.workspace,
			scratchRoots: input.scratchRoots,
			...(input.sourceCheckout !== undefined ? { sourceCheckout: input.sourceCheckout } : {}),
		},
		env: input.env ?? DEFAULT_SANDBOX_ENV_POLICY,
		unixSockets: input.unixSockets ?? "block",
		...(input.homeReads !== undefined ? { homeReads: input.homeReads } : {}),
		...(input.sandboxCache !== undefined ? { sandboxCache: input.sandboxCache } : {}),
	};
}

/**
 * Pure: whether a contained command can write `target`. bwrap mounts the
 * writable roots, then the read-only paths, then the sandbox cache, and the
 * last mount covering a path decides; anything none covers is the read-only
 * root.
 */
function sandboxWritable(
	target: string,
	policy: Pick<MainSandboxPolicy, "writableRoots" | "readOnlyPaths" | "sandboxCache" | "lateWritableRoots">,
): boolean {
	let writable = false;
	const layers: Array<[ReadonlyArray<string>, boolean]> = [
		[policy.writableRoots, true],
		[policy.readOnlyPaths, false],
		[lateWritablePaths(policy), true],
	];
	for (const [roots, canWrite] of layers) {
		if (roots.some((root) => !relativePathEscapes(path.relative(root, target)))) writable = canWrite;
	}
	return writable;
}

/** The writable paths bound after the read-only ones: the sandbox cache, then a confined integration's own roots. */
function lateWritablePaths(
	policy: Pick<MainSandboxPolicy, "sandboxCache" | "lateWritableRoots" | "ownScratch">,
): string[] {
	return [
		...(policy.sandboxCache !== undefined ? [policy.sandboxCache] : []),
		...(policy.lateWritableRoots ?? []),
		...(policy.ownScratch !== undefined ? [policy.ownScratch] : []),
	];
}

function envHas(env: NodeJS.ProcessEnv, name: string): boolean {
	const lower = name.toLowerCase();
	return Object.entries(env).some(([key, value]) => key.toLowerCase() === lower && value !== undefined && value !== "");
}

/**
 * Pure: the variables that point package managers and tools at the sandbox
 * cache. pnpm keeps its store under XDG_DATA_HOME or PNPM_HOME, which stay
 * read-only. pnpm 10 places its store under PNPM_HOME and pnpm 11 and later
 * read pnpm_config_store_dir; npm 11 warns about every npm_config_store_dir
 * spelling, so that one is never set. A store the operator chose, or a
 * PNPM_HOME a contained command can write, is left alone. `npmUserConfig`
 * stands in for a masked ~/.npmrc, which npm and pnpm otherwise report as
 * unreadable on every call, unless the operator named a user config.
 */
function mainSandboxCacheEnv(
	cache: string,
	npmUserConfig?: string,
	env: NodeJS.ProcessEnv = process.env,
	policy?: Pick<MainSandboxPolicy, "writableRoots" | "readOnlyPaths" | "sandboxCache" | "lateWritableRoots">,
	corepackHome?: string,
): Record<string, string> {
	const pnpmHome = env.PNPM_HOME;
	const storeChosen =
		envHas(env, "npm_config_store_dir") ||
		envHas(env, "pnpm_config_store_dir") ||
		(pnpmHome !== undefined && pnpmHome !== "" && policy !== undefined && sandboxWritable(pnpmHome, policy));
	const home = path.join(cache, "pnpm");
	return {
		XDG_CACHE_HOME: cache,
		COREPACK_HOME: corepackHome ?? path.join(cache, "node", "corepack"),
		npm_config_cache: path.join(cache, "npm"),
		BUN_INSTALL_CACHE_DIR: path.join(cache, "bun"),
		...(storeChosen ? {} : { PNPM_HOME: home, pnpm_config_store_dir: path.join(home, "store") }),
		...(npmUserConfig !== undefined && !envHas(env, "npm_config_userconfig")
			? { NPM_CONFIG_USERCONFIG: npmUserConfig }
			: {}),
		PIP_CACHE_DIR: path.join(cache, "pip"),
		UV_CACHE_DIR: path.join(cache, "uv"),
		PLAYWRIGHT_BROWSERS_PATH: path.join(cache, "ms-playwright"),
		// Jupyter and IPython write their home directories on a first run, and ~/.jupyter is a secret path: without
		// these, a contained `jupyter nbconvert --execute` exits 1 creating ~/.jupyter, and matplotlib rebuilds its
		// font cache in a fresh temp directory every run.
		JUPYTER_CONFIG_DIR: path.join(cache, "jupyter", "config"),
		IPYTHONDIR: path.join(cache, "ipython"),
		MPLCONFIGDIR: path.join(cache, "matplotlib"),
	};
}

/**
 * Impure: the empty npm user config a contained command reads when `masks`
 * hide the operator's ~/.npmrc, else undefined. It sits beside the sandbox
 * cache, in PanCode's cache directory, and is used only where `policy` leaves it
 * read-only to contained commands, so none can replace, link, chmod or race
 * it. Every launch checks it again: anything but an empty readable regular
 * file with one link, owned by this user, is replaced by renaming a new one
 * over it, which never follows a link. A file that cannot be made leaves the
 * variable unset.
 */
export function mainSandboxNpmUserConfig(
	cache: string,
	masks: ReadonlyArray<SandboxMaskedPath>,
	home: string,
	policy: Pick<MainSandboxPolicy, "writableRoots" | "readOnlyPaths" | "sandboxCache" | "lateWritableRoots">,
): string | undefined {
	const npmrc = physicalSandboxPath(path.join(home, ".npmrc"));
	if (!masks.some((mask) => mask.path === npmrc)) return undefined;
	const file = path.join(path.dirname(cache), "sandbox-npmrc");
	if (sandboxWritable(file, policy)) return undefined;
	const uid = process.getuid?.();
	try {
		const stat = lstatSync(file, { throwIfNoEntry: false });
		if (
			stat?.isFile() === true &&
			stat.size === 0 &&
			stat.nlink === 1 &&
			(stat.mode & 0o777) === 0o444 &&
			(uid === undefined || stat.uid === uid)
		)
			return file;
		safeResourceWrite(file, "", {
			mode: 0o444,
			durable: false,
			beforeRename: ({ tempPath }) => {
				chmodSync(tempPath, 0o444);
				if (stat?.isDirectory() === true) rmSync(file, { recursive: true, force: true });
			},
		});
		return file;
	} catch {
		return undefined;
	}
}

/**
 * The policy for roots an admission decided, with this process's PanCode
 * directories kept read-only. Naming them creates none: doctor describes this
 * policy on a home that may not have them, and only a spawn needs them.
 */
export function mainSandboxPolicy(roots: {
	workspace: string;
	scratchRoots: ReadonlyArray<string>;
	env?: SandboxEnvPolicy;
	unixSockets?: UnixSocketMode;
	sourceCheckout?: string;
	homeReads?: HomeReadList;
}): MainSandboxPolicy {
	const git = mainSandboxGitLayout(roots.workspace, roots.scratchRoots);
	assertPancodeDirLayout();
	const policy = resolveMainSandboxPolicy({
		...roots,
		// The contained commands' tool cache, kept across sessions so installs stay warm and pruned to its cap
		// (sandbox-cache.ts). The operator's ~/.cache, ~/.npm and ~/.local stay read-only: npx, corepack, uv,
		// pre-commit, Playwright, shell frameworks and ~/.local/bin on PATH all run what they hold later and outside it.
		sandboxCache: sandboxCacheDir(),
		pancodeDirs: [pancodeConfigPath(), pancodeDataPath(), pancodeStatePath(), pancodeCachePath()],
		...(git !== undefined ? { git } : {}),
	});
	// The board facts and private tmux socket directories lie inside the read-only state root.
	const lateWritableRoots = [toolEnvBoardFactsDirectory(), toolEnvTmuxDirectory()].filter(
		(dir): dir is string => dir !== undefined,
	);
	return lateWritableRoots.length === 0 ? policy : { ...policy, lateWritableRoots };
}

/** How a confined integration reaches the network: not at all, the host's network unmonitored, or only `allow` through PanCode's proxy. */
type ConfinedNetwork = "off" | "open" | { allow: ReadonlyArray<string>; denyHint: string; upstreamProxy?: string };

/**
 * The policy an integration the operator confined (`safety.confine`, P8) runs
 * under: the main session's, with the session's `workspace` and the scratch
 * roots writable and its own `stateDirs`, which may lie inside PanCode's
 * roots, writable after them. Everything else, PanCode's directories
 * included, stays read-only, and the main sandbox's secret masks hold, as
 * does a `listed` `safety.homeReads.main` (`homeReads`). Its network is
 * `network`; a proxied one needs a spawn that serves the bridge.
 */
export function confinedIntegrationPolicy(input: {
	workspace: string;
	scratchRoots: ReadonlyArray<string>;
	stateDirs: ReadonlyArray<string>;
	extraReadableRoots?: ReadonlyArray<string>;
	network: ConfinedNetwork;
	homeReads: HomeReadList | undefined;
}): MainSandboxPolicy {
	const base = mainSandboxPolicy({
		workspace: input.workspace,
		scratchRoots: input.scratchRoots,
		...(input.homeReads !== undefined ? { homeReads: input.homeReads } : {}),
	});
	const { network } = input;
	return {
		...base,
		...(input.stateDirs.length > 0
			? { lateWritableRoots: [...new Set([...(base.lateWritableRoots ?? []), ...input.stateDirs])] }
			: {}),
		...(input.extraReadableRoots !== undefined && input.extraReadableRoots.length > 0
			? { extraReadableRoots: [...new Set(input.extraReadableRoots)] }
			: {}),
		network: network !== "off",
		...(typeof network === "object"
			? {
					egress: {
						grants: egressGrants(network.allow, []),
						denyHint: network.denyHint,
						...(network.upstreamProxy !== undefined ? { upstreamProxy: network.upstreamProxy } : {}),
					},
				}
			: {}),
	};
}

/**
 * Impure: every tree the main-session sandbox lets a contained command write,
 * the writable roots {@link mainSandboxPolicy} binds: the workspace, the
 * scratch roots, the sandbox cache and the workspace repository's git dirs.
 * A program or config in one of them may be a file a contained command planted.
 */
export function mainSandboxWritableRoots(
	workspace: string,
	scratchRoots: ReadonlyArray<string>,
): ReadonlyArray<string> {
	const git = mainSandboxGitLayout(workspace);
	return resolveMainSandboxPolicy({
		workspace,
		scratchRoots,
		sandboxCache: sandboxCacheDir(),
		pancodeDirs: [],
		...(git !== undefined ? { git } : {}),
	}).writableRoots;
}

/** The one directory a read-only session's contained commands may write, under PanCode's state root. */
export function readOnlyScratchDir(sessionId: string | undefined, stateDir: string = pancodeStatePath()): string {
	const id = sessionId !== undefined && /^[A-Za-z0-9._-]+$/u.test(sessionId) ? sessionId : PROCESS_SCRATCH_ID;
	return path.join(stateDir, "scratch", "read-only", id);
}

/**
 * Names a session-less read-only scratch directory for this process alone: a
 * pid repeats across hosts and pid namespaces that share a state dir, and
 * after a process dies, so the random part keeps any other process's
 * directory out of reach of this one's exit cleanup.
 */
const PROCESS_SCRATCH_ID = `pid-${process.pid}-${randomBytes(8).toString("hex")}`;

/** Whether this process's exit already removes its own read-only scratch directory. */
let ownReadOnlyScratchClaimed = false;

/**
 * A document reader's or session-less read-only run's scratch directory
 * belongs to this process alone ({@link PROCESS_SCRATCH_ID}), so its exit
 * removes it with whatever its commands wrote, best effort and never on
 * SIGKILL. A session's own directory is not removed here: the session, not
 * the process, owns it.
 */
function claimOwnReadOnlyScratch(dirs: ReadonlyArray<string>): void {
	const own = readOnlyScratchDir(undefined);
	if (ownReadOnlyScratchClaimed || !dirs.includes(own)) return;
	ownReadOnlyScratchClaimed = true;
	process.once("exit", () => {
		try {
			rmSync(own, { recursive: true, force: true });
		} catch {
			// An exit hook must not throw; a directory that cannot be removed stays.
		}
	});
}

/**
 * Pure: the read-only sandbox. The whole filesystem is read-only except the
 * session's scratch directory; the workspace, its git dirs, the scratch
 * roots, the package caches, the host /tmp and PanCode's other directories
 * included. Secret files in the workspace and scratch roots stay masked.
 */
export function readOnlyMainSandboxPolicy(roots: {
	workspace: string;
	scratchRoots: ReadonlyArray<string>;
	scratchDir: string;
	env?: SandboxEnvPolicy;
	unixSockets?: UnixSocketMode;
	homeReads?: HomeReadList;
}): MainSandboxPolicy {
	return {
		writableRoots: [roots.scratchDir],
		readOnlyPaths: [],
		absentGitHooks: [],
		absentGitFiles: [],
		pancodeDirs: [],
		network: true,
		secretRoots: { workspace: roots.workspace, scratchRoots: roots.scratchRoots },
		env: roots.env ?? DEFAULT_SANDBOX_ENV_POLICY,
		unixSockets: roots.unixSockets ?? "block",
		...(roots.homeReads !== undefined ? { homeReads: roots.homeReads } : {}),
		readOnly: true,
	};
}

/** Where an opt-in integration's process runs, or why it may not start. */
export type OptInLaunch = { label: HostLaunchLabel; confined: boolean } | { refused: string };

/**
 * Where a main-session integration's process runs (P8, D11). One that
 * `safety.confine` names runs in the main-session sandbox, and on a host with
 * no backend it does not start rather than run bare; any other runs on the
 * host, as before, and says so.
 */
export function optInLaunch(
	launcher: SandboxLauncher,
	integration: ConfineEntry,
	confine: ReadonlyArray<string>,
): OptInLaunch {
	if (workerSandboxConfigured()) {
		return {
			label: workerSandboxApplies()
				? sandboxedLabel(launcher, "worker-policy", integration)
				: uncontainedLabel(launcher, "unconfined-opt-in", integration),
			confined: false,
		};
	}
	if (!confines(confine, integration)) return { label: notConfinedLabel(launcher, integration), confined: false };
	const availability = sandboxAvailability();
	if (!availability.available) {
		return {
			refused: `${integration} is in safety.confine and this host has no sandbox backend (${availability.reason ?? "none found"}); remove it from safety.confine to run it unconfined`,
		};
	}
	return { label: sandboxedLabel(launcher, "confine-opt-in", integration), confined: true };
}

/**
 * How a document reader (the sqlite reader, poppler) runs (P8). A worker's
 * runs under the worker's sandbox. In the main session it runs under the
 * read-only sandbox, network off, reading with `dir` as its tree, wherever
 * bubblewrap can isolate it: a reader writes nothing, so nothing breaks.
 * Elsewhere it runs on the host, as before, labelled so.
 */
export function documentReaderLaunch(
	launcher: "sqlite" | "pdf",
	dir: string,
	mode: SandboxMode,
	scratchDir: string = readOnlyScratchDir(undefined),
): { shellSandbox?: MainSandboxPolicy; label: HostLaunchLabel } {
	if (workerSandboxConfigured()) {
		return workerSandboxApplies()
			? { label: sandboxedLabel(launcher, "worker-policy") }
			: { label: uncontainedLabel(launcher, "unconfined-opt-in") };
	}
	if (mode === "off") return { label: uncontainedLabel(launcher, "sandbox-off") };
	const availability = sandboxAvailability();
	if (documentReaderSandboxProblem(availability) !== null) return { label: uncontainedLabel(launcher, "no-backend") };
	return {
		shellSandbox: {
			...readOnlyMainSandboxPolicy({ workspace: dir, scratchRoots: [], scratchDir }),
			network: false,
		},
		label: sandboxedLabel(launcher, "confined-by-default"),
	};
}

/** The read-only reader sandbox needs bubblewrap that can isolate the network; else why not, or null. */
export function documentReaderSandboxProblem(availability: SandboxAvailability = sandboxAvailability()): string | null {
	if (!availability.available) return availability.reason ?? "no sandbox backend";
	if (availability.backend !== "bwrap")
		return `the read-only sandbox needs bubblewrap, and this host has ${availability.backend}`;
	return sandboxNetworkIsolation(availability);
}

function mainSandboxTmpBind(policy: MainSandboxPolicy, env: NodeJS.ProcessEnv = process.env): string | undefined {
	if (policy.readOnly === true) return undefined;
	if (policy.ownScratch !== undefined) return policy.ownScratch;
	const raw = env.TMPDIR?.trim();
	if (!raw || !path.isAbsolute(raw)) return undefined;
	const physical = physicalSandboxPath(raw);
	if (physical === (canonicalizePath("/tmp") ?? "/tmp")) return undefined;
	if (lstatSync(physical, { throwIfNoEntry: false })?.isDirectory() !== true) return undefined;
	if (!policy.writableRoots.some((root) => physicalSandboxPath(root) === physical)) return undefined;
	return physical;
}

/**
 * Pure: the backend-neutral spec for one script command. Credentials and
 * runtime sockets are masked with the worker sandbox's own list, and the
 * agent socket variable goes with them.
 */
export function mainSandboxInvocationSpec(
	policy: MainSandboxPolicy,
	command: SandboxCommand,
	cwd: string,
	maskedPaths: ReadonlyArray<SandboxMaskedPath>,
	npmUserConfig?: string,
	env: NodeJS.ProcessEnv = process.env,
	tmpBind?: string,
	corepackHome?: string,
): SandboxInvocationSpec {
	return {
		command,
		cwd,
		writableRoots: policy.writableRoots,
		readOnlyPaths: policy.readOnlyPaths,
		network: policy.network,
		maskedPaths,
		unsetEnv: SANDBOX_UNSET_ENV,
		...(policy.readOnly === true
			? {
					privateTmp: true,
					readableRoots: [policy.secretRoots.workspace],
					setEnv: {
						TMPDIR: "/tmp",
						TMP: "/tmp",
						TEMP: "/tmp",
						XDG_CACHE_HOME: "/tmp/cache",
						COREPACK_HOME: corepackHome ?? "/tmp/cache/node/corepack",
						UV_CACHE_DIR: "/tmp/uv-cache",
						PIP_CACHE_DIR: "/tmp/pip-cache",
						npm_config_cache: "/tmp/npm-cache",
						BUN_INSTALL_CACHE_DIR: "/tmp/bun-cache",
					},
				}
			: {
					privateTmp: false,
					...(tmpBind !== undefined ? { tmpBind } : {}),
					...(lateWritablePaths(policy).length > 0 ? { gitWritablePaths: lateWritablePaths(policy) } : {}),
					...(policy.sandboxCache !== undefined
						? {
								setEnv: {
									...mainSandboxCacheEnv(policy.sandboxCache, npmUserConfig, env, policy, corepackHome),
									...(policy.ownScratch !== undefined
										? {
												XDG_CACHE_HOME: path.join(policy.ownScratch, "cache"),
												GOCACHE: path.join(policy.sandboxCache, "go-build"),
											}
										: {}),
								},
							}
						: {}),
				}),
	};
}

type MainSandboxSpawnPlan = (
	| {
			kind: "sandboxed";
			file: string;
			args: string[];
			afterExit: () => void;
			env: SandboxEnvPolicy;
			/** Proxied: spawn with `egressStdio` and serve the launch with `bridgeEgress`. */
			egress?: EgressBridgePlan;
	  }
	| { kind: "refused"; message: string }
) & {
	/** What the launch record says about this launch, refused or run. */
	launch: SandboxPlanFacts;
};

/** The main session's contained-shell settings, as the tool registry reads them for each contained call. */
export function mainShellSandboxSettings(
	settings: () => Parameters<typeof mainSandboxEnvPolicy>[0] & {
		safety: {
			sandbox: SandboxMode;
			sandboxUnixSockets: UnixSocketMode;
			egress: EgressSettings;
			homeReads: HomeReadsSettings;
		};
	},
) {
	return {
		sandboxState: (): { mode: SandboxMode; backend: SandboxBackend | null } => ({
			mode: settings().safety.sandbox,
			backend: sandboxAvailability().backend,
		}),
		sandboxEnv: (): SandboxEnvPolicy => mainSandboxEnvPolicy(settings()),
		sandboxUnixSockets: (): UnixSocketMode => settings().safety.sandboxUnixSockets,
		sandboxEgress: (): EgressSettings => settings().safety.egress,
		sandboxHomeReads: (): HomeReadList | undefined => homeReadList(settings().safety.homeReads, "main"),
	};
}

/**
 * How one contained launch reaches the network (#32). A proxied policy needs
 * a caller that serves the bridge: a caller that cannot gets no network, and
 * nothing here turns proxied into open on any backend.
 */
function mainLaunchEgress(
	policy: Pick<MainSandboxPolicy, "network" | "egress">,
	bridge: boolean,
): "off" | "proxied" | "open" {
	if (!policy.network) return "off";
	if (policy.egress === undefined) return "open";
	return bridge ? "proxied" : "off";
}

/**
 * How one contained command spawns. Admission let it run without an ask
 * because a backend was there, so a backend that is gone at spawn time
 * refuses the command instead of running it bare.
 *
 * Under bubblewrap an absent hooks directory gets an empty tmpfs, so a hook
 * written there vanishes with the sandbox. An absent config or commondir file
 * cannot be covered the same way: the mount point would leave an empty file,
 * and git refuses an empty commondir. `afterExit` removes one the script
 * created; the caller runs it once the sandbox has exited, which ends every
 * process in its PID namespace. The caller spawns the sandbox with the
 * environment scrubbed by `env`. An absent PanCode root is created first so its
 * read-only bind holds; one that cannot be created refuses the command.
 */
export function planMainSandboxSpawn(
	policy: MainSandboxPolicy,
	command: SandboxCommand,
	cwd: string,
	availability: SandboxAvailability = sandboxAvailability(),
	options: {
		/** The caller spawns asynchronously and serves a returned `egress` plan; without it proxied runs with no network. */
		bridge?: boolean;
	} = {},
): MainSandboxSpawnPlan {
	const launch: SandboxPlanFacts = {
		caller: policy.readOnly === true ? "main-read-only" : "main",
		confinement: "sandboxed",
		why: "main-policy",
		backend: availability.available ? availability.backend : null,
		network: mainLaunchEgress(policy, options.bridge === true),
	};
	return { ...planMainSandboxLaunch(policy, command, cwd, availability, options), launch };
}

type MainSandboxLaunch = MainSandboxSpawnPlan extends infer Plan
	? Plan extends MainSandboxSpawnPlan
		? Omit<Plan, "launch">
		: never
	: never;

interface MainSandboxMaskBundle {
	aliased: ReadonlyArray<SandboxMaskedPath>;
	socketFields: ReturnType<typeof sandboxLaunchFilters>["fields"];
	corepackHome: string | undefined;
	npmUserConfig: string | undefined;
	homeReads: HomeReadPlan | undefined;
	startup: StartupPathProtection;
	homeCacheMask: SandboxMaskedPath | null;
}

interface DirSignatureWatch {
	path: string;
	stamp: string;
	names: string | null;
}

interface CachedMainSandboxMasks {
	at: number;
	bundle: MainSandboxMaskBundle;
	watchedStats: ReadonlyArray<WatchedStat>;
	watchedDirs: ReadonlyArray<DirSignatureWatch>;
	tempRootStats: ReadonlyArray<WatchedStat>;
	dynamicMasksKey: string;
}

const MAIN_SANDBOX_MASK_CACHE_TTL_MS = 10_000;
const MAX_MAIN_SANDBOX_MASK_CACHE_ENTRIES = 16;
const mainSandboxMaskCache = new Map<string, CachedMainSandboxMasks>();

function topLevelDirNames(dir: string): string | null {
	try {
		return readdirSync(dir).sort().join("\0");
	} catch {
		return null;
	}
}

function dirSignaturesHold(watched: ReadonlyArray<DirSignatureWatch>): boolean {
	for (const entry of watched) {
		const currentStamp = lstatStamp(entry.path);
		if (currentStamp === entry.stamp) continue;
		const currentNames = topLevelDirNames(entry.path);
		if (currentNames === null || currentNames !== entry.names) return false;
		// Startup mount-point churn changes only the directory mtime while leaving names identical.
		entry.stamp = currentStamp;
	}
	return true;
}

function mainSandboxDynamicTempMasks(
	policy: MainSandboxPolicy,
	backend: SandboxBackend,
	tmpBind: string | undefined,
	tempRoots: ReadonlyArray<string>,
	revealed: ReadonlySet<string>,
): SandboxMaskedPath[] {
	const tempEntries = new Map<string, ReadonlyArray<Dirent> | null>();
	return [
		...mainSandboxAgentMasks(process.env, tmpBind ?? "/tmp", tempEntries),
		...mainSandboxKerberosMasks(process.env, tempRoots, process.getuid?.(), tempEntries),
		...(backend === "bwrap" ? mainSandboxModuleCacheMasks(tempRoots, policy.writableRoots) : []),
	].filter((mask) => !(mask.kind === "file" && revealed.has(mask.path)));
}

function mainSandboxMaskCacheKey(
	policy: MainSandboxPolicy,
	physicalPolicy: MainSandboxPolicy,
	availability: SandboxAvailability,
	cwd: string,
	egress: "off" | "proxied" | "open",
	tmpBind: string | undefined,
): string {
	return JSON.stringify([
		availability.backend,
		availability.executable ?? "",
		availability.degraded ?? "",
		policy.readOnly === true,
		policy.unixSockets,
		policy.env.maskSettings === true,
		[...(policy.env.revealFiles ?? [])].sort(),
		policy.privateHomeCache === true,
		policy.secretRoots.workspace,
		policy.secretRoots.sourceCheckout ?? "",
		policy.secretRoots.scratchRoots,
		physicalPolicy.writableRoots,
		physicalPolicy.readOnlyPaths,
		physicalPolicy.sandboxCache ?? "",
		physicalPolicy.lateWritableRoots ?? [],
		physicalPolicy.extraReadableRoots ?? [],
		policy.absentGitHooks,
		tmpBind ?? "",
		physicalSandboxPath(cwd),
		egress,
		policy.homeReads ?? null,
		workspaceSecretScanGeneration(),
		homedir(),
		process.env.SSH_AUTH_SOCK ?? "",
		process.env.KRB5CCNAME ?? "",
		process.env.PANCODE_CONFIG_DIR ?? "",
		process.env.PANCODE_STATE_DIR ?? "",
		process.env.PANCODE_DATA_DIR ?? "",
		process.env.PANCODE_CACHE_DIR ?? "",
		process.env.PANCODE_HOME ?? "",
		process.env.XDG_CONFIG_HOME ?? "",
		process.env.XDG_DATA_HOME ?? "",
		process.env.XDG_STATE_HOME ?? "",
		process.env.XDG_CACHE_HOME ?? "",
		process.env.TMPDIR ?? "",
		process.env.COPILOT_HOME ?? "",
		process.env.CLAUDE_CONFIG_DIR ?? "",
		process.env.CODEX_HOME ?? "",
		process.env.AWS_SHARED_CREDENTIALS_FILE ?? "",
		process.env.AWS_CONFIG_FILE ?? "",
		process.env.GOOGLE_APPLICATION_CREDENTIALS ?? "",
		process.env.NPM_CONFIG_USERCONFIG ?? "",
		process.env.COREPACK_HOME ?? "",
	]);
}

function resolveMainSandboxMaskBundle(
	policy: MainSandboxPolicy,
	physicalPolicy: MainSandboxPolicy,
	availability: SandboxAvailability & { backend: SandboxBackend },
	cwd: string,
	egress: "off" | "proxied" | "open",
	tmpBind: string | undefined,
): MainSandboxMaskBundle | { refused: string } {
	const revealed = revealedFiles(policy.env.revealFiles);
	// A goal thread's folders ride the scratch roots to be writable, but they are the operator's projects, not temp
	// trees: no host tool keeps a code cache there, and a cache mask would leave its mount point in the project.
	const threadRoots = new Set(currentThreadLayer()?.roots ?? []);
	const tempRoots = ["/tmp", "/var/tmp", tmpdir(), ...policy.secretRoots.scratchRoots]
		.filter((root) => !threadRoots.has(root))
		.filter((root) => tmpBind === undefined || physicalSandboxPath(root) !== "/tmp");
	const cacheKey = `${mainSandboxMaskCacheKey(policy, physicalPolicy, availability, cwd, egress, tmpBind)}${JSON.stringify([...threadRoots])}`;
	const now = performance.now();
	const cached = mainSandboxMaskCache.get(cacheKey);
	let dynamicMasks: SandboxMaskedPath[] | undefined;
	if (
		cached !== undefined &&
		now - cached.at < MAIN_SANDBOX_MASK_CACHE_TTL_MS &&
		watchedStatsHold(cached.watchedStats) &&
		dirSignaturesHold(cached.watchedDirs)
	) {
		if (watchedStatsHold(cached.tempRootStats)) return cached.bundle;
		// Temp root mtime changed (often unrelated /tmp churn): re-scan only temp roots and reuse heavy masks if unchanged.
		dynamicMasks = mainSandboxDynamicTempMasks(policy, availability.backend, tmpBind, tempRoots, revealed);
		if (JSON.stringify(dynamicMasks) === cached.dynamicMasksKey) {
			cached.tempRootStats = [...new Set(tempRoots)].map((entry) => ({ path: entry, stamp: lstatStamp(entry) }));
			return cached.bundle;
		}
	}

	const hookMasks: SandboxMaskedPath[] = policy.absentGitHooks
		.filter((hooks) => !pathExists(hooks))
		.map((hooks) => ({ path: hooks, kind: "directory", createIfAbsent: true }));
	const configMask =
		availability.backend === "bwrap"
			? pancodeConfigDirMask(
					[
						policy.secretRoots.workspace,
						...policy.secretRoots.scratchRoots,
						...policy.writableRoots,
						...lateWritablePaths(policy),
					],
					{ revealSettings: policy.env.maskSettings !== true },
				)
			: null;
	dynamicMasks ??= mainSandboxDynamicTempMasks(policy, availability.backend, tmpBind, tempRoots, revealed);
	const baseMasks = [
		...workerSandboxMasks(),
		...dynamicMasks,
		...hookMasks,
		...(configMask === null && policy.env.maskSettings === true ? settingsFileMasks() : []),
	].filter((mask) => !(mask.kind === "file" && revealed.has(mask.path)));
	// The config mask goes after the scan, which drops a find inside a masked directory, even a revealed one.
	const secretMasks = [
		...(configMask !== null ? [configMask] : []),
		...discoverSecretMasks(
			{
				workspaceRoots: [
					policy.secretRoots.workspace,
					...(policy.secretRoots.sourceCheckout !== undefined ? [policy.secretRoots.sourceCheckout] : []),
				],
				scratchRoots: policy.secretRoots.scratchRoots,
			},
			baseMasks,
		).masks,
	];
	// The command sees the host's network namespace, and outside a read-only
	// run (or a TMPDIR bind onto /tmp) its /tmp, where a multiplexer, display
	// or daemon socket runs code outside the sandbox.
	const sockets = sandboxLaunchFilters(
		policy.unixSockets,
		availability,
		{
			workspaceRoots: [policy.secretRoots.workspace],
			scratchRoots: policy.secretRoots.scratchRoots,
			privateTmp: policy.readOnly === true || tmpBind !== undefined,
		},
		[...baseMasks, ...secretMasks],
	);
	const masks = [...baseMasks, ...secretMasks, ...sockets.masks];
	const aliased =
		availability.backend === "bwrap"
			? withMountAliases(masks, undefined, [
					physicalSandboxPath(cwd),
					physicalSandboxPath(policy.secretRoots.workspace),
					...policy.secretRoots.scratchRoots.map(physicalSandboxPath),
					...(policy.secretRoots.sourceCheckout !== undefined
						? [physicalSandboxPath(policy.secretRoots.sourceCheckout)]
						: []),
					...physicalPolicy.writableRoots,
					...(physicalPolicy.lateWritableRoots ?? []),
					...(physicalPolicy.extraReadableRoots ?? []),
				])
			: masks;
	if (aliased instanceof Error) {
		return {
			refused: `sandbox: the main-session sandbox is unavailable (${aliased.message}); the command was not run`,
		};
	}
	const corepackHome =
		egress === "off"
			? hostCorepackHome([...physicalPolicy.writableRoots, ...lateWritablePaths(physicalPolicy)], cwd)
			: undefined;
	const npmUserConfig =
		policy.readOnly !== true && physicalPolicy.sandboxCache !== undefined
			? mainSandboxNpmUserConfig(physicalPolicy.sandboxCache, aliased, homedir(), physicalPolicy)
			: undefined;
	const ownReadOnly = [npmUserConfig, corepackHome].filter((entry): entry is string => entry !== undefined);
	const homeReads = mainHomeReadPlan(policy, physicalPolicy, cwd, availability.backend, ownReadOnly);
	if (homeReads instanceof Error) return { refused: `sandbox: ${homeReads.message}` };
	// Editor and agent startup files in the workspace and scratch roots never change on the host, present or not. A
	// read-only run writes only its own fresh scratch directory, which no editor opens. A write to an absent one in a
	// temp root is discarded instead of refused, unless that root shares a tree with a project or is the home directory.
	const projects = [
		policy.secretRoots.workspace,
		...(policy.secretRoots.sourceCheckout !== undefined ? [policy.secretRoots.sourceCheckout] : []),
		...threadRoots,
	].map(physicalSandboxPath);
	const physicalHome = physicalSandboxPath(homedir());
	const discardRoots = new Set(
		["/tmp", "/var/tmp", tmpdir()]
			.map(physicalSandboxPath)
			.filter(
				(root) =>
					!isSameOrDescendant(physicalHome, root) &&
					!projects.some((project) => isSameOrDescendant(project, root) || isSameOrDescendant(root, project)),
			),
	);
	const startup =
		policy.readOnly === true
			? { readOnlyPaths: [], masks: [], mountPoints: [] }
			: startupPathProtection(
					[
						policy.secretRoots.workspace,
						...policy.secretRoots.scratchRoots.filter(
							(root) => tmpBind === undefined || physicalSandboxPath(root) !== "/tmp",
						),
					].map(physicalSandboxPath),
					availability.backend,
					discardRoots,
				);
	const homeCacheMask =
		policy.privateHomeCache === true && availability.backend === "bwrap"
			? privateHomeCacheMask([policy.secretRoots.workspace, ...policy.secretRoots.scratchRoots], cwd, {
					homeHidden: homeReads !== undefined,
					revealWritable: physicalPolicy.sandboxCache !== undefined ? [physicalPolicy.sandboxCache] : [],
					revealReadOnly: ownReadOnly,
				})
			: null;
	const bundle: MainSandboxMaskBundle = {
		aliased,
		socketFields: sockets.fields,
		corepackHome,
		npmUserConfig,
		homeReads,
		startup,
		homeCacheMask,
	};
	const home = homedir();
	const configDir = pancodeConfigPath();
	const watchedStatPaths = new Set<string>([
		home,
		path.join(home, ".config"),
		configDir,
		path.join(configDir, "settings.yaml"),
		path.join(configDir, "mcp.yaml"),
		path.join(configDir, "credentials.yaml"),
		pancodeStatePath(),
		pancodeCachePath(),
		...policy.absentGitHooks,
		...startup.readOnlyPaths,
		...startup.mountPoints,
		...aliased.map((mask) => mask.path),
		...(npmUserConfig !== undefined ? [npmUserConfig] : []),
		...(sockets.fields.seccompFilter !== undefined ? [sockets.fields.seccompFilter] : []),
		...(process.env.SSH_AUTH_SOCK ? [process.env.SSH_AUTH_SOCK.trim()] : []),
	]);
	const krb5Target = kerberosNamedTarget(process.env);
	if (krb5Target !== undefined) {
		watchedStatPaths.add(krb5Target);
		watchedStatPaths.add(path.dirname(krb5Target));
	}
	for (const secretPath of workerSecretPaths()) watchedStatPaths.add(path.dirname(secretPath));
	const scanRoots = [
		policy.secretRoots.workspace,
		...(policy.secretRoots.sourceCheckout !== undefined ? [policy.secretRoots.sourceCheckout] : []),
		...policy.secretRoots.scratchRoots,
	].map(physicalSandboxPath);
	for (const mask of secretMasks) {
		let cur = path.dirname(mask.path);
		for (let depth = 0; depth < 32; depth += 1) {
			if (!scanRoots.some((root) => isStrictDescendant(cur, root))) break;
			if (watchedStatPaths.has(cur)) break;
			watchedStatPaths.add(cur);
			cur = path.dirname(cur);
		}
	}
	const watchedDirPaths = new Set<string>([
		policy.secretRoots.workspace,
		...(policy.secretRoots.sourceCheckout !== undefined ? [policy.secretRoots.sourceCheckout] : []),
	]);
	if (mainSandboxMaskCache.has(cacheKey)) mainSandboxMaskCache.delete(cacheKey);
	else if (mainSandboxMaskCache.size >= MAX_MAIN_SANDBOX_MASK_CACHE_ENTRIES) {
		const oldest = mainSandboxMaskCache.keys().next().value;
		if (oldest !== undefined) mainSandboxMaskCache.delete(oldest);
	}
	mainSandboxMaskCache.set(cacheKey, {
		at: now,
		bundle,
		watchedStats: [...watchedStatPaths].map((entry) => ({ path: entry, stamp: lstatStamp(entry) })),
		watchedDirs: [...watchedDirPaths].map((entry) => ({
			path: entry,
			stamp: lstatStamp(entry),
			names: topLevelDirNames(entry),
		})),
		tempRootStats: [...new Set(tempRoots)].map((entry) => ({ path: entry, stamp: lstatStamp(entry) })),
		dynamicMasksKey: JSON.stringify(dynamicMasks),
	});
	return bundle;
}

function planMainSandboxLaunch(
	policy: MainSandboxPolicy,
	command: SandboxCommand,
	cwd: string,
	availability: SandboxAvailability,
	options: { bridge?: boolean },
): MainSandboxLaunch {
	if (!availability.available || availability.backend === null || availability.executable === null) {
		return {
			kind: "refused",
			message: `sandbox: the main-session sandbox is unavailable (${availability.reason ?? "no backend"}); the command was not run`,
		};
	}
	if (policy.readOnly === true && availability.backend !== "bwrap") {
		return {
			kind: "refused",
			message: `sandbox: a read-only run's commands need the bubblewrap sandbox, and this host has ${availability.backend}; the command was not run`,
		};
	}
	const egress = mainLaunchEgress(policy, options.bridge === true);
	const helper = egress === "proxied" && availability.backend === "bwrap" ? egressSetupHelper() : null;
	if (helper instanceof Error) {
		return {
			kind: "refused",
			message: `sandbox: your session's commands reach the network only through PanCode's egress proxy, and ${helper.message}; the command was not run`,
		};
	}
	const loopback = egress === "proxied" && availability.backend === "seatbelt" ? loopbackEgressSetup() : null;
	if (egress === "proxied" || egress === "off") {
		const failure = sandboxNetworkIsolation(availability);
		if (failure !== null) {
			return {
				kind: "refused",
				message:
					policy.egress !== undefined
						? `sandbox: your session's commands reach the network only through PanCode's egress proxy, which needs bubblewrap to isolate their network, and it cannot here (${failure}); the command was not run. To run commands with your network unmonitored, set safety.egress.main.mode: open`
						: `sandbox: this command must run with no network, and bubblewrap cannot isolate its network here (${failure}); the command was not run`,
			};
		}
	}
	// A read-only bind needs its path to exist, and naming the policy created none.
	// No existence shortcut: a recursive mkdir passes only a directory, so a
	// dangling link or a regular file in a root's place refuses the command.
	// A read-only run's scratch directory is created the same way; a process-owned one is removed at exit.
	if (policy.readOnly === true) claimOwnReadOnlyScratch(policy.writableRoots);
	// Late writable roots inside PanCode's own roots (such as the private tmux socket directory) are created
	// owner-only so subsequent ownership and mode checks accept them.
	const lateRoots = new Set(policy.lateWritableRoots ?? []);
	for (const dir of [
		...policy.pancodeDirs,
		...lateWritablePaths(policy),
		...(policy.readOnly === true ? policy.writableRoots : []),
	]) {
		try {
			makeDirectorySync(dir, lateRoots.has(dir) ? 0o700 : undefined);
		} catch (error) {
			return {
				kind: "refused",
				message: `sandbox: could not create PanCode's directory ${dir} to keep it read-only (${error instanceof Error ? error.message : String(error)}); the command was not run`,
			};
		}
	}
	// From here this process may run contained commands that use the cache, so its pruner leaves it alone.
	if (policy.sandboxCache !== undefined) holdSandboxCacheLease(policy.sandboxCache);
	const physicalPolicy: MainSandboxPolicy = {
		...policy,
		network: egress === "open",
		writableRoots: policy.writableRoots.map(physicalSandboxPath),
		readOnlyPaths: policy.readOnlyPaths.map(physicalSandboxPath),
		...(policy.sandboxCache !== undefined ? { sandboxCache: physicalSandboxPath(policy.sandboxCache) } : {}),
		...(policy.lateWritableRoots !== undefined
			? { lateWritableRoots: policy.lateWritableRoots.map(physicalSandboxPath) }
			: {}),
		...(policy.extraReadableRoots !== undefined
			? { extraReadableRoots: policy.extraReadableRoots.map(physicalSandboxPath) }
			: {}),
	};
	const tmpBind = availability.backend === "bwrap" ? mainSandboxTmpBind(physicalPolicy) : undefined;
	const resolvedMasks = resolveMainSandboxMaskBundle(
		policy,
		physicalPolicy,
		{ ...availability, backend: availability.backend },
		cwd,
		egress,
		tmpBind,
	);
	if ("refused" in resolvedMasks) return { kind: "refused", message: resolvedMasks.refused };
	const { aliased, socketFields, corepackHome, npmUserConfig, homeReads, startup, homeCacheMask } = resolvedMasks;
	const base: SandboxInvocationSpec = {
		...mainSandboxInvocationSpec(
			{ ...physicalPolicy, readOnlyPaths: [...physicalPolicy.readOnlyPaths, ...startup.readOnlyPaths] },
			command,
			physicalSandboxPath(cwd),
			[...aliased, ...startup.masks, ...(homeReads?.masks ?? []), ...(homeCacheMask !== null ? [homeCacheMask] : [])],
			npmUserConfig,
			process.env,
			tmpBind,
			corepackHome,
		),
		...socketFields,
		...(homeReads !== undefined ? { readRestriction: homeReads.restriction } : {}),
	};
	const spec: SandboxInvocationSpec =
		helper !== null
			? {
					...base,
					egressBridge: { kind: "namespace", helper, port: EGRESS_PROXY_PORT },
					setEnv: { ...base.setEnv, ...egressProxyEnv(EGRESS_PROXY_PORT) },
				}
			: loopback !== null
				? { ...base, egressBridge: loopback.setup }
				: base;
	const invocation = buildSandboxInvocation(spec, availability.backend, availability.executable);
	// Under bwrap, hold 0-byte 0444 placeholders for absent git config / config.worktree files once per process
	// (released at process exit; stale leftovers from a killed process are reaped/reclaimed on next start)
	// so their existing `--ro-bind-try` mounts take effect and prevent creation inside the sandbox.
	// `commondir` cannot be an empty file (git rejects empty commondir), so it stays swept on exit.
	if (availability.backend === "bwrap") {
		holdAbsentGitConfigFilesForProcess(policy.absentGitFiles.map(physicalSandboxPath));
	}
	// Snapshot remaining absent files after placeholder creation so held placeholders and concurrently
	// created operator config files are never swept on exit.
	const absentFiles = policy.absentGitFiles.filter((file) => !pathExists(file));
	const worktrees = snapshotRemovableWorktrees(policy.removableGitWorktrees ?? []);
	// Order: plan -> locked hold -> caller spawn -> afterExit release under the same lock.
	const releaseStartup = holdStartupMountPoints(startup.mountPoints);
	return {
		kind: "sandboxed",
		file: invocation.file,
		args: invocation.args,
		afterExit: () => {
			sweepMainSandboxGitFiles(absentFiles);
			repairRemovableWorktrees(worktrees);
			releaseStartup();
		},
		env: policy.env,
		...(egress === "proxied" && policy.egress !== undefined
			? {
					egress:
						loopback !== null
							? { ...policy.egress, loopback: { port: loopback.setup.port, token: loopback.token } }
							: policy.egress,
				}
			: {}),
	};
}

/**
 * The `listed` home-reads plan for one main-session command, or undefined
 * when the home is open. The session's own roots show: the workspace, the
 * writable roots (the scratch roots, the sandbox cache and the repository's
 * git dirs among them) and, in a read-only run, the git dirs it reads.
 */
function mainHomeReadPlan(
	policy: MainSandboxPolicy,
	physicalPolicy: MainSandboxPolicy,
	cwd: string,
	backend: SandboxBackend,
	ownReadOnly: ReadonlyArray<string>,
): HomeReadPlan | Error | undefined {
	if (policy.homeReads === undefined) return undefined;
	const workspace = policy.secretRoots.workspace;
	const readGitDirs = policy.readOnly === true ? (mainSandboxGitLayout(workspace)?.mountDirs ?? []) : [];
	return planHomeReads({
		list: policy.homeReads,
		backend,
		admitted: [
			...new Set(
				[workspace, ...readGitDirs, ...ownReadOnly]
					.map(physicalSandboxPath)
					.concat(
						physicalPolicy.writableRoots,
						physicalPolicy.lateWritableRoots ?? [],
						physicalPolicy.extraReadableRoots ?? [],
					),
			),
		],
		cwd: physicalSandboxPath(cwd),
	});
}

/**
 * Keeps worker parity for ssh-agent. A worker's private /tmp hides the
 * sockets OpenSSH's agent puts under `/tmp/ssh-*`; a contained command sees
 * the host's /tmp, so those directories are masked here, and so is the
 * session's own SSH_AUTH_SOCK wherever it lives (#419).
 */
/**
 * The physical paths of the live-check login files the operator declared, which the launch leaves unmasked. Only a
 * file mask on exactly that file is dropped: a mask on a directory holding it, or on a link to it, still stands.
 */
function revealedFiles(files: ReadonlyArray<string> | undefined): ReadonlySet<string> {
	const out = new Set<string>();
	for (const file of files ?? []) {
		try {
			out.add(realpathSync(file));
		} catch {
			// An absent login file has no mask to leave off.
		}
	}
	return out;
}

function readTempDirEntries(
	dir: string,
	cache?: Map<string, ReadonlyArray<Dirent> | null>,
): ReadonlyArray<Dirent> | null {
	let key = dir;
	if (cache !== undefined) {
		try {
			key = realpathSync(dir);
		} catch {
			// Fall back to the raw path if canonicalization fails.
		}
		const cached = cache.get(key);
		if (cached !== undefined) return cached;
	}
	let entries: ReadonlyArray<Dirent> | null;
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		// An unreadable temp directory has no entry this process could list.
		entries = null;
	}
	cache?.set(key, entries);
	return entries;
}

export function mainSandboxAgentMasks(
	env: NodeJS.ProcessEnv = process.env,
	tmp: string = "/tmp",
	tempEntries?: Map<string, ReadonlyArray<Dirent> | null>,
): SandboxMaskedPath[] {
	const masks: SandboxMaskedPath[] = [];
	const entries = readTempDirEntries(tmp, tempEntries);
	if (entries !== null) {
		for (const entry of entries) {
			if (entry.isDirectory() && entry.name.startsWith("ssh-")) {
				masks.push({ path: path.join(tmp, entry.name), kind: "directory" });
			}
		}
	}
	const socket = env.SSH_AUTH_SOCK?.trim();
	if (socket !== undefined && path.isAbsolute(socket) && pathExists(socket)) {
		if (!masks.some((mask) => isSameOrDescendant(socket, mask.path))) masks.push({ path: socket, kind: "file" });
	}
	return masks;
}

/**
 * The operator's Kerberos ticket caches. A worker's private /tmp hides them; a contained command sees the
 * host's temp roots, where MIT Kerberos keeps `krb5cc_<uid>` and sshd's GSSAPI logins add `krb5cc_<uid>_*`.
 * Each launch lists the temp roots' top level afresh, so a cache made since the last secret scan is still
 * hidden, as is a `DIR:` collection named that way, and the cache `KRB5CCNAME` names wherever it lives.
 * A file mask covers the cache present at launch: a `kinit` during a running command renames a new cache
 * over the masked path, which drops the mask, and the command can read the new ticket. A `DIR:` collection
 * is masked as a directory, which holds for every ticket written into it later. `KEYRING:`, `KCM:` and
 * `MEMORY:` caches are not files and are not covered here.
 */
function kerberosNamedTarget(env: NodeJS.ProcessEnv): string | undefined {
	const named = env.KRB5CCNAME?.trim();
	if (named === undefined || named === "") return undefined;
	const typed = /^([A-Za-z]+):(.*)$/su.exec(named);
	const type = typed?.[1]?.toUpperCase();
	const rest = typed?.[2] ?? named;
	// `DIR::<file>` names one cache of a collection; the collection is its directory.
	const target =
		type === undefined || type === "FILE"
			? rest
			: type === "DIR"
				? rest.startsWith(":")
					? path.dirname(rest.slice(1))
					: rest
				: undefined;
	return target !== undefined && path.isAbsolute(target) ? target : undefined;
}

function mainSandboxKerberosMasks(
	env: NodeJS.ProcessEnv,
	tempRoots: ReadonlyArray<string>,
	uid: number | undefined = process.getuid?.(),
	tempEntries?: Map<string, ReadonlyArray<Dirent> | null>,
): SandboxMaskedPath[] {
	const masks: SandboxMaskedPath[] = [];
	const add = (entry: string) => {
		let stat: ReturnType<typeof lstatSync> | undefined;
		try {
			stat = lstatSync(entry, { throwIfNoEntry: false });
		} catch {
			return;
		}
		if (stat === undefined) return;
		if (uid !== undefined && stat.uid !== uid) return;
		if (!stat.isFile() && !stat.isDirectory()) return;
		if (masks.some((mask) => mask.path === entry || isSameOrDescendant(entry, mask.path))) return;
		masks.push({ path: entry, kind: stat.isDirectory() ? "directory" : "file" });
	};
	const roots = new Set<string>();
	for (const root of tempRoots) {
		try {
			roots.add(realpathSync(root));
		} catch {
			// A temp root that does not exist holds no cache.
		}
	}
	for (const root of roots) {
		const entries = readTempDirEntries(root, tempEntries);
		if (entries === null) continue;
		for (const entry of entries) if (entry.name.startsWith("krb5cc")) add(path.join(root, entry.name));
	}
	const target = kerberosNamedTarget(env);
	if (target !== undefined) {
		let real = target;
		try {
			real = realpathSync(target);
		} catch {
			// Gone: nothing to mask.
		}
		add(real);
	}
	return masks;
}

/**
 * Code caches host tools keep in a temp root and run later: tsx's `tsx-<euid>`, jiti's `jiti` and Node's default
 * `node-compile-cache`. A contained command shares the host's temp roots, so an entry it rewrote would run outside
 * the sandbox the next time the operator used that tool. Under bubblewrap each one in a temp root the command can
 * write is an empty tmpfs, present or not: the command gets a private cache and the host's stays as it was. An
 * absent one leaves an empty directory behind as the mount point, which is never swept, since removing it from the
 * host would detach the mount in a command still running.
 */
export function mainSandboxModuleCacheMasks(
	tempRoots: ReadonlyArray<string>,
	writableRoots: ReadonlyArray<string>,
	euid: number | undefined = process.geteuid?.(),
): SandboxMaskedPath[] {
	const real = (entry: string): string | null => {
		try {
			return realpathSync(entry);
		} catch {
			return null;
		}
	};
	const writable = writableRoots.map(real).filter((root): root is string => root !== null);
	const roots = new Set<string>();
	for (const root of tempRoots) {
		const resolved = real(root);
		if (resolved !== null && writable.some((parent) => isSameOrDescendant(resolved, parent))) roots.add(resolved);
	}
	const names = [`tsx-${euid ?? ""}`, "jiti", "node-compile-cache"].filter((name) => name !== "tsx-");
	const masks: SandboxMaskedPath[] = [];
	for (const root of roots) {
		for (const name of names) {
			const entry = path.join(root, name);
			let stat: ReturnType<typeof lstatSync> | undefined;
			try {
				stat = lstatSync(entry);
			} catch {
				stat = undefined;
			}
			// A link leads the host tool to its target, so that is the directory to cover.
			const target = stat?.isSymbolicLink() === true ? real(entry) : entry;
			if (target === null || (stat !== undefined && !isDirectory(target))) continue;
			if (!masks.some((mask) => mask.path === target))
				masks.push({ path: target, kind: "directory", createIfAbsent: true });
		}
	}
	return masks;
}

function gitConfigPlaceholdersRecordPath(): string {
	return path.join(pancodeStatePath(), "sandbox", "git-config-placeholders.json");
}

function isGitConfigPlaceholder(file: string): boolean {
	try {
		const stat = lstatSync(file, { throwIfNoEntry: false });
		return stat?.isFile() === true && stat.size === 0 && (stat.mode & 0o777) === 0o444;
	} catch {
		return false;
	}
}

function removeGitConfigPlaceholder(file: string): void {
	try {
		if (isGitConfigPlaceholder(file)) unlinkSync(file);
	} catch {
		// Best-effort cleanup; never delete non-empty or non-0444 files and never throw during launch/exit.
	}
}

function createGitConfigPlaceholder(file: string): boolean {
	try {
		writeFileSync(file, "", { flag: "wx", mode: 0o444 });
	} catch {
		// Already exists or parent unwritable; never overwrite an existing file.
		return false;
	}
	try {
		chmodSync(file, 0o444);
		return true;
	} catch {
		// Roll back a newly created file we could not mark 0444 so an untracked placeholder is never left behind.
		try {
			unlinkSync(file);
		} catch {
			// Best-effort rollback.
		}
		return false;
	}
}

interface ProcessGitConfigHoldBucket {
	paths: Set<string>;
	releases: Array<() => void>;
}

const processGitConfigHolds = new Map<string, ProcessGitConfigHoldBucket>();
let processGitConfigExitHookInstalled = false;

function releaseProcessGitConfigHolds(): void {
	for (const bucket of processGitConfigHolds.values()) {
		for (const release of bucket.releases) release();
	}
	processGitConfigHolds.clear();
}

function installProcessGitConfigExitHook(): void {
	if (processGitConfigExitHookInstalled) return;
	processGitConfigExitHookInstalled = true;
	process.once("exit", releaseProcessGitConfigHolds);
}

/**
 * Hold 0-byte read-only (0444) placeholders for absent git config files (`config`, `config.worktree`)
 * once per process, releasing them on process exit. Stale placeholders left by a killed process are
 * reaped or reclaimed under `<state>/sandbox/git-config-placeholders.json`'s state file lock on the
 * next launch (`reapStaleOnAcquire: true`).
 */
function holdAbsentGitConfigFilesForProcess(candidates: ReadonlyArray<string>): void {
	const configCandidates = [
		...new Set(
			candidates.filter((file) => {
				const name = path.basename(file);
				return name === "config" || name === "config.worktree";
			}),
		),
	];
	const recordPath = gitConfigPlaceholdersRecordPath();
	let bucket = processGitConfigHolds.get(recordPath);
	const needed: string[] = [];
	for (const file of configCandidates) {
		if (bucket?.paths.has(file) === true) {
			if (isGitConfigPlaceholder(file)) continue;
			bucket.paths.delete(file);
		}
		needed.push(file);
	}
	// First launch for this state dir runs even with no candidates so stale dead-owner placeholders are reaped.
	if (bucket !== undefined && needed.length === 0) return;
	const release = acquireOwnerHolds({
		recordPath,
		candidates: needed,
		exists: pathExists,
		isManaged: isGitConfigPlaceholder,
		create: createGitConfigPlaceholder,
		remove: removeGitConfigPlaceholder,
		reapStaleOnAcquire: true,
	});
	if (bucket === undefined) {
		bucket = { paths: new Set(), releases: [] };
		processGitConfigHolds.set(recordPath, bucket);
	}
	for (const file of needed) {
		if (isGitConfigPlaceholder(file)) bucket.paths.add(file);
	}
	if (needed.length > 0) {
		bucket.releases.push(release);
		installProcessGitConfigExitHook();
	}
}

/** Removes the git files in `absent` that exist now, and returns them. */
function sweepMainSandboxGitFiles(absent: ReadonlyArray<string>): string[] {
	const planted = absent.filter(pathExists);
	for (const file of planted) {
		try {
			rmSync(file, { recursive: true, force: true });
		} catch {
			// Runs from a child's exit listener, where a throw would take the session down; a file left behind is bound read-only from the next run on.
		}
	}
	return planted;
}

/** The git control files of a linked worktree admin dir that decide which config and hooks git reads there. */
const WORKTREE_CONTROL_FILES = ["commondir", "config", "config.worktree"] as const;

/** A control file's bytes and permission bits at launch, or null when it was absent. */
type ControlFileState = { bytes: Buffer; mode: number } | null;

/** A writable linked worktree admin dir and what its control files held at launch. */
interface RemovableWorktreeSnapshot {
	dir: string;
	files: ReadonlyArray<{ file: string; held: ControlFileState }>;
}

function readRegularFile(file: string): string | null {
	try {
		return lstatSync(file, { throwIfNoEntry: false })?.isFile() === true ? readFileSync(file, "utf8") : null;
	} catch {
		return null;
	}
}

/** A control file's state, undefined when it is something other than a regular file or cannot be read. */
function controlFileState(file: string): ControlFileState | undefined {
	try {
		const stat = lstatSync(file, { throwIfNoEntry: false });
		if (stat === undefined) return null;
		return stat.isFile() ? { bytes: readFileSync(file), mode: stat.mode & 0o7777 } : undefined;
	} catch {
		return undefined;
	}
}

function sameControlFile(a: ControlFileState | undefined, b: ControlFileState): boolean {
	if (a === undefined || a === null || b === null) return a === b;
	return a.mode === b.mode && a.bytes.equals(b.bytes);
}

/**
 * Taken at launch, not when the policy was resolved, so a config added or a
 * worktree removed between two runs of one policy is what the repair keeps.
 * An entry that is not a directory or has no commondir now is gone, broken or
 * not git's, and is not repaired.
 */
function snapshotRemovableWorktrees(dirs: ReadonlyArray<string>): RemovableWorktreeSnapshot[] {
	const snapshots: RemovableWorktreeSnapshot[] = [];
	for (const dir of dirs) {
		try {
			if (lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() !== true) continue;
		} catch {
			continue;
		}
		const files: Array<{ file: string; held: ControlFileState }> = [];
		for (const name of WORKTREE_CONTROL_FILES) {
			const file = path.join(dir, name);
			const held = controlFileState(file);
			if (held !== undefined) files.push({ file, held });
		}
		if (files.some(({ file, held }) => path.basename(file) === "commondir" && held !== null)) {
			snapshots.push({ dir, files });
		}
	}
	return snapshots;
}

/**
 * A removable worktree admin dir stays writable so `git worktree remove` works
 * inside the sandbox (#78), and its control files decide which config and
 * hooks the host's next git runs in that checkout. Once the command has
 * exited: an entry gone is left gone, one replaced by a link or a file is
 * removed (its checkout then needs `git worktree repair`), and each control
 * file that differs from launch gets its launch bytes and mode back, written
 * fresh so a planted link is never followed. Best effort: a repair that fails
 * can leave that file as the command left it or absent, and the other files
 * are still repaired.
 */
function repairRemovableWorktrees(snapshots: ReadonlyArray<RemovableWorktreeSnapshot>): void {
	for (const { dir, files } of snapshots) {
		let stat: Stats | undefined;
		try {
			stat = lstatSync(dir, { throwIfNoEntry: false });
			if (stat !== undefined && !stat.isDirectory()) rmSync(dir, { force: true });
		} catch {
			// Runs from a child's exit listener, where a throw would take the session down.
			continue;
		}
		if (stat === undefined || !stat.isDirectory()) continue;
		for (const { file, held } of files) {
			if (sameControlFile(controlFileState(file), held)) continue;
			try {
				rmSync(file, { recursive: true, force: true });
				if (held === null) continue;
				writeFileSync(file, held.bytes, { flag: "wx", mode: held.mode });
				chmodSync(file, held.mode);
			} catch {
				// Same exit listener; each file is repaired on its own so one failure leaves the rest repaired.
			}
		}
	}
}

const WRITE_REFUSED = /\b(?:EROFS|EACCES|EPERM)\b|Read-only file system|Permission denied|Operation not permitted/u;

/** A contained command's output reads like the sandbox refused a write: a heuristic, never proof. */
export function sandboxWriteRefused(output: string): boolean {
	return WRITE_REFUSED.test(output);
}

function displayWritableRoots(roots: ReadonlyArray<string>): string {
	const rootSet = new Set(roots);
	const worktrees = new Map<string, number>();
	for (const root of roots) {
		const parent = path.dirname(root);
		if (path.basename(parent) === "worktrees" && rootSet.has(parent) && rootSet.has(path.dirname(parent))) {
			worktrees.set(parent, (worktrees.get(parent) ?? 0) + 1);
		}
	}
	return roots
		.filter((root) => !worktrees.has(path.dirname(root)))
		.map((root) => {
			const count = worktrees.get(root);
			return count === undefined ? root : `${root} (${count} worktree${count === 1 ? "" : "s"})`;
		})
		.join(", ");
}

/** Text the seccomp filter's EPERM on socket(AF_UNIX) leaves: herdr, tmux, nc, Python and X clients (#3). */
const SOCKET_REFUSED = /\bEPERM\b|Operation not permitted|(?:can't|cannot|unable to) open display/iu;
/** Write refusals the socket filter never causes. */
const WRITE_ONLY_REFUSED = /\b(?:EROFS|EACCES)\b|Read-only file system|Permission denied/u;

function unsandboxedApprovalGate(policy: MainSandboxPolicy): string {
	return policy.containedYolo === true
		? "contained yolo has no approval card, so the safety judge decides or refuses it"
		: "it runs only if the operator approves it on a card";
}

/** The rerun a refused Unix socket needs, when this host's launches load the filter that refuses them (#3). */
function mainSandboxSocketHint(output: string, policy: MainSandboxPolicy): string | null {
	if (policy.readOnly === true || !SOCKET_REFUSED.test(output)) return null;
	if (unixSocketHostState(policy.unixSockets, sandboxAvailability()).kind !== "filter") return null;
	return `sandbox: contained commands cannot create Unix-domain sockets (safety.sandboxUnixSockets: block), so a client of a local server, such as herdr, tmux, Docker or an X display, fails with Operation not permitted or cannot open its display. If it failed because of that, rerun it with unsandboxed: true and unsandboxed_reason naming the socket it needs; ${unsandboxedApprovalGate(policy)}.`;
}

/** One line for a failed contained command whose output shows a refused write or Unix socket, else null. */
export function mainSandboxWriteHint(output: string, policy: MainSandboxPolicy): string | null {
	const socket = WRITE_ONLY_REFUSED.test(output) ? null : mainSandboxSocketHint(output, policy);
	if (socket !== null) return socket;
	if (!WRITE_REFUSED.test(output)) return null;
	if (policy.readOnly === true) {
		return `sandbox: this run is read-only, so this command could write only to its scratch directory ${displayWritableRoots(policy.writableRoots)} and a private /tmp; the workspace and every other file outside PanCode's home stay unchanged, and a read-only run has no unsandboxed commands.`;
	}
	const temp = writableTempDir(policy.writableRoots);
	const cache =
		policy.sandboxCache !== undefined
			? ` The operator's ~/.cache and ~/.npm stay read-only because tools later run code from them outside the sandbox; contained commands get their own cache at ${policy.sandboxCache} through XDG_CACHE_HOME, npm_config_cache, PNPM_HOME and pnpm_config_store_dir (pnpm's store), PIP_CACHE_DIR, UV_CACHE_DIR, PLAYWRIGHT_BROWSERS_PATH, JUPYTER_CONFIG_DIR, IPYTHONDIR and MPLCONFIGDIR: point any other tool's cache variable at a new directory there.`
			: temp === null
				? ""
				: ` A tool cache outside these roots, such as uv's ~/.cache/uv or a UV_CACHE_DIR set elsewhere, stays read-only because the tool later runs code from it outside the sandbox: point it at a new directory under ${temp} for this command (UV_CACHE_DIR=${path.join(temp, "uv-cache")}).`;
	return `sandbox: this command could write only to ${displayWritableRoots(policy.writableRoots)} (git hooks and config, scratch roots' .git and .pancode read-only; editor and agent startup files such as .vscode, .idea, .husky, .claude, .envrc, .mcp.json and .gitmodules read-only even when absent, except that files written under an absent one in a temp folder are discarded; credentials, credential variables and secret files hidden).${cache} If it failed because of the sandbox, including an edit to one of those startup files, rerun it with unsandboxed: true and unsandboxed_reason saying what the sandbox blocked; ${unsandboxedApprovalGate(policy)} (PanCode's own settings and credentials are never changed from a shell: propose settings with configure_pancode and leave credentials to the operator); a directory scripts should always write belongs in safety.scratchRoots in the user settings.`;
}

/** The run's own temp directory when it is a writable root, else /tmp when that is one, else null. */
function writableTempDir(roots: ReadonlyArray<string>): string | null {
	const temp = canonicalizePath(tmpdir()) ?? tmpdir();
	if (roots.includes(temp)) return temp;
	return roots.includes("/tmp") ? "/tmp" : null;
}

/** What one doctor run's secret-file discovery found for the main sandbox. */
interface MainSandboxSecretFiles {
	count: number;
	capped: boolean;
	/** The roots whose search stopped at its limit, as {@link discoverSecretMasks} reports them. */
	cappedRoots: ReadonlyArray<string>;
	/** The physical workspace, to tell it from the scratch roots among `cappedRoots`. */
	workspace: string;
	/** The subset of `cappedRoots` belonging to the workspace (nested linked worktrees included). */
	cappedWorkspaceRoots?: ReadonlyArray<string>;
	/** True when discovery hit the per-launch mask limit. */
	maskLimitHit?: boolean;
}

function secretFilesCappedWorkspace(found: MainSandboxSecretFiles): ReadonlyArray<string> {
	return found.cappedWorkspaceRoots ?? found.cappedRoots.filter((root) => root === found.workspace);
}

/** Workspace walk caps and the 512-mask cap warn; scratch-root-only walk caps stay informational. */
export function secretFilesWarn(found: MainSandboxSecretFiles | undefined): boolean {
	if (found === undefined || !found.capped) return false;
	const maskLimitHit = found.maskLimitHit ?? found.cappedRoots.length === 0;
	return maskLimitHit || secretFilesCappedWorkspace(found).length > 0;
}

/** Doctor's clause on secret files: how many are masked and, when the search stopped, where and what to do. */
function secretFilesLine(found: MainSandboxSecretFiles): string {
	const masked = `${found.count} secret ${found.count === 1 ? "file" : "files"} in the workspace and scratch roots ${found.count === 1 ? "is" : "are"} masked`;
	if (!found.capped) return masked;
	if (found.cappedRoots.length === 0) return `${masked}, the most one launch masks, so others stay readable`;
	const workspaceCapped = new Set(secretFilesCappedWorkspace(found));
	const scratch = found.cappedRoots.filter((root) => !workspaceCapped.has(root));
	const advice = [
		...(workspaceCapped.size > 0
			? [`start PanCode in the project's own directory or move bulk data out of ${found.workspace}`]
			: []),
		...(scratch.length > 0
			? [
					`remove stale trees from ${scratch.join(", ")} or keep secret files out of ${scratch.length === 1 ? "it" : "them"}`,
				]
			: []),
	];
	const limit = `${renderCount(SECRET_SCAN_LIMITS.directoryBudget)} directories or ${renderCount(SECRET_SCAN_LIMITS.entryBudget)} names`;
	const maskLimit = found.maskLimitHit === true ? ", and the per-launch mask limit was also reached" : "";
	return `${masked}${maskLimit}, but the search of ${found.cappedRoots.join(", ")} stopped at its limit of ${limit} per root, so secret files further in stay readable: ${advice.join("; ")}`;
}

/** One line for doctor: how the main session's shell calls run on this host, and where a contained one can write. */
/** `safety.egress.main` and `safety.egress.upstreamProxy`, already redacted, for the doctor line. */
export interface MainSandboxEgressFacts {
	mode: "off" | "proxied" | "open";
	/** Origins `allow` and `presets` grant for good. */
	granted: number;
	/** The upstream proxy with its credentials redacted, or null. */
	upstreamProxy: string | null;
	/** Why bubblewrap cannot isolate the network here, or null. */
	isolationFailure: string | null;
}

function mainEgressLine(
	egress: MainSandboxEgressFacts,
	availability: SandboxAvailability,
): { text: string; warn: boolean } {
	if (egress.mode === "open")
		return { text: "network: open and unmonitored (safety.egress.main.mode is open)", warn: false };
	if (egress.isolationFailure !== null)
		return {
			text: `network: safety.egress.main.mode is ${egress.mode}, which needs bubblewrap to isolate the network, and it cannot here (${egress.isolationFailure}), so contained commands are refused; safety.egress.main.mode: open runs them with the host network, unmonitored`,
			warn: true,
		};
	if (egress.mode === "off") return { text: "network: off (safety.egress.main.mode is off)", warn: false };
	const upstream = egress.upstreamProxy === null ? "" : `, forwarded through ${egress.upstreamProxy}`;
	// macOS has one loopback for every program, so a seatbelt launch that may call its own server may call them all (#32).
	const loopback =
		availability.backend === "seatbelt"
			? "a command also reaches every server on this Mac's localhost, without asking"
			: "a server a command starts is reachable only inside its sandbox";
	return {
		text: `network: only through PanCode's egress proxy${upstream}; ${renderCount(egress.granted)} ${egress.granted === 1 ? "origin" : "origins"} granted in safety.egress.main, others ask the operator in an attended session and are refused otherwise; ${loopback}`,
		warn: false,
	};
}

export function mainSandboxLine(
	mode: SandboxMode,
	availability: SandboxAvailability,
	writableRoots: ReadonlyArray<string>,
	confinement: YoloConfinement,
	secretFiles?: MainSandboxSecretFiles,
	unixSockets: UnixSocketMode = "block",
	egress?: MainSandboxEgressFacts,
): string {
	const yolo = yoloShellState(confinement, mode, availability);
	const yoloLine =
		yolo === "contained-sandbox"
			? "yolo runs contained in the same sandbox"
			: yolo === "contained-rails"
				? "contained yolo runs commands as default does and refuses what would ask"
				: "unconfined yolo runs unsandboxed; safety.sandbox applies only to default and contained yolo";
	if (mainShellContained(mode, availability)) {
		const warnings: string[] = [];
		const details = [
			`default-autonomy shell commands run in the ${availability.backend} sandbox`,
			`writable roots: ${displayWritableRoots(writableRoots)}`,
			"package managers use PanCode's sandbox cache (pnpm's store through PNPM_HOME and pnpm_config_store_dir unless the operator chose one) and read an empty NPM_CONFIG_USERCONFIG in place of a masked ~/.npmrc",
		];
		const masked = secretFiles === undefined ? "" : secretFilesLine(secretFiles);
		if (masked) (secretFilesWarn(secretFiles) ? warnings : details).push(masked);
		if (availability.degraded !== undefined) warnings.push(missingBaselineLine(availability.degraded));
		const socketState = unixSocketHostState(unixSockets, availability);
		(socketState.kind === "masks" ? warnings : details).push(unixSocketStateLine(socketState));
		if (egress !== undefined) {
			const network = mainEgressLine(egress, availability);
			(network.warn ? warnings : details).push(network.text);
		}
		details.push(yoloLine);
		return [...warnings, ...details].join("; ");
	}
	const why =
		mode === "off"
			? "safety.sandbox is off"
			: availability.available && availability.degraded !== undefined
				? `safety.sandbox is required and the sandbox is partial (${missingBaselineLine(availability.degraded)})`
				: (availability.reason ?? "no sandbox backend");
	return `not sandboxed: ${why}; ${yoloLine}; default-autonomy shell commands run uncontained and keep the approval rails`;
}
