// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { tierRevision } from "../../core/presentation-tier.js";
import type { DecisionPresentation } from "../../domains/safety/decision-presentation.js";
import {
	type Component,
	getKeybindings,
	Input,
	matchesKey,
	type OverlayHandle,
	type SelectItem,
	SelectList,
	type TUI,
	visibleWidth,
} from "../../engine/tui.js";
import type { AskUserAnswer, AskUserQuestion, AskUserResult } from "../../tools/ask-user.js";
import { cancelledAskUserResult, unavailableAskUserResult } from "../../tools/ask-user.js";
import type { ToolInvokeOptions } from "../../tools/registry/contract.js";
import { CARD_CALLOUT_MAX_WIDTH } from "../card.js";
import { ISLAND_FRAME, ISLAND_MAX_WIDTH, type IslandClock, islandFrame, islandVerdict } from "../decision-island.js";
import { dockGrowthRows } from "../dock.js";
import { backOutOneLayer, type EscapeLayers, innermostEscapeLayer } from "../escape-layers.js";
import { scrollTranscriptPage } from "../layout.js";
import { DEFAULT_SELECT_THEME, showPancodeOverlayFrame } from "../overlay-frame.js";
import { PERMISSION_SETTLE_MS } from "../permission-settle.js";
import { dotSep, GLYPH, type PancodeTheme, pancodeTheme, sectionLabel, selectionRow } from "../theme/index.js";
import { skinEpoch } from "../theme/tokens.js";
import { startUnattendedCountdown, type UnattendedCountdown, type UnattendedTimers } from "../unattended-countdown.js";
import { nextContentScrollOffset } from "../view/view-overlay.js";
import { renderBody, textCaption, verdictFacts } from "./ask-user/body-layout.js";
import { footerHint, ledgerEntries, railHint, scrollAction } from "./ask-user/hints.js";
import { DEFAULT_ASK_USER_PRESENTATION, requestFactsShown, timeoutWord } from "./ask-user/presentation.js";
import { AnswerEditor, InputTextControl, type TextControl } from "./ask-user/text-controls.js";
import type { Mode, QuestionState } from "./ask-user-model.js";
import {
	answerText,
	compactTitle,
	createQuestionState,
	initialMode,
	isOtherOption,
	optionAsksForText,
	optionIndexFromValue,
	optionItems,
	questionHasOptions,
	selectedOptionLabels,
} from "./ask-user-model.js";

/** An interview owns the viewport for every round, including one-question rounds. */
const ASK_USER_FRAME_AND_MARGIN_ROWS = 4;
const MIN_INNER_ROWS = 6;
/** The island's two edges, out of the rows the dock gives the body; the verdict counts its own rows. */
const ISLAND_EDGE_ROWS = 2;
const MAX_LABEL_COLUMN = 30;
const MIN_LABEL_COLUMN = 12;

export interface OpenAskUserOverlayDeps {
	onCancel: () => void;
	/**
	 * Sees each key first and returns the keys the card acts on, in order. A paused arcade game holds its phrase back
	 * this way, so the phrase is never recorded as an answer.
	 */
	screenKeys?: (data: string) => readonly string[];
}

/** How a round is put in front of the operator beyond its questions. */
export interface AskUserRoundOptions {
	/**
	 * Ignore every key but Esc for this long after the round appears. A round the
	 * harness opens unprompted can land while the operator is typing in the
	 * composer, and a stray Enter must not answer it.
	 */
	inputGuardMs?: number;
	harnessInterview?: ToolInvokeOptions["harnessInterview"];
	/**
	 * Close the round as `timedOut` after this window unless a key arrives
	 * first (#421). Only a model's ask_user round carries it.
	 */
	unattended?: { windowMs: number; timers?: UnattendedTimers };
	/**
	 * A choice the operator's own action raised (send now, a settings switch),
	 * not the model's interview: the card says confirm, and Esc cancels the action.
	 */
	confirmation?: boolean;
}

export interface AskUserOverlaySession extends OverlayHandle {
	ask(
		questions: ReadonlyArray<AskUserQuestion>,
		presentation?: DecisionPresentation,
		round?: AskUserRoundOptions,
	): Promise<AskUserResult>;
	cancel(): void;
	close(): void;
	isWaiting(): boolean;
	/** A key reached the app while this interview was on screen: hold its countdown. */
	notePresence?(): void;
}

type InterviewPhase = "waiting" | "asking" | "closed";

export interface AskUserOverlayViewDeps extends OpenAskUserOverlayDeps {
	getTerminalRows: () => number;
	requestRender: () => void;
	/** The engine, for the multi-line answer editor. Absent, the field is a one-line input. */
	tui?: TUI;
	/** Default settle guard (ms) applied to non-confirmation rounds when `round.inputGuardMs` is omitted. */
	defaultInputGuardMs?: number;
}

