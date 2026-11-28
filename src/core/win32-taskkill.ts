// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { spawn } from "node:child_process";

/** Build the `taskkill.exe /PID <pid> /T [/F]` spawn specification for terminating a Windows process tree. */
export function win32TaskkillSpec(
	pid: number,
	force: boolean,
): {
	command: "taskkill.exe";
	args: string[];
	options: { stdio: "ignore"; windowsHide: true };
} {
	return {
		command: "taskkill.exe",
		args: ["/PID", String(pid), "/T", ...(force ? ["/F"] : [])],
		options: { stdio: "ignore", windowsHide: true },
	};
}

/**
 * Signal a Windows process tree through taskkill.exe; SIGKILL forces it. When taskkill.exe cannot be spawned,
 * `fallback` runs (the caller signals its direct child instead). False, with nothing spawned, for a pid that names
 * no process.
 */
export function signalWin32ProcessTree(
	pid: number | undefined,
	signal: NodeJS.Signals,
	fallback: () => void,
	spawnKiller: typeof spawn = spawn,
): boolean {
	if (pid === undefined || !Number.isSafeInteger(pid) || pid <= 0) return false;
	const { command, args, options } = win32TaskkillSpec(pid, signal === "SIGKILL");
	spawnKiller(command, args, options).once("error", fallback);
	return true;
}
