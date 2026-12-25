// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { type ApplicationInputTui, matchesKey } from "../engine/tui.js";
import {
	type AskUserAnswer,
	type AskUserHandler,
	type AskUserQuestion,
	type AskUserResult,
	cancelledAskUserResult,
	unavailableAskUserResult,
} from "../tools/ask-user.js";
import type { HarnessHold } from "../tools/registry/contract.js";
import { localActionKeyLabel } from "./keybinding-manager.js";
import type { OverlayState } from "./overlay-key-routing.js";
import { type AskUserOverlaySession, openAskUserOverlay } from "./overlays/ask-user.js";
import type { UnattendedTimers } from "./unattended-countdown.js";

/**
 * How long a harness round ignores keys after it appears. Time rather than
 * "until the first navigation key": a fixed window drops the Enter of an
 * operator mid-sentence in the composer without making a deliberate Enter on
 * the safe default wait for an arrow press. Typing cadence puts the next
 * keystroke well inside it, and an operator reading the card is outside it.
 */
const HARNESS_INPUT_GUARD_MS = 400;
/** Keep the frame for a near-immediate follow-up, never for the duration of a model request. */
const ROUND_HANDOFF_MS = 120;

/** Stands in for the hold of a card that took none, so it too is noticed once. */
const UNHELD_CARD = {};

export interface OverlayAskUserLifecycleDeps {
	tui: ApplicationInputTui;
	getOverlayState(): OverlayState;
	setOverlayState(state: OverlayState): void;
	getOverlayHandle(): unknown;
	setOverlayHandle(handle: AskUserOverlaySession | null): void;
	/** Close a passive panel (such as the in-process Board or Agents hub) before mounting an ask card. */
	closeOverlay?(): void;
	/**
	 * A permission prompt on top of an interview restores that interview when it
	 * closes. A session that ended under it must not be restored, or the screen
	 * is left in ask-user with nothing behind it.
	 */
	replaceInterruptedOverlay?(from: AskUserOverlaySession, to: AskUserOverlaySession | null): void;
	/** A harness card could not be shown because another overlay owns the screen. Fired once per card. */
	onHarnessWaiting?(): void;
	renderContextIsland(): void;
	renderTaskIsland(): void;
	requestRender(): void;
	registerHandler?(handler: AskUserHandler): () => void;
	openAskUserOverlay?: typeof openAskUserOverlay;
	/**
	 * An ask_user request parked waiting for the operator. Fired when the
	 * overlay session opens, not per question, so one interview notifies once.
	 */
	onOperatorParked?(): void;
	/**
	 * A round the operator answered that no tool row states, for the transcript
	 * record. A round a tool call asked is stated by that call's own `? asked …
	 * → answer` row, so it is not fired for one; nor on cancel.
	 */
	onRoundAnswered?(questions: ReadonlyArray<AskUserQuestion>, answers: ReadonlyArray<AskUserAnswer>): void;
	/**
	 * How long a model's ask_user round waits before it closes as timed out and
	 * PanCode answers for the operator (`safety.unattendedAfterMs`, #421).
	 * Read per round; 0 or absent waits forever.
	 */
	getUnattendedWindowMs?(questions: ReadonlyArray<AskUserQuestion>): number;
	unattendedTimers?: UnattendedTimers;
	/** A round closed with nobody answering; the tool is about to settle the unattended timeout. */
	onRoundTimedOut?(
		questions: ReadonlyArray<AskUserQuestion>,
		result: AskUserResult,
		exposure: "local" | "outward",
	): void;
	/** An ask_user round (model or harness) became active on screen. */
	onRoundOpened?(roundId: number, questions: ReadonlyArray<AskUserQuestion>, origin: "main" | "harness"): void;
	/** The active ask_user round with `roundId` finished or closed. */
	onRoundClosed?(roundId: number): void;
	/** Host control check before a local TUI cancel/dismiss settles a model ask_user round. */
	canLocalAnswer?(): { readonly ok: true } | { readonly ok: false; readonly reason: string };
	/** True when the remote holder was lost (`grantState === "reserved"`) and this host owner can explicitly reclaim. */
	canReclaimOnLoss?(): boolean;
	/** Explicit owner reclaim on loss while an interview stays open; never answers or cancels the question. */
	reclaimLocalControl?(): { readonly ok: true } | { readonly ok: false; readonly reason: string };
	/** Surface a notice when the host owner explicitly reclaimed control while an interview is pending. */
	onLocalReclaimed?(message: string): void;
	/** Surface a warning when local TUI input is blocked because another screen holds control. */
	onLocalBlocked?(reason: string): void;
}

