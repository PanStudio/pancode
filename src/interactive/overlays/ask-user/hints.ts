// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { getKeybindings, type TUI } from "../../../engine/tui.js";
import type { AskUserAnswer, AskUserQuestion } from "../../../tools/ask-user.js";
import { islandButtons } from "../../decision-island.js";
import { type EscapeLayers, escapeHintEntry } from "../../escape-layers.js";
import { formatKeyLabel } from "../../keybinding-manager.js";
import { GLYPH, pancodeTheme } from "../../theme/index.js";
import { decisionKeys, type StoneAsk } from "../../theme/stone.js";
import { type QuestionState, SEP } from "../ask-user-model.js";

/** With no room on the row of keys, the Other row is the last place the option keys can be named. */
export const OTHER_POINTER_ALL_KEYS = `[t]${SEP}[+] note${SEP}[?] details`;
export const OTHER_ROW_ALL_KEYS_MIN_WIDTH = 38;

interface AskUserHintState {
	readonly phase: "waiting" | "asking" | "closed";
	readonly index: number;
	readonly questions: ReadonlyArray<AskUserQuestion>;
	readonly states: ReadonlyArray<QuestionState>;
	readonly history: ReadonlyArray<AskUserAnswer>;
	readonly confirmation: boolean;
	readonly ledgerExpanded: boolean;
	readonly deps: { readonly tui?: TUI };
	currentQuestion(): AskUserQuestion | null;
	currentState(): QuestionState | null;
	escapeLayers(): EscapeLayers;
}

/** Earlier rounds first, then this round's answered siblings. */
export function ledgerEntries(
	ctx: Pick<AskUserHintState, "history" | "questions" | "phase" | "states" | "index">,
): Array<{ label: string; answer: string }> {
	const entries: Array<{ label: string; answer: string }> = [];
	ctx.history.forEach((answer, index) => {
		entries.push({ label: `${index + 1}.`, answer: answer.answer });
	});
	// A sent round's answers are already in the history; its question states only count while it is still open.
	if (ctx.questions.length > 1 && ctx.phase === "asking") {
		ctx.states.forEach((state, index) => {
			const answer = state.answer.trim();
			if (answer.length > 0 && index !== ctx.index) entries.push({ label: `Q${index + 1}`, answer });
		});
	}
	return entries;
}

export function scrollIndicator(above: number, total: number, viewRows: number): string {
	const below = Math.max(0, total - viewRows - above);
	const parts: string[] = [];
	if (above > 0) parts.push(`${GLYPH.up} ${above} more`);
	if (below > 0) parts.push(`${GLYPH.down} ${below} more`);
	parts.push("PgUp/PgDn");
	return parts.join("  ");
}

/**
 * The question's one row of keys, which is the card's last: the answer, what the list or the field takes, the way out,
 * and at the right what else this question has now. The most guessable of those give way first, and `t`, `+` and `?`
 * then stand on the Other row.
 */
export function keyRow(ctx: AskUserHintState, width: number): string {
	const { enter, esc } = answerWords(ctx);
	const question = ctx.currentQuestion();
	const entry = (key: string, word: string) => ({ key, label: [word, word] as const });
	const text = ctx.currentState()?.mode === "text";
	const free = question?.fixedChoices !== true;
	const newLine = formatKeyLabel(getKeybindings().getKeys("tui.input.newLine")[0], "Ctrl+J");
	const reading = [
		...(text
			? ctx.deps.tui
				? [{ key: newLine, verb: "newline" }]
				: []
			: [
					{ key: GLYPH.upDown, verb: "move" },
					{ key: "?", verb: "details" },
					...(ledgerEntries(ctx).length > 0 ? [{ key: "a", verb: ctx.ledgerExpanded ? "hide answers" : "answers" }] : []),
					...(free
						? [
								{ key: "+", verb: "note" },
								{ key: "t", verb: "other" },
							]
						: []),
				]),
		...(ctx.questions.length > 1 ? [{ key: "Tab", verb: "question" }] : []),
	];
	const entries = [
		entry("Enter", enter),
		...(!text && question?.multi_select === true ? [entry("Space", "toggle")] : []),
		entry("Esc", esc),
	];
	return islandButtons(pancodeTheme(), entries, "info", reading, width).join("");
}

/** What Enter and Esc do now, in the words the card and the footer share. */
function answerWords(ctx: AskUserHintState): { enter: string; esc: string } {
	const esc = escapeHintEntry(ctx.escapeLayers());
	const answered = Boolean(ctx.currentState()?.answer.trim());
	return { enter: ctx.confirmation ? "choose" : answered ? "replace" : "answer", esc: esc?.short ?? "cancel" };
}

/** The key that takes the answer and the one that leaves, for the footer. */
export function askKeys(ctx: AskUserHintState): StoneAsk["keys"] {
	const { enter, esc } = answerWords(ctx);
	return decisionKeys(ctx.currentQuestion() === null ? null : enter, esc);
}
