// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { formatCountdown } from "../../../core/format-time.js";
import { tierPolicy } from "../../../core/presentation-tier.js";
import {
	classifyDecisionPresentation,
	type DecisionPresentation,
	decisionFactsForAnswer,
} from "../../../domains/safety/decision-presentation.js";
import { wrapTextWithAnsi } from "../../../engine/tui.js";
import type { AskUserQuestion } from "../../../tools/ask-user.js";
import { recommendedOptionEscapes, recommendedOptionIndex } from "../../../tools/ask-user.js";
import { dotSep, GLYPH, type PancodeToken, pancodeTheme } from "../../theme/index.js";
import type { UnattendedCountdown } from "../../unattended-countdown.js";
import { questionHasOptions, SEP, wrapLabeledValue } from "../ask-user-model.js";

/**
 * The default title and border token for a local conversational answer.
 * Outward and other consequence tiers replace both values with their typed
 * presentation. All ask_user surfaces carry the same classified signal.
 */
export const DEFAULT_ASK_USER_PRESENTATION = classifyDecisionPresentation(decisionFactsForAnswer("local"));

/**
 * Under this width the timer sentence takes its narrow form (`unattendedOutcomeShort`). Full function is promised
 * from 44 columns (spec 2.3), so the source's full sentence holds at 44 and wider and only wraps.
 */
const NARROW_TIMER_WIDTH = 44;

interface AskUserPresentationState {
	readonly questions: ReadonlyArray<AskUserQuestion>;
	readonly presentation: DecisionPresentation;
	readonly countdown: UnattendedCountdown | null;
}

/** The operator's own choice: a timeout closes it unanswered and nothing is picked. */
function operatorOnly(state: Pick<AskUserPresentationState, "questions">): boolean {
	return state.questions.some((question) => question.operator_only === true);
}

/** A question whose recommended option leaves the workspace: the timeout declines it instead (bt-21). */
function escapes(state: Pick<AskUserPresentationState, "questions">): boolean {
	return state.questions.some(recommendedOptionEscapes);
}

function unattendedOutcome(state: Pick<AskUserPresentationState, "questions" | "presentation">): string {
	if (operatorOnly(state)) return "closes this choice unanswered";
	if (state.presentation.tier === "outward") return "declines this outward step";
	if (escapes(state)) {
		return state.questions.length === 1
			? "declines the step outside the workspace"
			: "declines the step outside the workspace and picks the other recommended options";
	}
	const withOptions = state.questions.filter(questionHasOptions).length;
	if (withOptions === 0) return "leaves this to PanCode's judgment";
	if (withOptions === state.questions.length) {
		return withOptions > 1 ? "picks the recommended option for each question" : "picks the recommended option";
	}
	return "picks each recommended option, or leaves it to PanCode's judgment";
}

/** The same outcome for one narrow row, with its subject: the choice itself when there is only one. */
function unattendedOutcomeShort(state: Pick<AskUserPresentationState, "questions" | "presentation">): string {
	if (operatorOnly(state)) return "it closes unanswered";
	if (state.presentation.tier === "outward" || (escapes(state) && state.questions.length === 1))
		return "PanCode declines";
	if (escapes(state)) return "PanCode declines the step outside the workspace";
	const only = state.questions.length === 1 ? state.questions[0] : undefined;
	if (only === undefined) return "PanCode picks each recommended option";
	const label = only.options?.[recommendedOptionIndex(only)]?.label;
	return label === undefined ? "PanCode decides" : `PanCode picks ${label}`;
}

/** The option this question's timeout would take, while a timer is part of the round. */
export function recommendedIndex(state: AskUserPresentationState, question: AskUserQuestion): number {
	if (state.countdown === null || state.presentation.tier === "outward" || question.operator_only === true) return -1;
	if (recommendedOptionEscapes(question)) return -1;
	const index = recommendedOptionIndex(question);
	const label = question.options?.[index]?.label ?? "";
	// A label that already says it needs no second word.
	return /\brecommended\b/iu.test(label) ? -1 : index;
}

