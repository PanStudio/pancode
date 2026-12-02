// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { tierRevision } from "../core/presentation-tier.js";
import type { Component } from "../engine/tui.js";
import { redactToolArgs } from "../lib/secrets/redaction.js";
import type { ApprovalRequestView } from "../session-control/approval-request-view.js";
import { CARD_CALLOUT_MAX_WIDTH } from "./card.js";
import {
	ISLAND_FRAME,
	ISLAND_MAX_WIDTH,
	type IslandClock,
	type IslandWindow,
	islandFace,
	islandFrame,
} from "./decision-island.js";
import { planDetailText } from "./dispatch-plan-summary.js";
import { MUTATION_PREVIEW_VISIBLE_ROWS, type MutationInspector, type MutationPreview } from "./mutation-preview.js";
import { pageStep, type RowBudgetedBody, windowRows } from "./overlay-frame.js";
import {
	ARTIFACT_TITLES,
	islandBackRows,
	islandCallRows,
	islandParts,
	markContinued,
	planTextRows,
	verdictRows,
} from "./permission-card-rows.js";
import {
	MUTATION_PREVIEW_KEY,
	PERMISSION_STOP_KEY,
	PERMISSION_TERMS_KEY,
	permissionKeyLabel,
} from "./permission-hint.js";
import { inspectionWindowRows, permissionInspectionLines, permissionTermsRows } from "./permission-inspection.js";
import type { CardCountdown, PermissionCountdown, WorkerWindowCountdown } from "./permission-overlay-model.js";
import { isWorkerWindow } from "./permission-overlay-model.js";
import { renderToolArguments } from "./renderers/tool-arguments.js";
import { GLYPH, pancodeTheme, positionRow, sectionRule } from "./theme/index.js";
import { skinEpoch } from "./theme/tokens.js";

/** Structural equality check used to mark when display redaction changed any tool argument. */
function valuesDiffer(a: unknown, b: unknown): boolean {
	if (Object.is(a, b)) return false;
	if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") return true;
	if (Array.isArray(a) || Array.isArray(b)) {
		if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return true;
		return a.some((item, index) => valuesDiffer(item, b[index]));
	}
	const keysA = Object.keys(a as Record<string, unknown>);
	const keysB = Object.keys(b as Record<string, unknown>);
	if (keysA.length !== keysB.length) return true;
	return keysA.some((key) => valuesDiffer((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]));
}

/** A boxed frame for the card: the card's own columns plus the frame's borders and padding. */
export const PERMISSION_OVERLAY_WIDTH = CARD_CALLOUT_MAX_WIDTH + 4;

/** The composer's gutter left of a docked card (`DOCK_GUTTER`), which the callout width counts. */
const DOCK_INDENT = 2;

/**
 * A late-arriving advisory line for the card, read once per frame.
 *
 * It is a getter rather than a field on the view because the dialog opens the
 * instant the call parks and the advisory is answered over the network after
 * that. Nothing waits for it: the card renders without the line, and the line
 * appears at the next frame if an answer ever arrives.
 */
export type PermissionAdvisoryReader = () => string;

export type PermissionCountdownReader = () => PermissionCountdown;
export type WorkerWindowReader = () => WorkerWindowCountdown | null;

/** Whether the composer holds a draft, read once per frame: Enter is inert while it does (#186). */
export type PermissionDraftReader = () => boolean;

/** Whether a main-agent turn is running, read once per frame: a worker card's stop ends one only if it is. */
export type PermissionMainTurnReader = () => boolean;

/**
 * The whole window the card's clock runs down from, read once per frame: the configured wait of a main ask, the
 * window a worker ask arrived with, or a held worker window's ceiling. Null when no window runs.
 */
export type PermissionWindowReader = () => number | null;

/** Whether the card opened too recently for Enter to answer it, read once per frame. */
export type PermissionSettlingReader = () => boolean;

