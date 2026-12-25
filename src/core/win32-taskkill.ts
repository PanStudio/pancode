// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { execFile, spawn } from "node:child_process";
import path from "node:path";
import { bashShellPath } from "./bash-shell.js";

/** Build the `taskkill.exe /PID <pid> /T [/F]` spawn specification for terminating a Windows process tree. */
function win32TaskkillSpec(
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

/** What a Windows tool printed, or null when it could not be started. A failing exit keeps its output. */
function toolOutput(file: string, args: ReadonlyArray<string>): Promise<string | null> {
	return new Promise((resolve) => {
		execFile(file, [...args], { timeout: 5_000, windowsHide: true }, (error, stdout) =>
			resolve(error !== null && typeof error.code === "string" ? null : stdout),
		);
	});
}

/** The Windows pids in Git Bash's `ps` table that descend from, or share a process group with, one in `known`. */
function gitBashFamily(table: string, known: ReadonlySet<number>): number[] {
	const rows = [...table.matchAll(/^\D*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s/gmu)].map((row) => row.slice(1).map(Number));
	const family = new Set(rows.filter((row) => known.has(row[3] as number)));
	for (const member of family) for (const row of rows) if (row[1] === member[0] || row[2] === member[2]) family.add(row);
	return [...family].map((row) => row[3] as number).filter((pid) => !known.has(pid));
}

/**
 * Kill a command and all it started. `taskkill /T` follows Windows parent ids, which a Git Bash program loses: bash
 * forks, the fork starts the program and exits, so `sleep`, `tail -f` or `make` outlived the command and held its
 * pipes. Git Bash's own `ps` still knows the family. Always forced, because a console program has no window to take the
 * polite request. `fallback` runs when taskkill.exe cannot be started.
 */
export async function killWin32ProcessTree(pid: number | undefined, fallback: () => void): Promise<void> {
	if (pid === undefined) return;
	const bash = bashShellPath();
	const table = (bash !== null && (await toolOutput(path.join(path.dirname(bash), "ps.exe"), []))) || "";
	const known = new Set([pid]);
	for (let doomed = [pid, ...gitBashFamily(table, known)]; doomed.length > 0; doomed = gitBashFamily(table, known)) {
		for (const each of doomed) known.add(each);
		const said = await toolOutput("taskkill.exe", [...doomed.flatMap((each) => ["/PID", String(each)]), "/T", "/F"]);
		if (said === null) return fallback();
		// Each line names the process it ended first, in every language, then its parent, which can be PanCode itself.
		for (const line of said.matchAll(/^\D*(\d+)/gmu)) if (Number(line[1]) !== process.pid) known.add(Number(line[1]));
	}
}
