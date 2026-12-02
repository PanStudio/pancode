// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { formatCountdown } from "../core/format-time.js";
import { tierRevision } from "../core/presentation-tier.js";
import { type Component, visibleWidth } from "../engine/tui.js";
import { redactToolArgs } from "../lib/secrets/redaction.js";
import type { ApprovalRequestView } from "../session-control/approval-request-view.js";
import { CARD_CALLOUT_MAX_WIDTH } from "./card.js";
import { planDetailText } from "./dispatch-plan-summary.js";
import { MUTATION_PREVIEW_VISIBLE_ROWS, type MutationInspector, type MutationPreview } from "./mutation-preview.js";
import { pageStep, type RowBudgetedBody, windowRows } from "./overlay-frame.js";
import type { IslandParts } from "./permission-card-rows.js";
import {
	ARTIFACT_TITLES,
	CARD_FACT_ROWS,
	identityRow,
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
import { isWorkerWindow, permissionDecisionPresentation } from "./permission-overlay-model.js";
import { renderToolArguments } from "./renderers/tool-arguments.js";
import type { PancodeTheme } from "./theme/index.js";
import { factRows, GLYPH, padAnsi, pancodeTheme, positionRow, sectionRule } from "./theme/index.js";
import { skinEpoch } from "./theme/tokens.js";
import { onRaisedTheme, paintRaisedSurfaceSpan } from "./theme/yolo-surface.js";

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
	private cardScroll = 0;
	private cardMaxScroll = 0;
	/** Rows the card's window last showed, which is how far a page key moves it. */
	private cardPageRows = 1;
	private termsScroll = 0;
	private termsMaxScroll = 0;
	private termsPageRows = 1;
	/** Whether the card layout (not inspect/terms) had its choices in view; kept across inspect/terms toggles so closing inspect never eats Enter before the next paint. */
	private cardChoicesShown = true;
	private readingOnCard = false;
	private windowMs: number | null = null;
	private memo: { key: string; lines: string[] } | null = null;

	constructor(
		private readonly view: ApprovalRequestView,
		private readonly inspect?: MutationInspector,
		private readonly invocation?: () => unknown,
		private readonly advisory?: PermissionAdvisoryReader,
		private readonly countdown?: PermissionCountdownReader,
		private readonly draft?: PermissionDraftReader,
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
		return !this.terms && !this.isInspecting() && this.cardChoicesShown;
	}

	isShowingReadingKeys(): boolean {
		return this.isShowingChoices() && this.readingOnCard;
	}

	choicesOutOfView(): boolean {
		return !this.terms && !this.isInspecting() && !this.cardChoicesShown;
	}

	isCardScrollable(): boolean {
		if (this.isInspecting()) return false;
		return this.terms ? this.termsMaxScroll > 0 : this.cardMaxScroll > 0;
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
		this.cardScroll = Math.max(0, Math.min(this.cardScroll + pageStep(delta, this.cardPageRows), this.cardMaxScroll));
		return true;
	}

	render(width: number): string[] {
		const advisory = this.readAdvisory();
		const countdownMs = this.readCountdown();
		const hasDraft = this.readDraft();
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
			this.cardScroll,
			this.termsScroll,
			advisory,
			typeof countdownMs === "number"
				? Math.ceil(countdownMs / 1000)
				: isWorkerWindow(countdownMs)
					? `${Math.ceil(countdownMs.remainingMs / 1000)}:${countdownMs.held}`
					: (countdownMs ?? ""),
			this.windowMs ?? "",
			hasDraft,
			mainTurn,
			settling,
			permissionKeyLabel(PERMISSION_STOP_KEY),
			skinEpoch(),
			// A held card redraws at the new tier on the next frame (3.1).
			tierRevision(),
		].join("|");
		if (this.memo?.key === key) return this.memo.lines;
		const lines = this.renderFresh(width, advisory, countdownMs, hasDraft, mainTurn, settling);
		this.memo = { key, lines };
		return lines;
	}

	/** Every view of the card is the island: the same frame, its bottom edge the timer, so the clock is never off screen. */
	private renderFresh(
		width: number,
		advisory: string,
		countdownMs: CardCountdown,
		hasDraft: boolean,
		mainTurn: boolean | undefined,
		settling = false,
	): string[] {
		const theme = pancodeTheme();
		const island = Math.min(width, ISLAND_MAX_WIDTH);
		const rows = this.renderView(Math.max(1, island - ISLAND_FRAME), advisory, hasDraft, mainTurn, settling);
		return [
			islandEdge(theme, island, "top"),
			...rows.map((row) => islandRow(theme, row, island)),
			timerEdge(theme, countdownMs, this.windowMs, island),
		];
	}

	/** Rows inside the island's frame, which takes one row above and one below. */
	private innerRows(): number {
		return this.bodyRows > 0 ? Math.max(1, this.bodyRows - 2) : 0;
	}

	private renderView(
		width: number,
		advisory: string,
		hasDraft: boolean,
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
			const identity = identityRow(theme, this.view, permissionDecisionPresentation(this.view), content);
			const head = [
				...identity.rows,
				...(identity.ruleFact === null ? [] : factRows(theme, [identity.ruleFact], content, CARD_FACT_ROWS)),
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
		if (this.preview === null && this.terms) return this.renderTerms(width, card, hasDraft, mainTurn);
		if (this.preview === null) {
			const parts = islandParts(
				this.view,
				width,
				advisory,
				hasDraft,
				mainTurn,
				this.canInspect(),
				settling,
				this.invocation,
			);
			this.readingOnCard = parts.readingOnCard;
			return this.layoutIsland(parts, width);
		}
		const rendered = permissionInspectionLines(this.view, this.preview, width, this.scroll, this.innerRows());
		this.lastLineCount = rendered.wrappedLineCount;
		this.lastVisibleRows = rendered.visibleRows;
		return rendered.lines;
	}

	/**
	 * The island face in the rows its frame holds, decisions first (7.4). The verdict and the buttons are pinned;
	 * the call and its facts are one window between them, with a position row at its foot when it is cut. Past that
	 * the island is in reading form: the verdict stays, everything else, buttons included, is one window,
	 * and Enter does nothing until the buttons are on screen. With no known budget the island renders whole.
	 */
	private layoutIsland(parts: IslandParts, width: number): string[] {
		const theme = pancodeTheme();
		const budget = this.innerRows();
		const { verdict, body, buttons } = parts;
		const whole = [...verdict, "", ...body, ...(body.length > 0 ? [""] : []), ...buttons];
		if (budget <= 0 || whole.length <= budget) {
			this.cardMaxScroll = 0;
			this.cardScroll = 0;
			this.cardChoicesShown = true;
			return whole;
		}
		const position = (start: number, end: number, total: number): string =>
			positionRow(theme, { start, end, total, keys: [`${GLYPH.upDown} scroll`] }, width);
		// The verdict's later rows (its wrap, the call's effects) join the window before the buttons give way.
		for (const head of [verdict, verdict.slice(0, 1)]) {
			const window = [...verdict.slice(head.length), ...body];
			const room = budget - head.length - buttons.length;
			// Without its blank spacers the face may fit whole, and then no row says where a window is.
			if (window.length <= room) {
				this.cardMaxScroll = 0;
				this.cardScroll = 0;
				this.cardChoicesShown = true;
				return [...head, ...window, ...buttons];
			}
			if (room < 2) continue;
			const height = room - 1;
			this.cardMaxScroll = Math.max(0, window.length - height);
			this.cardPageRows = height;
			this.cardScroll = Math.min(this.cardScroll, this.cardMaxScroll);
			const end = Math.min(window.length, this.cardScroll + height);
			this.cardChoicesShown = true;
			return [
				...head,
				...window.slice(this.cardScroll, end),
				position(this.cardScroll + 1, end, window.length),
				...buttons,
			];
		}
		// Reading form: the island stays named, and its buttons are read in the window before Enter can answer.
		const top = verdict.slice(0, 1);
		const all = [...verdict.slice(top.length), ...body, ...buttons];
		const space = Math.max(0, budget - top.length);
		// The position row yields before the buttons do, so the window can still hold every button at its end.
		const positioned = space > buttons.length;
		const height = Math.max(0, space - (positioned ? 1 : 0));
		this.cardMaxScroll = height > 0 ? Math.max(0, all.length - height) : 0;
		this.cardPageRows = Math.max(1, height);
		this.cardScroll = Math.min(this.cardScroll, this.cardMaxScroll);
		const end = Math.min(all.length, this.cardScroll + height);
		const buttonsFrom = all.length - buttons.length;
		this.cardChoicesShown = height > 0 && buttonsFrom >= this.cardScroll && all.length <= end;
		return [
			...top,
			...all.slice(this.cardScroll, end),
			...(positioned ? [position(this.cardScroll + 1, end, all.length)] : []),
		];
	}

	/**
	 * The terms as a layer of their own, the way the inspection is: the call's
	 * name stays on top, the terms take every row below it, and the rail carries
	 * the answer keys while they are open. Folded into the card they shared its
	 * window with the facts and the choices, and at 40x15 the window had no row
	 * left for a single sentence of them.
	 */
	private renderTerms(width: number, prose: number, hasDraft: boolean, mainTurn: boolean | undefined): string[] {
		const theme = pancodeTheme();
		const content = Math.max(8, Math.floor(width));
		// As on the card: the call, its rule and the position row take the dock's width, the terms stop at the callout.
		const callout = Math.max(8, Math.min(content, Math.floor(prose)));
		// The call stays named beside the answer keys while the terms are read: two rows of it at most, marked when
		// cut, so the terms keep the rest of the rows.
		const target = islandCallRows(theme, this.view, content, this.invocation);
		const targetRows = target.slice(0, 2);
		const lastTarget = targetRows.at(-1);
		if (lastTarget !== undefined && target.length > targetRows.length) {
			targetRows[targetRows.length - 1] = markContinued(lastTarget, content);
		}
		const head = [
			...verdictRows(theme, this.view, content),
			...targetRows,
			sectionRule(theme, content, "Terms", { meta: `Esc or ${permissionKeyLabel(PERMISSION_TERMS_KEY)} hides` }),
		];
		const rows = [
			...islandBackRows(theme, this.view, callout, hasDraft, mainTurn),
			...permissionTermsRows(theme, this.view, callout),
		];
		this.cardMaxScroll = 0;
		const budget = this.innerRows();
		const visible = budget <= 0 ? rows.length : Math.max(1, budget - head.length - 1);
		const pane = windowRows(rows, this.termsScroll, visible);
		this.termsPageRows = visible;
		this.termsScroll = pane.start;
		this.termsMaxScroll = pane.maxScroll;
		const footer =
			pane.position === null ? [] : [positionRow(theme, { ...pane.position, keys: [`${GLYPH.upDown} scroll`] }, content)];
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

	private readDraft(): boolean {
		if (this.draft === undefined) return false;
		try {
			return this.draft();
		} catch {
			return false;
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

/** The island's frame: a border cell and a space on each side. */
const ISLAND_FRAME = 4;
/** A wide terminal does not stretch the island's sentences across it; 116 columns inside still hold a long step. */
const ISLAND_MAX_WIDTH = 120;
/** The island's bottom edge shows the time in digits only this close to the end; before that the bar alone drains. */
const TIMER_DIGITS_MS = 30_000;

/** Milliseconds a card's window has left, or null when no window runs or it is held without a limit. */
function countdownRemaining(countdown: CardCountdown): number | null {
	if (typeof countdown === "number") return countdown;
	return isWorkerWindow(countdown) ? countdown.remainingMs : null;
}

/** The island floats on the raised surface, so it reads as its own place in the dock and never as chat. */
function islandRow(theme: PancodeTheme, content: string, width: number): string {
	const border = onRaisedTheme(theme).fg("border", GLYPH.rail);
	return paintRaisedSurfaceSpan(
		theme,
		`${border} ${padAnsi(content, Math.max(1, width - ISLAND_FRAME))} ${border}`,
		width,
	);
}

function islandEdge(theme: PancodeTheme, width: number, side: "top" | "bottom", fill?: string): string {
	const raised = onRaisedTheme(theme);
	const [left, right] =
		side === "top" ? [GLYPH.roundTopLeft, GLYPH.roundTopRight] : [GLYPH.roundBottomLeft, GLYPH.roundBottomRight];
	const span = fill ?? raised.fg("border", GLYPH.rule.repeat(Math.max(0, width - 2)));
	return paintRaisedSurfaceSpan(theme, `${raised.fg("border", left)}${span}${raised.fg("border", right)}`, width);
}

/**
 * The island's bottom edge is its timer: a heavy bar that drains from the right against the whole window, chrome
 * until the last 30 seconds, when it takes the attention tone and the time shows in digits. A held main card's edge
 * says `held`; a held worker window still ends at its ceiling, so its edge keeps draining and shows that clock.
 */
function timerEdge(theme: PancodeTheme, countdown: CardCountdown, windowMs: number | null, width: number): string {
	if (countdown === null) return islandEdge(theme, width, "bottom");
	const raised = onRaisedTheme(theme);
	const remaining = countdownRemaining(countdown);
	const held = countdown === "held" || (isWorkerWindow(countdown) && countdown.held);
	const urgent = remaining !== null && remaining <= TIMER_DIGITS_MS;
	const clock = remaining === null ? "" : formatCountdown(remaining);
	const label = held ? (clock ? `held ${GLYPH.sep} ${clock}` : "held") : urgent ? clock : "";
	const tone = urgent ? "attention" : "annotation";
	const track = Math.max(0, width - 2 - (label ? visibleWidth(label) + 3 : 0));
	// Without a known window the bar reads full: it never claims a share of a wait it cannot measure.
	const whole = Math.max(windowMs ?? remaining ?? 1, remaining ?? 0, 1);
	const lit =
		remaining === null || remaining <= 0 ? 0 : Math.min(track, Math.max(1, Math.round((track * remaining) / whole)));
	const bar = `${raised.fg(tone, GLYPH.meterFull.repeat(lit))}${raised.fg("border", GLYPH.meterEmpty.repeat(track - lit))}`;
	const tail = label ? `${raised.fg(tone, ` ${label} `)}${raised.fg("border", GLYPH.rule)}` : "";
	return islandEdge(theme, width, "bottom", `${bar}${tail}`);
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
