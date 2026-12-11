// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { relaunchPancodeProcessEnv } from "./agent-environment.js";
import { runningBuildId } from "./build-info.js";
import { relaunchScript } from "./relaunch-script.js";
import { RESTART_EXEC_ENV, restartIntentPath } from "./restart-intent.js";
import { markRestartHandoff } from "./restart-status.js";
import { activatedNativeSwitch, missingBuildFiles, runningPackageRoot } from "./running-build.js";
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
		encoding: "utf8",
		...(env ? { env } : {}),
	});
	if (probe.status === 0) return null;
	const tail = (probe.stderr ?? "").trim().split("\n").slice(-1)[0] ?? "";
	return `the new build does not start (${probe.error?.message ?? `exit ${probe.status ?? probe.signal}`}${tail ? `: ${tail}` : ""})`;
}

/** Keep the shell's foreground job alive while the restarted child owns the terminal. */
/**
 * What to print when the restarted child exited non-zero within `windowMs`
 * without consuming the restart intent: the command that resumes the
 * session by hand. Null when the child started properly or exited cleanly.
 */
function restartFallbackAdvice(stateDir: string, code: number, elapsedMs: number, windowMs = 15_000): string | null {
	if (code === 0 || elapsedMs >= windowMs) return null;
	let sessionId: unknown;
	try {
		sessionId = JSON.parse(readFileSync(restartIntentPath(stateDir), "utf8")).sessionId;
	} catch {
		return null;
	}
	rmSync(restartIntentPath(stateDir), { force: true });
	const resume = typeof sessionId === "string" ? ` --resume ${sessionId}` : "";
	return `Restart failed: the new build exited with code ${code} before it resumed the session. Run pancode${resume}.\n`;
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
	options: { stateDir?: string; preserveLauncherWindow?: boolean },
): { argv: string[]; env: NodeJS.ProcessEnv } {
	return {
		argv: target.script === undefined ? [] : [target.script, ...process.argv.slice(2)],
		env: restartHandoffEnv({
			...(options.stateDir !== undefined ? { execPid: String(process.pid) } : {}),
			...(options.preserveLauncherWindow === true ? { preserveLauncherWindow: true } : {}),
			...(target.switched ? { stripPackageRoot: true } : {}),
		}),
	};
}

function execRestart(
	target: RestartTarget,
	options: { stateDir?: string; preserveLauncherWindow?: boolean; execve?: Execve } = {},
	platform: NodeJS.Platform = process.platform,
): boolean {
	const execve = options.execve ?? (process as { execve?: Execve }).execve;
	if (typeof execve !== "function" || platform === "win32" || target.execPath === null) return false;
	const { argv, env } = launchSpec(target, options);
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
	options: { stateDir?: string; preserveLauncherWindow?: boolean; execve?: Execve },
): Promise<{ started: boolean; code: number }> {
	if (target.execPath === null) {
		if (options.stateDir !== undefined) rmSync(restartIntentPath(options.stateDir), { force: true });
		process.stderr.write("Restart failed: the activated installation's Node runtime is missing.\n");
		return { started: false, code: 1 };
	}
	if (execRestart(target, options)) return { started: true, code: 0 };
	let spawned = false;
	try {
		const execPath = target.execPath;
		const { argv, env } = launchSpec(target, {
			...(options.preserveLauncherWindow === true ? { preserveLauncherWindow: true } : {}),
		});
		const code = await new Promise<number>((resolve, reject) => {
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
					options.stateDir !== undefined && existsSync(restartIntentPath(options.stateDir))
						? restartFallbackAdvice(options.stateDir, status, Math.max(0, Math.round(performance.now() - started)))
						: null;
				if (advice) process.stderr.write(advice);
				resolve(status);
			});
		});
		return { started: true, code };
	} catch (error) {
		if (options.stateDir !== undefined) rmSync(restartIntentPath(options.stateDir), { force: true });
		process.stderr.write(`Restart failed: ${error instanceof Error ? error.message : String(error)}\n`);
		return { started: spawned, code: 1 };
	}
}

export function armRestartHandoff(
	stateDir: string,
	termination: ReturnType<typeof getTerminationCoordinator>,
	execve?: Execve,
	target?: RestartTarget,
): void {
	const resolved = target ?? resolveRestartTarget();
	const preserveLauncherWindow = terminalHost().homeSession;
	termination.setExitHandoff(
		async () =>
			(
				await runRelaunch(resolved, {
					stateDir,
					...(preserveLauncherWindow ? { preserveLauncherWindow: true } : {}),
					...(execve !== undefined ? { execve } : {}),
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