export interface PermissionOverlayBodyHandle extends Component, RowBudgetedBody {
	/** Whether this card has a mutation the operator can read locally. */
	canInspect(): boolean;
	isInspecting(): boolean;
	toggleInspect(): void;
	scrollInspect(delta: number): void;
	/** The standing approval terms, folded behind the terms key (see `permissionTermsRows`). */
	isShowingTerms(): boolean;
	toggleTerms(): void;
	/**
	 * Whether the rows that name allow, deny and stop with their consequences
	 * are on screen, so the rail can carry only the keys they do not.
	 */
	isShowingChoices(): boolean;
	/**
	 * Whether those rows also name the terms and inspect keys, which a narrow
	 * card folds in beside the answers because its rail has no room for them.
	 */
	isShowingReadingKeys(): boolean;
	/** Whether the card view is up and its choice rows are scrolled out of view, so Enter and the session grant do nothing. */
	choicesOutOfView(): boolean;
	/** Whether the card, inspection closed, is taller than its rows and windows itself. */
	isCardScrollable(): boolean;
	/** Move that window; false when the card fits and the key is not the card's. */
	scrollCard(delta: number): boolean;
}

/**
 * The overlay body, plus the inspection state the key router drives. The
 * preview is built on the first toggle rather than per frame, so the file read
 * and the diff happen once when the operator asks for them. The rows are
 * memoized on everything that shapes them, so a card that waits on the
 * operator costs the frame one key comparison per render.
 */
class PermissionOverlayBody implements PermissionOverlayBodyHandle {
	private preview: MutationPreview | null = null;
	private scroll = 0;
	private lastLineCount = 0;
	private lastVisibleRows = MUTATION_PREVIEW_VISIBLE_ROWS;
	private terms = false;
	private argumentsOpen = false;
	private bodyRows = 0;
	/** The card face's window; kept across inspect and terms toggles so closing inspect never eats Enter before the next paint. */
	private readonly face: IslandWindow = { scroll: 0, maxScroll: 0, pageRows: 1, buttonsShown: true };
	private termsScroll = 0;
	private termsMaxScroll = 0;
	private termsPageRows = 1;
	private readingOnCard = false;
	private windowMs: number | null = null;
	private memo: { key: string; lines: string[] } | null = null;

	constructor(
		private readonly view: ApprovalRequestView,
		private readonly inspect?: MutationInspector,
		private readonly invocation?: () => unknown,
		private readonly advisory?: PermissionAdvisoryReader,
		private readonly countdown?: PermissionCountdownReader,
		_draft?: PermissionDraftReader,
		private readonly mainTurn?: PermissionMainTurnReader,
		private readonly workerWindow?: WorkerWindowReader,
		private readonly settling?: PermissionSettlingReader,
		private readonly window?: PermissionWindowReader,
	) {}

	canInspect(): boolean {
		return this.inspect !== undefined || this.invocation !== undefined;
	}

	isInspecting(): boolean {
		return this.preview !== null || this.argumentsOpen;
	}

	toggleInspect(): void {
		if (this.inspect === undefined) {
			if (this.invocation !== undefined) this.argumentsOpen = !this.argumentsOpen;
			this.scroll = 0;
			return;
		}
		if (this.preview !== null) {
			this.preview = null;
			this.scroll = 0;
			return;
		}
		this.preview = this.inspect();
		this.scroll = 0;
	}

	scrollInspect(delta: number): void {
		if (!this.isInspecting()) return;
		const maxScroll = Math.max(0, this.lastLineCount - this.lastVisibleRows);
		this.scroll = Math.max(0, Math.min(this.scroll + pageStep(delta, this.lastVisibleRows), maxScroll));
	}

	isShowingTerms(): boolean {
		return this.terms;
	}

	toggleTerms(): void {
		this.terms = !this.terms;
		this.termsScroll = 0;
	}

	setBodyRows(rows: number): void {
		this.bodyRows = Math.max(0, Math.floor(rows));
	}