/**
 * The timer row: time left and the automatic outcome while it runs, then a
 * held line that stays for the rest of the round, so the operator can tell a
 * paused timer from one that was never there. Nothing about it implies work.
 * It is the source's sentence for the case at hand, on one row where it fits
 * and wrapped under its mark where it does not; never cut, at any fit.
 */
export function renderCountdown(state: AskUserPresentationState, width: number, headers: boolean): string[] {
	const countdown = state.countdown;
	if (countdown === null) return [];
	if (countdown.state() === "held") {
		// The keys are the rail's; this row only says the clock stopped, which nothing else on screen says.
		return hangingRows(
			"annotation",
			GLYPH.phaseBlocked,
			headers ? `no time limit now${SEP}nothing is chosen until you answer` : "no time limit now",
			width,
		);
	}
	const left = countdown.remainingMs();
	if (left === null) return [];
	const remaining = formatCountdown(left);
	if (width < NARROW_TIMER_WIDTH) {
		return hangingRows(
			"warning",
			GLYPH.warn,
			`${remaining} left, then ${unattendedOutcomeShort(state)}. Any key holds.`,
			width,
		);
	}
	const sentence = operatorOnly(state)
		? `No answer in ${remaining} ${unattendedOutcome(state)}: nothing is chosen and the turn ends. Any key holds.`
		: `No answer in ${remaining} ${unattendedOutcome(state)} and PanCode continues. Any key holds.`;
	return hangingRows("warning", GLYPH.warn, sentence, width);
}

/** A marked sentence wrapped under its text, so a second row reads as the same statement. */
function hangingRows(role: PancodeToken, mark: string, text: string, width: number): string[] {
	const theme = pancodeTheme();
	const lead = `${mark} `;
	return wrapLabeledValue(lead, text, width).map((line) => theme.fg(role, line));
}

/**
 * Detailed shows every overlay's full detail inline (`pickerDetail`), so the
 * request facts sit on the card there without a key; compact and standard
 * keep them behind `?`.
 */
function requestFactsInline(): boolean {
	return tierPolicy().pickerDetail === "pane";
}

/** `?` flips the request facts at every tier; the tier only sets where they start. */
export function requestFactsShown(detailsToggled: boolean): boolean {
	return requestFactsInline() !== detailsToggled;
}

/**
 * The classified context: who asks, the effect and whether it can be undone.
 *
 * Tier, requester, effect, and reversibility used to take four rows above
 * every question, and for a local conversational answer they say nothing the
 * title does not. They render on `?`, and inline at detailed; a decision tier
 * that is not the default one keeps its one-line identity on screen because
 * that is the row that says the answer reaches outside the workspace.
 */
export function renderDecisionContext(
	presentation: DecisionPresentation,
	detailsToggled: boolean,
	width: number,
): string[] {
	const theme = pancodeTheme();
	const lines: string[] = [];
	const defaultTier = presentation.tier === DEFAULT_ASK_USER_PRESENTATION.tier;
	const shown = requestFactsShown(detailsToggled);
	if (!defaultTier || shown) {
		const tier = theme.style(presentation.semanticToken, presentation.tierLabel, { bold: true });
		const requested = theme.fg("annotation", `requested by ${presentation.requestedByCopy}`);
		lines.push(...wrapTextWithAnsi(`${tier}${dotSep(theme)}${requested}`, width));
	}
	if (shown) {
		lines.push(
			...wrapTextWithAnsi(
				`${theme.fg("annotation", "Effect:")} ${theme.fg("decisionExplanation", presentation.authorizationCopy)}`,
				width,
			),
			...wrapTextWithAnsi(theme.fg("decisionConsequence", presentation.reversibilityCopy), width),
			"",
		);
	}
	return lines;
}
