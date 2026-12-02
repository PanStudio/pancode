// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The exit handshake between a PanCode hosted in its private pane host and the
 * launcher that owns the terminal.
 *
 * Kept apart from the launcher so the PanCode in the pane loads these few lines
 * on its way out and nothing else from the hosting code.
 *
 * The marker is named after the host's own socket. Both sides already know
 * that path, the launcher because it chose it and the pane because herdr
 * hands every pane `HERDR_SOCKET_PATH`, so they agree on it without a variable
 * of PanCode's own having to survive the pane host's environment, and on either
 * platform layout (src/domains/panes/workspace/platform.ts).
 */

import { lstatSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { sha256Hex } from "../../../core/hash.js";
import { isInsidePancodePaneHost, isPancodeHostSocket } from "../../../core/pane-host-socket.js";
import { processBirthToken } from "../../../core/process-identity.js";
import { pancodeStateDir } from "../../../core/xdg.js";
import { heldExitSummary } from "./exit-summary-handoff.js";

/**
 * Every pane host PanCode starts is named with this prefix and a hash, and PanCode
 * acts on no host without both. The bare name `pancode` is deliberately
 * not matched: a session by that name is somebody's own, and is never
 * attached to or stopped.
 */
export const WORKSPACE_SESSION_PREFIX = "pancode-";

/**
 * The host for one project and PanCode state root. herdr keeps focus per
 * server, so two projects sharing a host would share one view, and keys typed
 * in one terminal would land in the other project's PanCode. The directory is
 * resolved first, so a symlinked path reaches the same host as the directory
 * it names, and a second worktree, being a different directory, gets its own.
 *
 * One folder has a few ordered slots, so a second terminal in the same folder
 * gets its own host instead of sharing the first one's view.
 */
export const WORKSPACE_HOST_SLOTS = 4;

export function workspaceSessionFor(cwd: string, slot = 0): { session: string; cwd: string } {
	const canonical = realpathSync(cwd);
	const state = realpathSync(pancodeStateDir());
	return {
		session: `${WORKSPACE_SESSION_PREFIX}${sha256Hex(JSON.stringify([state, canonical, slot])).slice(0, 12)}`,
		cwd: canonical,
	};
}

/** The session name a PanCode host socket belongs to, or null for any other socket. */
export function pancodeHostSessionOf(socketPath: string | undefined): string | null {
	if (!isPancodeHostSocket(socketPath)) return null;
	const normalized = socketPath.replace(/\\/gu, "/");
	const name = basename(normalized);
	return name === "herdr.sock" ? basename(dirname(normalized)) : name.slice(0, -".sock".length);
}

/** `<socket path without .sock>.exit-`: every marker of one host starts with this. */
export function exitMarkerStem(socketPath: string): string {
	return `${socketPath.endsWith(".sock") ? socketPath.slice(0, -".sock".length) : socketPath}.exit-`;
}

export function exitMarkerPath(socketPath: string, paneId: string): string {
	return `${exitMarkerStem(socketPath)}${paneId.replace(/[^A-Za-z0-9_-]/gu, "_")}`;
}

/** `<socket path without .sock>.pid-`: records the hosted PanCode's pid and birth token beside its exit marker. */
export function workspacePidStem(socketPath: string): string {
	return `${socketPath.endsWith(".sock") ? socketPath.slice(0, -".sock".length) : socketPath}.pid-`;
}

function workspacePidPath(socketPath: string, paneId: string): string {
	return `${workspacePidStem(socketPath)}${paneId.replace(/[^A-Za-z0-9_-]/gu, "_")}`;
}

/** Record the hosted PanCode process so ending the workspace can stop it cleanly before tearing down the pane. */
export function markWorkspacePid(env: NodeJS.ProcessEnv = process.env): void {
	const paneId = env.HERDR_PANE_ID;
	if (!isInsidePancodePaneHost(env) || !paneId) return;
	const target = workspacePidPath(env.HERDR_SOCKET_PATH, paneId);
	const staged = `${target}.${process.pid}.tmp`;
	const value = `${process.pid}:${processBirthToken() ?? ""}`;
	try {
		writeFileSync(staged, value, { mode: 0o600 });
		renameSync(staged, target);
	} catch {
		rmSync(staged, { force: true });
	}
}

/** Read the hosted PanCode's pid and birth token for `paneId`, or null when absent or invalid. */
export function readWorkspacePid(
	socketPath: string,
	paneId: string,
): { pid: number; birthToken: string | null } | null {
	try {
		const raw = readFileSync(workspacePidPath(socketPath, paneId), "utf8").trim();
		const match = /^(\d+):(.*)$/u.exec(raw);
		if (match === null) return null;
		const pid = Number(match[1]);
		if (!Number.isSafeInteger(pid) || pid <= 0) return null;
		return { pid, birthToken: match[2] || null };
	} catch {
		return null;
	}
}

/** A marker larger than this is not an exit summary PanCode wrote, and is not printed. */
const EXIT_SUMMARY_MAX_BYTES = 256 * 1024;
/** How much of the pane's stderr a failed exit hands to the launcher, and how many of its last lines. */
const FAILURE_TAIL_CHARS = 4096;
const FAILURE_LINES = 3;
const FAILURE_HEADER = "pancode-failure:";

let failureTail = "";

/**
 * Called by a PanCode that is starting in a hosted pane. A boot that fails prints its cause on the pane's stderr,
 * and the pane closes with the workspace, so the launcher would report only an exit code. This keeps the last
 * few kilobytes written to `stream` for a failed exit's marker.
 */
export function captureFailureForLauncher(stream: { write: (...args: never[]) => boolean } = process.stderr): void {
	failureTail = "";
	const original = stream.write.bind(stream) as (...args: unknown[]) => boolean;
	stream.write = ((chunk: unknown, ...rest: unknown[]): boolean => {
		const text =
			typeof chunk === "string" ? chunk : chunk instanceof Uint8Array ? Buffer.from(chunk).toString("utf8") : "";
		failureTail = (failureTail + text).slice(-FAILURE_TAIL_CHARS);
		return original(chunk, ...rest);
	}) as typeof stream.write;
}

function failureLines(): string | null {
	// biome-ignore lint/suspicious/noControlCharactersInRegex: strips terminal colour codes
	const plain = failureTail.replace(/\u001b\[[0-9;?]*[A-Za-z]/gu, "");
	const lines = plain
		.split(/\r?\n/u)
		.map((line) => line.trim())
		.filter((line) => line.length > 0);
	return lines.length === 0 ? null : lines.slice(-FAILURE_LINES).join("\n");
}

/**
 * Called by a PanCode that is exiting. Inside PanCode's own host it tells
 * the launcher that owns the terminal that this pane is done; anywhere else it
 * does nothing. The marker's content is the exit summary this PanCode printed in
 * its pane (exit-summary-handoff.ts), which the launcher prints in the
 * operator's terminal after the host is gone. It is staged and renamed into
 * place, so the launcher never sees a marker whose summary is half written.
 */
export function markWorkspaceExit(env: NodeJS.ProcessEnv = process.env, exitCode = 0): void {
	const paneId = env.HERDR_PANE_ID;
	if (!isInsidePancodePaneHost(env) || !paneId) return;
	rmSync(workspacePidPath(env.HERDR_SOCKET_PATH, paneId), { force: true });
	const marker = exitMarkerPath(env.HERDR_SOCKET_PATH, paneId);
	const failure = exitCode === 0 ? null : failureLines();
	const header =
		(exitCode === 0 ? "" : `pancode-exit:${exitCode}\n`) +
		(failure === null ? "" : `${FAILURE_HEADER}${JSON.stringify(failure)}\n`);
	// Sanitized pane ids hold no dot, so the staged name is never another pane's marker.
	const staged = `${marker}.${process.pid}.tmp`;
	try {
		writeFileSync(staged, `${header}${heldExitSummary() ?? ""}`, { mode: 0o600 });
		renameSync(staged, marker);
		return;
	} catch {
		rmSync(staged, { force: true });
	}
	try {
		writeFileSync(marker, header, { mode: 0o600 });
	} catch {
		// The launcher then leaves the workspace open, which is the safe side.
	}
}

/**
 * The exit status, summary and, for a failed exit, the pane's last stderr lines a marker carries, or null when
 * it is invalid. Read by the launcher before it deletes the marker with the workspace.
 */
export function readWorkspaceExitResult(
	marker: string,
): { exitCode: number; summary: string | null; failure?: string } | null {
	try {
		const stat = lstatSync(marker);
		if (!stat.isFile() || stat.size > EXIT_SUMMARY_MAX_BYTES) return null;
		const raw = readFileSync(marker, "utf8");
		const header = /^pancode-exit:(\d+)\n/u.exec(raw);
		const exitCode = header ? Number(header[1]) : 0;
		if (exitCode > 255) return null;
		let rest = header ? raw.slice(header[0].length) : raw;
		let failure: string | undefined;
		if (header && rest.startsWith(FAILURE_HEADER)) {
			const end = rest.indexOf("\n");
			const parsed: unknown = JSON.parse(rest.slice(FAILURE_HEADER.length, end < 0 ? undefined : end));
			if (typeof parsed === "string") failure = parsed;
			rest = end < 0 ? "" : rest.slice(end + 1);
		}
		return { exitCode, summary: rest || null, ...(failure !== undefined ? { failure } : {}) };
	} catch {
		return null;
	}
}

/**
 * Called by a PanCode that is starting in a hosted pane. A marker already there
 * belongs to an earlier PanCode in the same pane, and left in place it would make
 * the next launcher on this host hang up the moment it attached.
 */
export function clearWorkspaceExit(env: NodeJS.ProcessEnv = process.env): void {
	const paneId = env.HERDR_PANE_ID;
	if (!isInsidePancodePaneHost(env) || !paneId) return;
	rmSync(exitMarkerPath(env.HERDR_SOCKET_PATH, paneId), { force: true });
}
