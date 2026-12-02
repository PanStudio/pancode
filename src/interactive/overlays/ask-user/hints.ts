// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { DecisionPresentation } from "../../../domains/safety/decision-presentation.js";
import {
	getKeybindings,
	matchesKey,
	stripTerminalSequences,
	type TUI,
	visibleWidth,
	wrapTextWithAnsi,
} from "../../../engine/tui.js";
import type { AskUserAnswer, AskUserQuestion } from "../../../tools/ask-user.js";
import { type EscapeLayers, escapeHintEntry } from "../../escape-layers.js";
import { formatKeyLabel } from "../../keybinding-manager.js";
import { fitHintEntries, fitHintEntryList, type HintEntry } from "../../overlay-frame.js";
import { GLYPH, pancodeTheme } from "../../theme/index.js";
import type { ViewScrollAction } from "../../view/view-overlay.js";
import { type Mode, type QuestionState, SEP } from "../ask-user-model.js";

/** The key that moves between a round's questions, spelled once for the rail, the legend and the position row. */
export const MOVE_KEY = "Tab/Shift+Tab";
/** The key that moves between a question's options; the rail names it when it fits, and the option pointer stands in for it otherwise. */
const OPTION_MOVE_KEY = `${GLYPH.up}${GLYPH.down}`;

/** With no legend row at all, the Other row is the last place the option keys can be named. */
export const OTHER_POINTER_ALL_KEYS = `[t]${SEP}[n] note${SEP}[?] details`;
export const OTHER_ROW_ALL_KEYS_MIN_WIDTH = 38;

