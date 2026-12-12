// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import {
	type ChildProcess,
	type ExecFileException,
	type ExecFileOptionsWithBufferEncoding,
	type ExecFileOptionsWithStringEncoding,
	type ExecFileSyncOptions,
	type ExecFileSyncOptionsWithBufferEncoding,
	type ExecFileSyncOptionsWithStringEncoding,
	execFile,
	execFileSync,
	type SpawnOptions,
	type SpawnSyncOptions,
	type SpawnSyncOptionsWithBufferEncoding,
	type SpawnSyncOptionsWithStringEncoding,
	type SpawnSyncReturns,
	spawn,
	spawnSync,
} from "node:child_process";
import { accessSync, constants, existsSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { noteBlockingSpan } from "./blocking-span.js";
import { internalGitArgv } from "./internal-git.js";
import { isSameOrDescendant } from "./path-containment.js";

/**
 * The one place PanCode starts git on its own (`tests/boundaries/check-boundaries.ts` rule 24). Each function is
 * its `node:child_process` namesake with the program fixed to git and `args` passed through {@link internalGitArgv},
 * resolved against `options.cwd`. A refused read throws {@link InternalGitRefusedError} before anything runs:
 * synchronously from the sync forms, {@link gitExecFile}, {@link gitSpawn} and {@link gitVia}, and as a rejection
 * from {@link gitExecFileAsync}.
 *
 * The typed git tool (`src/tools/safe-exec.ts`) is the agent's git and stays outside: it carries its own host config,
 * and its add and commit run the repository's hooks on purpose.
 *
 * @module
 */

type At<T> = Omit<T, "cwd"> & { cwd?: string | undefined };

const POSIX_GIT_FALLBACKS: ReadonlyArray<string> = ["/usr/bin/git", "/usr/local/bin/git", "/opt/homebrew/bin/git"];
const MANAGED_SHIM_DIR_RE = /[/\\]git-hooks[/\\]v\d+-shim$/u;

let cachedGitResolution: { pathEnv: string; binary: string; realBinary: string } | undefined;

function readPathEnv(env: NodeJS.ProcessEnv = process.env): string {
	if (process.platform !== "win32") return env.PATH ?? "";
	const direct = env.PATH ?? env.Path;
	if (direct !== undefined) return direct;
	for (const [key, value] of Object.entries(env)) {
		if (key.toUpperCase() === "PATH" && value !== undefined) return value;
	}
	return "";
}

function tryRealpath(target: string): string | null {
	try {
		return realpathSync(target);
	} catch {
		// Target may not exist or be unreadable; fall back to lexical path checks.
		return null;
	}
}

function enclosingGitRoot(start: string): string | null {
	let current = path.resolve(start);
	for (;;) {
		const parent = path.dirname(current);
		if (parent === current) return null;
		if (existsSync(path.join(current, ".git"))) return current;
		current = parent;
	}
}

function excludedWorkspaceRoots(cwd: string | undefined): string[] {
	const roots = new Set<string>();
	const add = (dir: string): void => {
		const resolved = path.resolve(dir);
		if (path.dirname(resolved) === resolved) return;
		roots.add(resolved);
		const real = tryRealpath(resolved);
		if (real !== null && path.dirname(real) !== real) roots.add(real);
		const repo = enclosingGitRoot(resolved);
		if (repo !== null) {
			roots.add(repo);
			const realRepo = tryRealpath(repo);
			if (realRepo !== null && path.dirname(realRepo) !== realRepo) roots.add(realRepo);
		}
	};
	try {
		add(process.cwd());
	} catch {
		// Unlinked cwd; rely on options.cwd if provided.
	}
	if (cwd !== undefined && cwd.length > 0) add(cwd);
	return [...roots];
}

function isInsideAnyRoot(target: string, roots: ReadonlyArray<string>): boolean {
	return roots.some((root) => isSameOrDescendant(target, root));
}

function isRunnableFile(candidate: string): boolean {
	try {
		if (!statSync(candidate).isFile()) return false;
		accessSync(candidate, process.platform === "win32" ? constants.F_OK : constants.X_OK);
		return true;
	} catch {
		// Absent, directory, or not executable.
		return false;
	}
}

function findGitExecutable(
	pathEnv: string,
	excludedRoots: ReadonlyArray<string>,
): { binary: string; realBinary: string } | null {
	const delimiter = process.platform === "win32" ? ";" : ":";
	const names = process.platform === "win32" ? ["git.exe", "git.cmd", "git.bat"] : ["git"];
	const accept = (candidate: string): { binary: string; realBinary: string } | null => {
		if (!isRunnableFile(candidate)) return null;
		const resolved = path.resolve(candidate);
		const real = tryRealpath(resolved) ?? resolved;
		if (isInsideAnyRoot(resolved, excludedRoots) || isInsideAnyRoot(real, excludedRoots)) return null;
		return { binary: resolved, realBinary: real };
	};
	for (const rawDir of pathEnv.split(delimiter)) {
		const dir = rawDir.trim().replace(/^"(.*)"$/u, "$1");
		if (dir.length === 0 || !path.isAbsolute(dir)) continue;
		if (MANAGED_SHIM_DIR_RE.test(dir)) continue;
		const resolvedDir = path.resolve(dir);
		const realDir = tryRealpath(resolvedDir);
		if (isInsideAnyRoot(resolvedDir, excludedRoots) || (realDir !== null && isInsideAnyRoot(realDir, excludedRoots))) {
			continue;
		}
		for (const name of names) {
			const hit = accept(path.join(resolvedDir, name));
			if (hit !== null) return hit;
		}
	}
	if (process.platform !== "win32") {
		for (const fallback of POSIX_GIT_FALLBACKS) {
			const hit = accept(fallback);
			if (hit !== null) return hit;
		}
	}
	return null;
}

/**
 * Resolve the git executable lazily once from absolute PATH entries outside the
 * working tree so internal calls do not rely on a bare PATH lookup.
 */
function resolveInternalGit(cwd: string | undefined): string {
	const pathEnv = readPathEnv();
	if (cachedGitResolution !== undefined && cachedGitResolution.pathEnv === pathEnv) {
		if (cwd === undefined || cwd.length === 0) return cachedGitResolution.binary;
		const resolvedCwd = path.resolve(cwd);
		if (
			!isSameOrDescendant(cachedGitResolution.binary, resolvedCwd) &&
			!isSameOrDescendant(cachedGitResolution.realBinary, resolvedCwd)
		) {
			return cachedGitResolution.binary;
		}
	}
	const excluded = excludedWorkspaceRoots(cwd);
	const found = findGitExecutable(pathEnv, excluded);
	if (found !== null) {
		cachedGitResolution = { pathEnv, ...found };
		return found.binary;
	}
	const err = new Error("git executable not found outside the workspace") as NodeJS.ErrnoException;
	err.code = "ENOENT";
	throw err;
}

/** `git <subcommand>` past the global options, or `git`: a span label never carries a path or a value. */
function gitSpanLabel(args: ReadonlyArray<string>): string {
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index] as string;
		if (arg === "-C" || arg === "-c") index += 1;
		else if (!arg.startsWith("-")) return /^[a-z][a-z-]*$/u.test(arg) ? `git ${arg}` : "git";
	}
	return "git";
}

