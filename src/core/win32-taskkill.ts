// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { ChildProcess } from "node:child_process";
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

/**
 * What a Windows tool printed, or null when it could not be started. A failing exit keeps its output. `cut` hears of
 * one that did not start or ran into the time limit, whose output says nothing about what it did not reach.
 */
function toolOutput(file: string, args: ReadonlyArray<string>, cut?: () => void): Promise<string | null> {
	return new Promise((resolve) => {
		execFile(file, [...args], { timeout: 5_000, windowsHide: true }, (error, stdout) => {
			const absent = typeof error?.code === "string";
			if (absent || error?.killed) cut?.();
			resolve(absent ? null : stdout);
		});
	});
}

/**
 * When a Windows process started, in epoch milliseconds, or null when none has this pid or Windows does not say. Node
 * cannot tell and PowerShell takes about half a second, so ask only where the answer decides whether to end a process.
 */
export async function win32ProcessStartedAtMs(pid: number): Promise<number | null> {
	const script = `(Get-Process -Id ${pid}).StartTime.ToUniversalTime().ToString('o')`;
	const said = await toolOutput("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script]);
	const startedAt = Date.parse(said?.trim() ?? "");
	return Number.isFinite(startedAt) ? startedAt : null;
}

/** Git Bash's own `ps`: pid, parent, process group and Windows pid of each of its programs. */
async function gitBashTable(tools: string, cut?: () => void): Promise<number[][]> {
	const said = (await toolOutput(path.join(tools, "ps.exe"), [], cut)) ?? "";
	return [...said.matchAll(/^\D*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s/gmu)].map((row) => row.slice(1).map(Number));
}

/** The Windows pids in the table that descend from, or share a process group with, one in `known`. */
function gitBashFamily(rows: ReadonlyArray<number[]>, known: ReadonlySet<number>): number[] {
	const family = new Set(rows.filter((row) => known.has(row[3] as number)));
	for (const member of family) for (const row of rows) if (row[1] === member[0] || row[2] === member[2]) family.add(row);
	return [...family].map((row) => row[3] as number).filter((pid) => !known.has(pid));
}

/** Carries a command's own id in its environment, so what it started can be found once its shell has exited. */
export const WIN32_COMMAND_ID = "PANCODE_COMMAND_ID";

/**
 * The rows whose program holds this command id in its environment. Each is asked by a grep.exe of its own: about one in
 * ten of the node.exe that `npm run` starts answers with a length that ends grep in a fatal error, and one grep for all
 * then found nothing. No shell runs the search: a bash that is killed while it forks, by the time limit or the end of
 * PanCode, leaves a half-started copy that never ends and holds PanCode's output open.
 */
async function rowsOfCommand(
	tools: string,
	commandId: string,
	rows: ReadonlyArray<number[]>,
	cut?: () => void,
): Promise<number[][]> {
	const grep = path.join(tools, "grep.exe");
	const found = await Promise.all(
		rows.map((row) => toolOutput(grep, ["-lsz", `^${WIN32_COMMAND_ID}=${commandId}`, `/proc/${row[0]}/environ`], cut)),
	);
	return rows.filter((_, index) => found[index]);
}

/**
 * The Windows pids of the programs whose command id starts with `commandId`. Null when none was found and the search
 * was not whole, as on a loaded machine: then nobody knows.
 */
export async function win32CommandPids(commandId: string): Promise<number[] | null> {
	const bash = bashShellPath();
	if (bash === null) return [];
	const tools = path.dirname(bash);
	let whole = true;
	const cut = () => {
		whole = false;
	};
	const table = await gitBashTable(tools, cut);
	const found = await rowsOfCommand(tools, commandId, table, cut);
	// The table always holds ps.exe itself, so an empty one is a failed search.
	if (found.length === 0 && (!whole || table.length === 0)) return null;
	return found.map((row) => row[3] as number);
}

/** What a kill needs of the process at the top: a child of this process, or one known by its pid alone. */
type TreeRoot = Pick<ChildProcess, "pid" | "exitCode" | "signalCode" | "kill">;

const killing = new WeakMap<TreeRoot, Promise<void>>();

/**
 * Whether the child still runs, or a kill of its tree does. The child is the first to go and Git Bash programs the
 * last, so a caller that took the child's exit for the end let PanCode exit before the kill had reached them.
 */
export function win32TreeAlive(child: ChildProcess): boolean {
	return killing.has(child) || (child.exitCode === null && child.signalCode === null);
}

/**
 * Kill a command and all it started. `taskkill /T` follows Windows parent ids, which a Git Bash program loses: bash
 * forks, the fork starts the program and exits, so `sleep`, `tail -f` or `make` outlived the command and held its
 * pipes. Git Bash's own `ps` still knows the family. Always forced, because a console program has no window to take the
 * polite request; `signal` goes to the child alone, when taskkill.exe cannot be started.
 */
export function killWin32ProcessTree(child: TreeRoot, signal: NodeJS.Signals, commandId?: string): Promise<void> {
	const kill = killTree(child, signal, commandId).finally(() => {
		if (killing.get(child) === kill) killing.delete(child);
	});
	killing.set(child, kill);
	return kill;
}

/** Ends what is left of finished commands whose id starts with `commandId`. */
export async function killWin32Leftovers(commandId: string): Promise<void> {
	await killTree({ pid: undefined, exitCode: 0, signalCode: null, kill: () => false }, "SIGKILL", commandId);
}

async function killTree(child: TreeRoot, signal: NodeJS.Signals, commandId: string | undefined): Promise<void> {
	const bash = bashShellPath();
	const tools = bash === null ? null : path.dirname(bash);
	const runs = () => child.exitCode === null && child.signalCode === null;
	let table = tools !== null && runs() ? await gitBashTable(tools) : [];
	const named = async (): Promise<number[]> => {
		if (tools === null || commandId === undefined) return [];
		table = await gitBashTable(tools);
		return (await rowsOfCommand(tools, commandId, table)).map((row) => row[3] as number);
	};
	// Asked after the wait: Windows gives the pid of a child that has exited to the next program, which can be the user's.
	const pid = runs() ? child.pid : undefined;
	const roots = pid !== undefined ? [pid] : await named();
	const known = new Set(roots);
	let doomed = [...roots, ...gitBashFamily(table, known)];
	while (doomed.length > 0) {
		for (const each of doomed) known.add(each);
		const said = await toolOutput("taskkill.exe", [...doomed.flatMap((each) => ["/PID", String(each)]), "/T", "/F"]);
		if (said === null) return void child.kill(signal);
		// Each line names the process it ended first, in every language, then its parent, which can be PanCode itself.
		for (const line of said.matchAll(/^\D*(\d+)/gmu)) if (Number(line[1]) !== process.pid) known.add(Number(line[1]));
		doomed = gitBashFamily(table, known);
		// What started after the table was read is in no list but carries the command id.
		if (doomed.length === 0) doomed = (await named()).filter((each) => !known.has(each));
	}
}
