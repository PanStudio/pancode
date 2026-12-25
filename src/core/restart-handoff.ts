// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { relaunchPancodeProcessEnv } from "./agent-environment.js";
import { runningBuildId } from "./build-info.js";
import { relaunchScript } from "./relaunch-script.js";
import { RESTART_EXEC_ENV, restartIntentPath } from "./restart-intent.js";
import { markRestartHandoff } from "./restart-status.js";
import { activatedNativeSwitch, missingBuildFiles, runningPackageRoot } from "./running-build.js";
import { shellJoin } from "./shell-quote.js";
import { LAUNCHER_WINDOW_ENV, terminalHost } from "./terminal-host.js";
import type { getTerminationCoordinator } from "./termination.js";

export interface RestartTarget {
	root: string;
	probeScript: string | undefined;
	script: string | undefined;
	execPath: string | null;
	switched: boolean;
	version?: string | null;
}

/** Drop one-shot launcher and stale exec-restart markers before handing off a restarted image. */
function restartHandoffEnv(
	options: { execPid?: string; preserveLauncherWindow?: boolean; stripPackageRoot?: boolean } = {},
): NodeJS.ProcessEnv {
	const env = relaunchPancodeProcessEnv();
	if (options.preserveLauncherWindow === true) env[LAUNCHER_WINDOW_ENV] = "1";
	else delete env[LAUNCHER_WINDOW_ENV];
	delete env[RESTART_EXEC_ENV];
	if (options.stripPackageRoot === true) delete env.PANCODE_PACKAGE_ROOT;
	if (options.execPid !== undefined) env[RESTART_EXEC_ENV] = options.execPid;
	return env;
}

/** Resolve one target from a single manifest read so preflight, exec, and spawn use the exact same build. */
export function resolveRestartTarget(
	root = runningPackageRoot(),
	script = process.argv[1],
	execPath = process.execPath,
): RestartTarget {
	const next = activatedNativeSwitch(root);
	if (next !== null) {
		return {
			root: next.root,
			probeScript: next.entry,
			script: next.entry,
			execPath: next.node,
			switched: true,
			version: next.version,
		};
	}
	return {
		root,
		probeScript: script,
		script: script === undefined ? undefined : relaunchScript(script),
		execPath,
		switched: false,
	};
}

/**
 * Checks the resolved restart target before leaving the current process, refusing missing Node runtimes
 * or incomplete/broken builds. A source run without a native version switch has no build to check.
 */
export function restartPreflight(target: RestartTarget = resolveRestartTarget(), built?: boolean): string | null {
	if (target.switched && target.execPath === null) return "the activated installation's Node runtime is missing";
	if (!(built ?? (runningBuildId !== null || target.switched))) return null;
	const missing = missingBuildFiles(target.root);
	if (missing.length > 0) return `the build on disk is incomplete (${missing.slice(0, 3).join(", ")})`;
	if (!target.probeScript || target.execPath === null) return null;
	const env = target.switched ? { ...process.env } : undefined;
	if (env) delete env.PANCODE_PACKAGE_ROOT;
	const probe = spawnSync(target.execPath, [target.probeScript, "--version"], {
		timeout: 10_000,
		stdio: ["ignore", "ignore", "pipe"],
		windowsHide: true,
		encoding: "utf8",
		...(env ? { env } : {}),
	});
	if (probe.status === 0) return null;
	const tail = (probe.stderr ?? "").trim().split("\n").slice(-1)[0] ?? "";
	return `the new build does not start (${probe.error?.message ?? `exit ${probe.status ?? probe.signal}`}${tail ? `: ${tail}` : ""})`;
}

const RELAUNCH_PATH_FLAGS = new Set([
	"--session-file",
	"--skill",
	"--config-dir",
	"--data-dir",
	"--state-dir",
	"--cache-dir",
]);

/**
 * Strip one-shot startup session flags and resolve path flags against `from` so a
 * restarted process reopens the current session through its intent and keeps
 * relative path flags pointing at the launch folder (#31).
 */
