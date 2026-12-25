// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { escapeTerminalControls } from "../../../core/terminal-controls.js";
import type { DecisionPresentation } from "../../../domains/safety/decision-presentation.js";
import { type SelectList, type TUI, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "../../../engine/tui.js";
import type { AskUserAnswer, AskUserQuestion } from "../../../tools/ask-user.js";
import type { ToolInvokeOptions } from "../../../tools/registry/contract.js";
import type { EscapeLayers } from "../../escape-layers.js";
import { fitRow } from "../../overlay-frame.js";
import {
	dotSep,
	emptyState,
	GLYPH,
	pancodeTheme,
	screenTitle,
	sectionRule,
	statusChip,
	titleRow,
} from "../../theme/index.js";
import type { UnattendedCountdown } from "../../unattended-countdown.js";
import type { BodyFit, QuestionState } from "../ask-user-model.js";
import {
	answerText,
	BARE_FIT,
	BODY_FITS,
	compactTitle,
	FULL_FIT,
	formatAskUserQuestion,
	layoutOptionRows,
	OTHER_POINTER,
	optionItems,
	questionHasOptions,
	SEP,
	selectedOptionLabels,
	TIGHT_FIT,
	windowOptionRows,
	wrapLabeledValue,
} from "../ask-user-model.js";
import {
	keysOnScreen,
	ledgerEntries,
	MOVE_KEY,
	moveKey,
	OTHER_POINTER_ALL_KEYS,
	OTHER_ROW_ALL_KEYS_MIN_WIDTH,
	renderKeyLegend,
	scrollIndicator,
} from "./hints.js";
import { renderDecisionContext } from "./presentation.js";
import type { TextControl } from "./text-controls.js";

/** The question region keeps at least this many rows before the options window shrinks. */
const MIN_QUESTION_ROWS = 3;
/** At or under this many body rows a card that cannot list every option gives up its legend too, so the window is larger. */
const COMPACT_BODY_ROWS = 12;

const OTHER_CAPTION = `Other${SEP}recorded exactly as typed`;

/** The AskUserOverlayView members body layout reads and writes. */
interface AskUserBodyLayoutState {
	readonly phase: "waiting" | "asking" | "closed";
	readonly index: number;
	readonly status: string;
	readonly questions: ReadonlyArray<AskUserQuestion>;
	readonly states: QuestionState[];
	readonly history: AskUserAnswer[];
	readonly roundsAnswered: number;
	readonly list: SelectList | null;
	readonly text: TextControl | null;
	readonly questionScroll: number;
	optionDetailRows: string[];
	controlWindowed: boolean;
	questionOverflows: boolean;
	questionTotalRows: number;
	questionRegionRows: number;
	readonly railRoom: number;
	readonly ledgerExpanded: boolean;
	readonly detailsToggled: boolean;
	readonly presentation: DecisionPresentation;
	readonly harnessInterview: ToolInvokeOptions["harnessInterview"];
	readonly confirmation: boolean;
	readonly countdown: UnattendedCountdown | null;
	readonly deps: { readonly tui?: TUI };
	currentQuestion(): AskUserQuestion | null;
	currentState(): QuestionState | null;
	escapeLayers(): EscapeLayers;
	escapeAtRoot(): boolean;
	ensureControl(): void;
}

/** What the field is for, read from the choices that will be recorded with it. */
export function textCaption(question: AskUserQuestion, state: QuestionState): string {
	if (!questionHasOptions(question)) return "Your answer";
	const labels = selectedOptionLabels(question, state.selected);
	return labels.length > 0 ? `Your answer, with ${labels.map((label) => `"${label}"`).join(", ")}` : OTHER_CAPTION;
}

/** The composed answer under the field, because Enter records more than the field holds. */
function textPreview(
	ctx: AskUserBodyLayoutState,
	question: AskUserQuestion,
	state: QuestionState,
	width: number,
): string[] {
	if (!questionHasOptions(question) || state.selected.size === 0) return [];
	const typed = ctx.text?.getText().trim() ?? "";
	const answer = answerText(question, state.selected, typed).replace(/\s*\n\s*/g, " ");
	const theme = pancodeTheme();
	return wrapLabeledValue(
		`${theme.fg("annotation", "Records:")} `,
		theme.fg("decisionExplanation", answer),
		width,
	).slice(0, 2);
}

export function renderBody(ctx: AskUserBodyLayoutState, width: number, hasMenu: boolean, maxRows: number): string[] {
	const safeWidth = Math.max(1, width);
	if (ctx.phase !== "asking") return renderWaiting(ctx, safeWidth, maxRows);
	const question = ctx.currentQuestion();
	if (!question) return emptyState(pancodeTheme(), "No questions.", safeWidth);
	const theme = pancodeTheme();
	const questionRows: readonly string[] = formatAskUserQuestion(question.question, safeWidth).map((line) =>
		theme.fg("decisionQuestion", line),
	);
	const compact = maxRows <= COMPACT_BODY_ROWS;
	for (const fit of BODY_FITS) {
		const attempt = composeSettled(ctx, questionRows, safeWidth, hasMenu, maxRows, fit);
		if (attempt.fits) return attempt.rows;
	}
	// Nothing lists every choice whole, so the list windows around the focused one; a short card gives the window
	// its header and legend rows too.
	return composeSettled(ctx, questionRows, safeWidth, hasMenu, maxRows, compact ? BARE_FIT : TIGHT_FIT).rows;
}

/**
 * The legend and the rail name the scroll keys only while the question
 * overflows, which the layout itself decides; a layout that changed the answer
 * is composed again, so a key the rail drops for PgUp/PgDn still has a row.
 * When the second layout flips the answer back (the scroll key's legend row
 * cost a windowed option list more rows than it took, so the question fit
 * again), no layout agrees with itself, and the third holds the question
 * scrolling so the legend, the rail and the region describe the same card.
 */
function composeSettled(
	ctx: AskUserBodyLayoutState,
	questionRows: readonly string[],
	width: number,
	hasMenu: boolean,
	maxRows: number,
	fit: BodyFit,
): { rows: string[]; fits: boolean } {
	const overflowed = ctx.questionOverflows;
	const attempt = composeBody(ctx, questionRows, width, hasMenu, maxRows, fit);
	if (ctx.questionOverflows === overflowed) return attempt;
	const settled = composeBody(ctx, questionRows, width, hasMenu, maxRows, fit);
	if (ctx.questionOverflows !== overflowed) return settled;
	ctx.questionOverflows = true;
	return composeBody(ctx, questionRows, width, hasMenu, maxRows, fit, true);
}

function composeBody(
	ctx: AskUserBodyLayoutState,
	questionRows: readonly string[],
	width: number,
	hasMenu: boolean,
	maxRows: number,
	fit: BodyFit,
	holdScroll = false,
): { rows: string[]; fits: boolean } {
	const theme = pancodeTheme();
	const gap = fit.spacing ? [""] : [];
	const legend = fit.legend ? renderKeyLegend(ctx, width, fit.headers ? 2 : 1) : [];
	// A key neither the rail nor the legend could keep is named where it acts.
	const named = keysOnScreen(ctx, legend);
	const move = moveKey(ctx);
	const pointToMove = move !== null && !named.includes(move);
	const otherPointer = named.includes("[t]")
		? null
		: !named.includes("[+]") && !named.includes("[?]") && ctx.countdown === null && width >= OTHER_ROW_ALL_KEYS_MIN_WIDTH
			? OTHER_POINTER_ALL_KEYS
			: OTHER_POINTER;
	const position = ctx.harnessInterview
		? harnessPosition(ctx)
		: // A confirmation the operator's own key raised is one choice, not a numbered question in a round.
			ctx.confirmation && ctx.questions.length === 1
			? "Choose one"
			: positionWords(ctx);
	const strip = fit.headers
		? [
				...(position.length === 0 ? [] : [fitRow(theme.style("positionCount", position, { bold: true }), width), ...gap]),
				...(hasMenu ? [] : renderQuestionStrip(ctx, width, fit.spacing)),
			]
		: [
				// In a text field `a` types a letter, so the ledger key is not offered there.
				...renderCompactPosition(
					ctx,
					width,
					pointToMove ? move : null,
					!named.includes("[a]") && ctx.currentState()?.mode !== "text",
				),
			];
	const details = renderDecisionContext(ctx, width);
	const status = ctx.status.length > 0 ? wrapTextWithAnsi(statusChip(theme, "warning", ctx.status), width) : [];
	const body = [...(ctx.harnessInterview?.intro?.(width) ?? []), ...questionRows];
	const fixedTop = [...strip, ...details];
	// The question is what the options answer, so it is sized first: it keeps up
	// to three fifths of the rows the chrome leaves before the options are laid
	// out, and a short option list hands back what it does not use.
	const freeRows = maxRows - fixedTop.length - gap.length - legend.length - status.length;
	const questionFloor = Math.min(body.length, Math.max(MIN_QUESTION_ROWS, Math.floor((freeRows * 3) / 5)));
	// The control is sized after the question has claimed its share, so a
	// long option list cannot push the question off the box.
	const controlBudget = Math.max(fit.headers ? 4 : 2, freeRows - questionFloor);
	ctx.optionDetailRows = [];
	ctx.controlWindowed = false;
	// Blank rows between options are spacing, so they only take rows the whole question leaves over;
	// spent on a question that then overflows, they vanish once the scroll key takes a legend row and the
	// layout never settles on whether the question overflows.
	const spacingRoom = Math.min(controlBudget, freeRows - body.length);
	const control = renderControlLines(ctx, width, controlBudget, otherPointer, spacingRoom);
	const movedDetails = ctx.optionDetailRows.length > 0;
	body.push(...ctx.optionDetailRows);
	const ledgerBudget = Math.max(
		1,
		maxRows -
			fixedTop.length -
			gap.length -
			control.length -
			legend.length -
			status.length -
			Math.max(questionFloor, Math.min(body.length, MIN_QUESTION_ROWS)),
	);
	const ledger = renderAnswerLedger(ctx, width, ledgerBudget, fit);
	let fixed = fixedTop.length + gap.length + control.length + legend.length + status.length + ledger.length;
	// Keep the decision tier pinned. On a short card, page the remaining details with the question
	// before they can push the focused option below the last visible row.
	if (details.length > 1 && fixed + MIN_QUESTION_ROWS > maxRows) {
		const explanations = fixedTop.splice(strip.length + 1);
		body.push(...explanations);
		fixed -= explanations.length;
	}

	const regionRows = Math.max(1, Math.min(body.length, maxRows - fixed));
	const overflows = holdScroll || body.length > regionRows;
	ctx.questionOverflows = overflows;
	ctx.questionTotalRows = body.length;
	const viewRows = overflows ? Math.max(1, regionRows - 1) : regionRows;
	ctx.questionRegionRows = viewRows;
	// Clamped locally: an attempt with more rows has a lower ceiling than the
	// layout that wins, and keeping its clamp would strand the last rows.
	const scroll = Math.max(0, Math.min(ctx.questionScroll, Math.max(0, body.length - viewRows)));
	const visible = body.slice(scroll, scroll + viewRows);
	if (overflows) visible.push(fitRow(theme.fg("annotation", scrollIndicator(scroll, body.length, viewRows)), width));

	return {
		rows: [...fixedTop, ...visible, ...gap, ...control, ...legend, ...status, ...ledger].slice(0, maxRows),
		fits: !ctx.controlWindowed && !movedDetails && fixed + Math.min(body.length, MIN_QUESTION_ROWS) <= maxRows,
	};
}

function harnessPosition(ctx: AskUserBodyLayoutState): string {
	const interview = ctx.harnessInterview;
	if (!interview) return "";
	return `Step ${interview.step}${interview.total === undefined ? "" : ` of ${interview.total}`}${SEP}Question ${ctx.index + 1} of ${ctx.questions.length}`;
}

/** Where the round stands on one row, for a body that has given up its header rows. */
function renderCompactPosition(
	ctx: AskUserBodyLayoutState,
	width: number,
	moveKey: string | null = null,
	pointToLedger = false,
): string[] {
	const theme = pancodeTheme();
	const answered = ctx.states.filter((state) => state.answer.trim().length > 0).length;
	const earlier = ledgerEntries(ctx).length;
	// The count stands in for the legend's `[a]`, so it holds its key and outlasts
	// the header, which the question under it already explains.
	const count =
		ctx.questions.length > 1 && answered > 0 ? `${answered} answered` : earlier > 0 ? `${earlier} earlier` : null;
	const pointer = pointToLedger && earlier > 0 ? " [a]" : "";
	const ledger = count === null ? null : `${count}${pointer}`;
	const move = moveKey === null ? [] : [moveKey];
	// Esc ends the turn and keeps what is recorded. A box too short for the ledger row says so here.
	const kept = ctx.history.length + (ctx.questions.length > 1 ? answered : 0);
	const escKeeps = kept > 0 && ctx.escapeAtRoot() ? kept : 0;
	const keepsWhole = "kept if you cancel";
	const keepsNamed = `answer${escKeeps === 1 ? "" : "s"} kept if you cancel${pointer}`;
	const fits = (parts: string[]): boolean => visibleWidth(parts.join(SEP)) <= width;
	const position = ctx.questions.length > 1 ? `Q${ctx.index + 1} of ${ctx.questions.length}` : null;
	const shortPosition = ctx.questions.length > 1 ? [`Q${ctx.index + 1}/${ctx.questions.length}`] : [];
	let parts: string[];
	if (ctx.harnessInterview) {
		parts = [harnessPosition(ctx), ...move];
		if (escKeeps > 0 && fits([...parts, keepsNamed])) parts.push(keepsNamed);
	} else {
		const full = [...(position === null ? [] : [position]), ...move, ...(ledger === null ? [] : [ledger])];
		if (escKeeps > 0) full.push(keepsWhole);
		// Narrowest, the count stands for the answers: `1 kept on cancel` still says what Esc keeps.
		const keepsCounted = `${escKeeps} kept on cancel${pointer}`;
		const narrow = [...shortPosition, ...move];
		// A consequence cut after `kept on` would not say when (B06): with no room beside the position, it takes its own row.
		if (escKeeps > 0 && !fits(full) && !fits([...narrow, keepsCounted]) && narrow.length > 0) {
			const counted = `${escKeeps} ${keepsNamed}`;
			const consequence = fits([counted]) ? counted : keepsCounted;
			return [narrow.join(SEP), consequence].map((row) =>
				fitRow(theme.style("positionCount", row, { bold: true }), width),
			);
		}
		parts =
			escKeeps > 0 && !fits(full)
				? fits([...narrow, keepsNamed])
					? [...narrow, keepsNamed]
					: [...narrow, keepsCounted]
				: full;
		// What the question under the row already explains fits whole or gives way.
		const optional = [...(ctx.roundsAnswered > 0 ? [`Round ${ctx.roundsAnswered + 1}`] : [])];
		for (const part of optional) if (fits([...parts, part])) parts.push(part);
	}
	if (parts.length === 0) return [];
	return [fitRow(theme.style("positionCount", parts.join(SEP), { bold: true }), width)];
}

function renderWaiting(ctx: AskUserBodyLayoutState, width: number, maxRows: number): string[] {
	const theme = pancodeTheme();
	const lines = [
		titleRow(theme, "Interview", width, {
			meta: ctx.history.length > 0 ? `answer sent${SEP}waiting for the next question` : "waiting for the first question",
		}),
	];
	const ledger = renderAnswerLedger(ctx, width, Math.max(1, maxRows - lines.length));
	return [...lines, ...ledger].slice(0, maxRows);
}

/**
 * What the island's verdict says after who asks: the question's header, and the round for a phased interview.
 * `Question 1/1` was a counter over a set of one, printed on every confirmation; a round of several questions names
 * them in the strip instead, which already carries the active question's name with the cursor on it.
 */
export function verdictFacts(ctx: AskUserBodyLayoutState, stripNamesIt: boolean): string[] {
	const theme = pancodeTheme();
	const header = ctx.currentQuestion()?.header;
	const parts: string[] = [];
	if (header && !stripNamesIt) parts.push(screenTitle(theme, escapeTerminalControls(header)));
	if (ctx.questions.length <= 1 && ctx.roundsAnswered > 0) {
		parts.push(theme.fg("annotation", `Round ${ctx.roundsAnswered + 1}`));
	}
	if (ctx.currentState()?.answer.trim()) parts.push(theme.fg("menuDescription", "answered"));
	return parts;
}

/**
 * The questions of this round, by name.
 *
 * Four fixed slots at 80 columns left three characters of each header
 * ("Con…", "Sam…"), which is the strip saying nothing. The names now flow on
 * one row and wrap to a second when they must; a question that has been
 * answered carries a check, the active one carries the cursor.
 */
/**
 * Where the operator is in the set: which question, how many are answered,
 * and the round only once there has been more than one, since `Round 1` on an
 * interview that never has a second says nothing. A lone question has no
 * position, so `Question 1 of 1` is not drawn.
 */
function positionWords(ctx: AskUserBodyLayoutState): string {
	const total = ctx.questions.length;
	const answered = ctx.states.filter((state) => Boolean(state?.answer.trim())).length;
	const parts: string[] = [];
	if (total > 1) {
		parts.push(`Question ${ctx.index + 1} of ${total}`);
		parts.push(answered === total ? "all answered" : `${answered} answered`);
	}
	if (ctx.roundsAnswered > 0) parts.push(`Round ${ctx.roundsAnswered + 1}`);
	return parts.join(SEP);
}

function fitActiveStripAtom(
	theme: ReturnType<typeof pancodeTheme>,
	activeIndex: number,
	title: string,
	fullAtom: string,
	maxWidth: number,
): string {
	if (visibleWidth(fullAtom) <= maxWidth) return fullAtom;
	const numberLabel = `Q${activeIndex + 1}`;
	const cursorWidth = visibleWidth(GLYPH.cursor);
	const prefixPlain = `${GLYPH.cursor} ${numberLabel}`;
	const prefixWidth = visibleWidth(prefixPlain);
	const cursorStyled = theme.fg("selectedOption", GLYPH.cursor);
	if (prefixWidth > maxWidth) {
		if (maxWidth <= cursorWidth) {
			return theme.fg("selectedOption", truncateToWidth(GLYPH.cursor, maxWidth, "", false));
		}
		const spacedRoom = maxWidth - cursorWidth - 1;
		if (spacedRoom >= 2) {
			const num = truncateToWidth(numberLabel, spacedRoom, "", false);
			return `${cursorStyled} ${theme.style("selectedOption", num, { bold: true })}`;
		}
		const num = truncateToWidth(numberLabel, maxWidth - cursorWidth, "", false);
		return `${cursorStyled}${theme.style("selectedOption", num, { bold: true })}`;
	}
	const prefixStyled = `${cursorStyled} ${theme.style("selectedOption", numberLabel, { bold: true })}`;
	const titleRoom = maxWidth - prefixWidth - 1;
	if (titleRoom <= 0 || title.length === 0) return prefixStyled;
	if (visibleWidth(title) <= titleRoom) {
		return `${prefixStyled} ${theme.style("selectedOption", title, { bold: true })}`;
	}
	const ellipsisWidth = visibleWidth(GLYPH.ellipsis);
	if (titleRoom <= ellipsisWidth) return prefixStyled;
	const fittedTitle = truncateToWidth(title, titleRoom, GLYPH.ellipsis, false);
	if (visibleWidth(fittedTitle) === 0) return prefixStyled;
	return `${prefixStyled} ${theme.style("selectedOption", fittedTitle, { bold: true })}`;
}

function packAtomsInTwoRows(
	atoms: readonly { text: string; width: number }[],
	sep: string,
	sepWidth: number,
	width: number,
): string[] | null {
	const row1: string[] = [];
	const row2: string[] = [];
	let w1 = 0;
	let w2 = 0;
	let onSecond = false;
	for (const atom of atoms) {
		if (atom.width > width) return null;
		if (!onSecond) {
			const nextW = row1.length === 0 ? atom.width : w1 + sepWidth + atom.width;
			if (nextW <= width) {
				row1.push(atom.text);
				w1 = nextW;
				continue;
			}
			onSecond = true;
		}
		const nextW = row2.length === 0 ? atom.width : w2 + sepWidth + atom.width;
		if (nextW > width) return null;
		row2.push(atom.text);
		w2 = nextW;
	}
	if (row1.length === 0) return null;
	return row2.length > 0 ? [row1.join(sep), row2.join(sep)] : [row1.join(sep)];
}

function renderQuestionStrip(ctx: AskUserBodyLayoutState, width: number, spacing = true): string[] {
	const theme = pancodeTheme();
	if (ctx.questions.length <= 1) return [];
	const safeWidth = Math.max(1, width);
	const sep = dotSep(theme);
	const sepWidth = visibleWidth(sep);
	const parts = ctx.questions.map((question, index) => {
		const state = ctx.states[index];
		const active = index === ctx.index;
		const answered = Boolean(state?.answer.trim());
		// Answered or still open, as a shape, so the strip reads without colour; the cursor marks the active one.
		const mark = active
			? ""
			: answered
				? `${theme.fg("success", GLYPH.ok)} `
				: `${theme.fg("annotation", GLYPH.queued)} `;
		const name = `Q${index + 1} ${compactTitle(question)}`;
		const title = active
			? `${theme.fg("selectedOption", GLYPH.cursor)} ${theme.style("selectedOption", name, { bold: true })}`
			: theme.fg(answered ? "menuDescription" : "annotation", name);
		return `${mark}${title}`;
	});
	const round = ctx.roundsAnswered > 0 ? [theme.fg("annotation", `Round ${ctx.roundsAnswered + 1}`)] : [];
	const full = wrapTextWithAnsi([...round, ...parts].join(sep), safeWidth);
	if (full.length <= 2) return spacing ? [...full, ""] : full;
	// Once the full strip exceeds two rows, drop any duplicate round prefix (the position row states it)
	// and pack whole atoms around the active question so `❯ Qn` is never split across lines.
	const activeIndex = Math.max(0, Math.min(ctx.index, parts.length - 1));
	const activeQuestion = ctx.questions[activeIndex];
	const activeFull = parts[activeIndex] ?? "";
	const activeTitle = activeQuestion ? compactTitle(activeQuestion) : "";
	const moreText = theme.fg("annotation", GLYPH.ellipsis);
	const moreAtom = { text: moreText, width: visibleWidth(GLYPH.ellipsis) };
	const atoms = parts.map((text, index) => {
		if (index === activeIndex) {
			const fitted = fitActiveStripAtom(theme, activeIndex, activeTitle, activeFull, safeWidth);
			return { text: fitted, width: visibleWidth(fitted) };
		}
		return { text, width: visibleWidth(text) };
	});
	const packSlice = (lo: number, hi: number, leadingMore: boolean, trailingMore: boolean): string[] | null => {
		const seq: Array<{ text: string; width: number }> = [];
		if (leadingMore) seq.push(moreAtom);
		for (let i = lo; i <= hi; i += 1) {
			const atom = atoms[i];
			if (atom !== undefined) seq.push(atom);
		}
		if (trailingMore) seq.push(moreAtom);
		return packAtomsInTwoRows(seq, sep, sepWidth, safeWidth);
	};
	let lo = activeIndex;
	let hi = activeIndex;
	let strip = packSlice(lo, hi, false, false) ?? [atoms[activeIndex]?.text ?? ""];
	let grew = true;
	while (grew) {
		grew = false;
		const canRight = hi + 1 < atoms.length;
		const canLeft = lo - 1 >= 0;
		if (!canRight && !canLeft) break;
		const distRight = canRight ? hi + 1 - activeIndex : Number.POSITIVE_INFINITY;
		const distLeft = canLeft ? activeIndex - (lo - 1) : Number.POSITIVE_INFINITY;
		const order: ReadonlyArray<"left" | "right"> = distRight <= distLeft ? ["right", "left"] : ["left", "right"];
		for (const side of order) {
			if (side === "right" && canRight) {
				const next = packSlice(lo, hi + 1, false, false);
				if (next !== null) {
					hi += 1;
					strip = next;
					grew = true;
					break;
				}
			} else if (side === "left" && canLeft) {
				const next = packSlice(lo - 1, hi, false, false);
				if (next !== null) {
					lo -= 1;
					strip = next;
					grew = true;
					break;
				}
			}
		}
	}
	// Only add omission markers after choosing kept neighbors, and only where they fit in the remaining two-row space.
	const hasLeft = lo > 0;
	const hasRight = hi < atoms.length - 1;
	if (hasLeft && hasRight) {
		strip = packSlice(lo, hi, true, true) ?? packSlice(lo, hi, false, true) ?? packSlice(lo, hi, true, false) ?? strip;
	} else if (hasLeft) {
		strip = packSlice(lo, hi, true, false) ?? strip;
	} else if (hasRight) {
		strip = packSlice(lo, hi, false, true) ?? strip;
	}
	return spacing ? [...strip, ""] : strip;
}

function renderControlLines(
	ctx: AskUserBodyLayoutState,
	width: number,
	rowBudget: number,
	otherPointer: string | null = null,
	spacingRoom = rowBudget,
): string[] {
	ctx.ensureControl();
	const state = ctx.currentState();
	const question = ctx.currentQuestion();
	if (state?.mode === "text" && question) {
		return [...(ctx.text?.render(width) ?? [""]), ...textPreview(ctx, question, state, width)];
	}
	return renderSelectControl(ctx, width, rowBudget, otherPointer, spacingRoom);
}

/**
 * What the interview has captured, folded to one row.
 *
 * The full ledger used to sit between the question and its options and grow
 * by the whole typed answer every round, so by the fourth question the
 * options were twenty rows below the sentence they answered. The ledger is
 * one dim row under the options until `a` opens it.
 */
function renderAnswerLedger(
	ctx: AskUserBodyLayoutState,
	width: number,
	rowBudget: number,
	fit: BodyFit = FULL_FIT,
): string[] {
	const theme = pancodeTheme();
	const entries = ledgerEntries(ctx);
	if (entries.length === 0) return [];
	const count = `${entries.length} earlier answer${entries.length === 1 ? "" : "s"}`;
	// The rail names the key that opens the ledger; the row carries the count.
	if (!ctx.ledgerExpanded) {
		// A body without headers counts answers on its position row.
		if (!fit.headers) return [];
		// Said before the key is pressed, because Esc ends the turn and an operator should not have to guess at the rest.
		// A narrow box cut it to `kept if you canc…` (B06), so the count gives up words before the consequence does.
		const n = entries.length;
		const forms = ctx.escapeAtRoot()
			? [`${count}${SEP}kept if you cancel`, `${n} answer${n === 1 ? "" : "s"} kept if you cancel`, `${n} kept on cancel`]
			: [count];
		const row = forms.find((form) => visibleWidth(form) <= width) ?? forms[forms.length - 1] ?? count;
		return [...(fit.spacing ? [""] : []), fitRow(theme.fg("annotation", row), width)];
	}
	const rows: string[] = [];
	for (const entry of entries) {
		rows.push(
			...wrapLabeledValue(`${theme.fg("annotation", entry.label)} `, theme.fg("decisionExplanation", entry.answer), width),
		);
	}
	// Earlier rounds are settled, so only this round's answers can still be changed.
	const canGoBack = ctx.questions.length > 1 && entries.some((entry) => entry.label.startsWith("Q"));
	// A body that has given up its header rows keeps the answers themselves rather than a heading over none.
	const head =
		fit.headers || rowBudget >= rows.length + 2
			? [
					"",
					sectionRule(theme, width, "Answers", {
						meta:
							canGoBack && visibleWidth(`Answers ${count}${SEP}[${MOVE_KEY}] change one`) + 8 <= width
								? `${count}${SEP}[${MOVE_KEY}] change one`
								: count,
					}),
				]
			: [];
	const budget = Math.max(1, rowBudget - head.length);
	if (rows.length <= budget) return [...head, ...rows];
	const kept = rows.slice(0, Math.max(0, budget - 1));
	return [
		...head,
		...kept,
		fitRow(theme.fg("annotation", `${GLYPH.ellipsis} ${rows.length - kept.length} more on /decisions`), width),
	];
}

function renderSelectControl(
	ctx: AskUserBodyLayoutState,
	width: number,
	rowBudget: number,
	otherPointer: string | null,
	spacingRoom: number,
): string[] {
	const question = ctx.currentQuestion();
	const state = ctx.currentState();
	const selectedItem = ctx.list?.getSelectedItem();
	if (!question || !state || !selectedItem) return [""];
	const items = optionItems(question, state.selected, state.inputValue !== state.customAnswer ? state.inputValue : "");
	const focusedIndex = Math.max(
		0,
		items.findIndex((item) => item.value === selectedItem.value),
	);
	const layout = layoutOptionRows(items, focusedIndex, width, -1, otherPointer);
	const totalRows = layout.rows.reduce((sum, rows) => sum + rows.length, 0);
	ctx.controlWindowed = totalRows > rowBudget;
	if (totalRows + items.length <= Math.min(rowBudget, spacingRoom)) {
		for (const rows of layout.rows) rows.push("");
	}
	if ((layout.rows[focusedIndex]?.length ?? 0) >= rowBudget) {
		ctx.optionDetailRows = [
			"",
			...wrapTextWithAnsi(`Option details: ${escapeTerminalControls(selectedItem.label)}`, width),
			...wrapTextWithAnsi(escapeTerminalControls(selectedItem.description ?? ""), width),
		];
		layout.rows[focusedIndex] = wrapTextWithAnsi(
			`${GLYPH.cursor} ${escapeTerminalControls(selectedItem.label)} (details above; PgUp/PgDn)`,
			width,
		);
	}
	const otherIndex = otherPointer !== null ? items.findIndex((item) => item.value === "other") : -1;
	return windowOptionRows(layout, focusedIndex, rowBudget, width, otherIndex);
}