class AskUserOverlayView implements Component {
	phase: InterviewPhase = "waiting";
	index = 0;
	status = "";
	questions: ReadonlyArray<AskUserQuestion> = [];
	states: QuestionState[] = [];
	history: AskUserAnswer[] = [];
	/** Rounds answered so far; the strip and header count these, not answers. */
	roundsAnswered = 0;
	list: SelectList | null = null;
	text: TextControl | null = null;
	private resolveCurrent: ((result: AskUserResult) => void) | null = null;
	optionDetailRows: string[] = [];
	/** Rows of the question region already scrolled past. */
	questionScroll = 0;
	questionOverflows = false;
	questionRegionRows = 1;
	questionTotalRows = 0;
	/** Cells the rail under this body has for keys; zero until the composer says. */
	railRoom = 0;
	/** Whether the last option layout had to window its list. */
	controlWindowed = false;
	ledgerExpanded = false;
	/** Whether `?` flipped the request facts away from where this tier shows them. */
	detailsToggled = false;
	presentation: DecisionPresentation = DEFAULT_ASK_USER_PRESENTATION;
	/** performance.now() before which input other than Esc is dropped. */
	private inputGuardUntil = 0;
	harnessInterview: ToolInvokeOptions["harnessInterview"];
	confirmation = false;
	/** The round's unattended countdown, while one runs or until the operator holds it. */
	countdown: UnattendedCountdown | null = null;
	/** The whole window the round was given, which the island's edge drains against. */
	private windowMs: number | null = null;
	private verdictRows = 1;
	private memo: { key: string; lines: string[] } | null = null;

	constructor(readonly deps: AskUserOverlayViewDeps) {}

	begin(
		questions: ReadonlyArray<AskUserQuestion>,
		presentation: DecisionPresentation = DEFAULT_ASK_USER_PRESENTATION,
		round?: AskUserRoundOptions,
	): Promise<AskUserResult> {
		if (this.phase === "closed") return Promise.resolve(cancelledAskUserResult());
		// A round is already on screen; the caller is not the one being answered.
		if (this.resolveCurrent) return Promise.resolve(unavailableAskUserResult());
		this.memo = null;
		this.phase = "asking";
		const guardMs = round?.inputGuardMs ?? (round?.confirmation === true ? 0 : (this.deps.defaultInputGuardMs ?? 0));
		this.inputGuardUntil = guardMs > 0 ? performance.now() + guardMs : 0;
		this.index = 0;
		this.status = "";
		this.questions = [...questions];
		this.presentation = presentation;
		this.harnessInterview = round?.harnessInterview;
		this.confirmation = round?.confirmation === true;
		this.states = this.questions.map((question, index) =>
			createQuestionState(question, this.harnessInterview?.initial?.[index]),
		);
		this.list = null;
		this.text = null;
		this.detailsToggled = false;
		this.resetQuestionScroll();
		this.rebuildControl();
		this.startCountdown(round?.unattended);
		this.deps.requestRender();
		return new Promise<AskUserResult>((resolve) => {
			this.resolveCurrent = resolve;
		});
	}

	private startCountdown(unattended: AskUserRoundOptions["unattended"]): void {
		this.countdown?.cancel();
		this.countdown = null;
		this.windowMs = null;
		if (unattended === undefined || !(unattended.windowMs > 0)) return;
		this.windowMs = unattended.windowMs;
		const afterSeconds = Math.round(unattended.windowMs / 1000);
		this.countdown = startUnattendedCountdown({
			windowMs: unattended.windowMs,
			...(unattended.timers !== undefined ? { timers: unattended.timers } : {}),
			// Whatever the operator committed stays theirs; the tool chooses for the rest.
			onExpire: () => {
				this.syncActiveControl();
				this.finish({ answers: this.answers(), timedOut: { afterSeconds } });
			},
			onTick: () => this.deps.requestRender(),
		});
	}

	/** What the timer does if it runs out, in the words the option list uses. */
	setRailRoom(cells: number): void {
		this.railRoom = Math.max(0, Math.floor(cells));
	}

	cancel(): void {
		// Esc ends the round and keeps what was already recorded, as the ledger row promises.
		this.finish({ answers: this.answers(), cancelled: true });
	}

	close(): void {
		this.phase = "closed";
		this.finish(cancelledAskUserResult());
	}

	isWaiting(): boolean {
		return this.phase === "waiting" && this.resolveCurrent === null;
	}

	/** True while the overlay is holding a question the operator has to answer. */
	isDecisionPending(): boolean {
		return this.phase === "asking";
	}

	interviewTitle(): string | undefined {
		return this.harnessInterview?.title ?? (this.confirmation && this.phase === "asking" ? "Confirm" : undefined);
	}

	invalidate(): void {
		this.memo = null;
		this.list?.invalidate();
		this.text?.invalidate();
	}

