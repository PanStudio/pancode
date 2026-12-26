// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { withoutRepositoryEnv } from "../core/internal-git.js";
import { gitExecFileSync, gitSpawn } from "../core/internal-git-run.js";
import { isStrictDescendant } from "../core/path-containment.js";
import { dropHostTerminalEnv, TOOL_SESSION_SPAWN } from "../core/tool-env-controls.js";

interface GitOptions {
	env?: NodeJS.ProcessEnv;
	maxBuffer?: number;
}

export function gitBytes(root: string, args: string[], options: GitOptions = {}): Buffer {
	return gitExecFileSync(["-C", root, ...args], {
		stdio: ["ignore", "pipe", "pipe"],
		timeout: 30_000,
		...options,
		// A checkout or commit still runs the repository's filters and signing program: away from the TUI's terminal and its pane host (M-12).
		...TOOL_SESSION_SPAWN,
		env: dropHostTerminalEnv(withoutRepositoryEnv(options.env)),
	});
}

export function git(root: string, args: string[], options: GitOptions = {}): string {
	return gitBytes(root, args, options).toString("utf8").trim();
}

/**
 * {@link gitBytes} off the event loop, with its session, closed stdin, timeout and per-stream output limit. A failure
 * carries execFileSync's `status`, `stdout`, `stderr` and `code` (`ETIMEDOUT`, `ENOBUFS`), so {@link gitFailureReason}
 * reads both alike. `execFile` cannot serve: it drops `detached` and leaves stdin open.
 */
export function gitBytesAsync(root: string, args: string[], options: GitOptions = {}): Promise<Buffer> {
	const maxBuffer = options.maxBuffer ?? 1024 * 1024;
	return new Promise((resolve, reject) => {
		const child = gitSpawn(["-C", root, ...args], {
			stdio: ["ignore", "pipe", "pipe"],
			...TOOL_SESSION_SPAWN,
			env: dropHostTerminalEnv(withoutRepositoryEnv(options.env)),
		});
		let code: string | undefined;
		const stop = (reason: string): void => {
			code ??= reason;
			child.kill();
		};
		const timer = setTimeout(() => stop("ETIMEDOUT"), 30_000);
		const collect = (chunks: Buffer[]) => {
			let bytes = 0;
			return (chunk: Buffer): void => {
				bytes += chunk.byteLength;
				if (bytes > maxBuffer) stop("ENOBUFS");
				else chunks.push(chunk);
			};
		};
		const stdout: Buffer[] = [];
		const stderr: Buffer[] = [];
		child.stdout?.on("data", collect(stdout));
		child.stderr?.on("data", collect(stderr));
		child.on("error", (error) => {
			clearTimeout(timer);
			reject(error);
		});
		child.on("close", (status, signal) => {
			clearTimeout(timer);
			if (status === 0 && code === undefined) return resolve(Buffer.concat(stdout));
			const err = Buffer.concat(stderr);
			// execFileSync's message: the command, then git's own complaint, which callers surface as error.message.
			const failure = new Error(
				`Command failed: ${child.spawnargs.join(" ")}${err.length > 0 ? `\n${err.toString("utf8")}` : ""}`,
			);
			reject(
				Object.assign(failure, {
					status,
					signal,
					...(code !== undefined ? { code } : {}),
					stdout: Buffer.concat(stdout),
					stderr: err,
				}),
			);
		});
	});
}

export async function gitAsync(root: string, args: string[], options: GitOptions = {}): Promise<string> {
	return (await gitBytesAsync(root, args, options)).toString("utf8").trim();
}

/**
 * A check that asks git several questions, written once: it yields each call's arguments and receives its trimmed
 * output, or has the call's failure thrown into it.
 */
export type GitSteps<T> = Generator<[root: string, args: string[]], T, string>;

/** Answer a check with nothing able to run between its calls, for a caller that acts on the verdict at once. */
export function runGitSteps<T>(steps: GitSteps<T>): T {
	let step = steps.next();
	while (!step.done) {
		let output: string;
		try {
			output = git(...step.value);
		} catch (error) {
			step = steps.throw(error);
			continue;
		}
		step = steps.next(output);
	}
	return step.value;
}

/** {@link runGitSteps} off the event loop. */
export async function runGitStepsAsync<T>(steps: GitSteps<T>): Promise<T> {
	let step = steps.next();
	while (!step.done) {
		let output: string;
		try {
			output = await gitAsync(...step.value);
		} catch (error) {
			step = steps.throw(error);
			continue;
		}
		step = steps.next(output);
	}
	return step.value;
}

export function gitErrorOutput(error: unknown, stream: "stdout" | "stderr"): string {
	if (error === null || typeof error !== "object") return "";
	const output = (error as { stdout?: unknown; stderr?: unknown })[stream];
	return typeof output === "string" ? output : Buffer.isBuffer(output) ? output.toString("utf8") : "";
}

export function gitFailureReason(error: unknown, fallback: string): string {
	const lines = gitErrorOutput(error, "stderr").split(/\r?\n/);
	// `worktree add` says "Preparing worktree" before it says what is wrong.
	const stderr = (
		lines.find((line) => /^(?:fatal|error): /.test(line)) ?? lines.find((line) => line.trim() !== "")
	)?.trim();
	if (stderr !== undefined) {
		// Git names the paths it refuses over on tab-indented lines after the message.
		const paths = lines.filter((line) => line.startsWith("\t")).map((line) => line.trim());
		if (paths.length === 0) {
			// "gpg failed to sign the data:" announces the program's own output, whose last line says why.
			const said = stderr.endsWith(":")
				? lines.filter((line) => line.trim() !== "" && !/^(?:fatal|error): /.test(line))
				: [];
			return said.at(-1)?.trim() ?? stderr;
		}
		return `${stderr} ${paths.slice(0, 10).join(", ")}${paths.length > 10 ? ` and ${paths.length - 10} more` : ""}`;
	}
	const code = error !== null && typeof error === "object" && "code" in error ? error.code : undefined;
	if (typeof code !== "string") return fallback;
	const cause =
		code === "ENOENT"
			? "Git executable was not found."
			: code === "ETIMEDOUT"
				? "Git exceeded its subprocess timeout."
				: code === "ENOBUFS"
					? "Git exceeded its subprocess output buffer."
					: fallback;
	return `${code}: ${cause}`;
}

export function isCanonicalWorktreePathInside(parent: string, candidate: string): boolean {
	let canonicalParent: string;
	let canonicalCandidate: string;
	try {
		canonicalParent = realpathSync(parent);
	} catch {
		canonicalParent = resolve(parent);
	}
	try {
		canonicalCandidate = realpathSync(candidate);
	} catch {
		canonicalCandidate = resolve(candidate);
	}
	return isStrictDescendant(canonicalCandidate, canonicalParent);
}

/** The checkout's configured value for `key`, or null when it is unset. */
export function configuredGitValue(cwd: string, key: string): string | null {
	try {
		const value = git(cwd, ["config", "--get", key]);
		return value.length > 0 ? value : null;
	} catch {
		// `git config --get` exits 1 for an unset key.
		return null;
	}
}