	isShowingChoices(): boolean {
		return !this.terms && !this.isInspecting() && this.face.buttonsShown;
	}

	isShowingReadingKeys(): boolean {
		return this.isShowingChoices() && this.readingOnCard;
	}

	choicesOutOfView(): boolean {
		return !this.terms && !this.isInspecting() && !this.face.buttonsShown;
	}

	isCardScrollable(): boolean {
		if (this.isInspecting()) return false;
		return this.terms ? this.termsMaxScroll > 0 : this.face.maxScroll > 0;
	}

	scrollCard(delta: number): boolean {
		if (!this.isCardScrollable()) return false;
		if (this.terms) {
			this.termsScroll = Math.max(
				0,
				Math.min(this.termsScroll + pageStep(delta, this.termsPageRows), this.termsMaxScroll),
			);
			return true;
		}
		this.face.scroll = Math.max(0, Math.min(this.face.scroll + pageStep(delta, this.face.pageRows), this.face.maxScroll));
		return true;
	}

	render(width: number): string[] {
		const advisory = this.readAdvisory();
		const countdownMs = this.readCountdown();
		const mainTurn = this.readMainTurn();
		const settling = this.readSettling();
		this.windowMs = this.readWindow();
		// The countdown is keyed by the second it displays, so a card with a
		// window redraws once a second and a card without one never redraws
		// for it.
		const key = [
			width,
			this.bodyRows,
			this.terms,
			this.argumentsOpen,
			this.preview === null ? 0 : 1,
			this.scroll,
			this.face.scroll,
			this.termsScroll,
			advisory,
			typeof countdownMs === "number"
				? Math.ceil(countdownMs / 1000)
				: isWorkerWindow(countdownMs)
					? `${Math.ceil(countdownMs.remainingMs / 1000)}:${countdownMs.held}`
					: (countdownMs ?? ""),
			this.windowMs ?? "",
			mainTurn,
			settling,
			permissionKeyLabel(PERMISSION_STOP_KEY),
			skinEpoch(),
			// A held card redraws at the new tier on the next frame (3.1).
			tierRevision(),
		].join("|");
		if (this.memo?.key === key) return this.memo.lines;
		const lines = this.renderFresh(width, advisory, countdownMs, mainTurn, settling);
		this.memo = { key, lines };
		return lines;
	}

	/** Every view of the card is the island: the same frame, its bottom edge the timer, so the clock is never off screen. */
	private renderFresh(
		width: number,
		advisory: string,
		countdownMs: CardCountdown,
		mainTurn: boolean | undefined,
		settling = false,
	): string[] {
		const theme = pancodeTheme();
		const island = Math.min(width, ISLAND_MAX_WIDTH);
		const rows = this.renderView(Math.max(1, island - ISLAND_FRAME), advisory, countdownMs, mainTurn, settling);
		// The face's edge names the key that opens the timer's sentence; an open view names its own way out.
		const face = this.preview === null && !this.terms && !this.argumentsOpen;
		const terms = { key: permissionKeyLabel(PERMISSION_TERMS_KEY), verb: "terms" };
		return islandFrame(theme, rows, island, cardClock(this.view, countdownMs, this.windowMs), face ? terms : null);
	}

	/** Rows inside the island's frame, which takes one row above and one below. */
	private innerRows(): number {
		return this.bodyRows > 0 ? Math.max(1, this.bodyRows - 2) : 0;
	}

