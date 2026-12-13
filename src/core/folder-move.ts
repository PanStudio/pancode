// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * Ledger entry written when a conversation forks into another folder (`/cwd` or Fork here),
 * so the next turn can tell the model that earlier relative paths belong to the old folder (#31).
 */
const FOLDER_MOVE_CUSTOM_TYPE = "pancode.folder-move";

export function folderMoveEntry(
	from: string,
	to: string,
	parentTurnId: string | null,
): {
	kind: "custom";
	customType: string;
	parentTurnId: string | null;
	display: false;
	data: { from: string; to: string };
} {
	return {
		kind: "custom",
		customType: FOLDER_MOVE_CUSTOM_TYPE,
		parentTurnId,
		display: false,
		data: { from, to },
	};
}

/**
 * Returns the newest folder-move record when no message entry follows it in file order (#31).
 * Stopping at the first message from the end ensures the model reminder fires at most once,
 * whichever boot path opens the forked session.
 */
export function pendingFolderMove(
	entries: ReadonlyArray<{ kind: string; customType?: string; data?: unknown }>,
): { from: string; to: string } | null {
	for (let i = entries.length - 1; i >= 0; i -= 1) {
		const entry = entries[i];
		if (!entry) continue;
		if (entry.kind === "message") return null;
		if (entry.kind !== "custom" || entry.customType !== FOLDER_MOVE_CUSTOM_TYPE) continue;
		const data = entry.data;
		if (
			typeof data === "object" &&
			data !== null &&
			"from" in data &&
			"to" in data &&
			typeof data.from === "string" &&
			typeof data.to === "string" &&
			data.from.length > 0 &&
			data.to.length > 0
		) {
			return { from: data.from, to: data.to };
		}
	}
	return null;
}
