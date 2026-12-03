// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { withoutRepositoryEnv } from "../core/internal-git.js";
import { gitExecFileAsync, gitExecFileSync, gitSpawn } from "../core/internal-git-run.js";
import { isStrictDescendant } from "../core/path-containment.js";
import { dropHostTerminalEnv, TOOL_SESSION_SPAWN } from "../core/tool-env-controls.js";

interface GitOptions {
	env?: NodeJS.ProcessEnv;
	maxBuffer?: number;
	input?: string | Buffer;
}

export function gitBytes(root: string, args: string[], options: GitOptions = {}): Buffer {
	return gitExecFileSync(["-C", root, ...args], {
		stdio: [options.input !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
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

export async function gitAsync(root: string, args: string[], options: GitOptions = {}): Promise<string> {
	const env = dropHostTerminalEnv(withoutRepositoryEnv(options.env));
	if (options.input === undefined) {
		const { stdout } = await gitExecFileAsync(["-C", root, ...args], {
			encoding: "utf8",
			timeout: 30_000,
			...options,
			env,
		});
		return stdout.trim();
	}
	const child = gitSpawn(["-C", root, ...args], {
		stdio: ["pipe", "pipe", "pipe"],
		...TOOL_SESSION_SPAWN,
		env,
	});
	const { stdin, stdout, stderr } = child;
	if (stdin === null || stdout === null || stderr === null) throw new Error("git stdio unavailable");
	const maxBuffer = options.maxBuffer ?? 1024 * 1024;
	let out = "";
	let err = "";
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		child.kill("SIGKILL");
	}, 30_000);
	stdout.setEncoding("utf8");
	stderr.setEncoding("utf8");
	stdout.on("data", (chunk: string) => {
		if (out.length < maxBuffer) out += chunk;
	});
	stderr.on("data", (chunk: string) => {
		if (err.length < 4096) err += chunk;
	});
	stdin.on("error", () => {});
	stdin.end(options.input);
	try {
		await new Promise<void>((resolvePromise, rejectPromise) => {
			child.once("error", rejectPromise);
			child.once("close", (code, signal) => {
				if (timedOut) rejectPromise(new Error("git timed out after 30000ms"));
				else if (code === 0) resolvePromise();
				else rejectPromise(new Error(`git failed (${signal ?? code}): ${err.trim()}`));
			});
		});
	} finally {
		clearTimeout(timer);
	}
	return out.trim();
}

export function gitErrorOutput(error: unknown, stream: "stdout" | "stderr"): string {
	if (error === null || typeof error !== "object") return "";
	const output = (error as { stdout?: unknown; stderr?: unknown })[stream];
	return typeof output === "string" ? output : Buffer.isBuffer(output) ? output.toString("utf8") : "";
}

export function gitFailureReason(error: unknown, fallback: string): string {
	const lines = gitErrorOutput(error, "stderr").split(/\r?\n/);
	const stderr = lines.find((line) => line.trim().length > 0)?.trim();
	if (stderr !== undefined) {
		// Git names the paths it refuses over on tab-indented lines after the message.
		const paths = lines.filter((line) => line.startsWith("\t")).map((line) => line.trim());
		if (paths.length === 0) return stderr;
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
