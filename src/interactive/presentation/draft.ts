// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/** What Enter does with the composer's draft: run it, steer with it, or send it. */

import { truncateToWidth } from "../../engine/tui.js";
import { parseSlashCommand } from "../../session-control/slash-commands.js";
import { parseEditorBashCommand, unguardPastedEditorOperator } from "../editor-bash.js";
import { parseEditorSteerMention, resolveSteerTarget } from "../editor-steer.js";
import type { ComposerKeyContext } from "../footer/key-hints.js";
import type { InteractivePresentationDeps } from "../interactive-presentation.js";
import { GLYPH } from "../theme/index.js";

/**
 * A draft whose Enter is not a message: PanCode runs it, wherever a turn is. `text` is what Enter submits
 * (`getTextForSubmit`): a pasted `!` stays a prompt, and a slash command reads through the paste envelope.
 */
export function draftOperator(text: string): "command" | "shell" | null {
	if (parseEditorBashCommand(text)) return "shell";
	const kind = parseSlashCommand(unguardPastedEditorOperator(text).trim()).kind;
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
	const text = unguardPastedEditorOperator(submitted);
	const empty = text.trim().length === 0;
	if (parseEditorBashCommand(submitted)) {
		if (streaming || localShell) return "shell-refused";
		return holding ? "hold" : "send-shell";
	}
	if (!empty) {
		const trimmed = text.trim();
		const parsed = parseSlashCommand(trimmed);
		if (parsed.kind !== "unknown" && parsed.kind !== "empty") {
			const name = truncateToWidth(trimmed.split(/\s+/u)[0] ?? "", 24, GLYPH.ellipsis, false);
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

export function willEnterSteerActiveWork(deps: InteractivePresentationDeps, text: string): boolean {
	const trimmed = text.trim();
	if (trimmed.length === 0 || parseEditorBashCommand(text)) return false;
	const mention = parseEditorSteerMention(trimmed);
	if (mention) {
		let running: Array<{ runId: string; agentId: string }> = [];
		try {
			running = deps.dispatch.snapshot().running.map((run) => ({ runId: run.runId, agentId: run.agentId }));
		} catch {
			running = [];
		}
		if (running.length > 0) return resolveSteerTarget(mention.target, running).kind === "match";
	}
	return parseSlashCommand(trimmed).kind === "unknown";
}