interface AskUserOpenQuestion {
	requestId: string;
	operatorOnly?: boolean;
	questions: ReadonlyArray<{
		question: string;
		header?: string;
		options?: ReadonlyArray<{ label: string; description?: string }>;
		allowFreeText: boolean;
		multiSelect?: boolean;
	}>;
}

export interface AskUserClosedQuestion {
	requestId: string;
	status: "answered" | "cancelled" | "expired";
	answeredBy?: string;
}

type AskUserRemoteAnswerOutcome =
	| { status: "resolved"; answers: ReadonlyArray<string> }
	| { status: "stale" }
	| { status: "refused"; detail: string };

function notifyListeners<T>(listeners: ReadonlySet<(value: T) => void>, value: T): void {
	for (const listener of listeners) {
		try {
			listener(value);
		} catch {
			// An observer of the interview never changes what happens to it.
		}
	}
}

function toOpenQuestion(requestId: string, questions: ReadonlyArray<AskUserQuestion>): AskUserOpenQuestion {
	const operatorOnly = questions.some((item) => item.operator_only === true);
	return {
		requestId,
		...(operatorOnly ? { operatorOnly: true } : {}),
		questions: questions.map((item) => {
			const options = item.options?.length
				? item.options.map((o) => ({
						label: o.label,
						...(o.description !== undefined ? { description: o.description } : {}),
					}))
				: undefined;
			return {
				question: item.question,
				...(item.header !== undefined ? { header: item.header } : {}),
				...(options !== undefined ? { options } : {}),
				allowFreeText: options === undefined || item.fixedChoices !== true,
				...(item.multi_select === true ? { multiSelect: true } : {}),
			};
		}),
	};
}

function buildRemoteAnswers(
	questions: ReadonlyArray<AskUserQuestion>,
	answers: ReadonlyArray<{ options?: ReadonlyArray<string>; text?: string }>,
): { ok: true; answers: AskUserAnswer[] } | { ok: false; detail: string } {
	const fail = (detail: string) => ({ ok: false as const, detail });
	if (answers.length !== questions.length)
		return fail(`expected ${questions.length} answer${questions.length === 1 ? "" : "s"}, got ${answers.length}`);
	const built: AskUserAnswer[] = [];
	for (const [i, q] of questions.entries()) {
		const entry = answers[i];
		const label = `question ${i + 1}`;
		const offered = (q.options ?? []).map((o) => o.label);
		let labels: string[] | undefined;
		if (entry?.options !== undefined) {
			if (entry.options.length === 0) return fail(`${label}: options must be non-empty`);
			if (offered.length === 0) return fail(`${label} has no offered options; send text`);
			if (entry.options.length > 1 && q.multi_select !== true) return fail(`${label} accepts only one option`);
			const missing = entry.options.find((o) => !offered.includes(o));
			if (missing !== undefined) return fail(`${label}: ${JSON.stringify(missing)} is not among the offered options`);
			if (new Set(entry.options).size !== entry.options.length) return fail(`${label} repeats an option`);
			const picked = new Set(entry.options);
			labels = offered.filter((o) => picked.delete(o));
		}
		const trimmed = entry?.text?.trim();
		if (entry?.text !== undefined) {
			if (!trimmed) return fail(`${label}: text must be non-empty`);
			if (offered.length > 0 && q.fixedChoices === true)
				return fail(`${label} does not allow free text; choose from its offered options`);
		}
		if (!labels?.length && !trimmed) return fail(`${label} needs options or text`);
		built.push({
			question: q.question,
			answer: [...(labels ?? []), ...(trimmed ? [trimmed.replace(/\s*\n\s*/g, " ")] : [])].join("; "),
			...(labels?.length ? { options: labels } : {}),
			...(entry?.text !== undefined ? { value: entry.text } : {}),
		});
	}
	return { ok: true, answers: built };
}

export interface OverlayAskUserLifecycle {
	handler: AskUserHandler;
	/** Harness-owned confirmations that must not become interview decisions. */
	transientHandler: AskUserHandler;
	/** The active model `ask_user` round waiting for an answer, or null. */
	questionOnScreen(): AskUserOpenQuestion | null;
	/** Answer the active model `ask_user` round all-or-nothing by id. First answer wins across TUI and attach. */
	answerOnScreen(
		requestId: string,
		answers: ReadonlyArray<{ options?: ReadonlyArray<string>; text?: string }>,
		by: { answeredBy: string },
	): AskUserRemoteAnswerOutcome;
	onQuestionOpened(listener: (view: AskUserOpenQuestion) => void): () => void;
	onQuestionClosed(listener: (event: AskUserClosedQuestion) => void): () => void;
	close(): void;
	cancel(): void;
	cancelPending(): boolean;
	isWaiting(): boolean;
	/** A key reached the app while the interview was on screen, Alt+O included: hold its countdown. */
	notePresence(): void;
	resetCancellation(): void;
	dispose(): void;
}

