// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/** What Enter does with the composer's draft: run it, steer with it, or send it. */

import { parseSlashCommand } from "../../session-control/slash-commands.js";
import { parseEditorBashCommand } from "../editor-bash.js";

/**
 * A draft whose Enter is not a message: PanCode runs it, wherever a turn is. `text` is what Enter submits
 * (`getTextForSubmit`): a pasted `!` stays a prompt.
 */
export function draftOperator(text: string): "command" | "shell" | null {
	if (parseEditorBashCommand(text)) return "shell";
	if (!text.startsWith("/")) return null;
	const kind = parseSlashCommand(text).kind;
	return kind === "unknown" || kind === "empty" ? null : "command";
}