function relaunchArgv(argv: readonly string[], from: string): string[] {
	const out: string[] = [];
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === undefined) continue;
		if (arg === "--") {
			out.push(...argv.slice(i));
			break;
		}
		if (arg === "--resume" || arg === "-r") {
			const next = argv[i + 1];
			if (next !== undefined && !next.startsWith("-")) i += 1;
			continue;
		}
		if (arg.startsWith("--resume=") || arg === "--continue" || arg === "-c" || arg === "--fork") {
			continue;
		}
		if (RELAUNCH_PATH_FLAGS.has(arg)) {
			const next = argv[i + 1];
			// An empty operand names the launch folder at startup, so it resolves to `from` too (#31).
			if (next !== undefined && !next.startsWith("-")) {
				out.push(arg, resolve(from, next));
				i += 1;
			} else {
				out.push(arg);
			}
			continue;
		}
		const eq = arg.indexOf("=");
		if (eq > 0 && RELAUNCH_PATH_FLAGS.has(arg.slice(0, eq))) {
			const flag = arg.slice(0, eq);
			const value = arg.slice(eq + 1);
			out.push(`${flag}=${resolve(from, value)}`);
			continue;
		}
		out.push(arg);
	}
	return out;
}

/** Keep the shell's foreground job alive while the restarted child owns the terminal. */
/**
 * What to print when the restarted child exited non-zero within `windowMs`
 * without consuming the restart intent: the command that resumes the
 * session by hand. Null when the child started properly or exited cleanly.
 */
function restartFallbackAdvice(
	stateDir: string,
	guardianCwd: string,
	code: number,
	elapsedMs: number,
	windowMs = 15_000,
): string | null {
	if (code === 0 || elapsedMs >= windowMs) return null;
	const intentFile = restartIntentPath(stateDir, process.pid);
	let intent: { sessionId?: unknown; cwd?: unknown };
	try {
		const parsed: unknown = JSON.parse(readFileSync(intentFile, "utf8"));
		if (parsed === null || typeof parsed !== "object") return null;
		intent = parsed as { sessionId?: unknown; cwd?: unknown };
	} catch {
		return null;
	}
	rmSync(intentFile, { force: true });
	const resume = typeof intent.sessionId === "string" ? ` --resume ${intent.sessionId}` : "";
	// Prefix `cd` against the guardian's original folder because the user's shell never moved (#31).
	const cd =
		typeof intent.cwd === "string" && intent.cwd.length > 0 && intent.cwd !== guardianCwd
			? `cd ${shellJoin([intent.cwd])} && `
			: "";
	return `Restart failed: the new build exited with code ${code} before it resumed the session. Run ${cd}pancode${resume}.\n`;
}

type Execve = (file: string, args?: readonly string[], env?: NodeJS.ProcessEnv) => never;

/**
 * Replaces this process with the restarted build, keeping its pid, process
 * group and terminal, so the parent is gone instead of guarding a nested child
 * Returns false when exec is unavailable (Windows, a Node without
 * process.execve) or fails before replacing the image; the caller then falls
 * back to the spawned guardian.
 */
function launchSpec(
	target: RestartTarget,
	options: { cliArgs: readonly string[]; execPid?: string; preserveLauncherWindow?: boolean },
): { argv: string[]; env: NodeJS.ProcessEnv } {
	return {
		argv: target.script === undefined ? [] : [target.script, ...options.cliArgs],
		env: restartHandoffEnv({
			...(options.execPid !== undefined ? { execPid: options.execPid } : {}),
			...(options.preserveLauncherWindow === true ? { preserveLauncherWindow: true } : {}),
			...(target.switched ? { stripPackageRoot: true } : {}),
		}),
	};
}

function execRestart(
	target: RestartTarget,
	options: { cliArgs: readonly string[]; execPid?: string; preserveLauncherWindow?: boolean; execve?: Execve },
	platform: NodeJS.Platform = process.platform,
): boolean {
	const execve = options.execve ?? (process as { execve?: Execve }).execve;
	if (typeof execve !== "function" || platform === "win32" || target.execPath === null) return false;
	const { argv, env } = launchSpec(target, {
		cliArgs: options.cliArgs,
		...(options.execPid !== undefined ? { execPid: options.execPid } : {}),
		...(options.preserveLauncherWindow === true ? { preserveLauncherWindow: true } : {}),
	});
	try {
		markRestartHandoff();
		execve(target.execPath, [target.execPath, ...process.execArgv, ...argv], env);
		return true;
	} catch (error) {
		process.stderr.write(
			`Restart could not replace this process (${error instanceof Error ? error.message : String(error)}); starting it as a child.\n`,
		);
		return false;
	}
}

