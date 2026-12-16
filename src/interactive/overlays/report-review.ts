// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * `/report` review: the exact text a report sends, and the keys that decide whether it goes.
 *
 * One frame, four steps. Review shows the title and body as they will be posted, with what PanCode masked; attach offers
 * the diagnostic bundle as ticks (never pre-ticked), lists its inventory, and `v` pages every member byte for byte; send lists the network actions in order and is the only step where a key
 * (`s`) sends. Enter never sends: a typed-ahead Enter can walk review and attach, and then stops. Esc goes back one
 * step, and on review it closes and keeps the draft. The controller is pure, so the promise is testable without a TUI.
 */

import {
	type DuplicateChoice,
	maskNoun,
	planHeadline,
	REPORT_THANKS,
	type RelatedVerdict,
	type ReportDraft,
	type ReportFlowOutcome,
	type ReportMask,
	type ReportPlan,
	relatedLine,
	SECRET_MASK_ID,
	sentLine,
} from "../../domains/report/index.js";
import {
	isKeyRelease,
	matchesKey,
	type OverlayHandle,
	stripTerminalSequences,
	type TUI,
	wrapTextWithAnsi,
} from "../../engine/tui.js";
import {
	createCachedBody,
	FocusBox,
	fitHintEntries,
	type HintEntry,
	showPancodeOverlayFrame,
	windowRows,
} from "../overlay-frame.js";
import { GLYPH, pancodeTheme, positionRow, sectionRule, selectionRow } from "../theme/index.js";

const REPORT_REVIEW_TITLE = "Report to PanCode's maintainers";
/** Settle guard for host-opened reviews so keys already in flight cannot walk review, attach, and send. */
export const HOST_REPORT_REVIEW_INPUT_GUARD_MS = 400;
/** Burst extension applied while keys keep arriving inside a host-opened review's settle guard. */
const HOST_REPORT_REVIEW_BURST_MS = 250;

type ReportReviewStep =
	| "review"
	| "forget"
	| "masks"
	| "attach"
	| "bundle"
	| "send"
	| "sending"
	| "duplicates"
	| "done";

/** The attach step's ticks. Only `attach` adds a bundle; the rest refine it and are off until ticked. */
export interface ReportBundleChoice {
	attach: boolean;
	dataset: boolean;
	transcript: boolean;
	anonymizeModels: boolean;
}

/** A bundle built for the ticks on screen: its hash, its inventory lines, and every member as text for the pager. */
export interface ReportBundleView {
	sha256: string;
	summary: string[];
	pages: string[];
}

type ChooseDuplicate = (
	verdict: RelatedVerdict,
	options: Array<{ value: DuplicateChoice; label: string }>,
) => Promise<DuplicateChoice>;

export interface ReportReviewOptions {
	draft: ReportDraft;
	/** The plan for a draft. Asked again after every change, and when the host learns who `gh` is signed in as. */
	plan(draft: ReportDraft): ReportPlan;
	/** Open the draft in `$EDITOR`; null when nothing came back. The host owns the terminal around the child. */
	edit(draft: ReportDraft): ReportDraft | null;
	/**
	 * Called on `s`, before anything is sent: the host learns how the report would go only now, after consent (it asks
	 * `gh` who is signed in). False means the way changed; the send step shows the new plan and waits for another `s`.
	 * Absent means the plan on screen is already how it goes.
	 */
	prepare?(): Promise<boolean>;
	/**
	 * Send exactly the reviewed text. Only `s` on the send step calls it, and only once. `replyCheck` is the send
	 * step's tick: check the filed issue for a maintainer's reply once a day. Off unless ticked.
	 */
	send(
		draft: ReportDraft,
		plan: ReportPlan,
		choose: ChooseDuplicate,
		choices: { replyCheck: boolean; bundle: ReportBundleView | null },
	): Promise<ReportFlowOutcome>;
	/**
	 * Build the bundle for the ticks on screen, writing nothing; called again on every toggle. Absent means this
	 * surface offers no bundle. A rejection is shown as the reason no bundle can be attached.
	 */
	bundle?(choice: ReportBundleChoice): Promise<ReportBundleView>;
	/**
	 * Permanently delete a saved local draft (and its bundle) after explicit operator confirmation on the forget step.
	 * Absent for unsaved newly composed drafts, where `f` is hidden and inert.
	 */
	forget?(draft: ReportDraft): { ok: true; message: string } | { ok: false; reason: string };
	/** Called when the operator modifies the draft in-overlay (edit, mask toggle, or credit toggle). */
	onDraftChange?(draft: ReportDraft): void;
	/** Esc on review: the host keeps the draft and closes the review. */
	onCancel(draft: ReportDraft, plan: ReportPlan): void;
	/** The send settled: the host closes the review and leaves a line in the transcript. */
	onDone(outcome: ReportReviewDone): void;
	/**
	 * Non-zero when the host auto-opened review rather than the operator running `/report`. Drops non-Esc input until
	 * the opening frame has rendered and the settle guard elapses, and requires each step to render before advancing.
	 */
	inputGuardMs?: number;
	/** Monotonic clock for `inputGuardMs`; defaults to `performance.now`. */
	now?: () => number;
	requestRender(): void;
}

