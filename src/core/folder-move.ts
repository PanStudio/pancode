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
