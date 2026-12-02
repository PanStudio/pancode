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

/** Guard per-frame getters so a throwing callback never breaks an active approval dialog. */
function safeRead<T>(reader: (() => T) | undefined, fallback: T): T {
	if (reader === undefined) return fallback;
	try {
		return reader();
	} catch {
		// Per-frame reader failure degrades to its safe fallback instead of breaking the dialog.
		return fallback;
	}
}

function clampScroll(current: number, delta: number, pageRows: number, maxScroll: number): number {
	return Math.max(0, Math.min(current + pageStep(delta, pageRows), maxScroll));
}

export const PERMISSION_OVERLAY_WIDTH = CARD_CALLOUT_MAX_WIDTH + 4;

/** Composer gutter left of a docked card (`DOCK_GUTTER`), counted toward the callout width. */
const DOCK_INDENT = 2;

/** Late-arriving advisory line, read once per frame because the dialog opens before the network answer arrives. */
export type PermissionAdvisoryReader = () => string;

export type PermissionCountdownReader = () => PermissionCountdown;
export type WorkerWindowReader = () => WorkerWindowCountdown | null;
/** A worker card's stop ends a main turn only if one runs. */
export type PermissionMainTurnReader = () => boolean;
/** Whole window from configured main wait, worker arrival window, or held worker ceiling; null when none runs. */
export type PermissionWindowReader = () => number | null;
export type PermissionSettlingReader = () => boolean;

export interface PermissionOverlayBodyHandle extends Component, RowBudgetedBody {
	canInspect(): boolean;
	isInspecting(): boolean;
	toggleInspect(): void;
	scrollInspect(delta: number): void;
	isShowingTerms(): boolean;
	toggleTerms(): void;
	/** True while the island shows its answer buttons, so the rail carries only the keys the island omits. */
	isShowingChoices(): boolean;
	/** True while the island carries the reading keys beside its answers, so the rail does not repeat them. */
	isShowingReadingKeys(): boolean;
	/** True while the card face is up and its buttons are scrolled out of view, keeping Enter inert. */
	choicesOutOfView(): boolean;
	isCardScrollable(): boolean;
	scrollCard(delta: number): boolean;
}

/**
 * Overlay body and inspection state. Previews build lazily on toggle; rendered rows memoize on inputs so idle waits
 * cost one key comparison per frame.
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
		this.scroll = clampScroll(
			this.scroll,
			delta,
			this.lastVisibleRows,
			Math.max(0, this.lastLineCount - this.lastVisibleRows),
		);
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
			this.termsScroll = clampScroll(this.termsScroll, delta, this.termsPageRows, this.termsMaxScroll);
			return true;
		}
		this.face.scroll = clampScroll(this.face.scroll, delta, this.face.pageRows, this.face.maxScroll);
		return true;
	}

	render(width: number): string[] {
		const advisory = safeRead(this.advisory, "");
		const countdownMs = safeRead(() => this.workerWindow?.() ?? this.countdown?.() ?? null, null);
		const mainTurn = safeRead(this.mainTurn, undefined);
		const settling = safeRead(this.settling, false);
		this.windowMs = safeRead(this.window, null);
		// Key the countdown by displayed second so timed cards redraw once a second and untimed cards never do.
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
		const theme = pancodeTheme();
		const island = Math.min(width, ISLAND_MAX_WIDTH);
		const rows = this.renderView(Math.max(1, island - ISLAND_FRAME), advisory, countdownMs, mainTurn, settling);
		// The face's edge names the key that opens the timer's sentence; an open view names its own way out.
		const face = this.preview === null && !this.terms && !this.argumentsOpen;
		const terms = { key: permissionKeyLabel(PERMISSION_TERMS_KEY), verb: "terms" };
		const lines = islandFrame(theme, rows, island, cardClock(this.view, countdownMs, this.windowMs), face ? terms : null);
		this.memo = { key, lines };
		return lines;
	}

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
			// The sealed plan text is what an approval covers, field for field; it leads the details the card summarizes.
			const artifact = this.view.artifact;
			if (artifact !== undefined) {
				rows.unshift(
					sectionRule(theme, content, ARTIFACT_TITLES[artifact.kind]),
					...planTextRows(artifact.kind === "dispatch-plan" ? planDetailText(artifact.text) : artifact.text, content),
					sectionRule(theme, content, "Exact invocation"),
				);
			}
			this.lastLineCount = rows.length;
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
		// Prose stops at the callout width while the island itself takes the dock width so commands do not fold early.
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

	/** Terms are a layer of their own because folded into the face they had no row left at 40x15. */
	private renderTerms(width: number, prose: number, countdown: CardCountdown, mainTurn: boolean | undefined): string[] {
		const theme = pancodeTheme();
		const content = Math.max(8, Math.floor(width));
		const callout = Math.max(8, Math.min(content, Math.floor(prose)));
		const target = islandCallRows(theme, this.view, content, this.invocation);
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
		// Pinned rows shed into the scrolling window so a short frame still reaches every term without losing header rows.
		const heads = [
			[...verdict, ...call(2), rule],
			[...verdict.slice(0, 1), ...call(2), rule],
			[...verdict.slice(0, 1), ...call(1), rule],
			[...verdict.slice(0, 1), rule],
			verdict.slice(0, 1),
			[],
		];
		const whole = heads[0] ?? [];
		const head = budget <= 0 ? whole : (heads.find((pinned) => budget - pinned.length >= Math.min(rows.length, 2)) ?? []);
		rows.unshift(...whole.filter((row) => !head.includes(row)));
		const room = budget <= 0 ? rows.length : Math.max(1, budget - head.length);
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

	invalidate(): void {
		this.memo = null;
	}
}

function cardClock(view: ApprovalRequestView, countdown: CardCountdown, windowMs: number | null): IslandClock | null {
	if (countdown === null) return null;
	const outcome = view.workerFallback === "fail" ? "fails the run" : "denies";
	if (countdown === "held") return { remainingMs: null, held: true, windowMs, outcome };
	if (isWorkerWindow(countdown)) return { remainingMs: countdown.remainingMs, held: countdown.held, windowMs, outcome };
	return { remainingMs: countdown, held: false, windowMs, outcome };
}

/** The inspector is the only path mutation text takes: never placed on `view` so forwarded views cannot leak bytes. */
export function createPermissionOverlayBody(
	view: ApprovalRequestView,
	inspect?: MutationInspector,
	invocation?: () => unknown,
	advisory?: PermissionAdvisoryReader,
	countdown?: PermissionCountdownReader,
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
		mainTurn,
		workerWindow,
		settling,
		window,
	);
}