export type ReportReviewDone =
	| { kind: "outcome"; outcome: ReportFlowOutcome }
	| { kind: "forgotten"; id: string; message: string }
	| { kind: "error"; message: string; draft: ReportDraft };

interface ReportReview {
	step(): ReportReviewStep;
	draft(): ReportDraft;
	plan(): ReportPlan;
	/** Re-plan the same draft, for instance once the transport is known. */
	refresh(): void;
	handleInput(data: string): void;
	title(): string;
	hints(): HintEntry[];
	render(width: number, rows: number): string[];
}

const STEP_LABEL: Readonly<Record<ReportReviewStep, string>> = {
	review: "1/4 review",
	forget: "1/4 forget?",
	masks: "1/4 masks",
	attach: "2/4 attach",
	bundle: "2/4 bundle",
	send: "3/4 send",
	sending: "3/4 sending",
	duplicates: "3/4 already reported?",
	done: "4/4 done",
};

const HINTS: Readonly<Record<ReportReviewStep, ReadonlyArray<HintEntry>>> = {
	review: [
		{ key: "Enter", verb: "continue", critical: true },
		{ key: "e", verb: "edit in $EDITOR", short: "edit" },
		{ key: "m", verb: "mask or unmask a value", short: "masks" },
		{ key: "f", verb: "forget draft", short: "forget" },
		{ key: GLYPH.upDown, verb: "scroll" },
		{ key: "Esc", verb: "cancel, keep a draft", short: "cancel", critical: true },
	],
	forget: [
		{ key: "d", verb: "delete permanently", critical: true },
		{ key: "Esc", verb: "back to review", critical: true },
	],
	masks: [
		{ key: "Space", verb: "mask or unmask", short: "toggle", critical: true },
		{ key: GLYPH.upDown, verb: "select" },
		{ key: "Esc", verb: "back", critical: true },
	],
	attach: [
		{ key: "Enter", verb: "continue", critical: true },
		{ key: "b", verb: "attach a diagnostic bundle", short: "bundle" },
		{ key: "d", verb: "allow datasets", short: "dataset" },
		{ key: "t", verb: "include the transcript", short: "transcript" },
		{ key: "a", verb: "anonymize model ids", short: "anon" },
		{ key: "v", verb: "view every byte", short: "view" },
		{ key: "Esc", verb: "back", critical: true },
	],
	bundle: [
		{ key: GLYPH.upDown, verb: "scroll" },
		{ key: "Esc", verb: "back", critical: true },
	],
	send: [
		{ key: "s", verb: "send", critical: true },
		{ key: "c", verb: "credit me", short: "credit" },
		{ key: "r", verb: "check for replies daily", short: "replies" },
		{ key: "Esc", verb: "back", critical: true },
	],
	sending: [],
	duplicates: [
		{ key: "Enter", verb: "choose", critical: true },
		{ key: GLYPH.upDown, verb: "select" },
		{ key: "Esc", verb: "cancel", critical: true },
	],
	done: [{ key: "Enter", verb: "close", critical: true }],
};