	private renderView(
		width: number,
		advisory: string,
		countdown: CardCountdown,
		mainTurn: boolean | undefined,
		settling: boolean,
	): string[] {
		if (this.argumentsOpen && this.invocation) {
			const theme = pancodeTheme();
			const content = Math.max(8, Math.floor(width));
			const rawInvocation = this.invocation();
			const safeInvocation = redactToolArgs(rawInvocation);
			const rows = renderToolArguments(
				safeInvocation,
				content,
				false,
				Number.POSITIVE_INFINITY,
				false,
				this.view.tool === "bash" ? "shell" : undefined,
			);
			if (valuesDiffer(rawInvocation, safeInvocation)) {
				rows.unshift(
					theme.fg(
						"muted",
						"Note: literal secrets above are shown as [redacted]; the command runs with its original arguments.",
					),
				);
			}
			this.lastLineCount = rows.length;
			// The sealed plan text is what an approval covers, field for field; it leads the details the card summarizes,
			// a dispatch plan's durations in configured units.
			const artifact = this.view.artifact;
			if (artifact !== undefined) {
				rows.unshift(
					sectionRule(theme, content, ARTIFACT_TITLES[artifact.kind]),
					...planTextRows(artifact.kind === "dispatch-plan" ? planDetailText(artifact.text) : artifact.text, content),
					sectionRule(theme, content, "Exact invocation"),
				);
				this.lastLineCount = rows.length;
			}
			const head = [
				...verdictRows(theme, this.view, content),
				sectionRule(theme, content, artifact !== undefined ? "Details" : "Exact invocation", {
					meta: `Esc or ${permissionKeyLabel(MUTATION_PREVIEW_KEY)} hides`,
				}),
			];
			this.lastVisibleRows = inspectionWindowRows(this.innerRows(), head.length);
			const pane = windowRows(rows, this.scroll, this.lastVisibleRows);
			this.scroll = pane.start;
			return [
				...head,
				...pane.window,
				...(pane.position === null
					? []
					: [positionRow(theme, { ...pane.position, keys: [`${GLYPH.upDown} scroll`] }, content)]),
			];
		}
		// The terms' sentences read as a callout: counted with the dock's 2-cell indent, no sentence row ends past
		// column 88 on a wide terminal. The island itself takes the dock's width, so a command is not folded early.
		const card = Math.min(width, CARD_CALLOUT_MAX_WIDTH - DOCK_INDENT);
		if (this.preview === null && this.terms) return this.renderTerms(width, card, countdown, mainTurn);
		if (this.preview === null) {
			const parts = islandParts(this.view, width, advisory, mainTurn, this.canInspect(), settling, this.invocation);
			this.readingOnCard = parts.readingOnCard;
			return islandFace(pancodeTheme(), parts, width, this.innerRows(), this.face);
		}
		const rendered = permissionInspectionLines(this.view, this.preview, width, this.scroll, this.innerRows());
		this.lastLineCount = rendered.wrappedLineCount;
		this.lastVisibleRows = rendered.visibleRows;
		return rendered.lines;
	}

