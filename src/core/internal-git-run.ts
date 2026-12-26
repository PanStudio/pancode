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
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { noteBlockingSpan } from "./blocking-span.js";
import type { InternalGitPolicy } from "./internal-git.js";
import { internalGitArgv } from "./internal-git.js";
import { isSameOrDescendant } from "./path-containment.js";

/**
 * The one place PanCode starts git on its own (`tests/boundaries/check-boundaries.ts` rule 24). Each function is
 * its `node:child_process` namesake with the program fixed to git and `args` passed through {@link internalGitArgv},
 * resolved against `options.cwd`. A refused read throws {@link InternalGitRefusedError} before anything runs:
 * synchronously from the sync forms, {@link gitExecFile}, {@link gitSpawn} and {@link gitVia}, and as a rejection
 * from {@link gitExecFileAsync}.
 *
 * Typed git inspection uses {@link gitVia}. Typed add and commit stay outside because they run repository hooks.
 *
 * @module
 */

type At<T> = Omit<T, "cwd"> & { cwd?: string | undefined };

const MANAGED_SHIM_DIR_RE = /[/\\]git-hooks[/\\]v\d+-shim$/u;
let cachedGit: { pathEnv: string; binary: string; realBinary: string } | undefined;

function tryRealpath(target: string): string | null {
	try {
		return realpathSync(target);
	} catch {
		// Target may not exist; fall back to lexical path checks.
		return null;
	}
}

function excludedWorkspaceRoots(cwd: string | undefined): string[] {
	const home = path.resolve(homedir());
	const realHome = tryRealpath(home);
	const roots = new Set<string>();
	const add = (dir: string): void => {
		const resolved = path.resolve(dir);
		const real = tryRealpath(resolved);
		// A root that is the home directory or contains it is not a workspace and excludes nothing.
		if (isSameOrDescendant(home, resolved) || (realHome !== null && real !== null && isSameOrDescendant(realHome, real)))
			return;
		roots.add(resolved);
		if (real !== null) roots.add(real);
	};
	try {
		add(process.cwd());
	} catch {
		// Unlinked cwd; rely on options.cwd if provided.
	}
	if (cwd) add(cwd);
	return [...roots];
}

/** Why nothing that needs git ran. */
export const GIT_NOT_INSTALLED = "git is not installed, or not on PATH outside the workspace";

/**
 * Resolve the git executable lazily once from absolute PATH entries outside the
 * working tree so internal calls do not rely on a bare PATH lookup.
 */
function resolveInternalGit(cwd: string | undefined): string {
	const pathEnv = process.env.PATH ?? "";
	if (cachedGit !== undefined && cachedGit.pathEnv === pathEnv) {
		if (!cwd) return cachedGit.binary;
		const resolvedCwd = path.resolve(cwd);
		if (!isSameOrDescendant(cachedGit.binary, resolvedCwd) && !isSameOrDescendant(cachedGit.realBinary, resolvedCwd)) {
			return cachedGit.binary;
		}
	}
	const excluded = excludedWorkspaceRoots(cwd);
	const insideExcluded = (target: string): boolean => excluded.some((root) => isSameOrDescendant(target, root));
	const delimiter = process.platform === "win32" ? ";" : ":";
	const names = process.platform === "win32" ? ["git.exe", "git.cmd", "git.bat"] : ["git"];
	const mode = process.platform === "win32" ? constants.F_OK : constants.X_OK;
	for (const rawDir of pathEnv.split(delimiter)) {
		const dir = rawDir.trim().replace(/^"(.*)"$/u, "$1");
		if (!dir || !path.isAbsolute(dir) || MANAGED_SHIM_DIR_RE.test(dir)) continue;
		const resolvedDir = path.resolve(dir);
		const realDir = tryRealpath(resolvedDir);
		if (insideExcluded(resolvedDir) || (realDir !== null && insideExcluded(realDir))) continue;
		for (const name of names) {
			const candidate = path.join(resolvedDir, name);
			try {
				if (!statSync(candidate).isFile()) continue;
				accessSync(candidate, mode);
			} catch {
				// Absent, directory, or not executable.
				continue;
			}
			const realBinary = tryRealpath(candidate) ?? candidate;
			if (insideExcluded(realBinary)) continue;
			cachedGit = { pathEnv, binary: candidate, realBinary };
			return candidate;
		}
	}
	const err = new Error(GIT_NOT_INSTALLED) as NodeJS.ErrnoException;
	err.code = "ENOENT";
	throw err;
}

/** Whether this computer has a git that PanCode starts. */
export function gitInstalled(): boolean {
	try {
		resolveInternalGit(undefined);
		return true;
	} catch {
		// The one thing it throws: no git on PATH.
		return false;
	}
}

/** Why `cwd` counts as no repository: without git nobody can tell, and saying it is none would be false. */
export function noRepository(cwd: string): string {
	return gitInstalled() ? `${cwd} is not in a git repository` : GIT_NOT_INSTALLED;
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

/** A console program a host without a console starts, such as a worker or the GUI server, opens a window on Windows. */
const hidden = <T extends object>(options: T): T & { windowsHide: true } => ({ ...options, windowsHide: true });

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
		execFileSync(resolveInternalGit(options.cwd), internalGitArgv(args, options.cwd), hidden(options)),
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
	return blocking(args, () =>
		spawnSync(resolveInternalGit(options.cwd), internalGitArgv(args, options.cwd), hidden(options)),
	);
}

export function gitExecFile(
	args: ReadonlyArray<string>,
	options: At<ExecFileOptionsWithStringEncoding>,
	callback: (error: ExecFileException | null, stdout: string, stderr: string) => void,
): ChildProcess {
	return execFile(resolveInternalGit(options.cwd), internalGitArgv(args, options.cwd), hidden(options), callback);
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
	return execFileAsync(resolveInternalGit(options.cwd), internalGitArgv(args, options.cwd), hidden(options));
}

export function gitSpawn(args: ReadonlyArray<string>, options: At<SpawnOptions> = {}): ChildProcess {
	return spawn(resolveInternalGit(options.cwd), internalGitArgv(args, options.cwd), hidden(options));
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
	fallbackRead?: InternalGitPolicy["read"],
): R {
	return run(resolveInternalGit(options?.cwd), internalGitArgv(args, options?.cwd, fallbackRead), options);
}