	get keyboardScope(): "edit" | "review" {
		return this.currentState()?.mode === "text" ? "edit" : "review";
	}
	undoInput(): boolean {
		if (this.currentState()?.mode !== "text") return false;
		this.memo = null;
		this.text?.applyEdit?.("undo");
		return true;
	}
	/**
	 * Any key says the operator is here, the guarded and the screened ones included, and so does a global key such as
	 * Alt+O that never reaches the card: the round waits for them from now on, as the approval card does (#421).
	 */
	notePresence(): void {
		if (this.phase !== "asking" || this.countdown?.state() !== "running") return;
		this.memo = null;
		this.countdown.hold();
		this.deps.requestRender();
	}
	handleInput(data: string): void {
		this.memo = null;
		this.notePresence();
		for (const key of this.deps.screenKeys?.(data) ?? [data]) this.actOnInput(key);
	}
	private actOnInput(data: string): void {
		if (this.phase !== "asking") {
			if (matchesKey(data, "escape")) this.deps.onCancel();
			return;
		}
		const question = this.currentQuestion();
		const state = this.currentState();
		if (!question || !state) return;
		const now = performance.now();
		if (now < this.inputGuardUntil && !matchesKey(data, "escape")) {
			// A typing burst already in flight when the interview opened keeps extending the
			// commit guard briefly so its trailing Enter never picks or submits an answer unread,
			// while navigation and text editing still respond immediately.
			this.inputGuardUntil = Math.max(this.inputGuardUntil, now + 250);
			const kb = getKeybindings();
			const isCommitKey =
				matchesKey(data, "enter") ||
				kb.matches(data, "tui.select.confirm") ||
				kb.matches(data, "tui.input.submit") ||
				data === "\n" ||
				data === "\r" ||
				(state.mode === "select" && question.multi_select === true && data === " ");
			if (isCommitKey) return;
		}
		// One layer per press, by the shared rule: the rail word is read from the same list.
		if (matchesKey(data, "escape")) {
			backOutOneLayer(this.escapeLayers());
			this.deps.requestRender();
			return;
		}

		// Scrolling the question must not cost the operator their place in the
		// options, so the region has keys of its own that neither control claims.
		if (this.handleScrollInput(data, state.mode)) return;
		// A question that fits its box has no use for the page keys, and the transcript behind
		// it may hold the context the operator is answering from. A text field keeps them.
		if (state.mode !== "text" && !this.questionOverflows) {
			const direction = matchesKey(data, "pageUp") ? -1 : matchesKey(data, "pageDown") ? 1 : 0;
			if (direction !== 0 && this.deps.tui && scrollTranscriptPage(this.deps.tui, direction)) return;
		}

		// Question navigation must work from both choices and the answer editor.
		// Bare arrows browse an empty answer; once typing starts they edit text.
		const canBrowseWithArrows = state.mode !== "text" || !(this.text?.getText() ?? state.inputValue);
		if (this.questions.length > 1) {
			if (matchesKey(data, "shift+tab") || (canBrowseWithArrows && matchesKey(data, "left"))) {
				this.goToRelativeQuestion(-1);
				return;
			}
			if (matchesKey(data, "tab") || (canBrowseWithArrows && matchesKey(data, "right"))) {
				this.goToRelativeQuestion(1);
				return;
			}
		}

		if (state.mode === "text") {
			this.text?.handleInput(data);
			return;
		}

		if (question.multi_select === true && data === " ") {
			this.toggleCurrentSelection(question, state);
			return;
		}
		if (question.multi_select === true && (matchesKey(data, "enter") || data === "\n")) {
			this.commitMultiSelectOrOpenOther(question, state);
			return;
		}
		if (matchesKey(data, "t") && question.fixedChoices !== true) {
			this.openOtherField(question, state);
			return;
		}
		if (matchesKey(data, "n") && question.fixedChoices !== true) {
			this.openNoteField(question, state);
			return;
		}
		if (data === "a" && ledgerEntries(this).length > 0) {
			this.ledgerExpanded = !this.ledgerExpanded;
			this.deps.requestRender();
			return;
		}
		if (data === "?") {
			this.detailsToggled = !this.detailsToggled;
			this.deps.requestRender();
			return;
		}
		this.list?.handleInput(data);
	}

	/**
	 * The body, top to bottom: where the round stands, the question, its
	 * options or the answer field, the status, and the answers so far. The
	 * question region is the one part that scrolls; everything the operator has
	 * to act on stays on screen at its full row cost, and the box draws only the
	 * rows it needs.
	 */
	render(width: number): string[] {
		const maxRows = this.maxInnerRows();
		const countdownKey =
			this.countdown === null
				? ""
				: this.countdown.state() === "held"
					? "held"
					: String(Math.ceil((this.countdown.remainingMs() ?? 0) / 1000));
		const key = `${width}|${maxRows}|${this.railRoom}|${this.phase}|${countdownKey}|${skinEpoch()}|${tierRevision()}`;
		if (this.memo?.key === key) return this.memo.lines;
		const theme = pancodeTheme();
		const island = Math.min(width, ISLAND_MAX_WIDTH);
		const inner = Math.max(1, island - ISLAND_FRAME);
		const verdict = this.verdict(theme, inner);
		this.verdictRows = verdict.length;
		// While the round's timer runs, its edge names the key that opens what running out does.
		const clock = this.clock();
		const explain = clock === null ? null : { key: "?", verb: "details" };
		const lines = islandFrame(
			theme,
			[...verdict, ...this.renderFresh(inner, this.maxInnerRows())],
			island,
			clock,
			explain,
		);
		this.memo = { key, lines };
		return lines;
	}

