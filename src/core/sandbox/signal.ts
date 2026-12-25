// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readFileSync } from "node:fs";

/**
 * Signals the process groups that hold a sandboxed command's payload.
 *
 * bubblewrap (`--unshare-pid --new-session`) runs the payload under an init
 * process in a new PID namespace and a new session, so the payload is not in
 * the process group of the launcher the caller spawned. Signalling only the
 * launcher's group reaches the outer bwrap, which dies at once; its
 * `--die-with-parent` then SIGKILLs the whole namespace, and the payload never
 * sees the SIGTERM it was meant to handle. The payload's groups are led by the
 * launcher's direct children, whose host PIDs Linux lists in
 * `/proc/<pid>/task/<pid>/children`. A launch with masks runs bwrap as the
 * child of a launcher shell first (bwrap.ts), so a child that leads no group
 * is looked through, two levels down at most.
 *
 * Until that init has a child, nothing of the command has run and nothing can
 * handle a signal, so the launch is killed instead. A TERM would only orphan
 * it: the init of a PID namespace ignores one, and bwrap arms
 * `--die-with-parent` there after it has started the payload.
 *
 * Returns true when a payload group was signalled or the launch killed, so the
 * caller can let the launcher exit on its own. Returns false where neither is
 * visible (not Linux, a kernel without the children file, the launcher is
 * gone), and the caller falls back to the launcher's group.
 */
export function signalSandboxPayload(launcherPid: number, signal: NodeJS.Signals): boolean {
	if (process.platform !== "linux") return false;
	const launched = childPids(launcherPid);
	if (launched === null) return false;
	const setup: number[] = [];
	if (signalPayloadGroups(launched, signal, 2, setup)) return true;
	// By pid as well: the init leaves the launcher's group shortly before it starts the payload.
	for (const target of [...setup, -launcherPid]) sent(target, "SIGKILL");
	return true;
}

/** Signals every group among `pids` that holds a payload, and notes in `setup` the processes seen without one. */
function signalPayloadGroups(pids: number[], signal: NodeJS.Signals, depth: number, setup: number[]): boolean {
	let signalled = false;
	for (const pid of pids) {
		const children = childPids(pid) ?? [];
		// A child that leads no group is bwrap under the launcher shell, whose own child leads the payload's.
		if (children.length > 0 && sent(-pid, signal)) signalled = true;
		else if (depth > 1 && signalPayloadGroups(children, signal, depth - 1, setup)) signalled = true;
		else setup.push(pid);
	}
	return signalled;
}

/** The children Linux lists for a process, or null when it is gone or the kernel has no such list. */
function childPids(pid: number): number[] | null {
	try {
		return readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8")
			.split(/\s+/u)
			.map(Number)
			.filter((child) => Number.isSafeInteger(child) && child > 1);
	} catch {
		return null;
	}
}

function sent(target: number, signal: NodeJS.Signals): boolean {
	try {
		process.kill(target, signal);
		return true;
	} catch {
		// ESRCH: it exited, or leads no group; EPERM: not ours.
		return false;
	}
}