export function createOverlayAskUserLifecycle(deps: OverlayAskUserLifecycleDeps): OverlayAskUserLifecycle {
	let pendingCancel: (() => void) | null = null;
	let session: AskUserOverlaySession | null = null;
	/** Esc on the model's interview refuses the rest of it: every further round of the turn is cancelled unseen. */
	let cancelledForTurn = false;
	/** The round on screen is the operator's own action asking to be confirmed, so its Esc answers nothing of the model's. */
	let ownRound = false;
	let unregisterHandler: (() => void) | null = null;
	/**
	 * Set while a harness round (a dispatch merge card) holds the overlay. The
	 * model's interview waits on it and the turn-level closers leave the session
	 * alone: the card is not the model's to cancel, close, or interleave with.
	 */
	let harnessHold: Promise<void> | null = null;
	let heldBy: HarnessHold | null = null;
	let releaseHold: () => void = () => {};
	/** The harness card's own session. The model's interview, when one is open, waits hidden beneath it. */
	let cardSession: AskUserOverlaySession | null = null;
	/** The model interview's Esc handler, put back when the card ends. */
	let savedCancel: (() => void) | null = null;
	/** A turn-level close the card swallowed; the interview it asked to close is closed once the card ends. */
	let closeRequested = false;
	/** The card the operator was last told is waiting behind another overlay, so a retry loop notices once. */
	let noticedFor: HarnessHold | object | null = null;
	let nextRoundId = 0;
	let activeModelRoundId: number | null = null;
	let activeQuestion: {
		roundId: number;
		requestId: string;
		session: AskUserOverlaySession;
		questions: ReadonlyArray<AskUserQuestion>;
		view: AskUserOpenQuestion;
	} | null = null;
	const questionOpenedListeners = new Set<(view: AskUserOpenQuestion) => void>();
	const questionClosedListeners = new Set<(event: AskUserClosedQuestion) => void>();
	const closeActiveQuestion = (status: AskUserClosedQuestion["status"], answeredBy?: string): void => {
		if (activeQuestion === null) return;
		const requestId = activeQuestion.requestId;
		activeQuestion = null;
		notifyListeners(questionClosedListeners, { requestId, status, ...(answeredBy !== undefined ? { answeredBy } : {}) });
	};
	const openSession = deps.openAskUserOverlay ?? openAskUserOverlay;

	const refresh = (): void => {
		deps.renderContextIsland();
		deps.renderTaskIsland();
		deps.requestRender();
	};

	let dismissTimer: ReturnType<typeof setTimeout> | null = null;
	const clearDismissTimer = (): void => {
		if (dismissTimer !== null) clearTimeout(dismissTimer);
		dismissTimer = null;
	};

	const closeSession = (): void => {
		clearDismissTimer();
		pendingCancel = null;
		const current = session;
		session = null;
		if (current) {
			closeActiveQuestion("cancelled");
			current.close();
			if (deps.getOverlayHandle() === current) deps.setOverlayHandle(null);
			deps.replaceInterruptedOverlay?.(current, null);
		} else if (deps.getOverlayState() === "ask-user") {
			const handle = deps.getOverlayHandle() as { hide?: () => void } | null;
			handle?.hide?.();
			deps.setOverlayHandle(null);
		}
		if (deps.getOverlayState() === "ask-user") deps.setOverlayState("closed");
		refresh();
	};

	// Turn end, a streamed assistant delta, and an interview-closing tool result
	// all call this. None of them speaks for a harness card.
	const close = (): void => {
		if (harnessHold !== null) {
			closeRequested = true;
			return;
		}
		closeSession();
	};

	/** Passive panels (in-process Board and Agents hub) yield the screen cleanly to incoming ask cards. */
	const yieldPassivePanel = (): void => {
		const state = deps.getOverlayState();
		if (state !== "board" && state !== "dispatch-board") return;
		if (deps.closeOverlay) {
			deps.closeOverlay();
			return;
		}
		const handle = deps.getOverlayHandle() as { hide?: () => void } | null;
		handle?.hide?.();
		deps.setOverlayHandle(null);
		deps.setOverlayState("closed");
	};

	// Shared by direct Alt+R and the Ctrl+G R owner menu row so reclaim works when Alt does not arrive (#59).
	const reclaim = (): void => {
		const reclaimed = deps.reclaimLocalControl?.();
		if (reclaimed?.ok === true) {
			deps.onLocalReclaimed?.("Reclaimed input control for this terminal; you can now answer the pending question.");
		} else if (reclaimed !== undefined) {
			deps.onLocalBlocked?.(reclaimed.reason);
		}
	};

	const canReclaimNow = (): boolean => {
		if (activeQuestion === null) return false;
		const check = deps.canLocalAnswer?.();
		return check !== undefined && !check.ok && deps.canReclaimOnLoss?.() === true;
	};

	const ensureSession = (): AskUserOverlaySession | null => {
		yieldPassivePanel();
		if (deps.getOverlayState() !== "closed" && deps.getOverlayState() !== "ask-user") return null;
		if (session) return session;
		deps.setOverlayState("ask-user");
		session = openSession(deps.tui, {
			onCancel: () => pendingCancel?.(),
			screenKeys: (data) => {
				if (activeQuestion === null) return [data];
				const check = deps.canLocalAnswer?.();
				if (check !== undefined && !check.ok) {
					if (deps.canReclaimOnLoss?.() === true) {
						if (matchesKey(data, "alt+r")) {
							reclaim();
							return [];
						}
						deps.onLocalBlocked?.(
							`Holder disconnected; press ${localActionKeyLabel("alt+r")} to reclaim input control before answering`,
						);
						return [];
					}
					deps.onLocalBlocked?.(check.reason);
					return [];
				}
				return [data];
			},
			menuRows: () => (canReclaimNow() ? [{ key: "r", label: "Reclaim input", run: reclaim }] : []),
		});
		deps.setOverlayHandle(session);
		deps.onOperatorParked?.();
		deps.requestRender();
		return session;
	};

	const cancel = (): void => {
		if (harnessHold !== null) {
			cardSession?.cancel();
			return;
		}
		if (activeQuestion !== null) {
			const check = deps.canLocalAnswer?.();
			if (check !== undefined && !check.ok) {
				deps.onLocalBlocked?.(check.reason);
				return;
			}
		}
		if (!ownRound) cancelledForTurn = true;
		closeActiveQuestion("cancelled", "operator");
		session?.cancel();
		closeSession();
	};

	/** Resolves true once no harness round holds the overlay, false if the caller's signal fires first. */
	const waitForHarness = async (signal: AbortSignal | undefined): Promise<boolean> => {
		while (harnessHold !== null) {
			if (signal?.aborted === true) return false;
			let onAbort = (): void => {};
			const aborted = new Promise<void>((resolve) => {
				onAbort = () => resolve();
				signal?.addEventListener("abort", onAbort, { once: true });
			});
			try {
				await Promise.race([harnessHold, aborted]);
			} finally {
				signal?.removeEventListener("abort", onAbort);
			}
		}
		return signal?.aborted !== true;
	};

	/**
	 * Release the screen a harness card held: close its session, bring back the
	 * model's interview if one waited beneath it, and let a waiting model ask
	 * through. Idempotent, because an explicit hold ends it from the card's owner
	 * and a one-round card from the round's own `finally`.
	 */
	const endHarness = (): void => {
		if (harnessHold === null) return;
		harnessHold = null;
		heldBy = null;
		const release = releaseHold;
		releaseHold = () => {};
		const card = cardSession;
		cardSession = null;
		pendingCancel = null;
		if (card !== null) {
			card.close();
			deps.replaceInterruptedOverlay?.(card, session);
			if (deps.getOverlayHandle() === card) deps.setOverlayHandle(session);
		}
		if (closeRequested) {
			closeRequested = false;
			closeSession();
		} else if (session !== null) {
			// Resumed as it was left: nothing was cancelled, answered, or recorded.
			pendingCancel = savedCancel;
			session.setHidden(false);
			if (deps.getOverlayState() === "ask-user") session.focus();
			refresh();
		} else {
			if (deps.getOverlayState() === "ask-user") deps.setOverlayState("closed");
			refresh();
		}
		savedCancel = null;
		release();
	};

	const askAsHarness = async (
		questions: Parameters<AskUserHandler>[0],
		invokeOptions: Parameters<AskUserHandler>[1],
	): ReturnType<AskUserHandler> => {
		const signal = invokeOptions?.signal;
		const hold = invokeOptions?.harnessHold;
		// A card's later rounds (the discard confirm, and the card again after Back)
		// continue the reservation its first round took, so a model question cannot
		// take the screen between them.
		const continuing = hold !== undefined && heldBy === hold && cardSession !== null;
		if (!continuing) {
			// Another card is on screen, or the model is mid-round: the caller retries.
			if (harnessHold !== null || (session !== null && !session.isWaiting())) return unavailableAskUserResult();
			yieldPassivePanel();
			const state = deps.getOverlayState();
			if (state !== "closed" && state !== "ask-user") {
				// A settings or picker overlay hides the card. Say so once, or
				// it times out unseen. A permission prompt is already asking.
				const card = hold ?? UNHELD_CARD;
				if (state !== "permission-confirm" && noticedFor !== card) {
					noticedFor = card;
					deps.onHarnessWaiting?.();
				}
				return unavailableAskUserResult();
			}
			// An interview with no round in flight yields the screen and resumes after
			// the card. Closing it would drop its ledger and cancel nothing it owns.
			savedCancel = pendingCancel;
			session?.setHidden(true);
			deps.setOverlayState("ask-user");
			const opened = openSession(deps.tui, { onCancel: () => pendingCancel?.() });
			cardSession = opened;
			deps.setOverlayHandle(opened);
			deps.onOperatorParked?.();
			deps.requestRender();
			harnessHold = new Promise<void>((resolve) => {
				releaseHold = resolve;
			});
			heldBy = hold ?? null;
			hold?.onRelease(endHarness);
		}
		const activeSession = cardSession;
		if (activeSession === null) return unavailableAskUserResult();
		// Esc on the card answers only the card. It never marks the turn's
		// interview cancelled.
		pendingCancel = () => activeSession.cancel();
		// An abort dismisses only this round: the session resolves it as cancelled
		// and the card's owner releases the screen.
		const onAbort = (): void => activeSession.cancel();
		signal?.addEventListener("abort", onAbort, { once: true });
		nextRoundId += 1;
		const roundId = nextRoundId;
		deps.onRoundOpened?.(roundId, questions, "harness");
		try {
			return await activeSession.ask(questions, invokeOptions?.decisionPresentation, {
				inputGuardMs: HARNESS_INPUT_GUARD_MS,
				...(invokeOptions?.harnessInterview === undefined ? {} : { harnessInterview: invokeOptions.harnessInterview }),
			});
		} finally {
			deps.onRoundClosed?.(roundId);
			signal?.removeEventListener("abort", onAbort);
			if (hold === undefined) endHarness();
		}
	};

	const ask = async (
		questions: Parameters<AskUserHandler>[0],
		invokeOptions: Parameters<AskUserHandler>[1],
		recordAnswer: boolean,
	): ReturnType<AskUserHandler> => {
		const toolBacked = Boolean(invokeOptions?.turnId || invokeOptions?.toolCallId);
		const signal = invokeOptions?.signal;
		if (signal?.aborted === true) return cancelledAskUserResult();
		// A round the harness asks on its own decision (a dispatch merge card)
		// is not part of the model's interview.
		if (invokeOptions?.origin === "harness") return askAsHarness(questions, invokeOptions);
		// A card on screen delays the model's question; it does not cancel it.
		if (!(await waitForHarness(signal))) return cancelledAskUserResult();
		if (toolBacked && cancelledForTurn) return cancelledAskUserResult();
		const activeSession = ensureSession();
		if (!activeSession) return unavailableAskUserResult();
		const previousCancel = pendingCancel;
		const previousOwn = ownRound;
		pendingCancel = cancel;
		ownRound = !toolBacked;
		// Only the ask_user tool's own rounds may answer themselves; a settings
		// confirmation or any other caller keeps waiting for the operator.
		const windowMs = invokeOptions?.unattendedFallback === true ? (deps.getUnattendedWindowMs?.(questions) ?? 0) : 0;
		// A round nobody's tool asked for is the operator's own action asking to be confirmed.
		const confirmation = !recordAnswer && !toolBacked;
		const round = {
			...(toolBacked && invokeOptions?.askUserPolicy ? { priorRounds: invokeOptions.askUserPolicy.rounds } : {}),
			...(windowMs > 0
				? { unattended: { windowMs, ...(deps.unattendedTimers !== undefined ? { timers: deps.unattendedTimers } : {}) } }
				: {}),
			...(confirmation ? { confirmation } : {}),
		};
		clearDismissTimer();
		let roundId: number | null = null;
		if (activeModelRoundId === null) {
			nextRoundId += 1;
			roundId = nextRoundId;
			activeModelRoundId = roundId;
			deps.onRoundOpened?.(roundId, questions, "main");
		}
		const pending = activeSession.ask(
			questions,
			invokeOptions?.decisionPresentation,
			Object.keys(round).length > 0 ? round : undefined,
		);
		// Only model-facing tool interviews surface to attached clients; local prompts and confirmations stay local.
		if (recordAnswer && toolBacked && roundId !== null && questions.length > 0) {
			const requestId = `q${roundId}`;
			const view = toOpenQuestion(requestId, questions);
			activeQuestion = { roundId, requestId, session: activeSession, questions, view };
			notifyListeners(questionOpenedListeners, view);
		}
		let result: AskUserResult;
		try {
			result = await pending;
		} finally {
			if (roundId !== null) {
				if (activeModelRoundId === roundId) activeModelRoundId = null;
				deps.onRoundClosed?.(roundId);
			}
		}
		if (roundId !== null && activeQuestion?.roundId === roundId) {
			const status = result.timedOut !== undefined ? "expired" : result.cancelled === true ? "cancelled" : "answered";
			closeActiveQuestion(status, status !== "expired" && result.unavailable !== true ? "operator" : undefined);
		}
		if (result.timedOut !== undefined) {
			const exposure = invokeOptions?.decisionPresentation?.tier === "outward" ? "outward" : "local";
			deps.onRoundTimedOut?.(questions, result, exposure);
		}
		if (result.unavailable === true) {
			// A round already on screen kept its own cancel; this caller was not shown.
			pendingCancel = previousCancel;
			ownRound = previousOwn;
			return result;
		}
		if (recordAnswer && !toolBacked && result.cancelled !== true && result.answers.length > 0)
			deps.onRoundAnswered?.(questions, result.answers);
		if (result.cancelled === true || !toolBacked) {
			if (result.cancelled === true && toolBacked) cancelledForTurn = true;
			ownRound = false;
			close();
		} else if (result.timedOut === undefined && result.answers.length > 0 && activeSession === session) {
			// Resolve the tool now. Only the visual handoff is coalesced; another round may reuse the frame.
			dismissTimer = setTimeout(close, ROUND_HANDOFF_MS);
		} else {
			refresh();
		}
		return result;
	};
	const handler: AskUserHandler = (questions, invokeOptions) => ask(questions, invokeOptions, true);
	const transientHandler: AskUserHandler = (questions, invokeOptions) => ask(questions, invokeOptions, false);

	const answerOnScreen: OverlayAskUserLifecycle["answerOnScreen"] = (requestId, answers, by) => {
		if (activeQuestion === null || activeQuestion.requestId !== requestId) return { status: "stale" };
		const built = buildRemoteAnswers(activeQuestion.questions, answers);
		if (!built.ok) return { status: "refused", detail: built.detail };
		if (activeQuestion.session.answerRound?.(built.answers) !== true) return { status: "stale" };
		closeActiveQuestion("answered", by.answeredBy);
		return { status: "resolved", answers: built.answers.map((entry) => entry.answer) };
	};

	unregisterHandler = deps.registerHandler?.(handler) ?? null;
	return {
		handler,
		transientHandler,
		questionOnScreen: () => activeQuestion?.view ?? null,
		answerOnScreen,
		onQuestionOpened: (listener) => {
			questionOpenedListeners.add(listener);
			return () => questionOpenedListeners.delete(listener);
		},
		onQuestionClosed: (listener) => {
			questionClosedListeners.add(listener);
			return () => questionClosedListeners.delete(listener);
		},
		close,
		cancel,
		cancelPending: () => {
			if (!pendingCancel) return false;
			pendingCancel();
			return true;
		},
		isWaiting: () => dismissTimer === null && harnessHold === null && (session?.isWaiting() ?? false),
		notePresence: () => {
			if (deps.getOverlayState() !== "ask-user") return;
			(deps.getOverlayHandle() as AskUserOverlaySession | null)?.notePresence?.();
		},
		resetCancellation: () => {
			cancelledForTurn = false;
		},
		dispose: () => {
			clearDismissTimer();
			closeActiveQuestion("cancelled");
			questionOpenedListeners.clear();
			questionClosedListeners.clear();
			unregisterHandler?.();
			unregisterHandler = null;
			pendingCancel?.();
		},
	};
}