	/** Who asks and how far the answer reaches; a waiting interview says so in its own title row instead. */
	private verdict(theme: PancodeTheme, width: number): string[] {
		if (this.phase !== "asking") return [];
		const who = theme.style("heading", this.interviewTitle() ?? "Panos asks you", { bold: true });
		const said = [who, ...verdictFacts(this, this.wide(width, this.maxInnerRows()))].join(dotSep(theme));
		// A question's answer is local unless its tier says it reaches out; only then does it carry a risk tag.
		const tier = this.presentation.tier;
		const risk = tier === DEFAULT_ASK_USER_PRESENTATION.tier ? null : tier === "outward" ? "error" : "warning";
		return islandVerdict(theme, said, risk, width);
	}

	/** The round's clock for the island's edge: held for good once the operator is present (#421). */
	private clock(): IslandClock | null {
		if (this.countdown === null || this.phase !== "asking") return null;
		const outcome = timeoutWord(this);
		if (this.countdown.state() === "held") return { remainingMs: null, held: true, windowMs: this.windowMs, outcome };
		return { remainingMs: this.countdown.remainingMs(), held: false, windowMs: this.windowMs, outcome };
	}

	/** Whether the round's questions list beside the body, which then names the active one itself. */
	private wide(width: number, maxRows: number): boolean {
		return width >= 120 && maxRows >= 24 && this.phase === "asking" && this.questions.length > 1;
	}

	private renderFresh(width: number, maxRows: number): string[] {
		const wide = this.wide(width, maxRows);
		const menuWidth = 28;
		// The question reads as a callout: on a wide terminal it stops at the card width, not the dock's.
		const bodyWidth = Math.min(CARD_CALLOUT_MAX_WIDTH, Math.max(1, width - (wide ? menuWidth + 5 : 0)));
		const body = renderBody(this, bodyWidth, wide);
		if (!wide) return body;
		const theme = pancodeTheme();
		// The side list follows the one selection rule: the cursor on the active
		// question, a check on an answered one. The rail names the keys that move
		// between them, so the list does not.
		const answered = this.states.filter((state) => state.answer.trim().length > 0).length;
		const menu = [sectionLabel(theme, "Questions", `${answered}/${this.questions.length} answered`)];
		this.questions.forEach((question, index) => {
			const state = this.states[index];
			menu.push(
				...selectionRow(theme, {
					focused: index === this.index,
					label: `${index + 1}. ${compactTitle(question)}`,
					...(state?.answer.trim() ? { mark: theme.fg("success", GLYPH.ok) } : {}),
					width: menuWidth,
				}),
			);
		});
		return Array.from({ length: Math.min(maxRows, Math.max(menu.length, body.length)) }, (_, index) => {
			const left = menu[index] ?? "";
			return `${left}${" ".repeat(Math.max(0, menuWidth - visibleWidth(left)))}  ${theme.fg("border", GLYPH.rail)}  ${body[index] ?? ""}`;
		});
	}

	/** True when the key belonged to the question region rather than to a control. */
	private handleScrollInput(data: string, mode: Mode): boolean {
		if (!this.questionOverflows) return false;
		const action = scrollAction(data, mode);
		if (!action) return false;
		// A page is the whole visible region: the question is read in screenfuls, not one overlapping line at a time.
		const maxScroll = Math.max(0, this.questionTotalRows - this.questionRegionRows);
		const next =
			action === "page-up" || action === "page-down"
				? Math.max(
						0,
						Math.min(maxScroll, this.questionScroll + (action === "page-up" ? -1 : 1) * Math.max(1, this.questionRegionRows)),
					)
				: nextContentScrollOffset(this.questionScroll, this.questionTotalRows, this.questionRegionRows, action);
		if (next !== this.questionScroll) {
			this.questionScroll = next;
			this.deps.requestRender();
		}
		return true;
	}

	private resetQuestionScroll(): void {
		this.questionScroll = 0;
	}

	/** The active control's keys in the order they should give way, without the way out. */
	/**
	 * What Esc backs out of, innermost first. A view opened on the card (details,
	 * the answers so far) folds; a text field goes back to the options it was
	 * opened from, or drops its typed draft when the question has no options; and
	 * only from the card itself does Esc cancel the interview, which is a decision:
	 * the model is told and the turn ends, with recorded answers kept.
	 */
	escapeLayers(): EscapeLayers {
		const question = this.currentQuestion();
		const state = this.currentState();
		const cancel = {
			verb: this.confirmation ? "cancel" : "cancel interview",
			short: "cancel",
			back: () => (this.phase === "asking" ? this.cancel() : this.deps.onCancel()),
		};
		if (this.phase !== "asking" || !question || !state) return [cancel];
		const text = state.mode === "text";
		const typed = text ? (this.text?.getText() ?? state.inputValue) : "";
		return [
			text &&
				questionHasOptions(question) && {
					// Backing out of the field keeps what was typed, the way every other field's Esc does; t opens it again.
					verb: "back to options, keeps text",
					short: "back",
					back: () => this.escapeFromTextInput(question, state),
				},
			text &&
				!questionHasOptions(question) &&
				typed.length > 0 && {
					verb: "clear your answer",
					short: "clear",
					back: () => {
						this.text?.setText("");
						state.inputValue = "";
						this.status = "";
					},
				},
			!text &&
				this.detailsToggled &&
				requestFactsShown(this.detailsToggled) && {
					verb: "hide details",
					short: "hide",
					back: () => {
						this.detailsToggled = false;
					},
				},
			!text &&
				this.ledgerExpanded && {
					verb: "hide answers",
					short: "hide",
					back: () => {
						this.ledgerExpanded = false;
					},
				},
			cancel,
		];
	}