/** Rows of body shown when the frame has not said how many it has. */
const DEFAULT_BODY_ROWS = 16;

/** Text a person or the model wrote, shown as plain text: no escape sequence from it reaches the terminal. */
function plainRows(text: string, width: number): string[] {
	const rows: string[] = [];
	for (const line of stripTerminalSequences(text).replace(/\t/gu, "  ").split(/\r?\n/u)) {
		if (line.length === 0) rows.push("");
		else rows.push(...wrapTextWithAnsi(line, width));
	}
	return rows;
}

/** "New since your edit: 1 path." for masks that appeared or grew in an edit; null when none did. */
function maskDelta(before: ReadonlyArray<ReportMask>, after: ReadonlyArray<ReportMask>): string | null {
	const previous = new Map(before.map((mask) => [mask.id, mask.count]));
	const totals = new Map<ReportMask["kind"], number>();
	for (const mask of after) {
		const grew = mask.count - (previous.get(mask.id) ?? 0);
		if (grew > 0) totals.set(mask.kind, (totals.get(mask.kind) ?? 0) + grew);
	}
	if (totals.size === 0) return null;
	return `New since your edit: ${[...totals.entries()].map(([kind, count]) => maskNoun(kind, count)).join(", ")}.`;
}

interface DuplicatePending {
	verdict: RelatedVerdict;
	options: Array<{ value: DuplicateChoice; label: string }>;
	cursor: number;
	resolve: (choice: DuplicateChoice) => void;
}

interface ReviewRenderState {
	step: ReportReviewStep;
	draft: ReportDraft;
	plan: ReportPlan;
	scroll: number;
	maskCursor: number;
	masks: ReadonlyArray<ReportMask>;
	editNote: string | null;
	forgetRefusal: string | null;
	bundleOffered: boolean;
	choice: ReportBundleChoice;
	built: ReportBundleView | null;
	building: boolean;
	bundleError: string | null;
	pageScroll: number;
	canCheckReplies: boolean;
	replyCheck: boolean;
	replanned: boolean;
	duplicate: DuplicatePending | null;
	finished: ReportReviewDone | null;
}

interface ReviewRenderResult {
	lines: string[];
	scroll?: number;
	maxScroll?: number;
	pageScroll?: number;
	pageMax?: number;
}

