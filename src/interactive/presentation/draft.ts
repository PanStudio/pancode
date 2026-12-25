// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/** What Enter does with the composer's draft: run it, steer with it, or send it. */

import { truncateToWidth } from "../../engine/tui.js";
import { parseSlashCommand } from "../../session-control/slash-commands.js";
import type { TurnPhase } from "../../session-control/turn-state.js";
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
	turn: TurnPhase["kind"],
	localShell: boolean,
	runsCommand: (token: string) => boolean = () => false,
): ComposerKeyContext {
	const empty = submitted.length === 0;
	const streaming = turn === "streaming";
	if (parseEditorBashCommand(submitted)) {
		if (turn === "settling" && !localShell) return "shell-settling";
		return turn !== "idle" || localShell ? "shell-refused" : "send-shell";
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
	if (turn === "preparing") return empty ? "hold-empty" : "hold";
	// Enter replaces the continuation a countdown is waiting for; an empty composer still names the key that stops it.
	if (turn === "waiting" && empty) return "hold-empty";
	if (localShell) return "shell";
	return empty ? "idle" : "send";
}