async function runRelaunch(
	target: RestartTarget,
	options: { stateDir?: string; preserveLauncherWindow?: boolean; execve?: Execve; cwd?: string },
): Promise<{ started: boolean; code: number }> {
	if (target.execPath === null) {
		if (options.stateDir !== undefined) rmSync(restartIntentPath(options.stateDir, process.pid), { force: true });
		process.stderr.write("Restart failed: the activated installation's Node runtime is missing.\n");
		return { started: false, code: 1 };
	}
	// Capture the original folder and normalize intent-backed argv before any chdir so exec and spawn share them (#31).
	const from = process.cwd();
	const cliArgs = options.stateDir !== undefined ? relaunchArgv(process.argv.slice(2), from) : process.argv.slice(2);
	const preserveLauncherWindow = options.cwd === undefined && options.preserveLauncherWindow === true;
	let spawned = false;
	try {
		if (options.cwd !== undefined && options.cwd !== from) process.chdir(options.cwd);
		if (
			execRestart(target, {
				cliArgs,
				...(options.stateDir !== undefined ? { execPid: String(process.pid) } : {}),
				...(preserveLauncherWindow ? { preserveLauncherWindow: true } : {}),
				...(options.execve !== undefined ? { execve: options.execve } : {}),
			})
		) {
			return { started: true, code: 0 };
		}
		const execPath = target.execPath;
		const { argv, env } = launchSpec(target, {
			cliArgs,
			...(preserveLauncherWindow ? { preserveLauncherWindow: true } : {}),
		});
		const code = await new Promise<number>((resolvePromise, reject) => {
			const started = performance.now();
			const child = spawn(execPath, [...process.execArgv, ...argv], { cwd: process.cwd(), env, stdio: "inherit" });
			const interrupt = (): void => {}; // Ctrl+C already reaches the foreground child.
			const terminate = (): void => {
				child.kill("SIGTERM");
			};
			const hangup = (): void => {
				child.kill("SIGHUP");
			};
			const cleanup = (): void => {
				process.off("SIGINT", interrupt);
				process.off("SIGTERM", terminate);
				process.off("SIGHUP", hangup);
			};
			process.on("SIGINT", interrupt);
			process.on("SIGTERM", terminate);
			process.on("SIGHUP", hangup);
			child.once("error", (error) => {
				cleanup();
				reject(error);
			});
			child.once("spawn", () => {
				spawned = true;
				markRestartHandoff();
			});
			child.once("exit", (exitCode, signal) => {
				cleanup();
				const status = exitCode ?? (signal === "SIGINT" ? 130 : signal === "SIGTERM" ? 143 : signal === "SIGHUP" ? 129 : 1);
				const advice =
					options.stateDir !== undefined && existsSync(restartIntentPath(options.stateDir, process.pid))
						? restartFallbackAdvice(options.stateDir, from, status, Math.max(0, Math.round(performance.now() - started)))
						: null;
				if (advice) process.stderr.write(advice);
				resolvePromise(status);
			});
		});
		return { started: true, code };
	} catch (error) {
		if (options.stateDir !== undefined) rmSync(restartIntentPath(options.stateDir, process.pid), { force: true });
		process.stderr.write(`Restart failed: ${error instanceof Error ? error.message : String(error)}\n`);
		return { started: spawned, code: 1 };
	}
}

export function armRestartHandoff(
	stateDir: string,
	termination: ReturnType<typeof getTerminationCoordinator>,
	execve?: Execve,
	target?: RestartTarget,
	cwd?: string,
): void {
	const resolved = target ?? resolveRestartTarget();
	// Never preserve the launcher-window marker when moving into a different folder (#31).
	const preserveLauncherWindow = cwd === undefined && terminalHost().homeSession;
	termination.setExitHandoff(
		async () =>
			(
				await runRelaunch(resolved, {
					stateDir,
					...(preserveLauncherWindow ? { preserveLauncherWindow: true } : {}),
					...(execve !== undefined ? { execve } : {}),
					...(cwd !== undefined ? { cwd } : {}),
				})
			).code,
	);
}

/** Replace or respawn the current CLI process onto the probed target (used by Home focus-in relaunch). */
export function relaunchCurrentProcess(
	options: { target?: RestartTarget; preserveLauncherWindow?: boolean; execve?: Execve } = {},
): Promise<{ started: boolean; code: number }> {
	return runRelaunch(options.target ?? resolveRestartTarget(), options);
}