	/** Whether the next Esc cancels the interview rather than closing a layer on it. */
	escapeAtRoot(): boolean {
		return this.escapeLayers().findIndex((layer) => layer) === this.escapeLayers().length - 1;
	}

	footerHint(): string {
		return footerHint(this);
	}

	/** The rail hint for a rail of `cells`; the legend in the body draws what this drops. */
	railHint(cells: number): string {
		return railHint(this, cells);
	}

	private finish(result: AskUserResult): void {
		this.memo = null;
		this.countdown?.cancel();
		this.countdown = null;
		const resolve = this.resolveCurrent;
		this.resolveCurrent = null;
		this.list = null;
		this.text = null;
		this.status = "";
		if (result.cancelled !== true) {
			this.history.push(...result.answers);
			this.roundsAnswered += 1;
		}
		if (this.phase !== "closed") this.phase = "waiting";
		this.deps.requestRender();
		resolve?.(result);
	}

	/**
	 * Rows the body may draw. The frame budgets the same number from the live
	 * terminal, so the body never hands the frame more than it can draw and the
	 * frame's "… N more rows" cut never fires on a decision.
	 */
	maxInnerRows(): number {
		const rows = this.deps.getTerminalRows();
		if (!Number.isFinite(rows) || rows <= 0) return 40;
		return Math.max(
			MIN_INNER_ROWS,
			Math.floor(rows) - ASK_USER_FRAME_AND_MARGIN_ROWS - ISLAND_EDGE_ROWS - this.verdictRows,
		);
	}

	currentQuestion(): AskUserQuestion | null {
		return this.questions[this.index] ?? null;
	}

	currentState(): QuestionState | null {
		return this.states[this.index] ?? null;
	}

	/**
	 * `t`: the answer is what the operator types and nothing else. A single choice
	 * drops whatever was chosen, focus never selects, and only boxes the operator
	 * checked themselves stay with a multi-select answer.
	 */
	private openOtherField(question: AskUserQuestion, state: QuestionState): void {
		this.rememberSelection(state);
		if (question.multi_select !== true) state.selected = new Set();
		this.openTextInput();
	}

	/**
	 * `n`, or Enter on an option whose label says the operator will type: the
	 * focused option and the text are recorded together, and the field shows the
	 * composed answer before Enter. Choosing an option used to be the whole answer,
	 * so a model that offered "Exact number - I'll type it" gave the operator a
	 * label and nowhere to put the number (issue #228).
	 */
	private openNoteField(question: AskUserQuestion, state: QuestionState): void {
		const current = this.list?.getSelectedItem();
		const optionIndex = current && current.value !== "other" ? optionIndexFromValue(current.value) : null;
		if (optionIndex === null) {
			this.openOtherField(question, state);
			return;
		}
		this.rememberSelection(state);
		if (question.multi_select === true) state.selected.add(optionIndex);
		else state.selected = new Set<number>([optionIndex]);
		state.focusedValue = `option:${optionIndex}`;
		this.openTextInput();
	}

	private rememberSelection(state: QuestionState): void {
		state.selectedBeforeText = new Set(state.selected);
	}

	ensureControl(): void {
		const question = this.currentQuestion();
		const state = this.currentState();
		if (!question || !state) return;
		if (state.mode === "text" && !this.text) this.rebuildTextInput(question, state);
		if (state.mode === "select" && !this.list) this.rebuildSelectList(question, state);
	}

	private rebuildControl(): void {
		const question = this.currentQuestion();
		const state = this.currentState();
		if (!question || !state) {
			this.text = null;
			this.list = null;
			return;
		}
		if (state.mode === "text") this.rebuildTextInput(question, state);
		else this.rebuildSelectList(question, state);
	}

