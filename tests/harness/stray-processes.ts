// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Processes a test left running, found by the environment they inherited and killed.
 *
 * A process PanCode starts detached, in a session of its own, outlives a
 * PanCode that a test SIGKILLs and keeps running after the test deletes the
 * home it was started from. Once PanCode is gone nothing in the process tree
 * leads back to the test, but every process PanCode starts carries the
 * environment it was given, so a test's scratch home, or the run root, in
 * `/proc/<pid>/environ` names the test that owns it.
 *
 * Linux only. Elsewhere no unprivileged interface reads another process's
 * environment, and these find nothing.
 */
import { readdirSync, readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

export interface StrayProcess {
	readonly pid: number;
	readonly argv: readonly string[];
	/** Start time in clock ticks since boot (stat field 22): with the pid, the process's identity. */
	readonly startTime: string;
}

/**
 * Every process of this user whose environment holds `name=value`, other than
 * this one and its live children. Those are the caller's own: the runner's
 * esbuild service carries the run root, and a process a test abandoned has lost
 * the parent that started it by the time anyone looks.
 */
function processesCarrying(name: string, value: string): StrayProcess[] {
	if (process.platform !== "linux" || value.length === 0) return [];
	const needle = `${name}=${value}`;
	const found: StrayProcess[] = [];
	for (const entry of readdirSync("/proc")) {
		if (!/^\d+$/u.test(entry) || Number(entry) === process.pid) continue;
		let environ: string[];
		let argv: string[];
		let parent: number;
		let startTime: string;
		try {
			environ = readFileSync(`/proc/${entry}/environ`, "utf8").split("\0");
			argv = readFileSync(`/proc/${entry}/cmdline`, "utf8").split("\0").filter(Boolean);
			// The command name in field 2 may hold spaces and parentheses; the parent pid follows the last ")".
			const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
			const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
			parent = Number(fields[1]);
			startTime = fields[19] ?? "";
		} catch {
			// Another user's process, or one that exited during the scan.
			continue;
		}
		if (parent === process.pid || !environ.includes(needle)) continue;
		found.push({ pid: Number(entry), argv, startTime });
	}
	return found;
}

/**
 * SIGKILL every process whose environment holds `name=value`, once. Call it after the
 * process the test started has exited, so nothing is left to start another.
 * Returns what it killed.
 */
export function reapProcessesCarrying(name: string, value: string): StrayProcess[] {
	const strays = processesCarrying(name, value);
	for (const stray of strays) {
		try {
			process.kill(stray.pid, "SIGKILL");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
		}
	}
	return strays;
}

/** State and start time of `pid`, or null once it is gone. */
function statOf(pid: number): { state: string; startTime: string } | null {
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
		return { state: fields[0] ?? "", startTime: fields[19] ?? "" };
	} catch {
		return null;
	}
}

/** Whether `pid` still runs. A zombie has exited; only its parent's wait is missing. */
export function processAlive(pid: number): boolean {
	const stat = statOf(pid);
	return stat !== null && stat.state !== "Z";
}

/** Whether `stray` itself still runs, and its pid has not been handed to a newer process. */
function stillRunning(stray: StrayProcess): boolean {
	const stat = statOf(stray.pid);
	return stat !== null && stat.state !== "Z" && stat.startTime === stray.startTime;
}

async function waitForExit(strays: readonly StrayProcess[], timeoutMs: number): Promise<StrayProcess[]> {
	const deadline = Date.now() + timeoutMs;
	let alive = strays.filter(stillRunning);
	while (alive.length > 0 && Date.now() < deadline) {
		await sleep(25);
		alive = alive.filter(stillRunning);
	}
	return alive;
}

/**
 * SIGKILL every process whose environment holds `name=value` and wait until
 * each has exited. Throws when a process survives SIGKILL, so a test cannot
 * delete a home that a process still runs in. Returns what it found.
 */
export async function stopProcessesCarrying(name: string, value: string): Promise<StrayProcess[]> {
	const strays = processesCarrying(name, value);
	if (strays.length === 0) return strays;
	// A process shutting down may still start a child, so scan again after each
	// round until a scan comes back empty.
	const seen = new Map(strays.map((stray) => [stray.pid, stray]));
	let round = strays;
	for (let attempt = 0; round.length > 0; attempt++) {
		for (const stray of round) {
			seen.set(stray.pid, stray);
			// Checked against the start time so a pid reused while this waited is never signalled.
			if (!stillRunning(stray)) continue;
			try {
				process.kill(stray.pid, "SIGKILL");
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
			}
		}
		const survivors = await waitForExit(round, 5_000);
		if (survivors.length > 0)
			throw new Error(
				`processes carrying ${name}=${value} outlived SIGKILL: ${survivors.map((stray) => stray.pid).join(", ")}`,
			);
		round = processesCarrying(name, value).filter(stillRunning);
		if (round.length > 0 && attempt === 4)
			throw new Error(`processes carrying ${name}=${value} kept starting: ${round.map((stray) => stray.pid).join(", ")}`);
	}
	return [...seen.values()];
}