	/**
	 * The terms as a layer of their own, the way the inspection is: the call's
	 * name stays on top, the terms take every row below it, and the rail carries
	 * the answer keys while they are open. Folded into the card they shared its
	 * window with the facts and the choices, and at 40x15 the window had no row
	 * left for a single sentence of them.
	 */
	private renderTerms(width: number, prose: number, countdown: CardCountdown, mainTurn: boolean | undefined): string[] {
		const theme = pancodeTheme();
		const content = Math.max(8, Math.floor(width));
		// As on the card: the call, its rule and the position row take the dock's width, the terms stop at the callout.
		const callout = Math.max(8, Math.min(content, Math.floor(prose)));
		const target = islandCallRows(theme, this.view, content, this.invocation);
		// The call stays named beside the terms, `count` rows of it, marked when cut.
		const call = (count: number): string[] =>
			target
				.slice(0, count)
				.map((row, index) => (index === count - 1 && target.length > count ? markContinued(row, content) : row));
		const verdict = verdictRows(theme, this.view, content);
		const rule = sectionRule(theme, content, "Terms", {
			meta: `Esc or ${permissionKeyLabel(PERMISSION_TERMS_KEY)} hides`,
		});
		const rows = [
			...islandBackRows(theme, this.view, callout, mainTurn, countdown),
			...permissionTermsRows(theme, this.view, callout),
		];
		this.face.maxScroll = 0;
		const budget = this.innerRows();
		// The pinned rows give way before the terms do, so a short frame still reads every term by scrolling: the
		// verdict to its first row, the call to one row and then none, then the rule, then the verdict itself.
		const heads = [
			[...verdict, ...call(2), rule],
			[...verdict.slice(0, 1), ...call(2), rule],
			[...verdict.slice(0, 1), ...call(1), rule],
			[...verdict.slice(0, 1), rule],
			verdict.slice(0, 1),
			[],
		];
		const head =
			budget <= 0 ? (heads[0] ?? []) : (heads.find((rows_) => budget - rows_.length >= Math.min(rows.length, 2)) ?? []);
		const room = budget <= 0 ? rows.length : Math.max(1, budget - head.length);
		// The position row is counted inside the budget, and yields only when a single row is all there is.
		const visible = rows.length <= room ? rows.length : room >= 2 ? room - 1 : room;
		const pane = windowRows(rows, this.termsScroll, visible);
		this.termsPageRows = visible;
		this.termsScroll = pane.start;
		this.termsMaxScroll = pane.maxScroll;
		const footer =
			pane.position === null || room < 2
				? []
				: [positionRow(theme, { ...pane.position, keys: [`${GLYPH.upDown} scroll`] }, content)];
		return [...head, ...pane.window, ...footer];
	}

	/**
	 * A throwing or absent advisory reader is simply no advisory. This runs on
	 * every frame of a dialog the operator is answering, so it cannot be a place
	 * where anything fails loudly.
	 */
	private readAdvisory(): string {
		if (this.advisory === undefined) return "";
		try {
			return this.advisory();
		} catch {
			return "";
		}
	}

	private readCountdown(): CardCountdown {
		try {
			return this.workerWindow?.() ?? this.countdown?.() ?? null;
		} catch {
			return null;
		}
	}

	private readMainTurn(): boolean | undefined {
		if (this.mainTurn === undefined) return undefined;
		try {
			return this.mainTurn();
		} catch {
			return undefined;
		}
	}

	private readWindow(): number | null {
		try {
			return this.window?.() ?? null;
		} catch {
			return null;
		}
	}

	private readSettling(): boolean {
		if (this.settling === undefined) return false;
		try {
			return this.settling();
		} catch {
			return false;
		}
	}

	invalidate(): void {
		this.memo = null;
	}
}

/** The card's clock for the island's edge, from the one deadline record the lifecycle hands the body. */
function cardClock(view: ApprovalRequestView, countdown: CardCountdown, windowMs: number | null): IslandClock | null {
	if (countdown === null) return null;
	const outcome = view.workerFallback === "fail" ? "fails the run" : "denies";
	if (countdown === "held") return { remainingMs: null, held: true, windowMs, outcome };
	if (isWorkerWindow(countdown)) return { remainingMs: countdown.remainingMs, held: countdown.held, windowMs, outcome };
	return { remainingMs: countdown, held: false, windowMs, outcome };
}

/**
 * The overlay body for one parked call. The inspector, when present, is the
 * only path the mutation text takes: it is never placed on `view`, so nothing
 * that renders or forwards the view can carry the bytes with it.
 */
export function createPermissionOverlayBody(
	view: ApprovalRequestView,
	inspect?: MutationInspector,
	invocation?: () => unknown,
	advisory?: PermissionAdvisoryReader,
	countdown?: PermissionCountdownReader,
	draft?: PermissionDraftReader,
	mainTurn?: PermissionMainTurnReader,
	workerWindow?: WorkerWindowReader,
	settling?: PermissionSettlingReader,
	window?: PermissionWindowReader,
): PermissionOverlayBodyHandle {
	return new PermissionOverlayBody(
		view,
		inspect,
		invocation,
		advisory,
		countdown,
		draft,
		mainTurn,
		workerWindow,
		settling,
		window,
	);
}
