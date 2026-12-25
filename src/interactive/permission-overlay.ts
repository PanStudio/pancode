// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { isDeepStrictEqual } from "node:util";
import { tierRevision } from "../core/presentation-tier.js";
import { DISPATCH_READ_ROOTS_RULE_ID } from "../core/views/approval-words.js";
import { type Component, stripTerminalSequences, wrapTextWithAnsi } from "../engine/tui.js";
import { redactToolArgs } from "../lib/secrets/redaction.js";
import type { ApprovalRequestView } from "../session-control/approval-request-view.js";
import { extractApprovalCommand } from "./command-clipboard.js";
import { type IslandClock, type IslandWindow, islandButtons, islandFace } from "./decision-island.js";
import { planDetailText } from "./dispatch-plan-summary.js";
import { MUTATION_PREVIEW_VISIBLE_ROWS, type MutationInspector, type MutationPreview } from "./mutation-preview.js";
import { pageStep, type RowBudgetedBody } from "./overlay-frame.js";
import {
	ALONE,
	ARTIFACT_TITLES,
	type CardDesk,
	draftKeyRow,
	islandBackRows,
	islandCallRows,
	islandParts,
	planTextRows,
	verdictAct,
	verdictRows,
} from "./permission-card-rows.js";
import {
	PERMISSION_STOP_KEY,
	permissionCopyKeyLabel,
	permissionKeyLabel,
	permissionSessionMenuLabel,
	REVIEW_CONFIRM_KEY,
} from "./permission-hint.js";
import { permissionInspectionLines, permissionTermsRows, windowReadingRows } from "./permission-inspection.js";
import type { CardCountdown, PermissionCountdown, WorkerWindowCountdown } from "./permission-overlay-model.js";
import { isWorkerWindow, permissionDecisionPresentation, standingGrantWords } from "./permission-overlay-model.js";
import { renderToolArguments } from "./renderers/tool-arguments.js";
import { GLYPH, pancodeTheme, sectionRule } from "./theme/index.js";
import type { StoneAsk } from "./theme/stone.js";
import { skinEpoch } from "./theme/tokens.js";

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

/** Late-arriving advisory line, read once per frame because the dialog opens before the network answer arrives. */
export type PermissionAdvisoryReader = () => string;

export type PermissionCountdownReader = () => PermissionCountdown;
export type WorkerWindowReader = () => WorkerWindowCountdown | null;
/** A worker card's stop ends a main turn only if one runs. */
type PermissionMainTurnReader = () => boolean;
/** Whole window from configured main wait, worker arrival window, or held worker ceiling; null when none runs. */
export type PermissionWindowReader = () => number | null;
type PermissionSettlingReader = () => boolean;
type PermissionDeskReader = () => CardDesk;