interface AskUserHintState {
	readonly phase: "waiting" | "asking" | "closed";
	readonly index: number;
	readonly questions: ReadonlyArray<AskUserQuestion>;
	readonly states: ReadonlyArray<QuestionState>;
	readonly history: ReadonlyArray<AskUserAnswer>;
	readonly confirmation: boolean;
	readonly presentation: DecisionPresentation;
	readonly questionOverflows: boolean;
	readonly ledgerExpanded: boolean;
	readonly railRoom: number;
	readonly deps: { readonly tui?: TUI };
	/** While a round's timer runs the island's edge names `?`, so the rail and the legend do not. */
	readonly countdown: object | null;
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

/** The key that moves between this round's questions, as the rail would name it; null with one question. */
export function moveKey(ctx: Pick<AskUserHintState, "questions">): string | null {
	if (ctx.questions.length <= 1) return null;
	// One spelling on every row and at every width: the rail, the legend and this pointer all say Tab/Shift+Tab,
	// which moves in a text field and in a list alike. The arrows still move in a list, unnamed.
	return `[${MOVE_KEY}]`;
}

/** The rail and the legend as plain text, to tell which keys they already name. */
export function keysOnScreen(ctx: AskUserHintState, legend: ReadonlyArray<string>): string {
	const rail = ctx.railRoom > 0 ? railHint(ctx, ctx.railRoom) : "";
	return stripTerminalSequences([rail, ...legend].join(" "));
}

/** The keys the rail cannot hold, so every control stays on screen when there is a row for it. */
export function renderKeyLegend(ctx: AskUserHintState, width: number, maxRows: number): string[] {
	if (ctx.railRoom <= 0) return [];
	const entries = railEntries(ctx);
	const kept = railKept(entries, ctx.railRoom);
	// The fit keeps entries from the end, so the keys with another home give way first:
	// the question's position row can point at the move key, and the count stands in for `a`.
	const givesWayFirst = (entry: HintEntry): boolean => entry.key === MOVE_KEY || entry.key === "a";
	// The option pointer already shows what the arrows do, so the move key never costs the body a legend row.
	const dropped = entries
		.filter((entry) => !kept.includes(entry) && entry.key !== OPTION_MOVE_KEY)
		.sort((left, right) => Number(givesWayFirst(right)) - Number(givesWayFirst(left)));
	if (dropped.length === 0) return [];
	const text = fitHintEntries(dropped, Math.max(1, width * maxRows - (maxRows - 1) * 8));
	return wrapTextWithAnsi(pancodeTheme().fg("keyboardHint", text), width).slice(0, maxRows);
}

export function scrollIndicator(above: number, total: number, viewRows: number): string {
	const below = Math.max(0, total - viewRows - above);
	const parts: string[] = [];
	if (above > 0) parts.push(`${GLYPH.up} ${above} more`);
	if (below > 0) parts.push(`${GLYPH.down} ${below} more`);
	parts.push("PgUp/PgDn");
	return parts.join("  ");
}

export function scrollAction(data: string, mode: Mode): ViewScrollAction | null {
	if (matchesKey(data, "pageUp")) return "page-up";
	if (matchesKey(data, "pageDown")) return "page-down";
	// Ctrl+U and Ctrl+D are line-kill and half-page in a text field, so they
	// stay with the input while one is focused.
	if (mode === "select" && matchesKey(data, "ctrl+u")) return "half-up";
	if (mode === "select" && matchesKey(data, "ctrl+d")) return "half-down";
	return null;
}

function hintEntries(ctx: AskUserHintState): { entries: HintEntry[]; esc: HintEntry } {
	const question = ctx.currentQuestion();
	const state = ctx.currentState();
	const esc = escapeHintEntry(ctx.escapeLayers()) ?? { key: "Esc", verb: "cancel interview", short: "cancel" };
	if (ctx.phase !== "asking" || !question || !state) return { entries: [], esc };
	const recordAnswer = ctx.confirmation
		? "choose"
		: (ctx.presentation.requiredActions.find((action) => action.id === "record-answer")?.label.toLowerCase() ??
			"record answer");
	// Back on an answered question, Enter swaps the answer rather than adding one.
	const record: HintEntry =
		state.answer.trim().length > 0
			? { key: "Enter", verb: "replace answer", short: "replace" }
			: { key: "Enter", verb: recordAnswer, short: recordAnswer.split(" ")[0] ?? recordAnswer };
	const scroll: HintEntry[] = ctx.questionOverflows ? [{ key: "PgUp/PgDn", verb: "scroll", critical: false }] : [];
	if (state.mode === "text") {
		const entries: HintEntry[] = [];
		if (ctx.deps.tui)
			entries.push({
				key: formatKeyLabel(getKeybindings().getKeys("tui.input.newLine")[0], "Ctrl+J"),
				verb: "newline",
				critical: false,
			});
		entries.push(...scroll);
		if (ctx.questions.length > 1) entries.push({ key: MOVE_KEY, verb: "question", critical: false });
		entries.push(record);
		return { entries, esc };
	}
	// Moving between options is the most guessable key, so it stands first among the extras and a narrow rail drops it first.
	const entries: HintEntry[] = [
		{ key: OPTION_MOVE_KEY, verb: "move", critical: false },
		...(ctx.countdown === null ? [{ key: "?", verb: "details" }] : []),
	];
	if (ledgerEntries(ctx).length > 0)
		entries.push(ctx.ledgerExpanded ? { key: "a", verb: "hide answers", short: "hide" } : { key: "a", verb: "answers" });
	if (question.fixedChoices !== true) {
		entries.push({ key: "n", verb: "note on option", short: "note" });
		entries.push({ key: "t", verb: "other answer", short: "other" });
	}
	entries.push(...scroll);
	// Tab moves between questions in the list and in the text field alike, so both rails name the same key.
	if (ctx.questions.length > 1) entries.push({ key: MOVE_KEY, verb: "question" });
	if (question.multi_select === true) entries.push({ key: "Space", verb: "toggle" });
	entries.push(record);
	return { entries, esc };
}

export function footerHint(ctx: AskUserHintState): string {
	const { entries, esc } = hintEntries(ctx);
	return fitHintEntries([...entries, esc], Number.POSITIVE_INFINITY);
}

/** The rail's order: the verb that records leads, and the way out closes it. */
function railEntries(ctx: AskUserHintState): HintEntry[] {
	const { entries, esc } = hintEntries(ctx);
	const record = entries.at(-1);
	if (!record) return [esc];
	return [record, ...entries.slice(0, -1), esc];
}

/** The shared rule lets the way out stand last, but a rail with room for one key here keeps the key that records. */
function railKept(entries: ReadonlyArray<HintEntry>, cells: number): HintEntry[] {
	const { kept } = fitHintEntryList(entries, cells);
	const primary = entries[0];
	return primary === undefined || kept.includes(primary) ? kept : [primary];
}

/** The rail hint for a rail of `cells`; the legend in the body draws what this drops. */
export function railHint(ctx: AskUserHintState, cells: number): string {
	const fitted = fitHintEntries(railKept(railEntries(ctx), cells), cells);
	const withDrag = `${fitted}${SEP}drag to select/copy`;
	return visibleWidth(withDrag) <= cells ? withDrag : fitted;
}
