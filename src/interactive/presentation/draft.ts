// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/** What Enter does with the composer's draft: run it, steer with it, or send it. */

import { truncateToWidth } from "../../engine/tui.js";
import { parseSlashCommand } from "../../session-control/slash-commands.js";
import { parseEditorBashCommand } from "../editor-bash.js";
import type { ComposerKeyContext } from "../footer/key-hints.js";
import { GLYPH } from "../theme/index.js";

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

/** What Enter does with this draft, for the hint row, read from the text Enter submits. An empty composer has nothing to say about Enter. */
export function draftKeyContext(
	submitted: string,
	streaming: boolean,
	holding: boolean,
	localShell: boolean,
	runsCommand: (token: string) => boolean = () => false,
): ComposerKeyContext {
	const empty = submitted.length === 0;
	if (parseEditorBashCommand(submitted)) {
		if (streaming || localShell) return "shell-refused";
		return holding ? "hold" : "send-shell";
	}
	if (submitted.startsWith("/")) {
		const parsed = parseSlashCommand(submitted);
		if (parsed.kind !== "unknown" && parsed.kind !== "empty") {
			const name = truncateToWidth(submitted.split(/\s+/u, 1)[0] ?? "", 24, GLYPH.ellipsis, false);
			if (parsed.kind === "usage-error") return `usage:${name}`;
			// The parser knows only built-in commands; an installed extension's command runs too, and saying
			// Enter only "checks" it read as if the command were not there.
			if (parsed.kind === "unknown-command" && !runsCommand(parsed.token)) return `check:${name}`;
			return streaming ? `run-command:${name}` : `command:${name}`;
		}
	}
	if (streaming) return empty ? "steer-empty" : "steer";
	if (holding) return empty ? "hold-empty" : "hold";
	if (localShell) return "shell";
	return empty ? "idle" : "send";
}