export interface PermissionOverlayBodyHandle extends Component, RowBudgetedBody {
	canInspect(): boolean;
	isInspecting(): boolean;
	toggleInspect(): void;
	scrollInspect(delta: number): void;
	canCopyCommand(): boolean;
	copyableCommand(): string | null;
	setCopyStatus(status: string | null): void;
	isShowingTerms(): boolean;
	toggleTerms(): void;
	/** True while the island shows its answer buttons, so the rail carries only the keys the island omits. */
	isShowingChoices(): boolean;
	/** True while the card face is up and its buttons are scrolled out of view, keeping Enter inert. */
	choicesOutOfView(): boolean;
	/** Whether Enter on this card reviews a standing grant instead of answering (keys spec row A). */
	reviewsStandingGrant(): boolean;
	/** Open the review over the card, closing any reading view; false when this card has nothing to review. */
	openReview(): boolean;
	closeReview(): void;
	isReviewing(): boolean;
	/** The card's verdict for the footer, with the keys that answer it in the view that is open. */
	ask(): StoneAsk;
	clock(): IslandClock | null;
	/** The review is open and its confirmation rows have been on screen, so `y` may commit. */
	reviewReady(): boolean;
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
	/** Terms rows shown since terms opened: Enter answers from terms only once every row of the command was among them. */
	private readonly termsSeen = new Set<string>();
	private termsCallSeen = true;
	/** A grant covers the whole list; moving to terms or raw arguments must not skip unread roots. */
	private readonly rootRowsSeen = new Set<string>();
	private rootsShown: boolean;
	private inspectVerdictVisible = true;
	private termsMaxScroll = 0;
	private termsPageRows = 1;
	private readonly commandToCopy: string | null;
	private copyStatus: string | null = null;
	private memo: { key: string; lines: string[] } | null = null;
	/** What allowing keeps, when the card's primary answer is a standing grant; null answers in one press. */
	private readonly standing: string | null;
	private reviewing = false;
	private reviewSeen = false;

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
		private readonly around?: PermissionDeskReader,
	) {
		this.rootsShown = view.axis.kind !== "net" || view.axis.ruleId !== DISPATCH_READ_ROOTS_RULE_ID;
		this.commandToCopy = extractApprovalCommand(view, invocation);
		this.standing = standingGrantWords(view, permissionDecisionPresentation(view));
	}

	reviewsStandingGrant(): boolean {
		return this.standing !== null;
	}

	openReview(): boolean {
		if (this.standing === null) return false;
		// The review replaces every reading view, so one Esc returns to the card face.
		this.preview = null;
		this.argumentsOpen = false;
		this.terms = false;
		this.reviewing = true;
		this.memo = null;
		// `y` waits for a frame that drew the confirmation, so Enter and `y` in one read never grant unseen.
		this.reviewSeen = false;
		return true;
	}

	closeReview(): void {
		this.reviewing = false;
		this.reviewSeen = false;
	}

	ask(): StoneAsk {
		const { origin } = this.view;
		const act = verdictAct(this.view);
		const { draft } = safeRead(this.around, ALONE);
		const inner = draft !== null || this.reviewing || this.terms || this.isInspecting();
		// A draft that has the keyboard takes Enter and Esc for itself, and an empty one sends nothing.
		const enter =
			draft !== null
				? { key: GLYPH.enterKey, long: "send note", short: "send" }
				: this.reviewing
					? { key: REVIEW_CONFIRM_KEY, long: "allow", short: "yes" }
					: this.reviewsStandingGrant()
						? { key: GLYPH.enterKey, long: "review", short: "review" }
						: { key: GLYPH.enterKey, long: "allow", short: "yes" };
		const silent = draft === null ? this.choicesOutOfView() : draft === "empty";
		return {
			who: origin.kind === "worker" ? origin.agentId : "Panos",
			wants: `wants ${act}`,
			brief: `${act.replace(/^to /u, "")}?`,
			keys: [
				...(silent ? [] : [enter]),
				inner ? { key: "Esc", long: "back", short: "back" } : { key: "Esc", long: "deny", short: "no" },
			],
		};
	}

	isReviewing(): boolean {
		return this.reviewing;
	}

	reviewReady(): boolean {
		return this.reviewing && this.reviewSeen;
	}

	canCopyCommand(): boolean {
		return this.commandToCopy !== null;
	}

	copyableCommand(): string | null {
		return this.commandToCopy;
	}

	setCopyStatus(status: string | null): void {
		if (this.copyStatus === status) return;
		this.copyStatus = status;
		this.memo = null;
	}

	canInspect(): boolean {
		return this.inspect !== undefined || this.invocation !== undefined;
	}

	isInspecting(): boolean {
		return this.preview !== null || this.argumentsOpen;
	}

	toggleInspect(): void {
		this.closeReview();
		if (this.inspect !== undefined) this.preview = this.preview !== null ? null : this.inspect();
		else if (this.invocation !== undefined) this.argumentsOpen = !this.argumentsOpen;
		this.scroll = 0;
		if (this.isInspecting()) {
			this.inspectVerdictVisible = false;
			this.memo = null;
		}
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
		this.closeReview();
		this.terms = !this.terms;
		this.termsScroll = 0;
		this.termsSeen.clear();
		// Enter waits for the first terms render, so Alt+T and Enter in one read never allow an unseen command.
		this.termsCallSeen = false;
	}

	setBodyRows(rows: number): void {
		this.bodyRows = Math.max(0, Math.floor(rows));
	}

	isShowingChoices(): boolean {
		return !this.reviewing && !this.terms && !this.isInspecting() && this.face.buttonsShown;
	}

	choicesOutOfView(): boolean {
		if (!this.rootsShown) return true;
		if (this.reviewing) return !this.reviewSeen;
		if (this.isInspecting()) return !this.inspectVerdictVisible;
		return this.terms ? !this.termsCallSeen : !this.face.buttonsShown;
	}

	isCardScrollable(): boolean {
		if (this.reviewing) return false;
		if (this.isInspecting()) return this.lastLineCount > this.lastVisibleRows;
		return this.terms ? this.termsMaxScroll > 0 : this.face.maxScroll > 0;
	}

	scrollCard(delta: number): boolean {
		if (this.isInspecting() || !this.isCardScrollable()) return false;
		if (this.terms) {
			this.termsScroll = clampScroll(this.termsScroll, delta, this.termsPageRows, this.termsMaxScroll);
			return true;
		}
		this.face.scroll = clampScroll(this.face.scroll, delta, this.face.pageRows, this.face.maxScroll);
		return true;
	}

	render(width: number): string[] {
		const advisory = safeRead(this.advisory, "");
		const countdownMs = this.countdownMs();
		const mainTurn = safeRead(this.mainTurn, undefined);
		const settling = safeRead(this.settling, false);
		const desk = safeRead(this.around, ALONE);
		// Key the countdown by displayed second so timed cards redraw once a second and untimed cards never do.
		const key = [
			width,
			this.bodyRows,
			this.terms,
			this.reviewing,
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
			mainTurn,
			settling,
			desk.waiting,
			desk.draft,
			this.copyStatus ?? "",
			permissionKeyLabel(PERMISSION_STOP_KEY),
			permissionCopyKeyLabel() ?? "",
			permissionSessionMenuLabel(),
			skinEpoch(),
			// A held card redraws at the new tier on the next frame (3.1).
			tierRevision(),
		].join("|");
		if (this.memo?.key === key) return this.memo.lines;
		let lines = this.renderView(width, advisory, countdownMs, mainTurn, settling, desk);
		if (desk.draft !== null) {
			// The draft below has the keyboard, so the card goes quiet but for its risk and the keys as they work now.
			const theme = pancodeTheme();
			const kept = new Set([...verdictRows(theme, this.view, width, desk), draftKeyRow(desk.draft, width)]);
			lines = lines.map((row) => (kept.has(row) ? row : theme.fg("annotation", stripTerminalSequences(row))));
		}
		this.memo = { key, lines };
		return lines;
	}

	private countdownMs(): CardCountdown {
		return safeRead(() => this.workerWindow?.() ?? this.countdown?.() ?? null, null);
	}

	/** The time left, for the rule under the card. */
	clock(): IslandClock | null {
		return cardClock(this.view, this.countdownMs(), safeRead(this.window, null));
	}

	private noteRootRows(target: ReadonlyArray<string>, shown: ReadonlyArray<string>): void {
		if (this.rootsShown) return;
		for (const row of shown) this.rootRowsSeen.add(row);
		this.rootsShown = target.length > 0 && target.every((row) => this.rootRowsSeen.has(row));
	}

	private syncInspect(windowed: ReturnType<typeof windowReadingRows>): string[] {
		this.lastLineCount = windowed.lineCount;
		this.lastVisibleRows = windowed.visibleRows;
		this.scroll = windowed.start;
		this.inspectVerdictVisible = windowed.verdictVisible;
		return windowed.lines;
	}

	private renderView(
		width: number,
		advisory: string,
		countdown: CardCountdown,
		mainTurn: boolean | undefined,
		settling: boolean,
		desk: CardDesk,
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
			if (!isDeepStrictEqual(rawInvocation, safeInvocation)) {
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
			const rule = sectionRule(theme, content, artifact !== undefined ? "Details" : "Exact invocation");
			const verdict = verdictRows(theme, this.view, content, desk);
			const opts = { unboundedRows: MUTATION_PREVIEW_VISIBLE_ROWS, blocks: [verdict, [rule, ...rows]] };
			return this.syncInspect(windowReadingRows(verdict, [rule], rows, this.scroll, this.bodyRows, content, opts));
		}
		if (this.reviewing && this.standing !== null) return this.renderReview(width, this.standing, desk);
		if (this.preview === null && this.terms) return this.renderTerms(width, countdown, mainTurn, desk);
		if (this.preview === null) {
			const parts = islandParts(
				this.view,
				width,
				advisory,
				mainTurn,
				this.canInspect(),
				settling,
				this.invocation,
				this.canCopyCommand(),
				this.copyStatus,
				desk,
			);
			const rows = islandFace(pancodeTheme(), parts, width, this.bodyRows, this.face);
			if (!this.rootsShown) this.noteRootRows(parts.callRows, rows);
			return rows;
		}
		return this.syncInspect(permissionInspectionLines(this.view, this.preview, width, this.scroll, this.bodyRows, desk));
	}

	/**
	 * The review of a standing grant: the verdict and exact call stay on top, then what allowing keeps and the two
	 * answers, pinned to the bottom so a short dock never hides the key that commits.
	 */
	private renderReview(width: number, standing: string, desk: CardDesk): string[] {
		const theme = pancodeTheme();
		const content = Math.max(8, Math.floor(width));
		const target = islandCallRows(theme, this.view, content, this.invocation);
		const rule = sectionRule(theme, content, "Review");
		const keeps = wrapTextWithAnsi(theme.fg("warning", `Allowing ${standing}.`), content);
		const confirm = islandButtons(
			theme,
			[
				{ key: REVIEW_CONFIRM_KEY, label: ["allow", "allow"] },
				{ key: "Esc", label: ["back", "back"] },
			],
			"warning",
			[],
			content,
		);
		const verdict = verdictRows(theme, this.view, content, desk);
		const sub = [...target, rule];
		const windowed = windowReadingRows(verdict, sub, keeps, 0, this.bodyRows, content, {
			extra: [
				{ head: [...verdict, ...sub], tail: confirm },
				{ head: verdict, overflow: sub, tail: confirm },
				{ head: [], overflow: [...verdict, ...sub], tail: confirm, minRoom: 0 },
			],
			tail: confirm,
			blocks: [verdict, target, [rule, ...keeps], confirm],
		});
		this.face.maxScroll = 0;
		this.reviewSeen = confirm.every((row) => windowed.lines.includes(row));
		return windowed.lines;
	}

	/** Terms are a layer of their own because folded into the face they had no row left at 40x15. */
	private renderTerms(width: number, countdown: CardCountdown, mainTurn: boolean | undefined, desk: CardDesk): string[] {
		const theme = pancodeTheme();
		const content = Math.max(8, Math.floor(width));
		const target = islandCallRows(theme, this.view, content, this.invocation);
		const rule = sectionRule(theme, content, "Terms");
		const rows = [
			...islandBackRows(theme, this.view, content, mainTurn, countdown),
			...permissionTermsRows(theme, this.view, content),
		];
		this.face.maxScroll = 0;
		const verdict = verdictRows(theme, this.view, content, desk);
		const windowed = windowReadingRows(verdict, [...target, rule], rows, this.termsScroll, this.bodyRows, content, {
			blocks: [verdict, target, [rule, ...rows]],
		});
		this.termsPageRows = windowed.visibleRows;
		this.termsScroll = windowed.start;
		this.termsMaxScroll = windowed.maxScroll;
		for (const row of windowed.shown) this.termsSeen.add(row);
		this.termsCallSeen = target.every((row) => this.termsSeen.has(row));
		this.noteRootRows(target, windowed.shown);
		return windowed.lines;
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
	...card: ConstructorParameters<typeof PermissionOverlayBody>
): PermissionOverlayBodyHandle {
	return new PermissionOverlayBody(...card);
}