/** Runs a sync form and notes how long it held the event loop, so a health window can name it. */
function blocking<T>(args: ReadonlyArray<string>, run: () => T): T {
	const started = performance.now();
	try {
		return run();
	} finally {
		noteBlockingSpan(gitSpanLabel(args), performance.now() - started);
	}
}

export function gitExecFileSync(
	args: ReadonlyArray<string>,
	options: At<ExecFileSyncOptionsWithStringEncoding>,
): string;
export function gitExecFileSync(
	args: ReadonlyArray<string>,
	options?: At<ExecFileSyncOptionsWithBufferEncoding>,
): Buffer;
export function gitExecFileSync(args: ReadonlyArray<string>, options: At<ExecFileSyncOptions> = {}): string | Buffer {
	return blocking(args, () =>
		execFileSync(resolveInternalGit(options.cwd), internalGitArgv(args, options.cwd), options),
	);
}

export function gitSpawnSync(
	args: ReadonlyArray<string>,
	options: At<SpawnSyncOptionsWithStringEncoding>,
): SpawnSyncReturns<string>;
export function gitSpawnSync(
	args: ReadonlyArray<string>,
	options?: At<SpawnSyncOptionsWithBufferEncoding>,
): SpawnSyncReturns<Buffer>;
export function gitSpawnSync(
	args: ReadonlyArray<string>,
	options: At<SpawnSyncOptions> = {},
): SpawnSyncReturns<string | Buffer> {
	return blocking(args, () => spawnSync(resolveInternalGit(options.cwd), internalGitArgv(args, options.cwd), options));
}

export function gitExecFile(
	args: ReadonlyArray<string>,
	options: At<ExecFileOptionsWithStringEncoding>,
	callback: (error: ExecFileException | null, stdout: string, stderr: string) => void,
): ChildProcess {
	return execFile(resolveInternalGit(options.cwd), internalGitArgv(args, options.cwd), options, callback);
}

const execFileAsync = promisify(execFile);

export async function gitExecFileAsync(
	args: ReadonlyArray<string>,
	options: At<ExecFileOptionsWithBufferEncoding>,
): Promise<{ stdout: Buffer; stderr: Buffer }>;
export async function gitExecFileAsync(
	args: ReadonlyArray<string>,
	options?: At<ExecFileOptionsWithStringEncoding>,
): Promise<{ stdout: string; stderr: string }>;
export async function gitExecFileAsync(
	args: ReadonlyArray<string>,
	options: At<ExecFileOptionsWithStringEncoding> | At<ExecFileOptionsWithBufferEncoding> = {},
): Promise<{ stdout: string | Buffer; stderr: string | Buffer }> {
	return execFileAsync(resolveInternalGit(options.cwd), internalGitArgv(args, options.cwd), options);
}

export function gitSpawn(args: ReadonlyArray<string>, options: At<SpawnOptions> = {}): ChildProcess {
	return spawn(resolveInternalGit(options.cwd), internalGitArgv(args, options.cwd), options);
}

/**
 * Git through another runner that takes a program, its words and options, such as `runCommandVector` or
 * `runStagingCommandSync` (`src/core/safe-exec.ts`): the runner keeps its own sandbox, env and output limits, and this
 * module never loads it.
 */
export function gitVia<O extends { cwd?: string | undefined } | undefined, R>(
	run: (file: string, args: ReadonlyArray<string>, options: O) => R,
	args: ReadonlyArray<string>,
	options: NoInfer<O>,
): R {
	return run(resolveInternalGit(options?.cwd), internalGitArgv(args, options?.cwd), options);
}
