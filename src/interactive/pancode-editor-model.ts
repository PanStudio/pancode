// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The composer's model: what the session tells the editor (`EditorChrome`), the mode that follows from it, the empty
 * prompt and permission keys each mode shows, and the shell and overlay rule words the rails fit. The editor in
 * `pancode-editor.ts` owns the keyboard, the dock and the painting.
 */

import { renderFakeCursor, truncateToWidth, visibleWidth } from "../engine/tui.js";
import type { TurnPhase } from "../session-control/turn-state.js";
import type { SuggestionGhostView } from "./suggestion-controller.js";
import { GLYPH } from "./theme/index.js";

// Since Pi 1.4 (4f2422c16) the Editor draws its cursor cell between zero-width
// markers the TUI resolves to reverse video only when it paints, so the composer
// finds the cursor by those markers rather than by an SGR sequence.
const FAKE_CURSOR_BLANK = renderFakeCursor(" ");
export const FAKE_CURSOR_START = FAKE_CURSOR_BLANK.slice(0, FAKE_CURSOR_BLANK.indexOf(" "));
const FAKE_CURSOR_END = FAKE_CURSOR_BLANK.slice(FAKE_CURSOR_START.length + 1);
const EMPTY_PROMPT = `Ask Panos${GLYPH.ellipsis}`;
// The status line owns the word `preparing`; the row tail and this line each say their own fact once.
const PREPARING_PROMPT = "PanCode has your prompt";
const COMPACTING_PROMPT = "PanCode is compacting the session context";

export interface EditorChrome {
	/** Actor name passed to a docked approval card's top rule. */
	getApprovalActor?: () => string;
	/** Whether a permission prompt owns the keyboard. */
	isAwaitingApproval?: () => boolean;
	/** True while focus is in the explicit steer composer under an open approval card. */
	isApprovalSteerFocused?: () => boolean;
	/** Asking agent for the open approval card so the steer rail addresses it. */
	getApprovalSteerTarget?: () => { kind: "main" } | { kind: "worker"; agentId: string; runId: string } | null;
	/** What the conversation is doing: whether Enter steers a run, or waits behind a prompt being prepared (#251). */
	getTurnPhase?: () => TurnPhase | null;
	/** The draft is a command or a shell line, which Enter never queues for the run. */
	getDraftOperator?: (text: string) => "command" | "shell" | null;
	/** The worker a draft's `@target` resolves to, by agent name, and whether it still waits for a slot; null when none. */
	getSteerRecipient?: (token: string) => { agentId: string; queued: boolean } | null;
}

/** Inline next-prompt ghost suggestion hooks wired onto `PancodeEditor` (#55). */
export interface EditorSuggestionChrome {
	/** Whether an inline ghost suggestion may currently be shown on the empty composer (#55). */
	canShowGhostSuggestion?: () => boolean;
	/** Active inline ghost suggestion view, or null when none is visible (#55). */
	getGhostSuggestion?: () => SuggestionGhostView | null;
	/** Accept the active inline ghost suggestion for editing only (never sends) (#55). */
	acceptGhostSuggestion?: () => string | null;
	/** Advance inline rotation to the next ghost suggestion path (#55). */
	rotateGhostSuggestion?: () => SuggestionGhostView | null;
	/** Called only when an actual composer draft mutation occurred (#55). */
	onDraftMutation?: () => void;
}

type ComposerMode = "MESSAGE" | "FOLLOW-UP" | "STEER" | "CONFIRM" | "PREPARING" | "COMPACTING";

/** Draft rows a decision card leaves visible under itself. */
export const APPROVAL_DRAFT_ROWS = 2;
export function composerMode(chrome: EditorChrome, willSteer: boolean): ComposerMode {
	if (chrome.isAwaitingApproval?.() ?? false) return "CONFIRM";
	const turn = chrome.getTurnPhase?.() ?? null;
	// A prompt PanCode is holding is not an idle composer.
	if (turn?.kind === "preparing") return turn.compacting ? "COMPACTING" : "PREPARING";
	if (turn?.kind !== "streaming") return "MESSAGE";
	return willSteer ? "STEER" : "FOLLOW-UP";
}

/** The line the empty composer shows for the mode it is in. */
export function emptyPromptFor(mode: ComposerMode): string {
	if (mode === "PREPARING") return PREPARING_PROMPT;
	if (mode === "COMPACTING") return COMPACTING_PROMPT;
	return EMPTY_PROMPT;
}

/** Quiet words after the cursor of an empty row, over its blank cells. */
export function renderEmptyPrompt(line: string, width: number, text: string, paint: (text: string) => string): string {
	const cursorAt = line.indexOf(FAKE_CURSOR_BLANK);
	if (cursorAt < 0) return line;
	const at = cursorAt + FAKE_CURSOR_BLANK.length;
	const prompt = truncateToWidth(text, Math.max(0, width - 1), GLYPH.ellipsis, false);
	return `${line.slice(0, at)}${paint(prompt)}${line.slice(at + visibleWidth(prompt))}`;
}

/** A draft row without its cursor cell's reverse video, while another surface has the keyboard. */
export function withoutFakeCursor(line: string): string {
	return line.replaceAll(FAKE_CURSOR_START, "").replaceAll(FAKE_CURSOR_END, "");
}

const MIN_GHOST_TEXT_CELLS = 4;

function ghostSuggestionPrefix(ghost: SuggestionGhostView): string {
	return `${ghost.label} ${ghost.position}/${ghost.total} ${GLYPH.sep} `;
}

/** True when `width` can show the inline suggestion label/position and non-empty dimmed text. */
export function canFitGhostSuggestion(ghost: SuggestionGhostView, width: number): boolean {
	const trimmed = ghost.text.trim();
	if (trimmed.length === 0) return false;
	const available = Math.max(0, width - 1);
	const prefixWidth = visibleWidth(ghostSuggestionPrefix(ghost));
	const neededText = Math.min(visibleWidth(trimmed), MIN_GHOST_TEXT_CELLS);
	return available >= prefixWidth + neededText;
}

/** An inline ghost suggestion: its compact label and position, then as much of its text as fits. */
export function ghostSuggestionText(ghost: SuggestionGhostView): string {
	return `${ghostSuggestionPrefix(ghost)}${ghost.text.trim()}`;
}
