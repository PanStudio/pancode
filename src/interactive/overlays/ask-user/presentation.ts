// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { tierPolicy } from "../../../core/presentation-tier.js";
import {
	classifyDecisionPresentation,
	type DecisionPresentation,
	decisionFactsForAnswer,
} from "../../../domains/safety/decision-presentation.js";
import { wrapTextWithAnsi } from "../../../engine/tui.js";
import type { AskUserQuestion } from "../../../tools/ask-user.js";
import { recommendedOptionEscapes } from "../../../tools/ask-user.js";
import { dotSep, pancodeTheme } from "../../theme/index.js";
import type { UnattendedCountdown } from "../../unattended-countdown.js";
import { wrapLabeledValue } from "../ask-user-model.js";

/**
 * The default title and border token for a local conversational answer.
 * Outward and other consequence tiers replace both values with their typed
 * presentation. All ask_user surfaces carry the same classified signal.
 */
export const DEFAULT_ASK_USER_PRESENTATION = classifyDecisionPresentation(decisionFactsForAnswer("local"));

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
	if (escapes(state)) return "declines the step outside the workspace";
	return "closes unanswered (no option picked)";
}

/** What running out does, in the one word the island's edge shows beside its digits (`0:05 · declines`). */
export function timeoutWord(state: Pick<AskUserPresentationState, "questions" | "presentation">): string {
	return !operatorOnly(state) && (state.presentation.tier === "outward" || escapes(state))
		? "declines"
		: "closes unanswered";
}

/**
 * The timer's whole sentence, behind `?`: what running out does, and whether a key holds it (#421). Opening it is a
 * key, which holds the round, so the held form still says what running out would have done.
 */
function timeoutSentence(state: AskUserPresentationState): string {
	const outcome = operatorOnly(state)
		? `${unattendedOutcome(state)}: nothing is chosen and the turn ends`
		: `${unattendedOutcome(state)} and PanCode continues`;
	return state.countdown?.state() === "held"
		? `${outcome} when the timer ends. A key stopped the timer, so the round waits for you.`
		: `${outcome}. Any key holds the round.`;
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
 * The classified context: who asks, the effect and whether it can be undone, and what the round's timer does if it
 * runs out (the island's edge shows the time; the outcome is the same every round, so it waits here).
 *
 * Tier, requester, effect, and reversibility used to take four rows above
 * every question, and for a local conversational answer they say nothing the
 * title does not. They render on `?`, and inline at detailed; a decision tier
 * that is not the default one keeps its one-line identity on screen because
 * that is the row that says the answer reaches outside the workspace.
 */
export function renderDecisionContext(
	state: AskUserPresentationState & { readonly detailsToggled: boolean },
	width: number,
): string[] {
	const theme = pancodeTheme();
	const { presentation } = state;
	const lines: string[] = [];
	const defaultTier = presentation.tier === DEFAULT_ASK_USER_PRESENTATION.tier;
	const shown = requestFactsShown(state.detailsToggled);
	if (!defaultTier || shown) {
		const tier = theme.style(presentation.semanticToken, presentation.tierLabel, { bold: true });
		const requested = theme.fg("annotation", `requested by ${presentation.requestedByCopy}`);
		lines.push(...wrapTextWithAnsi(`${tier}${dotSep(theme)}${requested}`, width));
	}
	if (shown) {
		const timeout =
			state.countdown === null
				? []
				: wrapLabeledValue(
						`${theme.fg("annotation", "No answer:")} `,
						theme.fg("decisionExplanation", timeoutSentence(state)),
						width,
					);
		lines.push(
			...wrapTextWithAnsi(
				`${theme.fg("annotation", "Effect:")} ${theme.fg("decisionExplanation", presentation.authorizationCopy)}`,
				width,
			),
			...wrapTextWithAnsi(theme.fg("decisionConsequence", presentation.reversibilityCopy), width),
			...timeout,
			"",
		);
	}
	return lines;
}