	private submitText(question: AskUserQuestion, state: QuestionState, value: string): void {
		const answer = value.trim();
		if (answer.length === 0) {
			// The empty field is the card's own layer here, so the rail's Esc word is the one to repeat.
			const esc = innermostEscapeLayer(this.escapeLayers());
			this.status = `Type an answer before Enter, or press Esc to ${esc?.verb ?? "cancel interview"}.`;
			this.deps.requestRender();
			return;
		}
		state.inputValue = answer;
		// Verbatim, before any joining or trimming the display line does. The
		// typed text is the answer; the one-line `answer` is a rendering of it.
		state.rawValue = value;
		if (questionHasOptions(question) && question.multi_select === true) {
			state.customAnswer = answer;
			this.commitCurrentAnswer();
			return;
		}
		state.customAnswer = questionHasOptions(question) ? answer : "";
		// The chosen labels and the typed text compose, so a question answered
		// with an option that says "I will type it" keeps both. With nothing
		// selected, which is the implicit Other path, this is the text alone.
		state.answer = questionHasOptions(question)
			? answerText(question, state.selected, state.customAnswer)
			: answer.replace(/\s*\n\s*/g, " ");
		this.finishIfCompleteOrAdvance();
	}

	private rebuildTextInput(question: AskUserQuestion, state: QuestionState): void {
		// A question with options keeps its typed text only: prefilling the recorded
		// answer would type a chosen label into the field as if the operator had.
		const initial = state.inputValue || state.customAnswer || (questionHasOptions(question) ? "" : state.answer);
		const caption = textCaption(question, state);
		if (this.deps.tui) {
			const editor = new AnswerEditor(this.deps.tui);
			editor.caption = caption;
			editor.setText(initial);
			editor.onSubmit = (value) => this.submitText(question, state, value);
			this.text = editor;
		} else {
			const input = new Input();
			input.setValue(initial);
			// End, so a kept draft continues where it stopped.
			input.handleInput("\x1b[F");
			input.onSubmit = (value) => this.submitText(question, state, value);
			this.text = new InputTextControl(input, caption);
		}
		this.list = null;
	}

	private rebuildSelectList(question: AskUserQuestion, state: QuestionState): void {
		const draft = state.inputValue !== state.customAnswer ? state.inputValue : "";
		const items = optionItems(question, state.selected, draft);
		const activeList = new SelectList(items, Math.max(1, items.length), DEFAULT_SELECT_THEME, {
			minPrimaryColumnWidth: MIN_LABEL_COLUMN,
			maxPrimaryColumnWidth: MAX_LABEL_COLUMN,
		});
		activeList.onSelect = (item) => {
			if (item.value === "other") {
				this.openOtherField(question, state);
				return;
			}
			const optionIndex = optionIndexFromValue(item.value);
			if (optionIndex === null) return;
			if (question.multi_select === true) {
				this.toggleSelectionIndex(question, state, optionIndex);
				return;
			}
			const label = question.options?.[optionIndex]?.label ?? item.label;
			if (question.fixedChoices !== true && optionAsksForText(label)) {
				this.openNoteField(question, state);
				return;
			}
			state.selected = new Set<number>([optionIndex]);
			// Choosing a plain option is a label-only answer, so the typed text
			// clears with the choice: it was given for a label the operator has
			// just moved off, and the composed answer runs through the same
			// `answerText` every other path uses.
			state.customAnswer = "";
			state.rawValue = "";
			state.inputValue = "";
			state.answer = answerText(question, state.selected, state.customAnswer) || item.label;
			state.focusedValue = item.value;
			this.status = "";
			this.finishIfCompleteOrAdvance();
		};
		activeList.onCancel = () => this.cancel();
		activeList.onSelectionChange = (item) => {
			state.focusedValue = item.value;
		};
		const selectedIndex = this.preferredSelectedIndex(question, state, items);
		if (selectedIndex >= 0) activeList.setSelectedIndex(selectedIndex);
		this.text = null;
		this.list = activeList;
	}

	private preferredSelectedIndex(
		question: AskUserQuestion,
		state: QuestionState,
		items: ReadonlyArray<SelectItem>,
	): number {
		if (state.focusedValue) {
			const focused = items.findIndex((item) => item.value === state.focusedValue);
			if (focused >= 0) return focused;
		}
		const firstSelected = [...state.selected][0];
		if (firstSelected !== undefined) {
			const selected = items.findIndex((item) => item.value === `option:${firstSelected}`);
			if (selected >= 0) return selected;
		}
		if (
			question.fixedChoices !== true &&
			(state.customAnswer.length > 0 || (questionHasOptions(question) && isOtherOption(state.answer)))
		) {
			const other = items.findIndex((item) => item.value === "other");
			if (other >= 0) return other;
		}
		return 0;
	}

	/**
	 * Esc in the text field.
	 *
	 * The field used to resolve the whole round as cancelled, which made a typed
	 * draft unrecoverable: a single-question round had no other question to answer
	 * first, so the only way off `t` was to abandon the interview (issue #260). A
	 * question with options has a surface behind the field, so Esc goes back to it
	 * and parks the draft where `t` finds it again, because backing out of a layer
	 * never throws away what the operator typed. A question with no options has
	 * nothing behind it, so Esc keeps its old meaning and leaves the interview; the
	 * footer says which. The draft never reached `answer`, `options`, or `value`,
	 * since only a submit writes those, so #228's clearing rule holds.
	 */
	private escapeFromTextInput(question: AskUserQuestion, state: QuestionState): void {
		if (!questionHasOptions(question)) {
			this.cancel();
			return;
		}
		state.inputValue = this.text?.getText() ?? state.inputValue;
		state.selected = new Set(state.selectedBeforeText ?? state.committedSelected);
		state.selectedBeforeText = null;
		state.mode = "select";
		this.status = "";
		this.rebuildSelectList(question, state);
		this.deps.requestRender();
	}

