// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync } from "node:fs";
import { canonicalProjectRoot } from "../../core/project-root.js";
import { isSafeId } from "../../core/safe-id.js";
import { readSessionMeta } from "../../engine/session.js";
import { liveSessionView, ownerOnThisHost } from "../../lib/heartbeat/heartbeat.js";
import { UserTasksStoreError } from "./store.js";

/** Where the session works, from its live record or, once it saved a turn, its metadata; null when there is no such session. */
function sessionCwd(id: string): string | null {
	const live = liveSessionView(id);
	if (live !== null && ownerOnThisHost(live) !== "gone") return live.record.cwd;
	try {
		return readSessionMeta(id).cwd;
	} catch {
		// Neither open nor saved, or its metadata cannot be read, so no terminal can resume it.
		return null;
	}
}

/**
 * Refuse a hand to a session that never reads this project's inbox, where the task would wait unseen. A session whose
 * recorded directory is gone (a moved project, a deleted worktree) passes: it can be resumed here, and a directory
 * that is gone names no project to compare.
 */
export function assertHandTarget(cwd: string, sessionId: string): void {
	const recorded = isSafeId(sessionId) ? sessionCwd(sessionId) : null;
	if (recorded === null || (existsSync(recorded) && canonicalProjectRoot(recorded) !== canonicalProjectRoot(cwd)))
		throw new UserTasksStoreError(
			"not_found",
			`this project has no session ${sessionId}; 'pancode session list' shows the open ones and 'pancode session history' the saved ones, by full id`,
		);
}
