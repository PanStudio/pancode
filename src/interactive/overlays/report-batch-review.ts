// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Batch `/report` review: review, edit, mask, forget, or deselect multiple saved drafts in one frame, then send the
 * selected reports sequentially on an explicit `s` press. Enter never sends, and every host-opened guard matches the
 * single-draft review overlay.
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
	resultLine,
	SECRET_MASK_ID,
	upgradeHint,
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
	centeredWindow,
	createCachedBody,
	FocusBox,
	fitHintEntries,
	type HintEntry,
	showPancodeOverlayFrame,
	windowRows,
} from "../overlay-frame.js";
import { GLYPH, pancodeTheme, positionRow, sectionRule, selectionRow } from "../theme/index.js";
import { HOST_REPORT_REVIEW_INPUT_GUARD_MS } from "./report-review.js";

const REPORT_BATCH_TITLE = "Report batch to PanCode's maintainers";
/** Burst extension applied while keys keep arriving inside a host-opened review's settle guard. */
const HOST_REPORT_REVIEW_BURST_MS = 250;
/** Rows of body shown when the frame has not said how many it has. */
const DEFAULT_BODY_ROWS = 18;

type ReportBatchStep = "review" | "inspect" | "masks" | "forget" | "send" | "sending" | "duplicates" | "done";

type ChooseDuplicate = (
	verdict: RelatedVerdict,
	options: Array<{ value: DuplicateChoice; label: string }>,
) => Promise<DuplicateChoice>;

type ReportBatchItemResult =
	| { kind: "outcome"; draft: ReportDraft; outcome: ReportFlowOutcome }
	| { kind: "error"; draft: ReportDraft; message: string };

export interface ReportBatchDone {
	results: ReportBatchItemResult[];
	forgotten: Array<{ id: string; title: string; message: string }>;
	kept: ReportDraft[];
}

interface ReportBatchReviewOptions {
	drafts: ReadonlyArray<ReportDraft>;
	plan(draft: ReportDraft): ReportPlan;
	edit(draft: ReportDraft): ReportDraft | null;
	prepare?(): Promise<boolean>;
	send(
		draft: ReportDraft,
		plan: ReportPlan,
		choose: ChooseDuplicate,
		choices: { replyCheck: boolean },
	): Promise<ReportFlowOutcome>;
	forget?(draft: ReportDraft): { ok: true; message: string } | { ok: false; reason: string };
	onDraftChange?(draft: ReportDraft): void;
	onCancel(remaining: ReadonlyArray<{ draft: ReportDraft; plan: ReportPlan }>): void;
	onDone(summary: ReportBatchDone): void;
	hostOpened?: boolean;
	inputGuardMs?: number;
	now?: () => number;
	requestRender(): void;
}

interface ReportBatchReview {
	step(): ReportBatchStep;
	drafts(): ReadonlyArray<ReportDraft>;
	selectedIds(): ReadonlyArray<string>;
	focusedIndex(): number;
	refresh(): void;
	handleInput(data: string): void;
	title(): string;
	hints(): HintEntry[];
	render(width: number, rows: number): string[];
}

interface ReportBatchReviewOverlaySession extends OverlayHandle {
	review: ReportBatchReview;
}

interface BatchEntry {
	draft: ReportDraft;
	plan: ReportPlan;
	selected: boolean;
	knownMasks: Map<string, ReportMask>;
	editNote: string | null;
	forgetRefusal: string | null;
}

interface BatchDuplicatePending {
	index: number;
	total: number;
	title: string;
	verdict: RelatedVerdict;
	options: Array<{ value: DuplicateChoice; label: string }>;
	cursor: number;
	resolve: (choice: DuplicateChoice) => void;
}

interface BatchRenderState {
	step: ReportBatchStep;
	entries: ReadonlyArray<BatchEntry>;
	cursor: number;
	headPlan: Pick<ReportPlan, "postedAs" | "destination" | "actions">;
	previewScroll: number;
	inspectScroll: number;
	doneScroll: number;
	maskCursor: number;
	canCheckReplies: boolean;
	allSelectedCredited: boolean;
	replyCheck: boolean;
	replanned: boolean;
	sendingQueue: ReadonlyArray<{ draft: ReportDraft; plan: ReportPlan }>;
	sendingIndex: number;
	results: ReadonlyArray<ReportBatchItemResult>;
	duplicate: BatchDuplicatePending | null;
	finished: ReportBatchDone | null;
}

interface BatchRenderResult {
	lines: string[];
	previewScroll?: number;
	previewMax?: number;
	inspectScroll?: number;
	inspectMax?: number;
	doneScroll?: number;
	doneMax?: number;
}

const STEP_LABEL: Readonly<Record<ReportBatchStep, string>> = {
	review: "1/3 review",
	inspect: "1/3 body",
	masks: "1/3 masks",
	forget: "1/3 forget?",
	send: "2/3 send",
	sending: "2/3 sending",
	duplicates: "2/3 already reported?",
	done: "3/3 done",
};