	/**
	 * Leave a question the operator is walking away from on its option list.
	 *
	 * The mode used to belong to the question for the rest of the round, so a
	 * question opened with `t` came back as a prefilled field however the operator
	 * returned to it, and the option list was gone for good. Navigating away is not
	 * the discard gesture, so the draft stays in `inputValue` and `t` finds it
	 * again; what does not survive is the field being the thing that greets them.
	 *
	 * A question whose value was actually submitted keeps its field, because
	 * coming back to a recorded figure is how it gets revised (issue #228).
	 */
	private parkTextMode(): void {
		const question = this.currentQuestion();
		const state = this.currentState();
		if (!question || !state) return;
		if (state.mode !== "text" || !questionHasOptions(question)) return;
		if (state.rawValue.length > 0) return;
		state.mode = "select";
	}

	private openTextInput(): void {
		const state = this.currentState();
		const question = this.currentQuestion();
		if (!state || !question) return;
		this.syncActiveControl();
		state.mode = "text";
		this.status = "";
		this.rebuildTextInput(question, state);
		this.deps.requestRender();
	}

	private toggleCurrentSelection(question: AskUserQuestion, state: QuestionState): void {
		const current = this.list?.getSelectedItem();
		if (!current) return;
		if (current.value === "other") {
			this.openOtherField(question, state);
			return;
		}
		const optionIndex = optionIndexFromValue(current.value);
		if (optionIndex === null) return;
		this.toggleSelectionIndex(question, state, optionIndex);
	}

	private toggleSelectionIndex(question: AskUserQuestion, state: QuestionState, optionIndex: number): void {
		if (state.selected.has(optionIndex)) state.selected.delete(optionIndex);
		else state.selected.add(optionIndex);
		state.focusedValue = `option:${optionIndex}`;
		this.status = "";
		this.rebuildSelectList(question, state);
		this.deps.requestRender();
	}

	private commitMultiSelectOrOpenOther(question: AskUserQuestion, state: QuestionState): void {
		const current = this.list?.getSelectedItem();
		if (current?.value === "other") {
			this.openOtherField(question, state);
			return;
		}
		const optionIndex = current ? optionIndexFromValue(current.value) : null;
		if (state.selected.size === 0 && optionIndex !== null) state.selected.add(optionIndex);
		this.commitCurrentAnswer();
	}

	private commitCurrentAnswer(): void {
		const question = this.currentQuestion();
		const state = this.currentState();
		if (!question || !state) return;
		if (questionHasOptions(question) && question.multi_select === true) {
			const answer = answerText(question, state.selected, state.customAnswer);
			if (answer.length === 0) {
				this.status = "Select at least one answer or choose Other.";
				this.deps.requestRender();
				return;
			}
			state.answer = answer;
		}
		this.status = "";
		this.finishIfCompleteOrAdvance();
	}

	private finishIfCompleteOrAdvance(): void {
		this.syncActiveControl();
		const current = this.currentState();
		if (current) {
			current.committedSelected = new Set(current.selected);
			current.selectedBeforeText = null;
		}
		if (this.allAnswered()) {
			this.finish({ answers: this.answers() });
			return;
		}
		const next = this.nextUnansweredIndex();
		if (next !== null) {
			this.index = next;
			this.resetQuestionScroll();
			const nextState = this.currentState();
			const nextQuestion = this.currentQuestion();
			if (nextState && nextQuestion && !nextState.answer.trim()) nextState.mode = initialMode(nextQuestion);
			this.rebuildControl();
		}
		this.deps.requestRender();
	}

	private nextUnansweredIndex(): number | null {
		for (let offset = 1; offset <= this.states.length; offset += 1) {
			const candidate = (this.index + offset) % this.states.length;
			if (!this.states[candidate]?.answer.trim()) return candidate;
		}
		return null;
	}

	private allAnswered(): boolean {
		return this.states.length > 0 && this.states.every((state) => state.answer.trim().length > 0);
	}

	/**
	 * What the round captured, as three separable facts per question: the one-line
	 * answer, the labels chosen, and the text typed. A reader tells a label-only
	 * answer from a label-plus-value one by whether `value` is there, which the
	 * joined string alone could never say.
	 */
	private answers(): AskUserResult["answers"] {
		const answers: AskUserResult["answers"] = [];
		for (let index = 0; index < this.questions.length; index += 1) {
			const question = this.questions[index];
			const state = this.states[index];
			const answer = state?.answer.trim();
			if (!question || !state || !answer || answer.length === 0) continue;
			const options = selectedOptionLabels(question, state.committedSelected);
			answers.push({
				question: question.question,
				answer,
				...(options.length > 0 ? { options } : {}),
				...(state.rawValue.length > 0 ? { value: state.rawValue } : {}),
			});
		}
		return answers;
	}

