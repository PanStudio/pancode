// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { pendingFolderMove } from "../../core/folder-move.js";
import type { MiddlewareHookRegistration } from "./runtime.js";
import type { MiddlewareEffect } from "./types.js";

const FOLDER_MOVE_REMINDER_REGISTRATION_ID = "observer.folder-move-reminder";

const NONE: ReadonlyArray<MiddlewareEffect> = [];

function folderMoveReminderMessage(from: string, to: string): string {
	return `[Folder] This conversation moved from ${from} to ${to}. Relative paths in earlier turns are relative to ${from}; the working folder is now ${to}.`;
}

/**
 * When the ledger ends with a folder-move record into the session's current folder and no message
 * follows it, tells the model the old and new working folders so it does not reuse earlier relative
 * paths against the new folder (#31). A session is skipped for good only once it shows no pending move:
 * a refused submit can take the note without sending it, so a pending move is checked again next turn,
 * and the committed turn's message then ends it. The folder check keeps an older move revived by a
 * historical /fork from naming the wrong folder.
 */
export function createFolderMoveReminderRegistration(deps: {
	sessionId: () => string | undefined;
	sessionCwd: () => string | undefined;
	readEntries: () => ReadonlyArray<{ kind: string; customType?: string; data?: unknown }>;
}): MiddlewareHookRegistration {
	const settled = new Set<string>();
	return {
		id: FOLDER_MOVE_REMINDER_REGISTRATION_ID,
		description: "once on the first turn after a folder move, tells the model the old and new folders",
		hooks: ["turn_start"],
		evidence: "ledger:folder-move@session",
		evaluate(): ReadonlyArray<MiddlewareEffect> {
			const id = deps.sessionId();
			if (!id || settled.has(id)) return NONE;
			let entries: ReadonlyArray<{ kind: string; customType?: string; data?: unknown }>;
			try {
				entries = deps.readEntries();
			} catch {
				return NONE;
			}
			const move = pendingFolderMove(entries);
			if (move === null || move.to !== deps.sessionCwd()) {
				settled.add(id);
				return NONE;
			}
			return [
				{
					kind: "inject_reminder",
					severity: "info",
					audience: "model",
					message: folderMoveReminderMessage(move.from, move.to),
				},
			];
		},
	};
}