const HINTS: Readonly<Record<ReportBatchStep, ReadonlyArray<HintEntry>>> = {
	review: [
		{ key: "Enter", verb: "continue to send", short: "continue", critical: true },
		{ key: "Space", verb: "toggle include", short: "toggle", critical: true },
		{ key: "v", verb: "view body", short: "body" },
		{ key: "e", verb: "edit in $EDITOR", short: "edit" },
		{ key: "m", verb: "mask or unmask", short: "masks" },
		{ key: "f", verb: "forget draft", short: "forget" },
		{ key: GLYPH.upDown, verb: "select" },
		{ key: "Esc", verb: "cancel, keep drafts", short: "cancel", critical: true },
	],
	inspect: [
		{ key: GLYPH.upDown, verb: "scroll" },
		{ key: "Esc", verb: "back", critical: true },
	],
	masks: [
		{ key: "Space", verb: "mask or unmask", short: "toggle", critical: true },
		{ key: GLYPH.upDown, verb: "select" },
		{ key: "Esc", verb: "back", critical: true },
	],
	forget: [
		{ key: "d", verb: "delete permanently", critical: true },
		{ key: "Esc", verb: "back to review", critical: true },
	],
	send: [
		{ key: "s", verb: "send selected", short: "send", critical: true },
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
	done: [
		{ key: "Enter", verb: "close", critical: true },
		{ key: GLYPH.upDown, verb: "scroll" },
	],
};

function plainRows(text: string, width: number): string[] {
	const rows: string[] = [];
	for (const line of stripTerminalSequences(text).replace(/\t/gu, "  ").split(/\r?\n/u)) {
		if (line.length === 0) rows.push("");
		else rows.push(...wrapTextWithAnsi(line, width));
	}
	return rows;
}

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

function renderHeadline(state: BatchRenderState, width: number): string[] {
	const theme = pancodeTheme();
	const selectedCount = state.entries.filter((entry) => entry.selected).length;
	const anyFiled = state.results.some(
		(item) =>
			item.kind === "outcome" &&
			item.outcome.kind === "sent" &&
			["sent", "commented", "reacted"].includes(item.outcome.result.status),
	);
	const countPart = state.entries.length > 0 ? `${selectedCount}/${state.entries.length} selected` : "0 drafts left";
	const suffix = anyFiled ? "" : ` ${GLYPH.sep} nothing sent yet`;
	const text = `${countPart} ${GLYPH.sep} ${planHeadline(state.headPlan, ` ${GLYPH.sep} `)}${suffix}`;
	return wrapTextWithAnsi(theme.fg("annotation", text), width);
}

function renderReviewBody(state: BatchRenderState, head: string[], w: number, rows: number): BatchRenderResult {
	const theme = pancodeTheme();
	const warn = (text: string): string[] => wrapTextWithAnsi(theme.fg("warning", `${GLYPH.warn} ${text}`), w);
	const note = (text: string): string[] => wrapTextWithAnsi(theme.fg("annotation", text), w);
	const selectedCount = state.entries.filter((entry) => entry.selected).length;
	const totalRows = rows > 0 ? rows : DEFAULT_BODY_ROWS;
	const listHeight = Math.min(state.entries.length, Math.max(2, Math.floor((totalRows - head.length) / 3)));
	const [start, end] = centeredWindow(state.entries.length, state.cursor, listHeight);
	const listLines: string[] = [sectionRule(theme, w, `Drafts (${selectedCount} of ${state.entries.length} selected)`)];
	for (let i = start; i < end; i += 1) {
		const entry = state.entries[i];
		if (entry === undefined) continue;
		const safeTitle = stripTerminalSequences(entry.plan.rendered.title || "(no title)");
		const meta =
			entry.plan.gates.length > 0
				? `${GLYPH.warn} ${entry.plan.gates.length} gate${entry.plan.gates.length === 1 ? "" : "s"}`
				: entry.draft.id;
		listLines.push(
			...selectionRow(theme, {
				focused: i === state.cursor,
				label: `[${entry.selected ? "x" : " "}] ${i + 1}. [${entry.draft.kind}] ${safeTitle}`,
				meta,
				width: w,
			}),
		);
	}
	if (state.entries.length > listHeight) {
		listLines.push(positionRow(theme, { start: start + 1, end, total: state.entries.length }, w));
	}
	const focused = state.entries[state.cursor];
	if (focused === undefined) return { lines: [...head, ...listLines] };
	const otherGated = state.entries.some((entry) => entry !== focused && entry.selected && entry.plan.gates.length > 0);
	const tail = [
		...note(focused.plan.maskSummary),
		...(focused.editNote !== null ? note(focused.editNote) : []),
		...(focused.forgetRefusal !== null ? warn(focused.forgetRefusal) : []),
		...focused.plan.gates.flatMap((gate) => warn(`Cannot send yet: ${gate}`)),
		...(otherGated ? warn("Another selected draft has validation gates; edit or uncheck it before sending.") : []),
	];
	const titleLines = plainRows(focused.plan.rendered.title || "(no title)", w).map((line) =>
		theme.style("menuOption", line, { bold: true }),
	);
	const bodyDoc = plainRows(focused.plan.rendered.body, w);
	const fixed = head.length + listLines.length + 1 + titleLines.length + tail.length;
	const budget = rows > 0 ? Math.max(2, rows - fixed) : 6;
	const fits = bodyDoc.length <= budget;
	const pane = windowRows(bodyDoc, state.previewScroll, fits ? budget : Math.max(1, budget - 1));
	return {
		lines: [
			...head,
			...listLines,
			sectionRule(theme, w, `Preview (${state.cursor + 1}/${state.entries.length})`),
			...titleLines,
			...pane.window,
			...(pane.position === null ? [] : [positionRow(theme, pane.position, w)]),
			...tail,
		],
		previewMax: pane.maxScroll,
		previewScroll: Math.min(state.previewScroll, pane.maxScroll),
	};
}

function renderInspectBody(state: BatchRenderState, head: string[], w: number, rows: number): BatchRenderResult {
	const theme = pancodeTheme();
	const focused = state.entries[state.cursor];
	if (focused === undefined) return { lines: head };
	const title = plainRows(focused.plan.rendered.title || "(no title)", w).map((line) =>
		theme.style("menuOption", line, { bold: true }),
	);
	const document = plainRows(focused.plan.rendered.body, w);
	const fixed = head.length + 1 + title.length + 1;
	const budget = rows > 0 ? Math.max(3, rows - fixed) : DEFAULT_BODY_ROWS;
	const fits = document.length <= budget;
	const pane = windowRows(document, state.inspectScroll, fits ? budget : Math.max(1, budget - 1));
	return {
		lines: [
			...head,
			sectionRule(theme, w, `Title (${state.cursor + 1}/${state.entries.length} ${GLYPH.sep} ${focused.draft.id})`),
			...title,
			sectionRule(theme, w, "Body, exactly as it will be sent"),
			...pane.window,
			...(pane.position === null ? [] : [positionRow(theme, pane.position, w)]),
		],
		inspectMax: pane.maxScroll,
		inspectScroll: Math.min(state.inspectScroll, pane.maxScroll),
	};
}

function renderMasksBody(state: BatchRenderState, head: string[], w: number): BatchRenderResult {
	const theme = pancodeTheme();
	const focused = state.entries[state.cursor];
	if (focused === undefined) return { lines: head };
	const masks = [...focused.knownMasks.values()];
	const lines = [...head, sectionRule(theme, w, `What PanCode masked (${focused.draft.id})`)];
	masks.forEach((mask, index) => {
		const secret = mask.id === SECRET_MASK_ID;
		const masked = secret || !focused.draft.unmasked.includes(mask.id);
		lines.push(
			...selectionRow(theme, {
				focused: index === state.maskCursor,
				label: `[${masked ? "x" : " "}] ${maskNoun(mask.kind, mask.count)}`,
				meta: secret ? "always masked" : masked ? "masked" : "sent as written",
				width: w,
			}),
		);
	});
	const note = (text: string): string[] => wrapTextWithAnsi(theme.fg("annotation", text), w);
	lines.push(...note("Values never leave this machine to be shown here; only their kind and count."));
	return { lines };
}

function renderForgetBody(state: BatchRenderState, head: string[], w: number): BatchRenderResult {
	const theme = pancodeTheme();
	const focused = state.entries[state.cursor];
	if (focused === undefined) return { lines: head };
	return {
		lines: [
			...head,
			sectionRule(theme, w, "Forget this draft?"),
			...plainRows(`Draft: ${focused.draft.id}`, w),
			...plainRows(`Title: ${focused.plan.rendered.title}`, w),
			...wrapTextWithAnsi(theme.fg("annotation", focused.plan.maskSummary), w),
			"",
			...wrapTextWithAnsi(
				theme.fg(
					"warning",
					`${GLYPH.warn} This permanently deletes the local draft and any diagnostic bundle from this machine. It cannot be undone.`,
				),
				w,
			),
		],
	};
}

function renderSendBody(state: BatchRenderState, head: string[], w: number): BatchRenderResult {
	const theme = pancodeTheme();
	const warn = (text: string): string[] => wrapTextWithAnsi(theme.fg("warning", `${GLYPH.warn} ${text}`), w);
	const note = (text: string): string[] => wrapTextWithAnsi(theme.fg("annotation", text), w);
	const selected = state.entries.filter((entry) => entry.selected);
	const unselected = state.entries.length - selected.length;
	const samplePlan = selected[0]?.plan ?? state.headPlan;
	const login = samplePlan.postedAs.startsWith("posted as ") ? samplePlan.postedAs.slice("posted as ".length) : "me";
	const rateWarning = selected.find((entry) => entry.plan.rateWarning !== null)?.plan.rateWarning ?? null;
	const lines = [
		...head,
		sectionRule(theme, w, `Send ${selected.length} selected report${selected.length === 1 ? "" : "s"}`),
		...selected.flatMap((entry, idx) =>
			plainRows(`${idx + 1}. [${entry.draft.kind}] ${entry.plan.rendered.title} (${entry.draft.id})`, w),
		),
		"",
		...wrapTextWithAnsi("Sending will, for each report, in this order:", w),
		...samplePlan.actions.flatMap((action, index) => wrapTextWithAnsi(`  ${index + 1}. ${action}`, w)),
		"",
		...wrapTextWithAnsi(
			`  [${state.allSelectedCredited ? "x" : " "}] c  Credit ${login} in the release notes when these are fixed`,
			w,
		),
		...(state.canCheckReplies
			? wrapTextWithAnsi(
					`  [${state.replyCheck ? "x" : " "}] r  Check these issues once a day for a maintainer's reply, using your gh`,
					w,
				)
			: []),
		...(unselected > 0
			? note(`${unselected} unselected draft${unselected === 1 ? "" : "s"} will remain saved on disk.`)
			: []),
		...(rateWarning !== null ? warn(rateWarning) : []),
		...(state.replanned
			? warn("These reports would go another way than shown before; nothing was sent. s sends them as listed above.")
			: []),
	];
	return { lines };
}

function renderSendingBody(state: BatchRenderState, head: string[], w: number): BatchRenderResult {
	const theme = pancodeTheme();
	const warn = (text: string): string[] => wrapTextWithAnsi(theme.fg("warning", `${GLYPH.warn} ${text}`), w);
	const note = (text: string): string[] => wrapTextWithAnsi(theme.fg("annotation", text), w);
	const lines = [...head, sectionRule(theme, w, `Sending${GLYPH.ellipsis}`)];
	const total = state.sendingQueue.length;
	for (let i = 0; i < total; i += 1) {
		const queued = state.sendingQueue[i];
		if (queued === undefined) continue;
		const title = stripTerminalSequences(queued.plan.rendered.title || queued.draft.id);
		const done = state.results[i];
		if (done !== undefined) {
			if (done.kind === "error") lines.push(...warn(`${i + 1}/${total} ${title}: Not sent (${done.message})`));
			else if (done.outcome.kind === "stopped") lines.push(...note(`${i + 1}/${total} ${title}: Stopped (kept as draft)`));
			else if (done.outcome.result.status === "failed")
				lines.push(...warn(`${i + 1}/${total} ${title}: ${resultLine(done.outcome.result)}`));
			else lines.push(...plainRows(`${i + 1}/${total} ${title}: ${resultLine(done.outcome.result)}`, w));
		} else if (i === state.sendingIndex) {
			lines.push(...plainRows(`Sending ${i + 1} of ${total}: ${title}${GLYPH.ellipsis}`, w));
		} else {
			lines.push(...note(`Queued ${i + 1} of ${total}: ${title}`));
		}
	}
	return { lines };
}

function renderDuplicatesBody(state: BatchRenderState, head: string[], w: number): BatchRenderResult {
	const theme = pancodeTheme();
	const pending = state.duplicate;
	const lines = [...head, sectionRule(theme, w, "This may already be reported")];
	if (pending === null) return { lines };
	lines.push(...plainRows(`Report ${pending.index} of ${pending.total}: ${pending.title}`, w));
	if ("issue" in pending.verdict) lines.push(...plainRows(relatedLine(pending.verdict.issue), w), "");
	pending.options.forEach((option, index) => {
		lines.push(...selectionRow(theme, { focused: index === pending.cursor, label: option.label, width: w }));
	});
	return { lines };
}

function renderDoneBody(state: BatchRenderState, head: string[], w: number, rows: number): BatchRenderResult {
	const theme = pancodeTheme();
	const warn = (text: string): string[] => wrapTextWithAnsi(theme.fg("warning", `${GLYPH.warn} ${text}`), w);
	const note = (text: string): string[] => wrapTextWithAnsi(theme.fg("annotation", text), w);
	const finished = state.finished;
	if (finished === null) return { lines: [...head, sectionRule(theme, w, "Done")] };
	const doc: string[] = [];
	let anySucceeded = false;
	let hint: string | null = null;
	for (const item of finished.results) {
		const title = stripTerminalSequences(item.draft.title || item.draft.id);
		if (item.kind === "error") {
			doc.push(...warn(`${title} (${item.draft.id}): Not sent: ${item.message}.`));
			doc.push(...note(`  Retry with /report send ${item.draft.id}`));
		} else if (item.outcome.kind === "stopped") {
			doc.push(...plainRows(`${title} (${item.draft.id}): Nothing sent (kept as draft).`, w));
		} else if (item.outcome.result.status === "failed") {
			doc.push(...warn(`${title} (${item.draft.id}): ${resultLine(item.outcome.result)}`));
			doc.push(...note(`  Retry with /report send ${item.draft.id}`));
		} else {
			anySucceeded = true;
			hint ??= upgradeHint(item.outcome);
			doc.push(...plainRows(`${title}: ${resultLine(item.outcome.result)}`, w));
		}
	}
	for (const item of finished.forgotten) {
		doc.push(...plainRows(`Forgotten ${item.id}: ${item.message}`, w));
	}
	if (hint !== null) doc.push(...plainRows(hint, w));
	if (anySucceeded) doc.push("", ...wrapTextWithAnsi(REPORT_THANKS, w));
	if (finished.kept.length > 0) {
		doc.push(
			...note(
				`${finished.kept.length} unselected draft${finished.kept.length === 1 ? "" : "s"} kept on disk; /report status lists them.`,
			),
		);
	}
	doc.push(...note("/report status lists your reports."));
	const fixed = head.length + 1;
	const budget = rows > 0 ? Math.max(3, rows - fixed) : DEFAULT_BODY_ROWS;
	const fits = doc.length <= budget;
	const pane = windowRows(doc, state.doneScroll, fits ? budget : Math.max(1, budget - 1));
	return {
		lines: [
			...head,
			sectionRule(theme, w, "Done"),
			...pane.window,
			...(pane.position === null ? [] : [positionRow(theme, pane.position, w)]),
		],
		doneMax: pane.maxScroll,
		doneScroll: Math.min(state.doneScroll, pane.maxScroll),
	};
}

function renderBatchStep(state: BatchRenderState, width: number, rows: number): BatchRenderResult {
	const w = Math.max(1, Math.floor(width));
	const head = renderHeadline(state, w);
	switch (state.step) {
		case "review":
			return renderReviewBody(state, head, w, rows);
		case "inspect":
			return renderInspectBody(state, head, w, rows);
		case "masks":
			return renderMasksBody(state, head, w);
		case "forget":
			return renderForgetBody(state, head, w);
		case "send":
			return renderSendBody(state, head, w);
		case "sending":
			return renderSendingBody(state, head, w);
		case "duplicates":
			return renderDuplicatesBody(state, head, w);
		case "done":
			return renderDoneBody(state, head, w, rows);
	}
}

interface BatchControllerState {
	readonly options: ReportBatchReviewOptions;
	readonly entries: BatchEntry[];
	readonly forgotten: Array<{ id: string; title: string; message: string }>;
	headPlan: Pick<ReportPlan, "postedAs" | "destination" | "actions">;
	step: ReportBatchStep;
	cursor: number;
	previewScroll: number;
	previewMax: number;
	inspectScroll: number;
	inspectMax: number;
	doneScroll: number;
	doneMax: number;
	maskCursor: number;
	results: ReportBatchItemResult[];
	sendingQueue: Array<{ draft: ReportDraft; plan: ReportPlan }>;
	sendingIndex: number;
	sendingActive: boolean;
	replanned: boolean;
	replyCheck: boolean;
	duplicate: BatchDuplicatePending | null;
	finished: ReportBatchDone | null;
	readonly guarded: boolean;
	readonly guardMs: number;
	readonly clock: () => number;
	openingRendered: boolean;
	stepRendered: boolean;
	inputGuardUntil: number;
}

function selectedBatchEntries(state: BatchControllerState): BatchEntry[] {
	return state.entries.filter((entry) => entry.selected);
}

function canAdvanceBatch(state: BatchControllerState): boolean {
	const sel = selectedBatchEntries(state);
	return sel.length > 0 && sel.every((entry) => entry.plan.gates.length === 0);
}

function canCheckBatchReplies(state: BatchControllerState): boolean {
	return (state.entries[0]?.plan ?? state.headPlan).postedAs.startsWith("posted");
}

function allSelectedBatchCredited(state: BatchControllerState): boolean {
	const sel = selectedBatchEntries(state);
	return sel.length > 0 && sel.every((entry) => entry.plan.credit);
}

function replanBatchEntry(state: BatchControllerState, entry: BatchEntry, nextDraft: ReportDraft): void {
	const changed = nextDraft !== entry.draft;
	entry.draft = nextDraft;
	if (changed) state.options.onDraftChange?.(nextDraft);
	entry.plan = state.options.plan(entry.draft);
	for (const mask of entry.plan.masks) entry.knownMasks.set(mask.id, mask);
	if (state.entries[0] === entry) state.headPlan = entry.plan;
}

function goBatchStep(state: BatchControllerState, next: ReportBatchStep): void {
	state.step = next;
	if (state.guarded) state.stepRendered = false;
	state.options.requestRender();
}

function resolveBatchDuplicate(state: BatchControllerState, choice: DuplicateChoice): void {
	const pending = state.duplicate;
	if (pending === null) return;
	state.duplicate = null;
	goBatchStep(state, "sending");
	pending.resolve(choice);
}

function startBatchSendRun(state: BatchControllerState): void {
	if (state.sendingActive || !canAdvanceBatch(state)) return;
	state.sendingActive = true;
	state.replanned = false;
	state.results = [];
	state.sendingQueue = selectedBatchEntries(state).map((entry) => ({ draft: entry.draft, plan: entry.plan }));
	state.sendingIndex = 0;
	goBatchStep(state, "sending");

	const finishDone = (): void => {
		state.sendingActive = false;
		state.finished = {
			results: [...state.results],
			forgotten: [...state.forgotten],
			kept: state.entries.filter((entry) => !entry.selected).map((entry) => entry.draft),
		};
		state.doneScroll = 0;
		goBatchStep(state, "done");
	};

	const run = async (): Promise<void> => {
		if (state.options.prepare !== undefined) {
			let unchanged: boolean;
			try {
				unchanged = await state.options.prepare();
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				state.results = state.sendingQueue.map((item) => ({ kind: "error", draft: item.draft, message }));
				finishDone();
				return;
			}
			for (const entry of state.entries) replanBatchEntry(state, entry, entry.draft);
			if (state.entries[0] !== undefined) state.headPlan = state.entries[0].plan;
			if (!unchanged) {
				state.sendingActive = false;
				state.replanned = true;
				if (!canCheckBatchReplies(state)) state.replyCheck = false;
				goBatchStep(state, "send");
				return;
			}
			state.sendingQueue = selectedBatchEntries(state).map((entry) => ({ draft: entry.draft, plan: entry.plan }));
		}

		const useReplyCheck = state.replyCheck && canCheckBatchReplies(state);
		for (let i = 0; i < state.sendingQueue.length; i += 1) {
			state.sendingIndex = i;
			const item = state.sendingQueue[i];
			if (item === undefined) continue;
			state.options.requestRender();
			const choose: ChooseDuplicate = (verdict, choices) =>
				new Promise<DuplicateChoice>((resolve) => {
					const stopIndex = Math.max(
						0,
						choices.findIndex((option) => option.value === "stop"),
					);
					state.duplicate = {
						index: i + 1,
						total: state.sendingQueue.length,
						title: item.plan.rendered.title,
						verdict,
						options: choices,
						cursor: stopIndex,
						resolve,
					};
					goBatchStep(state, "duplicates");
				});
			try {
				const outcome = await state.options.send(item.draft, item.plan, choose, { replyCheck: useReplyCheck });
				state.results.push({ kind: "outcome", draft: item.draft, outcome });
			} catch (error) {
				state.results.push({
					kind: "error",
					draft: item.draft,
					message: error instanceof Error ? error.message : String(error),
				});
			}
			state.options.requestRender();
		}
		finishDone();
	};
	void run();
}

function handleBatchReviewKey(state: BatchControllerState, data: string): void {
	const focused = state.entries[state.cursor];
	if (matchesKey(data, "enter")) {
		if (canAdvanceBatch(state)) {
			state.replanned = false;
			goBatchStep(state, "send");
		}
		return;
	}
	if (matchesKey(data, "escape")) {
		state.options.onCancel(state.entries.map((entry) => ({ draft: entry.draft, plan: entry.plan })));
		return;
	}
	if (matchesKey(data, "up")) {
		state.cursor = Math.max(0, state.cursor - 1);
		state.previewScroll = 0;
	} else if (matchesKey(data, "down")) {
		state.cursor = Math.min(Math.max(0, state.entries.length - 1), state.cursor + 1);
		state.previewScroll = 0;
	} else if (matchesKey(data, "pageUp")) {
		state.previewScroll = Math.max(0, state.previewScroll - 5);
	} else if (matchesKey(data, "pageDown")) {
		state.previewScroll = Math.min(state.previewMax, state.previewScroll + 5);
	} else if (matchesKey(data, "space") && focused !== undefined) {
		focused.selected = !focused.selected;
	} else if (matchesKey(data, "v") && focused !== undefined) {
		state.inspectScroll = 0;
		goBatchStep(state, "inspect");
		return;
	} else if ((matchesKey(data, "e") || matchesKey(data, "shift+e")) && focused !== undefined) {
		const hadGates = focused.plan.gates.length > 0;
		const before = focused.plan.masks;
		const edited = state.options.edit(focused.draft);
		if (edited !== null) {
			replanBatchEntry(state, focused, edited);
			focused.editNote = maskDelta(before, focused.plan.masks);
			focused.forgetRefusal = null;
			if (hadGates && focused.plan.gates.length === 0) focused.selected = true;
			state.previewScroll = 0;
			if (state.guarded) state.stepRendered = false;
		}
	} else if (matchesKey(data, "m") && focused !== undefined && focused.knownMasks.size > 0) {
		state.maskCursor = 0;
		goBatchStep(state, "masks");
		return;
	} else if (matchesKey(data, "f") && focused !== undefined && state.options.forget !== undefined) {
		focused.forgetRefusal = null;
		goBatchStep(state, "forget");
		return;
	} else {
		return;
	}
	state.options.requestRender();
}

function handleBatchSecondaryKey(state: BatchControllerState, data: string): void {
	switch (state.step) {
		case "inspect":
			if (matchesKey(data, "escape") || matchesKey(data, "v") || matchesKey(data, "q")) goBatchStep(state, "review");
			else if (matchesKey(data, "up")) {
				state.inspectScroll = Math.max(0, state.inspectScroll - 1);
				state.options.requestRender();
			} else if (matchesKey(data, "down")) {
				state.inspectScroll = Math.min(state.inspectMax, state.inspectScroll + 1);
				state.options.requestRender();
			} else if (matchesKey(data, "pageUp")) {
				state.inspectScroll = Math.max(0, state.inspectScroll - 10);
				state.options.requestRender();
			} else if (matchesKey(data, "pageDown")) {
				state.inspectScroll = Math.min(state.inspectMax, state.inspectScroll + 10);
				state.options.requestRender();
			}
			return;
		case "masks": {
			const focused = state.entries[state.cursor];
			if (focused === undefined || matchesKey(data, "escape") || matchesKey(data, "m")) {
				goBatchStep(state, "review");
				return;
			}
			const masks = [...focused.knownMasks.values()];
			if (matchesKey(data, "up")) {
				state.maskCursor = Math.max(0, state.maskCursor - 1);
				state.options.requestRender();
			} else if (matchesKey(data, "down")) {
				state.maskCursor = Math.min(Math.max(0, masks.length - 1), state.maskCursor + 1);
				state.options.requestRender();
			} else if (matchesKey(data, "space") || matchesKey(data, "enter")) {
				const mask = masks[state.maskCursor];
				if (mask === undefined || mask.id === SECRET_MASK_ID) return;
				const unmasked = focused.draft.unmasked.includes(mask.id)
					? focused.draft.unmasked.filter((id) => id !== mask.id)
					: [...focused.draft.unmasked, mask.id];
				replanBatchEntry(state, focused, { ...focused.draft, unmasked });
				state.options.requestRender();
			}
			return;
		}
		case "forget": {
			if (matchesKey(data, "escape")) {
				goBatchStep(state, "review");
				return;
			}
			const focused = state.entries[state.cursor];
			// Enter and f are strictly inert on forget confirmation; only explicit `d` deletes.
			if (matchesKey(data, "d") && focused !== undefined && state.options.forget !== undefined) {
				const result = state.options.forget(focused.draft);
				if (result.ok) {
					state.forgotten.push({ id: focused.draft.id, title: focused.plan.rendered.title, message: result.message });
					state.entries.splice(state.cursor, 1);
					state.cursor = Math.max(0, Math.min(state.cursor, state.entries.length - 1));
					state.previewScroll = 0;
					if (state.entries.length === 0) {
						state.finished = { results: [], forgotten: [...state.forgotten], kept: [] };
						state.doneScroll = 0;
						goBatchStep(state, "done");
					} else {
						state.headPlan = state.entries[0]?.plan ?? state.headPlan;
						goBatchStep(state, "review");
					}
				} else {
					focused.forgetRefusal = result.reason;
					goBatchStep(state, "review");
				}
			}
			return;
		}
		case "send":
			// Enter is strictly inert on send; only explicit `s` starts the batch send.
			if (matchesKey(data, "s")) startBatchSendRun(state);
			else if (matchesKey(data, "c")) {
				const nextCredit = !allSelectedBatchCredited(state);
				for (const entry of selectedBatchEntries(state)) {
					if ((entry.draft.credit === true) !== nextCredit) {
						replanBatchEntry(state, entry, { ...entry.draft, credit: nextCredit });
					}
				}
				state.options.requestRender();
			} else if (matchesKey(data, "r")) {
				if (canCheckBatchReplies(state)) state.replyCheck = !state.replyCheck;
				state.options.requestRender();
			} else if (matchesKey(data, "escape")) goBatchStep(state, "review");
			return;
		case "sending":
			return;
		case "duplicates": {
			const pending = state.duplicate;
			if (pending === null) return;
			if (matchesKey(data, "up")) {
				pending.cursor = Math.max(0, pending.cursor - 1);
				state.options.requestRender();
			} else if (matchesKey(data, "down")) {
				pending.cursor = Math.min(pending.options.length - 1, pending.cursor + 1);
				state.options.requestRender();
			} else if (matchesKey(data, "enter")) {
				const chosen = pending.options[pending.cursor];
				if (chosen !== undefined) resolveBatchDuplicate(state, chosen.value);
			} else if (matchesKey(data, "escape")) {
				if (pending.options.some((option) => option.value === "stop")) resolveBatchDuplicate(state, "stop");
			}
			return;
		}
		case "done":
			if ((matchesKey(data, "enter") || matchesKey(data, "escape")) && state.finished !== null) {
				state.options.onDone(state.finished);
				return;
			}
			if (matchesKey(data, "up")) {
				state.doneScroll = Math.max(0, state.doneScroll - 1);
				state.options.requestRender();
			} else if (matchesKey(data, "down")) {
				state.doneScroll = Math.min(state.doneMax, state.doneScroll + 1);
				state.options.requestRender();
			} else if (matchesKey(data, "pageUp")) {
				state.doneScroll = Math.max(0, state.doneScroll - 10);
				state.options.requestRender();
			} else if (matchesKey(data, "pageDown")) {
				state.doneScroll = Math.min(state.doneMax, state.doneScroll + 10);
				state.options.requestRender();
			}
			return;
		case "review":
			return;
	}
}

function createReportBatchReview(options: ReportBatchReviewOptions): ReportBatchReview {
	const entries: BatchEntry[] = options.drafts.map((draft) => {
		const plan = options.plan(draft);
		const knownMasks = new Map<string, ReportMask>();
		for (const mask of plan.masks) knownMasks.set(mask.id, mask);
		return {
			draft,
			plan,
			selected: plan.gates.length === 0,
			knownMasks,
			editNote: null,
			forgetRefusal: null,
		};
	});
	const defaultGuardMs = options.hostOpened === true ? HOST_REPORT_REVIEW_INPUT_GUARD_MS : 0;
	const guardMs = Math.max(0, options.inputGuardMs ?? defaultGuardMs);
	const guarded = guardMs > 0;
	const state: BatchControllerState = {
		options,
		entries,
		forgotten: [],
		headPlan: entries[0]?.plan ?? {
			postedAs: "writes a file",
			destination: "github.com/panmorphic/pancode",
			actions: [],
		},
		step: "review",
		cursor: 0,
		previewScroll: 0,
		previewMax: 0,
		inspectScroll: 0,
		inspectMax: 0,
		doneScroll: 0,
		doneMax: 0,
		maskCursor: 0,
		results: [],
		sendingQueue: [],
		sendingIndex: 0,
		sendingActive: false,
		replanned: false,
		replyCheck: false,
		duplicate: null,
		finished: null,
		guarded,
		guardMs,
		clock: options.now ?? (() => performance.now()),
		openingRendered: !guarded,
		stepRendered: !guarded,
		inputGuardUntil: guarded ? Number.POSITIVE_INFINITY : 0,
	};

	return {
		step: () => state.step,
		drafts: () => state.entries.map((entry) => entry.draft),
		selectedIds: () => selectedBatchEntries(state).map((entry) => entry.draft.id),
		focusedIndex: () => state.cursor,
		refresh(): void {
			for (const entry of state.entries) replanBatchEntry(state, entry, entry.draft);
			options.requestRender();
		},
		handleInput(data: string): void {
			if (isKeyRelease(data)) return;
			if (state.guarded && !matchesKey(data, "escape")) {
				if (!state.openingRendered || !state.stepRendered) return;
				const now = state.clock();
				if (now < state.inputGuardUntil) {
					state.inputGuardUntil = Math.max(state.inputGuardUntil, now + HOST_REPORT_REVIEW_BURST_MS);
					return;
				}
			}
			if (state.step === "review") handleBatchReviewKey(state, data);
			else handleBatchSecondaryKey(state, data);
		},
		title: () => `${REPORT_BATCH_TITLE} ${GLYPH.sep} ${STEP_LABEL[state.step]}`,
		hints: () => {
			if (state.step === "review") {
				const focused = state.entries[state.cursor];
				return HINTS.review.filter((hint) => {
					if (hint.key === "Enter") return canAdvanceBatch(state);
					if (hint.key === "m") return (focused?.knownMasks.size ?? 0) > 0;
					if (hint.key === "f") return options.forget !== undefined && focused !== undefined;
					return true;
				});
			}
			if (state.step === "send") return HINTS.send.filter((hint) => hint.key !== "r" || canCheckBatchReplies(state));
			return [...HINTS[state.step]];
		},
		render(width: number, rows: number): string[] {
			if (state.guarded) {
				if (!state.openingRendered) {
					state.openingRendered = true;
					state.inputGuardUntil = state.clock() + state.guardMs;
				}
				state.stepRendered = true;
			}
			const result = renderBatchStep(
				{
					step: state.step,
					entries: state.entries,
					cursor: state.cursor,
					headPlan: state.headPlan,
					previewScroll: state.previewScroll,
					inspectScroll: state.inspectScroll,
					doneScroll: state.doneScroll,
					maskCursor: state.maskCursor,
					canCheckReplies: canCheckBatchReplies(state),
					allSelectedCredited: allSelectedBatchCredited(state),
					replyCheck: state.replyCheck,
					replanned: state.replanned,
					sendingQueue: state.sendingQueue,
					sendingIndex: state.sendingIndex,
					results: state.results,
					duplicate: state.duplicate,
					finished: state.finished,
				},
				width,
				rows,
			);
			if (result.previewMax !== undefined) state.previewMax = result.previewMax;
			if (result.previewScroll !== undefined) state.previewScroll = result.previewScroll;
			if (result.inspectMax !== undefined) state.inspectMax = result.inspectMax;
			if (result.inspectScroll !== undefined) state.inspectScroll = result.inspectScroll;
			if (result.doneMax !== undefined) state.doneMax = result.doneMax;
			if (result.doneScroll !== undefined) state.doneScroll = result.doneScroll;
			return result.lines;
		},
	};
}

/** Batch report review in the neutral frame; the headline stays pinned on its first row at every step. */
export function openReportBatchReviewOverlay(
	tui: TUI,
	options: Omit<ReportBatchReviewOptions, "requestRender"> & { columns: number },
): ReportBatchReviewOverlaySession {
	let touch = (): void => {};
	const review = createReportBatchReview({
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
		markerId: "report-batch-review",
		size: "half",
		title: () => review.title(),
		footerHint: (innerWidth) => fitHintEntries(review.hints(), innerWidth - 3),
	});
	return { ...handle, review };
}