	private goToRelativeQuestion(delta: -1 | 1): void {
		if (this.questions.length <= 1) return;
		this.syncActiveControl();
		this.parkTextMode();
		this.index = (this.index + delta + this.questions.length) % this.questions.length;
		this.status = "";
		this.resetQuestionScroll();
		this.rebuildControl();
		this.deps.requestRender();
	}

	private syncActiveControl(): void {
		const state = this.currentState();
		if (!state) return;
		if (this.list) {
			const current = this.list.getSelectedItem();
			if (current) state.focusedValue = current.value;
		}
		if (this.text) state.inputValue = this.text.getText();
	}
}

/**
 * The view without a frame, for layout tests: it renders the body rows the
 * frame would wrap, at the width and row count the test names.
 */
export interface AskUserViewForTesting {
	ask(
		questions: ReadonlyArray<AskUserQuestion>,
		presentation?: DecisionPresentation,
		round?: AskUserRoundOptions,
	): Promise<AskUserResult>;
	render(width: number): string[];
	/** The dock's order: the rail's room first, then the body, then the rail drawn from what the body settled. */
	renderDocked(width: number, railRoom: number): { body: string[]; rail: string };
	handleInput(data: string): void;
	footerHint(innerWidth?: number): string;
	cancel(): void;
}

export function createAskUserViewForTesting(deps: {
	rows: number;
	tui?: TUI;
	onCancel?: () => void;
	screenKeys?: OpenAskUserOverlayDeps["screenKeys"];
}): AskUserViewForTesting {
	const view = new AskUserOverlayView({
		onCancel: deps.onCancel ?? (() => {}),
		...(deps.screenKeys ? { screenKeys: deps.screenKeys } : {}),
		getTerminalRows: () => deps.rows,
		requestRender: () => {},
		...(deps.tui ? { tui: deps.tui } : {}),
	});
	return {
		ask: (questions, presentation, round) => view.begin(questions, presentation, round),
		render: (width) => view.render(width),
		renderDocked: (width, railRoom) => {
			view.setRailRoom(railRoom);
			const body = view.render(width);
			return { body, rail: view.railHint(railRoom) };
		},
		handleInput: (data) => view.handleInput(data),
		footerHint: () => view.footerHint(),
		cancel: () => view.cancel(),
	};
}

/** Keep one docked interview mounted across questions and background work. */
export function openAskUserOverlay(tui: TUI, deps: OpenAskUserOverlayDeps): AskUserOverlaySession {
	let closed = false;

	const view = new AskUserOverlayView({
		...deps,
		// The dock's growth ceiling, spelled as the terminal height the body subtracts its frame rows from.
		// A pending decision fills the screen, the way the composer grants it (`awaitingInput` below).
		getTerminalRows: () => dockGrowthRows(tui, view.isDecisionPending()) + ASK_USER_FRAME_AND_MARGIN_ROWS,
		requestRender: () => tui.requestRender(),
		tui,
		defaultInputGuardMs: PERMISSION_SETTLE_MS,
	});

	const handle = showPancodeOverlayFrame(tui, view, {
		anchor: "top-left",
		width: "100%",
		margin: 0,
		// Not derived from the title: this modal swaps between a waiting title
		// and a classified decision title without ever changing hands.
		markerId: "ask-user",
		// Option-heavy interviews grow toward half the terminal; a short question stays compact.
		adaptiveHeight: true,
		island: true,
		// The interview names waiting, sent and between-rounds in its own body.
		ownsStatus: true,
		// Chrome per spec 2.5: the rule names the surface, and the body's own rows say who asks and what kind of
		// decision it is. A harness interview and a confirmation keep their own titles.
		title: () => view.interviewTitle() ?? "Interview",
		awaitingInput: () => view.isDecisionPending(),
		footerHint: (innerWidth) => view.railHint(Math.max(1, innerWidth - 3)),
	});
	const selectionTui = tui as TUI & { useTerminalSelection?: () => () => void };
	let releaseSelection = selectionTui.useTerminalSelection?.();

	const close = (): void => {
		if (closed) return;
		closed = true;
		view.close();
		releaseSelection?.();
		releaseSelection = undefined;
		handle.hide();
	};
	return {
		setHidden: (hidden) => {
			if (closed) return;
			if (hidden) {
				releaseSelection?.();
				releaseSelection = undefined;
			} else releaseSelection ??= selectionTui.useTerminalSelection?.();
			handle.setHidden(hidden);
		},
		isHidden: () => (closed ? true : handle.isHidden()),
		focus: () => handle.focus(),
		unfocus: (options) => (options ? handle.unfocus(options) : handle.unfocus()),
		isFocused: () => (closed ? false : handle.isFocused()),
		getBounds: () => (closed ? undefined : handle.getBounds()),
		ask: (questions, presentation, round) => view.begin(questions, presentation, round),
		cancel: () => view.cancel(),
		close,
		hide: close,
		isWaiting: () => view.isWaiting(),
		notePresence: () => {
			if (!closed) view.notePresence();
		},
	};
}
