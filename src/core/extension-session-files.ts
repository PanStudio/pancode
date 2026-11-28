// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Where extensions keep per-session files under the state directory, and the two lifecycle steps the session domain
 * takes on them: a fork inherits the parent's pinned context blocks, and removing a session removes its pinned blocks,
 * its dock frame and taps, and each extension's session key-value state and its open workspace.
 */

import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { sha256Hex } from "./hash.js";
import { safeResourceBackupPath, safeResourceWrite } from "./safe-resource-write.js";

/** One pinned-context file per session; the id is hashed so it cannot escape the directory. */
export function pinnedContextFile(stateDir: string, sessionId: string): string {
	const stem = sha256Hex(sessionId);
	return path.join(stateDir, "extensions", ".pinned", `${stem}.json`);
}

/** Hash session ids so they cannot escape the dock directory; null has its own namespace. */
export function extensionDockPaths(stateDir: string, sessionId: string | null): { frameFile: string; tapFile: string } {
	const stem = sha256Hex(JSON.stringify(sessionId));
	const dir = path.join(stateDir, "extensions", ".dock");
	return { frameFile: path.join(dir, `${stem}.json`), tapFile: path.join(dir, `${stem}.taps`) };
}

export interface ExtensionDataPaths {
	/** The directory the manifest's `store` write root names. */
	storeDir: string;
	storeFile: string;
	/** Null when no session exists, as in `extensions run`; state is then held in memory only. */
	stateFile: string | null;
}

export function extensionDataPaths(
	stateDir: string,
	extensionId: string,
	sessionId: string | null,
): ExtensionDataPaths {
	const root = path.join(stateDir, "extensions", extensionId);
	return {
		storeDir: path.join(root, "files"),
		storeFile: path.join(root, "store.json"),
		stateFile: sessionId === null ? null : path.join(root, "sessions", `${encodeURIComponent(sessionId)}.json`),
	};
}

/** One `<encoded session id>.json` per session that opened an extension workspace. */
export function sessionWorkspacesDir(stateDir: string): string {
	return path.join(stateDir, "extension-workspaces");
}

export function sessionWorkspaceFile(stateDir: string, sessionId: string): string {
	return path.join(sessionWorkspacesDir(stateDir), `${encodeURIComponent(sessionId)}.json`);
}

/**
 * Give a forked session the parent's current pinned blocks: they are the
 * extensions' state for this line of work, and the fork's copied transcript
 * still shows them. Best effort; a fork never fails over its pins.
 */
export function inheritPinnedContext(stateDir: string, parentSessionId: string, childSessionId: string): void {
	try {
		const source = pinnedContextFile(stateDir, parentSessionId);
		if (!existsSync(source)) return;
		safeResourceWrite(pinnedContextFile(stateDir, childSessionId), readFileSync(source, "utf8"));
	} catch {
		// The fork starts without pins, as it did before; the next hook that pins sets them again.
	}
}

/** Remove what extensions kept for a deleted session. Best effort; the session is already gone. */
export function forgetExtensionSessionState(stateDir: string, sessionId: string): void {
	const dock = extensionDockPaths(stateDir, sessionId);
	const files = [
		pinnedContextFile(stateDir, sessionId),
		dock.frameFile,
		dock.tapFile,
		sessionWorkspaceFile(stateDir, sessionId),
	];
	let extensionIds: string[] = [];
	try {
		extensionIds = readdirSync(path.join(stateDir, "extensions"), { withFileTypes: true })
			.filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
			.map((entry) => entry.name);
	} catch {
		// No extension has written state yet.
	}
	for (const extensionId of extensionIds) {
		const stateFile = extensionDataPaths(stateDir, extensionId, sessionId).stateFile;
		if (stateFile !== null) files.push(stateFile, safeResourceBackupPath(stateFile));
	}
	for (const file of files) {
		try {
			rmSync(file, { force: true });
		} catch {
			// An undeletable file stays; it is never read for another session.
		}
	}
}