function renderReportReviewStep(state: ReviewRenderState, width: number, rows: number): ReviewRenderResult {
	const theme = pancodeTheme();
	const w = Math.max(1, Math.floor(width));
	const { step, draft, plan, finished } = state;
	// A written file or an opened browser form has not reached GitHub yet.
	const sentAlready =
		finished?.kind === "outcome" &&
		finished.outcome.kind === "sent" &&
		["sent", "commented", "reacted"].includes(finished.outcome.result.status);
	const head = wrapTextWithAnsi(
		theme.fg(
			"annotation",
			`${planHeadline(plan, ` ${GLYPH.sep} `)}${sentAlready ? "" : ` ${GLYPH.sep} nothing sent yet`}`,
		),
		w,
	);
	const warn = (text: string): string[] => wrapTextWithAnsi(theme.fg("warning", `${GLYPH.warn} ${text}`), w);
	const note = (text: string): string[] => wrapTextWithAnsi(theme.fg("annotation", text), w);
	switch (step) {
		case "review": {
			const tail = [
				...note(plan.maskSummary),
				...(state.editNote !== null ? note(state.editNote) : []),
				...(state.forgetRefusal !== null ? warn(state.forgetRefusal) : []),
				...plan.gates.flatMap((gate) => warn(`Cannot send yet: ${gate}`)),
			];
			const document = [...plainRows(plan.rendered.body, w)];
			const title = plainRows(plan.rendered.title, w).map((line) => theme.style("menuOption", line, { bold: true }));
			const fixed = head.length + 1 + title.length + 1 + tail.length;
			const budget = rows > 0 ? Math.max(3, rows - fixed) : DEFAULT_BODY_ROWS;
			const fits = document.length <= budget;
			const pane = windowRows(document, state.scroll, fits ? budget : budget - 1);
			return {
				lines: [
					...head,
					sectionRule(theme, w, "Title"),
					...title,
					sectionRule(theme, w, "Body, exactly as it will be sent"),
					...pane.window,
					...(pane.position === null ? [] : [positionRow(theme, pane.position, w)]),
					...tail,
				],
				maxScroll: pane.maxScroll,
				scroll: Math.min(state.scroll, pane.maxScroll),
			};
		}
		case "forget":
			return {
				lines: [
					...head,
					sectionRule(theme, w, "Forget this draft?"),
					...plainRows(`Draft: ${draft.id}`, w),
					...plainRows(`Title: ${plan.rendered.title}`, w),
					...note(plan.maskSummary),
					"",
					...warn(
						"This permanently deletes the local draft and any diagnostic bundle from this machine. It cannot be undone.",
					),
				],
			};
		case "masks": {
			const lines = [...head, sectionRule(theme, w, "What PanCode masked")];
			state.masks.forEach((mask, index) => {
				const secret = mask.id === SECRET_MASK_ID;
				const masked = secret || !draft.unmasked.includes(mask.id);
				lines.push(
					...selectionRow(theme, {
						focused: index === state.maskCursor,
						label: `[${masked ? "x" : " "}] ${maskNoun(mask.kind, mask.count)}`,
						meta: secret ? "always masked" : masked ? "masked" : "sent as written",
						width: w,
					}),
				);
			});
			lines.push(...note("Values never leave this machine to be shown here; only their kind and count."));
			return { lines };
		}
		case "attach": {
			const tickRow = (on: boolean, key: string, label: string): string[] =>
				wrapTextWithAnsi(`  [${on ? "x" : " "}] ${key}  ${label}`, w);
			const offer = tickRow(state.choice.attach, "b", "Attach a diagnostic bundle: this session's telemetry mechanics");
			if (!state.bundleOffered || !state.choice.attach)
				return {
					lines: [
						...head,
						sectionRule(theme, w, "Attach"),
						...wrapTextWithAnsi("No diagnostic bundle is attached.", w),
						...note("Only the title and body you just reviewed are sent."),
						...(state.bundleOffered ? ["", ...offer] : []),
					],
				};
			return {
				lines: [
					...head,
					sectionRule(theme, w, "Attach"),
					...offer,
					...tickRow(state.choice.dataset, "d", "Also allow its mechanics in public datasets"),
					...tickRow(state.choice.transcript, "t", "Include the transcript: your prompts and code"),
					...tickRow(state.choice.anonymizeModels, "a", "Anonymize model ids"),
					"",
					...(state.building ? note(`Building the bundle${GLYPH.ellipsis}`) : []),
					...(state.bundleError !== null ? warn(`No bundle can be attached: ${state.bundleError}`) : []),
					...(state.built !== null ? state.built.summary.flatMap((line) => plainRows(line, w)) : []),
					...(state.built !== null ? note("v shows every byte of it.") : []),
				],
			};
		}
		case "bundle": {
			const document = (state.built?.pages ?? []).flatMap((line) => plainRows(line, w));
			const budget = rows > 0 ? Math.max(3, rows - head.length - 2) : DEFAULT_BODY_ROWS;
			const pane = windowRows(document, state.pageScroll, budget);
			return {
				lines: [
					...head,
					sectionRule(theme, w, `Bundle sha256 ${state.built?.sha256.slice(0, 12) ?? ""}`),
					...pane.window,
					...(pane.position === null ? [] : [positionRow(theme, pane.position, w)]),
				],
				pageMax: pane.maxScroll,
				pageScroll: Math.min(state.pageScroll, pane.maxScroll),
			};
		}
		case "send":
		case "sending": {
			const login = plan.postedAs.startsWith("posted as ") ? plan.postedAs.slice("posted as ".length) : "me";
			return {
				lines: [
					...head,
					sectionRule(theme, w, step === "sending" ? `Sending${GLYPH.ellipsis}` : "Send"),
					...wrapTextWithAnsi("Sending will, in this order:", w),
					...plan.actions.flatMap((action, index) => wrapTextWithAnsi(`  ${index + 1}. ${action}`, w)),
					"",
					...wrapTextWithAnsi(`  [${plan.credit ? "x" : " "}] Credit ${login} in the release notes when this is fixed`, w),
					...(state.canCheckReplies
						? wrapTextWithAnsi(
								`  [${state.replyCheck ? "x" : " "}] Check this issue once a day for a maintainer's reply, using your gh`,
								w,
							)
						: []),
					...(state.choice.attach && state.built !== null
						? note(
								`The diagnostic bundle (sha256 ${state.built.sha256.slice(0, 12)}) is kept on this machine with the report; pancode report show ${draft.id} --bundle prints it.`,
							)
						: []),
					...(plan.rateWarning !== null ? warn(plan.rateWarning) : []),
					...(step === "send" && state.replanned
						? warn("This report would go another way than shown before; nothing was sent. s sends it as listed above.")
						: []),
				],
			};
		}
		case "duplicates": {
			const pending = state.duplicate;
			const lines = [...head, sectionRule(theme, w, "This may already be reported")];
			if (pending === null) return { lines };
			if ("issue" in pending.verdict) lines.push(...plainRows(relatedLine(pending.verdict.issue), w), "");
			pending.options.forEach((option, index) => {
				lines.push(...selectionRow(theme, { focused: index === pending.cursor, label: option.label, width: w }));
			});
			return { lines };
		}
		case "done": {
			const lines = [...head, sectionRule(theme, w, "Done")];
			if (finished === null) return { lines };
			if (finished.kind === "forgotten")
				return {
					lines: [...lines, ...plainRows(finished.message, w), ...note("/report status lists your remaining reports.")],
				};
			if (finished.kind === "error")
				return {
					lines: [
						...lines,
						...warn(`Not sent: ${finished.message}.`),
						...note("The draft is kept; /report status lists it."),
					],
				};
			const outcome = finished.outcome;
			if (outcome.kind === "stopped")
				return {
					lines: [
						...lines,
						...wrapTextWithAnsi("Nothing was sent.", w),
						...note("Kept as a draft; /report status lists it."),
					],
				};
			if (outcome.result.status === "failed")
				return {
					lines: [
						...lines,
						...warn(sentLine(outcome.result)),
						...note(`The draft is kept; /report send ${outcome.draft.id} tries again.`),
					],
				};
			return {
				lines: [
					...lines,
					...plainRows(sentLine(outcome.result), w),
					...wrapTextWithAnsi(REPORT_THANKS, w),
					...note("/report status lists it."),
				],
			};
		}
	}
}

function createReportReview(options: ReportReviewOptions): ReportReview {
	let draft = options.draft;
	let plan = options.plan(draft);
	let step: ReportReviewStep = "review";
	let scroll = 0;
	let maxScroll = 0;
	let maskCursor = 0;
	let editNote: string | null = null;
	let forgetRefusal: string | null = null;
	let duplicate: DuplicatePending | null = null;
	let finished: ReportReviewDone | null = null;
	let sent = false;
	let replanned = false;
	let replyCheck = false;
	const guardMs = Math.max(0, options.inputGuardMs ?? 0);
	const guarded = guardMs > 0;
	const clock = options.now ?? (() => performance.now());
	let openingRendered = !guarded;
	let stepRendered = !guarded;
	let inputGuardUntil = guarded ? Number.POSITIVE_INFINITY : 0;
	const choice: ReportBundleChoice = { attach: false, dataset: false, transcript: false, anonymizeModels: false };
	let built: ReportBundleView | null = null;
	let building = false;
	let bundleError: string | null = null;
	let generation = 0;
	let pageScroll = 0;
	let pageMax = 0;
	// Every toggle rebuilds; only the newest build lands, so the hash on screen is always the ticks on screen.
	const rebuild = (): void => {
		generation += 1;
		const mine = generation;
		built = null;
		bundleError = null;
		const builder = options.bundle;
		building = choice.attach && builder !== undefined;
		if (!building || builder === undefined) return;
		const ask = { ...choice };
		Promise.resolve()
			.then(() => builder(ask))
			.then(
				(view) => {
					if (mine !== generation) return;
					built = view;
					building = false;
					options.requestRender();
				},
				(error: unknown) => {
					if (mine !== generation) return;
					bundleError = error instanceof Error ? error.message : String(error);
					building = false;
					options.requestRender();
				},
			);
	};
	// A ticked bundle that is not built yet, or failed, holds the attach step: nothing unbuilt is promised.
	const attachReady = (): boolean => !choice.attach || built !== null;
	// The check reads the filed issue through the reporter's gh; a browser or a file has nothing to read.
	const canCheckReplies = (): boolean => plan.postedAs.startsWith("posted");
	// Every mask seen in this review, so one the operator let through stays listed and can be masked again.
	const known = new Map<string, ReportMask>();
	const remember = (): void => {
		for (const mask of plan.masks) known.set(mask.id, mask);
	};
	remember();

	const replan = (next: ReportDraft): void => {
		const changed = next !== draft;
		draft = next;
		if (changed) options.onDraftChange?.(next);
		plan = options.plan(draft);
		remember();
	};
	const go = (next: ReportReviewStep): void => {
		step = next;
		if (guarded) stepRendered = false;
		options.requestRender();
	};
	const maskList = (): ReportMask[] => [...known.values()];

	const startSend = (): void => {
		if (sent) return;
		sent = true;
		replanned = false;
		go("sending");
		const choose: ChooseDuplicate = (verdict, choices) =>
			new Promise<DuplicateChoice>((resolve) => {
				// The cursor starts on Cancel: one Enter must never post a comment on someone's issue or file a new one.
				const cursor = Math.max(
					0,
					choices.findIndex((option) => option.value === "stop"),
				);
				duplicate = { verdict, options: choices, cursor, resolve };
				go("duplicates");
			});
		const settle = (done: ReportReviewDone): void => {
			finished = done;
			go("done");
		};
		const run = async (): Promise<ReportFlowOutcome | null> => {
			if (options.prepare !== undefined) {
				const unchanged = await options.prepare();
				replan(draft);
				if (!unchanged) return null;
			}
			return options.send(draft, plan, choose, {
				replyCheck: replyCheck && canCheckReplies(),
				bundle: choice.attach ? built : null,
			});
		};
		run().then(
			(outcome) => {
				if (outcome !== null) {
					settle({ kind: "outcome", outcome });
					return;
				}
				sent = false;
				replanned = true;
				if (!canCheckReplies()) replyCheck = false;
				go("send");
			},
			(error: unknown) =>
				settle({ kind: "error", message: error instanceof Error ? error.message : String(error), draft }),
		);
	};

	const chooseDuplicate = (choice: DuplicateChoice): void => {
		const pending = duplicate;
		if (pending === null) return;
		duplicate = null;
		go("sending");
		pending.resolve(choice);
	};

	const handleInput = (data: string): void => {
		if (isKeyRelease(data)) return;
		if (guarded && !matchesKey(data, "escape")) {
			if (!openingRendered || !stepRendered) return;
			const now = clock();
			if (now < inputGuardUntil) {
				// Extend while a typed-ahead burst is still arriving so buffered keys cannot outlive the guard.
				inputGuardUntil = Math.max(inputGuardUntil, now + HOST_REPORT_REVIEW_BURST_MS);
				return;
			}
		}
		switch (step) {
			case "review": {
				if (matchesKey(data, "enter")) {
					if (plan.gates.length === 0) go("attach");
					return;
				}
				if (matchesKey(data, "escape")) {
					options.onCancel(draft, plan);
					return;
				}
				if (matchesKey(data, "up")) scroll = Math.max(0, scroll - 1);
				else if (matchesKey(data, "down")) scroll = Math.min(maxScroll, scroll + 1);
				else if (matchesKey(data, "e") || matchesKey(data, "shift+e")) {
					const before = plan.masks;
					const edited = options.edit(draft);
					if (edited !== null) {
						replan(edited);
						editNote = maskDelta(before, plan.masks);
						forgetRefusal = null;
						scroll = 0;
						if (guarded) stepRendered = false;
					}
				} else if (matchesKey(data, "m")) {
					if (known.size > 0) {
						maskCursor = 0;
						go("masks");
						return;
					}
				} else if (matchesKey(data, "f") && options.forget !== undefined) {
					forgetRefusal = null;
					go("forget");
					return;
				}
				options.requestRender();
				return;
			}
			case "forget": {
				if (matchesKey(data, "escape")) {
					go("review");
					return;
				}
				// Enter and f are strictly inert on the forget confirmation step; only explicit `d` deletes.
				if (matchesKey(data, "d") && options.forget !== undefined) {
					const result = options.forget(draft);
					if (result.ok) {
						finished = { kind: "forgotten", id: draft.id, message: result.message };
						go("done");
					} else {
						forgetRefusal = result.reason;
						go("review");
					}
				}
				return;
			}
			case "masks": {
				const masks = maskList();
				if (matchesKey(data, "escape") || matchesKey(data, "m")) go("review");
				else if (matchesKey(data, "up")) {
					maskCursor = Math.max(0, maskCursor - 1);
					options.requestRender();
				} else if (matchesKey(data, "down")) {
					maskCursor = Math.min(masks.length - 1, maskCursor + 1);
					options.requestRender();
				} else if (matchesKey(data, "space") || matchesKey(data, "enter")) {
					const mask = masks[maskCursor];
					if (mask === undefined || mask.id === SECRET_MASK_ID) return;
					const unmasked = draft.unmasked.includes(mask.id)
						? draft.unmasked.filter((id) => id !== mask.id)
						: [...draft.unmasked, mask.id];
					replan({ ...draft, unmasked });
					options.requestRender();
				}
				return;
			}
			case "attach": {
				if (matchesKey(data, "enter")) {
					if (attachReady()) go("send");
					return;
				}
				if (matchesKey(data, "escape")) {
					go("review");
					return;
				}
				if (options.bundle === undefined) return;
				const tick = (["b", "d", "t", "a"] as const).find((key) => matchesKey(data, key));
				if (tick !== undefined) {
					if (tick === "b") choice.attach = !choice.attach;
					else if (!choice.attach) return;
					else if (tick === "d") choice.dataset = !choice.dataset;
					else if (tick === "t") choice.transcript = !choice.transcript;
					else choice.anonymizeModels = !choice.anonymizeModels;
					rebuild();
					options.requestRender();
				} else if (matchesKey(data, "v") && built !== null) {
					pageScroll = 0;
					go("bundle");
				}
				return;
			}
			case "bundle":
				if (matchesKey(data, "escape") || matchesKey(data, "v") || matchesKey(data, "q")) go("attach");
				else if (matchesKey(data, "up")) pageScroll = Math.max(0, pageScroll - 1);
				else if (matchesKey(data, "down")) pageScroll = Math.min(pageMax, pageScroll + 1);
				else if (matchesKey(data, "pageUp")) pageScroll = Math.max(0, pageScroll - 10);
				else if (matchesKey(data, "pageDown")) pageScroll = Math.min(pageMax, pageScroll + 10);
				options.requestRender();
				return;
			case "send":
				// Enter is deliberately inert here, so an Enter typed ahead through the first two steps cannot send.
				if (matchesKey(data, "s")) startSend();
				else if (matchesKey(data, "c")) {
					replan({ ...draft, credit: draft.credit !== true });
					options.requestRender();
				} else if (matchesKey(data, "r")) {
					if (canCheckReplies()) replyCheck = !replyCheck;
					options.requestRender();
				} else if (matchesKey(data, "escape")) go("attach");
				return;
			case "sending":
				return;
			case "duplicates": {
				const pending = duplicate;
				if (pending === null) return;
				if (matchesKey(data, "up")) pending.cursor = Math.max(0, pending.cursor - 1);
				else if (matchesKey(data, "down")) pending.cursor = Math.min(pending.options.length - 1, pending.cursor + 1);
				else if (matchesKey(data, "enter")) {
					const choice = pending.options[pending.cursor];
					if (choice !== undefined) chooseDuplicate(choice.value);
					return;
				} else if (matchesKey(data, "escape")) {
					if (pending.options.some((option) => option.value === "stop")) chooseDuplicate("stop");
					return;
				}
				options.requestRender();
				return;
			}
			case "done":
				if ((matchesKey(data, "enter") || matchesKey(data, "escape")) && finished !== null) options.onDone(finished);
				return;
		}
	};

	const render = (width: number, rows: number): string[] => {
		if (guarded) {
			if (!openingRendered) {
				openingRendered = true;
				inputGuardUntil = clock() + guardMs;
			}
			stepRendered = true;
		}
		const result = renderReportReviewStep(
			{
				step,
				draft,
				plan,
				scroll,
				maskCursor,
				masks: maskList(),
				editNote,
				forgetRefusal,
				bundleOffered: options.bundle !== undefined,
				choice,
				built,
				building,
				bundleError,
				pageScroll,
				canCheckReplies: canCheckReplies(),
				replyCheck,
				replanned,
				duplicate,
				finished,
			},
			width,
			rows,
		);
		if (result.maxScroll !== undefined) maxScroll = result.maxScroll;
		if (result.scroll !== undefined) scroll = result.scroll;
		if (result.pageMax !== undefined) pageMax = result.pageMax;
		if (result.pageScroll !== undefined) pageScroll = result.pageScroll;
		return result.lines;
	};

	return {
		step: () => step,
		draft: () => draft,
		plan: () => plan,
		refresh(): void {
			replan(draft);
			options.requestRender();
		},
		handleInput,
		title: () => `${REPORT_REVIEW_TITLE} ${GLYPH.sep} ${STEP_LABEL[step]}`,
		hints: () => {
			if (step === "review")
				return HINTS.review.filter((hint) => {
					if (hint.key === "Enter") return plan.gates.length === 0;
					if (hint.key === "m") return known.size > 0;
					if (hint.key === "f") return options.forget !== undefined;
					return true;
				});
			if (step === "attach") {
				const offered = options.bundle !== undefined;
				return HINTS.attach.filter((hint) => {
					if (hint.key === "Enter") return attachReady();
					if (hint.key === "Esc") return true;
					if (hint.key === "b") return offered;
					if (hint.key === "v") return built !== null;
					return offered && choice.attach;
				});
			}
			if (step === "send") return HINTS.send.filter((hint) => hint.key !== "r" || canCheckReplies());
			return [...HINTS[step]];
		},
		render,
	};
}

export interface ReportReviewOverlaySession extends OverlayHandle {
	review: ReportReview;
}

/** The review in the neutral frame; the headline stays pinned on its first row at every step. */
export function openReportReviewOverlay(
	tui: TUI,
	options: Omit<ReportReviewOptions, "requestRender"> & { columns: number },
): ReportReviewOverlaySession {
	let touch = (): void => {};
	const review = createReportReview({
		...options,
		requestRender: () => {
			touch();
			tui.requestRender(true);
		},
	});
	const body = createCachedBody((width, rows) => review.render(width, rows));
	touch = () => body.touch();
	const focus = new FocusBox(body, { onInput: (data) => review.handleInput(data) });
	const handle = showPancodeOverlayFrame(tui, focus, {
		markerId: "report-review",
		size: "small",
		title: () => review.title(),
		footerHint: (innerWidth) => fitHintEntries(review.hints(), innerWidth - 3),
	});
	return { ...handle, review };
}
